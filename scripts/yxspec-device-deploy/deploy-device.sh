#!/usr/bin/env bash
# deploy-device.sh — 把一次编译的产物部署到车载设备，并留下可核对的报告。
#
# 安装位置：构建机 /srv/tools/deploy-device.sh（scp 过去后 chmod +x）。
# 对应 recipe 声明（remote_server_declare）：
#   { "id": "deploy-device",
#     "command": "/srv/tools/deploy-device.sh YX '{cwd}' '{out}'",
#     "outputDirectory": "<tree>/rockdev" }
#   {out} 指向稳定的父目录 rockdev（日期子目录由本脚本挑）；YX 是本部署唯一的日期目录前缀；
#   每次运行的车机与模块名走 remote_build 的 extraArgs（逐字追加的位置参数）。
#
# 用法: deploy-device.sh <prefix> <tree> <out> [tokens...]
#   prefix  rockdev 日期目录的前缀（本部署唯一，如 YX）
#   tree    recipe 的 {cwd}：AOSP 树根
#   out     recipe 的 {out}：<tree>/rockdev；报告写这里，fetch 只认 {out} 里的路径
#   tokens  serial=<车机>（默认 usb 单台） | product=<名> | user=<id> | images | dry | 模块名或产物文件名（可多个）
#           user 覆盖 data/ 产物 install 到的用户（默认读 am get-current-user）
#           dry 只解析并打印将执行的动作，不接触设备（首次接入一台车机时先干跑一遍）
#
# 退出码: 0 成功 | 1 部署失败 | 2 参数错或环境缺失 | 3 树布局问题
#         4 images 分支但集合不是本次的 | 5 产物解析失败 | 7 系统分区写不进或产物不能这样部署
#         8 部署动作完成但没有拿到字节证据（需要人工确认）
#
# 已在真机验证的事实（rk3576m_single_fudai_a6_cockpit，Android 14，userdebug，2026-12-17）：
#   · adb root 与 adb remount 可用；remount 报 /system /vendor /odm /system_dlkm 为 RW，/product 未列出但写入同样成功
#   · push 到 /system/lib64、/product、/vendor/lib64 及嵌套目录（priv-app/App/App.apk 的形状）均成功，设备侧 sha256 与本地一致
#   · push 后的 SELinux 标签自动正确（/system/lib64 → system_lib_file，priv-app → system_file）
#   · push 到符号链接路径会把链接替换成普通文件（不写进链接目标）—— 见下面系统侧分支的拒绝检查
#   · 重启后 overlay 写入仍然可见且字节一致（/mnt/scratch 是持久 f2fs 分区，开机时重新挂上）；但重启后 overlay 是 ro，再写要重做 root+remount
#   · 该车机有两个用户（0 司机 / 10 Driver，当前用户是 10）：不带 --user 的 adb install 会装到 user 0，正在用的 user 10 看不到它
#     → 所以 data/ 产物一律带 --user <当前用户>
#   · 已安装 APK 的摘要证据成立：pm list packages -f --user <u> 给出的路径可 sha256 比对
# 已在该车机端到端跑通：dry 解析、data/ 的 install（含 --user 落点与摘要证据）、系统侧 push（含 remount 与 restorecon）、
#   符号链接拒绝（拒绝后 libc.so 未被触碰）、字节证据比对、重启后 overlay 写入仍可见
# 尚待验证：整机 img 的 flash 路径（fastboot/RKDevTool）
set -u

prefix="${1:?usage: deploy-device.sh <prefix> <tree> <out> [tokens...]}"
tree="${2:?}"; out="${3:?}"; shift 3
serial=usb; product=""; want=modules; mods=(); dry=0; user_token=""; target_user=""
for t in "$@"; do
  case "$t" in
    serial=*)  serial="${t#serial=}";;
    product=*) product="${t#product=}";;
    user=*)    user_token="${t#user=}";;
    images)    want=images;;
    dry)       dry=1;;
    *)         mods+=("$t");;
  esac
done

mkdir -p "$out"
report="$out/deploy-report.txt"; : > "$report"
log() { printf '%s\n' "$*"; printf '%s\n' "$*" >> "$report"; }

command -v python3 >/dev/null 2>&1 || { log "FATAL: 构建机上没有 python3"; exit 2; }
if [ "$dry" -eq 0 ]; then
  command -v adb >/dev/null 2>&1 || { log "FATAL: 构建机上没有 adb"; exit 2; }
fi

# ---- product 目录：局部编译的源。恰好一个才自动，否则点名（不猜）
if [ -n "$product" ]; then
  prod="$tree/out/target/product/$product/"
