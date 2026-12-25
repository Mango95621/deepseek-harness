#!/usr/bin/env bash
# ui_pos_loop.sh — UI 位置自动调优闭环编排器（ui-autotune 引擎 第5步）
#
# 流水线（每迭代）：渲染截图 → 检测 → 偏差 → (可选修复) → 重编译重渲染 → 收敛
#   [--fix --apply] 走门控自动修复：改坐标 → autotune_build 重编译 → 重渲染重检测
#   收敛判定：SHIFTED 数 == 0（容差内）或迭代数耗尽
#
# 用法：
#   ui_pos_loop.sh <screen> --spec spec.json
#   ui_pos_loop.sh <screen> --spec spec.json --fix --apply --iters 3 --tol 8
#   ui_pos_loop.sh <screen> --spec spec.json --detect lvgl       # 用 LVGL dump 校准
#
# 选项：
#   --detect pixel|lvgl   检测通道（默认 pixel；lvgl 需适配器 autotune_dump）
#   --fix                 修复阶段开启（否则只出偏差报告）
#   --apply               门控：真正改码+重编译（配合 --fix）
#   --iters N             最大迭代（默认 3）
#   --tol N               判定 SHIFTED 的质心容差 px（默认 8）
#   --adapter FILE.sh     适配器（实现 autotune_snapshot/autotune_dump/autotune_build）
#   --root DIR            工程根（spec/fix-map 相对路径基准；默认 cwd）
#   --report FILE         终报告输出（默认 <root>/ui-autotune-report.md）
#
# 适配器契约（新工程接入点，见本目录 README.md）：
#   autotune_snapshot <screen> <out.ppm>   → 渲染目标屏并截图，成功返 0
#   autotune_dump     <screen> <out.log>   → 渲染目标屏并输出 [DUMP] 日志，成功返 0
#   autotune_build                          → 修复后重编译，成功返 0
set -u

ENGINE="$(cd "$(dirname "$0")" && pwd)"
SCREEN=""
SPEC=""
DETECT=auto
FIX=0
APPLY=0
ITERS=3
TOL=8
ADAPTER=""
ROOT="$(pwd)"
REPORT=""

while [ $# -gt 0 ]; do
    case "$1" in
        --spec)    SPEC="$2"; shift 2 ;;
        --detect)  DETECT="$2"; shift 2 ;;
        --fix)     FIX=1; shift ;;
        --apply)   APPLY=1; shift ;;
        --iters)   ITERS="$2"; shift 2 ;;
        --tol)     TOL="$2"; shift 2 ;;
        --adapter) ADAPTER="$2"; shift 2 ;;
        --root)    ROOT="$2"; shift 2 ;;
        --report)  REPORT="$2"; shift 2 ;;
        -*) echo "未知选项 $1" >&2; exit 2 ;;
        *)  SCREEN="$1"; shift ;;
    esac
done

[ -n "$SCREEN" ] || { echo "用法: ui_pos_loop.sh <screen> --spec spec.json [--fix --apply ...]" >&2; exit 2; }
[ -n "$SPEC" ] && [ -f "$SPEC" ] || { echo "spec 不存在: $SPEC" >&2; exit 2; }
REPORT="${REPORT:-$ROOT/ui-autotune-report.md}"
WORKDIR="$ROOT/sim/ui-autotune"
mkdir -p "$WORKDIR"

# 适配器加载
if [ -n "$ADAPTER" ]; then
    # shellcheck source=/dev/null
    . "$ADAPTER"
elif [ -f "$ROOT/scripts/ui_autotune_adapter.sh" ]; then
    # shellcheck source=/dev/null
    . "$ROOT/scripts/ui_autotune_adapter.sh"
fi
if ! declare -F autotune_snapshot >/dev/null 2>&1 && ! declare -F autotune_dump >/dev/null 2>&1; then
    echo "错误: 未找到适配器（--adapter 或 <root>/scripts/ui_autotune_adapter.sh，需含 autotune_snapshot/autotune_dump）" >&2
    exit 2
fi
# --detect 缺省 auto：适配器支持 autotune_dump → lvgl（权威坐标，驱动修复）；否则 pixel
if [ "$DETECT" = auto ]; then
    if declare -F autotune_dump >/dev/null 2>&1; then DETECT=lvgl; else DETECT=pixel; fi
fi
if [ "$DETECT" = lvgl ] && ! declare -F autotune_dump >/dev/null 2>&1; then
    echo "错误: --detect lvgl 需适配器实现 autotune_dump" >&2; exit 2