else
  mapfile -t prods < <(ls -d "$tree"/out/target/product/*/ 2>/dev/null || true)
  if [ "${#prods[@]}" -ne 1 ]; then
    log "FATAL: expected exactly one product dir, found ${#prods[@]}: ${prods[*]:-none}; pass product=<name>"
    exit 3
  fi
  prod="${prods[0]}"
fi
[ -d "$prod" ] || { log "FATAL: no such product dir: $prod"; exit 3; }

# ---- rockdev 下最新的日期目录：前缀唯一 + YYMMDD-HHMM 定宽 → 字典序即时间序
newest=""; newest_key=""
for d in "$tree"/rockdev/*/; do
  b="${d%/}"; b="${b##*/}"
  [ "${b%%_*}" = "$prefix" ] || continue
  st="${b##*_}"
  case "$st" in [0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9]) ;; *) continue;; esac
  k="${st/-/}"
  if [ -z "$newest_key" ] || [ "$k" \> "$newest_key" ]; then newest_key="$k"; newest="${d%/}"; fi
done
[ -n "$newest" ] || {
  log "FATAL: no ${prefix}_YYMMDD-HHMM dir under $tree/rockdev; found: $(ls "$tree/rockdev" 2>/dev/null | tr '\n' ' ')"
  exit 3; }

# ---- 整编/局部：rockdev 是 out 的拷贝，拷贝不能比源旧
whole=1; stale=""; n_img=0
for i in "$prod"*.img; do
  [ -f "$i" ] || continue
  n_img=$((n_img+1)); n="${i##*/}"
  if [ ! -f "$newest/$n" ]; then whole=0; stale="$stale $n(missing)"; continue; fi
  [ "$i" -nt "$newest/$n" ] && { whole=0; stale="$stale $n(out-newer)"; }
done
[ "$n_img" -gt 0 ] || whole=0

# ---- 解析产物
staged=(); matched=""
if [ "$want" = images ]; then
  if [ "$whole" -ne 1 ]; then
    log "FATAL: rockdev 最新目录不是本次编译的镜像集合（局部编译或未拷回）:$stale"
    log "       整机镜像上车只能走 flash（fastboot/RKDevTool）；本 recipe 只做集合核对"
    exit 4
  fi
  mapfile -t staged < <(ls "$newest"/*.img 2>/dev/null || true)
else
  if [ "${#mods[@]}" -eq 0 ]; then
    log "FATAL: 未点名模块，不猜。比最新集合新的 staged 产物候选（前 20）："
    find "$prod" -type f -newer "$newest" -not -name '*.img' 2>/dev/null | head -20 | while IFS= read -r c; do log "   $c"; done
    exit 5
  fi
  info="$prod/module-info.json"
  if [ -f "$info" ]; then
    for m in "${mods[@]}"; do
      mapfile -t hit < <(python3 - "$info" "$prod" "$m" <<'PY'
import json, os, re, sys
info = json.load(open(sys.argv[1])); prod = os.path.realpath(sys.argv[2]); want = sys.argv[3]
SEP = re.compile(r'[._\-]')                 # 变体分隔符 . _ - 三种都可能，不假定
def staged(rec):
    return [p for p in (rec.get('installed') or []) if os.path.exists(p)]
hits = {k: v for k, v in info.items()
        if k == want or (k.startswith(want) and SEP.match(k[len(want):len(want)+1] or ''))}
route = 'key'
if not hits:                                # 兜底：按产物文件名反查，不依赖变体命名约定
    route = 'filename'
    for k, v in info.items():
        for p in staged(v):
            if os.path.basename(p).rsplit('.', 1)[0] == want: hits[k] = v; break
if not hits: sys.exit(1)
for k, v in hits.items():
    for p in staged(v):
        # realpath 会去掉 prod 的尾斜杠，所以要显式带分隔符比较，免得把 testsoc-extra/ 这种同前缀兄弟目录算进来
        rp = os.path.realpath(p)
        if rp == prod or rp.startswith(prod + os.sep): print(f"{route}\t{k}\t{p}")
PY
)
      if [ "${#hit[@]}" -eq 0 ]; then
        log "FATAL: module '$m' 在 $info 里没有 staged 产物（键名与产物名都匹配不到）"
        exit 5
      fi
      for h in "${hit[@]}"; do
        route="${h%%$'\t'*}"; rest="${h#*$'\t'}"; key="${rest%%$'\t'*}"; path="${rest#*$'\t'}"
        case "$matched" in *" $m($route:$key)"*) :;; *) matched="$matched $m($route:$key)";; esac
        staged+=("$path")
      done
    done
  else
    log "WARN: 无 $info（soong 未产出模块索引），按文件名在 staged 树里定位"
    for m in "${mods[@]}"; do
      mapfile -t hit < <(find "$prod" -type f \( -name "${m}" -o -name "${m}.*" -o -name "${m}_*" \) 2>/dev/null | head -20)
      [ "${#hit[@]}" -gt 0 ] || { log "FATAL: 找不到 '$m' 的 staged 产物"; exit 5; }
      matched="$matched $m(find)"; staged+=("${hit[@]}")
    done
  fi
fi
if [ "${#staged[@]}" -eq 0 ]; then log "FATAL: 没有解析出任何产物"; exit 5; fi
# 变体的多个键可能指向同一个 staged 路径（如 libfoo 与 libfoo_64 都指向 system/lib64/libfoo.so），去重后再部署
mapfile -t staged < <(printf '%s\n' "${staged[@]}" | sort -u)

# ---- 部署
log "== deploy $(date -Is) prefix=$prefix serial=$serial =="
log "   tree=$tree"
log "   product=$prod"
log "   rockdev-newest=$newest whole=$whole${stale:+ stale:$stale}"
log "   matched:$matched"

if [ "$dry" -eq 1 ]; then
  if [ "$want" = images ]; then
    log "   [dry] IMAGES $newest（只做集合一致性核对，不 push）"
  else
    for f in "${staged[@]}"; do
      rel="${f#"$prod"}"
      case "$rel" in
        root/*) log "   [dry] REJECT  $rel（ramdisk，adb 部署不了）";;
        data/*) log "   [dry] INSTALL /$rel（adb install -r -d）";;
        *)      log "   [dry] PUSH    /$rel";;
      esac
    done
  fi
  log "== dry run：只解析，未接触设备 =="
  exit 0
fi

if [ "$want" = images ]; then
  log "   images=$n_img 集合一致性核对完成；上车走 flash 流程（adb 推不上 img）"
  exit 0
fi

adb_args=()
if [ "$serial" != usb ]; then adb connect "$serial" >/dev/null 2>&1 || true; adb_args=(-s "$serial"); fi
log "$(adb "${adb_args[@]}" devices 2>&1)"
adb "${adb_args[@]}" wait-for-device >/dev/null 2>&1 || true   # 挂住时由声明的 timeoutMs 收口

aapt2="$tree/out/host/linux-x86/bin/aapt2"
[ -x "$aapt2" ] || aapt2="$(command -v aapt2 || command -v aapt || true)"
fail=0; blocked=0; prepared=0; weak=0

# 系统侧只准备一次：root + remount（每次产物都调一遍既慢，也会反复重启 adbd）
prepare_system_write() {
  [ "$prepared" -eq 1 ] && return 0
  adb "${adb_args[@]}" root >/dev/null 2>&1 || log "   note: adb root 未成功（可能 user build）"
  adb "${adb_args[@]}" wait-for-device >/dev/null 2>&1 || true
  log "   $(adb "${adb_args[@]}" remount 2>&1 | head -4)"
  prepared=1
}

# data/ 产物的 install 目标用户：命令行 user=<id> 优先，否则读当前正在使用的用户。
# 真机实测这台车机当前用户是 10 而不是 0，不带 --user 的 install 会装到没人看的那个用户上。
resolve_install_user() {
  [ -n "$target_user" ] && return 0
  if [ -n "$user_token" ]; then target_user="$user_token"; return 0; fi
  target_user="$(adb "${adb_args[@]}" shell am get-current-user 2>/dev/null | tr -d '\r' | tr -dc '0-9' | head -c 4)"
  if [ -z "$target_user" ]; then
    target_user=0; log "   WARN: 读不到当前用户，install 按 user 0（可能不是正在使用的用户），可用 user=<id> 指定"
  fi
}

# 字节证据：优先 sha256（本机与设备都有，真机实测两侧一致），退化 md5，再退化字节数并在报告里标明是弱校验
verify_bytes() {
  local lf="$1" dev="$2" algo="" l="" r=""
  for algo in sha256sum md5sum; do
    command -v "$algo" >/dev/null 2>&1 || continue
    l="$("$algo" "$lf" | cut -d' ' -f1)"
    r="$(adb "${adb_args[@]}" shell "$algo '$dev'" 2>/dev/null | tr -d '\r' | awk '{print $1}')"
    [ -n "$r" ] || continue
    log "    $algo local=$l device=$r"
    if [ "$l" = "$r" ]; then return 0; fi
    log "!!! 摘要不一致：$dev 上的字节不是这次编的"; return 1
  done
  l="$(wc -c < "$lf" | tr -d ' ')"
  r="$(adb "${adb_args[@]}" shell "wc -c < '$dev'" 2>/dev/null | tr -d '\r' | awk '{print $1}')"
  log "    bytes local=$l device=${r:-<unavailable>}（弱校验：两侧算不了摘要）"
  if [ -n "$r" ] && [ "$l" = "$r" ]; then return 0; fi
  log "!!! 字节数不一致或设备无法回答：$dev"; return 1
}

for f in "${staged[@]}"; do
  rel="${f#"$prod"}"                       # staged 路径去掉前缀 = 设备路径
  case "$rel" in
    root/*)                                # ramdisk 内容，不对应设备上的 /root
      log "!!! $rel 属于 ramdisk（root/），adb 部署不了它；需要 flash 或 boot 镜像"; blocked=1; continue;;
    data/*)                                # 普通应用：install 到正在被使用的用户
      resolve_install_user
      log "--- install $rel → user=$target_user"
      before_list="$(adb "${adb_args[@]}" shell "pm list packages -f --user $target_user" 2>/dev/null | tr -d '\r')"
      out_i="$(adb "${adb_args[@]}" install -r -d --user "$target_user" "$f" 2>&1)"; rc=$?
      log "$out_i"
      if [ "$rc" -ne 0 ] || ! printf '%s' "$out_i" | grep -q 'Success'; then
        log "!!! install 未报告 Success (rc=$rc)"; fail=1; continue
      fi
      pkg=""
      if [ -x "$aapt2" ]; then
        pkg="$("$aapt2" dump badging "$f" | sed -n "s/^package: name='\([^']*\)'.*/\1/p" | head -1)"
      fi
      after_list="$(adb "${adb_args[@]}" shell "pm list packages -f --user $target_user" 2>/dev/null | tr -d '\r')"
      if [ -n "$pkg" ]; then
        rp="$(printf '%s\n' "$after_list" | awk -F'=' -v p="$pkg" '$NF == p' | sed -n 's/^package:\(.*\)=[^=]*$/\1/p' | head -1)"
      else
        # 无 aapt2：用装前/装后清单的差集拿包名与路径；重装会换 /data/app 下的随机目录，所以差集照样拿得到
        added="$(printf '%s\n' "$after_list" | grep -vxF -f <(printf '%s\n' "$before_list"))"
        pkg="$(printf '%s\n' "$added" | awk -F'=' 'NF {print $NF}' | head -1)"
        rp="$(printf '%s\n' "$added" | sed -n 's/^package:\(.*\)=[^=]*$/\1/p' | head -1)"
      fi
      log "    pkg=${pkg:-?} installed=${rp:-?}"
      if [ -n "$rp" ]; then
        verify_bytes "$f" "$rp" || fail=1
      else
        log "!!! 定位不到设备上那一份：本次 install 只有 Success，没有字节证据"; weak=1
      fi
      ;;
    *)                                     # 系统侧：push 到同路径
      dev="/$rel"
      # 实测（rk3576 Android 14）：adb push 到符号链接路径会把链接替换成普通文件，而不是写进链接目标。
      # /system/lib64 下大量 .so 是指向 /apex/com.android.* 的链接；照原样 push 会用普通文件盖住 apex 里的实现，
      # 而摘要比对还会报"一致"。这类产物属于 apex/mainline 模块，拒绝推送，改走 flash 或重建所属模块。
      link="$(adb "${adb_args[@]}" shell "ls -ld '$dev' 2>/dev/null" | tr -d '\r')"
      case "$link" in
        *" -> "*)
          log "!!! $dev 是符号链接 → ${link#* -> }"
          log "    push 只会把链接替换成普通文件，不会写进目标；改走 flash 或重建所属模块"
          blocked=1; continue;;
      esac
      prepare_system_write
      log "--- push $rel -> $dev"
      out_p="$(adb "${adb_args[@]}" push "$f" "$dev" 2>&1)"; rc=$?
      log "$out_p"
      if [ "$rc" -ne 0 ]; then
        log "!!! push 失败：系统分区写不进或路径不对（本设备可能只能走 flash）"; blocked=1; continue
      fi
      adb "${adb_args[@]}" shell sync >/dev/null 2>&1 || true
      # 标签保险：本设备实测 push 后标签已正确（system_lib_file / system_file），其它策略可能不同，尽力 restorecon 一次
      adb "${adb_args[@]}" shell "restorecon -v '$dev'" >/dev/null 2>&1 || true
      verify_bytes "$f" "$dev" || fail=1
      ;;
  esac
done

if [ "$blocked" -eq 1 ]; then log "== BLOCKED: 见上面 !!! 行 =="; exit 7; fi
if [ "$fail" -eq 1 ];    then log "== FAILED: 见上面 !!! 行 ==";  exit 1; fi
if [ "$weak" -eq 1 ];    then log "== UNPROVEN: 部署动作完成，但没有拿到字节证据 =="; exit 8; fi
log "== done: 全部通过（字节证据一致）=="
exit 0