fi
echo "    检测通道解析: $DETECT"

# fix-map 路径（spec 内相对 root）
FIXMAP="$(python3 - "$SPEC" "$ROOT" <<'PY'
import json, os, sys
spec = json.load(open(sys.argv[1], encoding="utf-8"))
fm = spec.get("fixmap")
print(os.path.normpath(os.path.join(sys.argv[2], fm)) if fm else "")
PY
)"

die(){ echo "[ui-autotune] ERROR: $*" >&2; exit 1; }

echo "=== ui-autotune 闭环：screen=$SCREEN detect=$DETECT fix=$FIX apply=$APPLY iters=$ITERS tol=$TOL"
echo "    spec=$SPEC root=$ROOT"

iter=0
shifted=0
missing=0
FIX_APPLIED=0
declare -a ITER_LINES

while [ "$iter" -lt "$ITERS" ]; do
    iter=$((iter + 1))
    echo; echo "──── 迭代 $iter/$ITERS ────"

    # 1) 渲染 + 采集（像素截图 或 LVGL dump）
    if [ "$DETECT" = lvgl ]; then
        DUMPLOG="$WORKDIR/dump_${iter}.log"
        autotune_dump "$SCREEN" "$DUMPLOG" || die "autotune_dump 失败"
        DETJSON="$WORKDIR/detected_${iter}.json"
        python3 "$ENGINE/ui_pos_detect.py" --spec "$SPEC" --dump "$DUMPLOG" \
            --out "$DETJSON" || die "检测失败"
    else
        SHOT="$WORKDIR/shot_${iter}.ppm"
        autotune_snapshot "$SCREEN" "$SHOT" || die "autotune_snapshot 失败"
        DETJSON="$WORKDIR/detected_${iter}.json"
        python3 "$ENGINE/ui_pos_detect.py" --shot "$SHOT" --spec "$SPEC" \
            --out "$DETJSON" || die "检测失败"
    fi

    # 2) 偏差分析
    DEVJSON="$WORKDIR/deviations_${iter}.json"
    DEVID="$WORKDIR/deviations_${iter}.md"
    python3 "$ENGINE/ui_pos_diff.py" --spec "$SPEC" --detected "$DETJSON" \
        --tol "$TOL" --out "$DEVJSON" --md "$DEVID" >/dev/null || die "偏差分析失败"
    shifted="$(python3 -c "import json;d=json.load(open('$DEVJSON'));print(d['summary'].get('shifted_count',0))")"
    # 仅计非 optional 的 MISSING（optional 元素缺失不阻断收敛，如"宏已定义但未创建"）
    missing="$(python3 -c "
import json
d=json.load(open('$DEVJSON'))
print(sum(1 for v in d['deviations'] if v['verdict']=='MISSING' and not v.get('optional')))")"
    mismatch="$(python3 -c "import json;d=json.load(open('$DEVJSON'));print(d['summary'].get('mismatch_count',0))")"
    dup="$(python3 -c "import json;d=json.load(open('$DEVJSON'));print(d['summary'].get('dup_count',0))")"
    echo "    偏差: SHIFTED=$shifted MISSING=$missing MISMATCH=$mismatch DUP=$dup（详见 $DEVID）"
    ITER_LINES+=("### 迭代 $iter：SHIFTED=$shifted MISSING=$missing MISMATCH=$mismatch DUP=$dup")

    # —— 逐元素实时判定清单（供终端/看板看"每个元素检测得怎么样"）——
    # OK=绿色、SHIFTED 附 Δ(dx,dy)、MISSING/IDENTITY 附原因；按 OK→SHIFTED→MISSING 排序。
    python3 - "$DEVJSON" <<'PY'
import json, sys
d = json.load(open(sys.argv[1], encoding="utf-8"))
devs = d.get("deviations", [])
order = {"OK": 0, "SHIFTED": 1, "MISSING": 2, "IDENTITY_MISMATCH": 3, "IDENTITY_DUP": 4}
def pt(a):
    return "(%g,%g)" % (a["x"], a["y"]) if a else "—"
for v in sorted(devs, key=lambda x: order.get(x.get("verdict"), 9)):
    vid = v.get("verdict", "?")
    tag = ("OK", "SHIFTED", "MISSING", "ID_MISMATCH", "ID_DUP")[
        order.get(vid, 4)] if vid in order else vid
    e = pt(v.get("expected_anchor")); a = pt(v.get("actual_anchor"))
    reason = (v.get("reason") or "").strip()
    if vid == "SHIFTED":
        print("      · %-24s %-10s exp%s act%s  Δ=(%+g,%+g)" %
              (v.get("id"), tag, e, a, v.get("dx", 0), v.get("dy", 0)))
    elif vid == "OK":
        print("      · %-24s %-10s %s" % (v.get("id"), tag, a))
    else:
        print("      · %-24s %-10s %s%s" %
              (v.get("id"), tag, a if v.get("found") else e,
               ("  " + reason[:80]) if reason else ""))
PY

    # 3) 收敛判定：无 SHIFTED 即停自动修复迭代。MISMATCH/DUP（身份/重影）与 MISSING 不是坐标问题，
    #    fix 只修 SHIFTED；存在即停迭代，由末次偏差 + 终判 exit 1 等人工核。
    if [ "$shifted" = "0" ]; then
        if [ "$mismatch" = "0" ] && [ "$dup" = "0" ] && [ "$missing" = "0" ]; then
            echo "    ✓ 已收敛（无 SHIFTED / MISSING / 身份问题）"
        else
            echo "    → 无 SHIFTED，但 MISMATCH=$mismatch DUP=$dup MISSING=$missing（非坐标问题，停迭代待人工核）"
        fi
        break
    fi
    if [ "$FIX" != 1 ]; then
        echo "    （未开 --fix，仅报告）"
        break
    fi

    # 4) 修复（dry-run 或 --apply）
    PATCH="$WORKDIR/patch_${iter}.md"
    if [ "$APPLY" = 1 ]; then
        python3 "$ENGINE/ui_pos_fix.py" --spec "$SPEC" --deviations "$DEVJSON" \
            --fixmap "$FIXMAP" --root "$ROOT" --apply --out "$PATCH" || die "修复失败"
        # 实际编辑头部含 dx=/dy=（如 "## power_val (file)  dx=+12 dy=+45"）；
        # "## 跳过"（fix-map 无该元素）不算编辑，否则会空转重编译直到 iters 耗尽。
        if grep -q '^## .*dx=' "$PATCH" 2>/dev/null; then
            echo "    → 已应用修复，重编译…"
            FIX_APPLIED=1
            autotune_build || die "autotune_build 失败"
        else
            echo "    → 无实际修复编辑（可能 fix-map 缺失），停迭代"
            break
        fi
    else
        python3 "$ENGINE/ui_pos_fix.py" --spec "$SPEC" --deviations "$DEVJSON" \
            --fixmap "$FIXMAP" --root "$ROOT" --out "$PATCH" || die "修复分析失败"
        echo "    → 补丁已出（dry-run，未改码）：$PATCH"
        break
    fi
done

# ★终编译：修复循环内可能改过源码（修复编辑），循环结束后补一次编译，
#  保证 build_linux == 最终源码（新固件）；门禁后续步骤/冒烟用到的固件是最新编译的。
if [ "${FIX_APPLIED:-0}" = 1 ]; then
    echo; echo "→ 修复循环结束，终编译新固件…"
    autotune_build || die "autotune_build 失败"
fi

# 终报告
echo; echo "=== 汇总 ==="
{
    echo "# ui-autotune 报告 — screen=$SCREEN"
    echo
    echo "- 时间: $(python3 -c "from datetime import datetime; print(datetime.now().strftime('%Y-%m-%d %H:%M:%S'))")"
    echo "- 检测通道: $DETECT；容差: ±${TOL}px；迭代: $iter/$ITERS"
    echo "- 模式: fix=$FIX apply=$APPLY"
    echo
    for l in "${ITER_LINES[@]}"; do echo "$l"; done
    echo
    echo "## 末次偏差"
    if [ -f "$DEVID" ]; then cat "$DEVID"; fi
    echo
    if [ "$shifted" = "0" ] && [ "$missing" = "0" ] && [ "$mismatch" = "0" ] && [ "$dup" = "0" ]; then
        echo "## 结论"
        echo "**全部元素就位且身份核证通过，UI 位置符合规格 ✓**"
    else
        echo "## 结论"
        echo "**SHIFTED=$shifted MISSING=$missing MISMATCH=$mismatch DUP=$dup — 未完全收敛**"
        echo "（补丁见 $WORKDIR/patch_*.md；MISSING 需接线，SHIFTED 可自动修；MISMATCH/DUP 为身份/资源问题，坐标修不了，需人工核）"
    fi
} > "$REPORT"
echo "报告: $REPORT"
[ "$shifted" = "0" ] && [ "$missing" = "0" ] && [ "$mismatch" = "0" ] && [ "$dup" = "0" ] && exit 0
exit 1
