#!/usr/bin/env bash
# -*- coding: utf-8 -*-
# WSL → Windows 拉起 Beken LVGL UI Designer 的 MCP server（stdio 传输）。
#
# 背景（实测结论，勿随意改动）：
#   1. Designer 的 bridge 只监听 Windows 的 127.0.0.1:39001（非 0.0.0.0），
#      所以 MCP server 必须以「Windows 进程」身份运行，在 WSL 内跑 node 连不上。
#   2. WSL interop 默认【不传递环境变量】。缺了 ELECTRON_RUN_AS_NODE=1，
#      拉起来的会是完整 GUI Designer 而不是 MCP server（症状：stdout 冒出
#      [TemplateLoader] / MicroPythonGenerator 日志，随后进程退出）。
#      必须在 exec 之前于【本脚本内】设好 WSLENV，不能只依赖调用方的 env 块。
#   3. Bridge 的 HTTP 请求由这个 Windows 进程发出，127.0.0.1 在 Windows 侧解析，
#      因此无需 mirrored networking，也无需改端口。
#
# 用法：
#   wsl-launch-mcp.sh                 正常启动（stdio 直连，stdout 只跑协议）
#   wsl-launch-mcp.sh --check         体检：interop / 安装目录 / bridge 端口 / 依赖
#   wsl-launch-mcp.sh --print-config  打印可直接粘贴的 MCP 配置（Claude Code + ZCode）
#
# 注意：本脚本 stdout 是 MCP 协议通道，任何诊断信息一律走 stderr。
set -euo pipefail

BRIDGE_PORT="${LVGL_DESIGNER_BRIDGE_PORT:-39001}"
CACHE_DIR="${XDG_CACHE_HOME:-$HOME/.cache}/beken-lvgl-ui-designer"
CACHE_FILE="$CACHE_DIR/designer-home"

log() { printf '[beken-lvgl-mcp] %s\n' "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }

# Windows 形式路径 → WSL 形式（兼容用户直接填 F:\... 的情况）
to_wsl_path() {
  case "$1" in
    [A-Za-z]:[\\/]*) wslpath -u "$1" ;;
    *) printf '%s' "$1" ;;
  esac
}

# 校验一个候选目录是否为 Designer 安装目录
is_designer_home() { [ -f "$1/LVGL-UI-Designer.exe" ] && [ -f "$1/resources/mcp/lvgl-ui-designer-mcp.cjs" ]; }

# 定位 Designer 安装目录：显式变量 → 缓存 → 有限探测
resolve_designer_home() {
  if [ -n "${LVGL_DESIGNER_HOME:-}" ]; then
    local h; h="$(to_wsl_path "$LVGL_DESIGNER_HOME")"
    is_designer_home "$h" || die "LVGL_DESIGNER_HOME=$LVGL_DESIGNER_HOME 不是有效的 Designer 安装目录（缺 LVGL-UI-Designer.exe 或 resources/mcp/lvgl-ui-designer-mcp.cjs）"
    printf '%s' "$h"; return 0
  fi

  if [ -f "$CACHE_FILE" ]; then
    local h; h="$(cat "$CACHE_FILE")"
    if is_designer_home "$h"; then printf '%s' "$h"; return 0; fi
    log "缓存路径已失效，重新探测：$h"
  fi

  # 有限探测：只扫 <盘>/<一级目录>/ 与 <盘>/<一级>/<二级>/，避免全盘遍历
  local drive base sub
  for drive in f e d g c; do
    [ -d "/mnt/$drive" ] || continue
    for base in /mnt/$drive/*/; do
      is_designer_home "${base%/}" && { printf '%s' "${base%/}"; return 0; }
      for sub in "$base"*/; do
        is_designer_home "${sub%/}" && { printf '%s' "${sub%/}"; return 0; }
      done
    done 2>/dev/null
  done
  return 1
}

# 解析一次并写缓存（缓存只是加速，失效会自动重探）
persist_home() { mkdir -p "$CACHE_DIR" && printf '%s' "$1" > "$CACHE_FILE" 2>/dev/null || true; }

# 注意：不能用 `cmd | grep -q`——set -o pipefail 下 grep 命中即退出会给上游 SIGPIPE，
# 整条管道被判失败，产生「明明在跑却报未运行」的假阴性。一律先取输出再本地匹配。
check_bridge_port() {
  local out
  out="$(netstat.exe -ano 2>/dev/null || true)"
  [[ "$out" == *":${BRIDGE_PORT} "* || "$out" == *":${BRIDGE_PORT}"$'\n'* ]]
}

check_designer_proc() {
  local out
  out="$(tasklist.exe 2>/dev/null || true)"
  [[ "$out" == *"LVGL-UI-Designer.exe"* ]]
}

print_config() {
  local home="$1" exe_win cjs_win self
  exe_win="$(wslpath -w "$home/LVGL-UI-Designer.exe")"
  cjs_win="$(wslpath -w "$home/resources/mcp/lvgl-ui-designer-mcp.cjs")"
  # 必须输出绝对路径：user-scope 的 MCP 配置在任何 cwd 下都会启动，相对路径会失效
  self="$(readlink -f "$0")"
  cat <<JSON
# ── Claude Code / WSL（推荐：由本脚本接管 WSLENV，不依赖 env 块穿透）──
claude mcp add -s user beken_lvgl_ui_designer -- bash "$self"

# ── Claude Code / WSL（最小形态：直启 exe，env 块显式带 WSLENV）──
{
  "mcpServers": {
    "beken_lvgl_ui_designer": {
      "type": "stdio",
      "command": "$home/LVGL-UI-Designer.exe",
      "args": ["$cjs_win"],
      "env": {
        "WSLENV": "ELECTRON_RUN_AS_NODE:LVGL_DESIGNER_BRIDGE",
        "ELECTRON_RUN_AS_NODE": "1",
        "LVGL_DESIGNER_BRIDGE": "http://127.0.0.1:${BRIDGE_PORT}"
      }
    }
  }
}

# ── Windows 侧（ZCode / Cursor / TRAE / 原生 Claude Code，路径按本机安装目录替换）──
{
  "mcpServers": {
    "beken_lvgl_ui_designer": {
      "type": "stdio",
      "command": "$exe_win",
      "args": ["$cjs_win"],
      "env": {
        "ELECTRON_RUN_AS_NODE": "1",
        "LVGL_DESIGNER_BRIDGE": "http://127.0.0.1:${BRIDGE_PORT}"
      }
    }
  }
}
JSON
}

run_check() {
  local rc=0
  echo "── WSL 环境 ──────────────────────────────"
  if [ -e /proc/sys/fs/binfmt_misc/WSLInterop ]; then
    echo "  interop            : OK (可执行 Windows .exe)"
  else
    echo "  interop            : 缺失 —— /etc/wsl.conf 加 [interop] enabled=true 后 wsl --shutdown"; rc=1
  fi
  command -v wslpath >/dev/null && echo "  wslpath            : OK" || { echo "  wslpath            : 缺失"; rc=1; }

  echo "── Designer 安装 ─────────────────────────"
  local home
  if home="$(resolve_designer_home)"; then
    echo "  安装目录           : $home"
    echo "  exe                : $(wslpath -w "$home/LVGL-UI-Designer.exe")"
    echo "  mcp 脚本           : $(wslpath -w "$home/resources/mcp/lvgl-ui-designer-mcp.cjs")"
    persist_home "$home"
  else
    echo "  安装目录           : 未找到 —— 设 LVGL_DESIGNER_HOME 指向安装目录"; rc=1
  fi

  echo "── 运行时 ────────────────────────────────"
  if check_designer_proc; then
    echo "  Designer 进程      : 运行中"
  else
    echo "  Designer 进程      : 未运行 —— 请先启动 Designer 并打开工程"; rc=1
  fi
  if check_bridge_port; then
    echo "  bridge :${BRIDGE_PORT}      : LISTENING"
  else
    echo "  bridge :${BRIDGE_PORT}      : 未监听 —— Designer 未就绪"; rc=1
  fi

  echo "── 本 skill 依赖 ─────────────────────────"
  # Python 侧脚本（暂存 / 验收 / 对照表）在 WSL 内跑
  if command -v python3 >/dev/null; then
    echo "  python3            : $(python3 -V 2>&1)"
    python3 -c 'import PIL' 2>/dev/null \
      && echo "  Pillow             : OK ($(python3 -c 'import PIL;print(PIL.__version__)'))" \
      || { echo "  Pillow             : 缺失 —— pip3 install Pillow"; rc=1; }
  else
    echo "  python3            : 缺失"; rc=1
  fi
  local resize="$HOME/.claude/skills/beken-lvgl-ui-designer/scripts/resize-image.py"
  [ -f "$resize" ] && echo "  resize-image.py    : $resize" \
                   || { echo "  resize-image.py    : 缺失 —— 见 SKILL.md §2.3"; rc=1; }

  echo "──────────────────────────────────────────"
  [ "$rc" -eq 0 ] && echo "体检通过。" || echo "体检发现问题（见上）。"
  return "$rc"
}

# ── 参数分流 ────────────────────────────────────────────────
case "${1:-}" in
  --check)        run_check; exit $? ;;
  --print-config) home="$(resolve_designer_home)" || die "未找到 Designer 安装目录，设 LVGL_DESIGNER_HOME"
                  persist_home "$home"; print_config "$home"; exit 0 ;;
  -h|--help)      sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
esac

# ── 正常启动：stdio 交给 MCP 协议 ───────────────────────────
DESIGNER_HOME="$(resolve_designer_home)" \
  || die "未找到 Designer 安装目录。请设 LVGL_DESIGNER_HOME=/mnt/f/... 指向安装目录后重试。"
persist_home "$DESIGNER_HOME"

EXE="$DESIGNER_HOME/LVGL-UI-Designer.exe"
CJS="$DESIGNER_HOME/resources/mcp/lvgl-ui-designer-mcp.cjs"

[ -x "$EXE" ] || die "$EXE 不可执行（检查 /mnt 挂载是否为 noexec）"

# 切到 Windows 盘内的 cwd，避免 Windows 侧 cwd 落在 \\wsl.localhost\... UNC 路径
cd "$DESIGNER_HOME"

# 关键字：WSLENV 声明 + 变量本身，缺一不可（见文件头「背景」第 2 条）
export WSLENV="ELECTRON_RUN_AS_NODE:LVGL_DESIGNER_BRIDGE${WSLENV:+:$WSLENV}"
export ELECTRON_RUN_AS_NODE=1
export LVGL_DESIGNER_BRIDGE="http://127.0.0.1:${BRIDGE_PORT}"

# 可选：启动前轻量自检（默认关，避免每次握手都付 netstat 开销）
if [ "${LVGL_MCP_PREFLIGHT:-0}" = "1" ] && ! check_bridge_port; then
  log "警告：Windows 侧 ${BRIDGE_PORT} 端口未监听，Designer 可能未启动；调用工具时会返回 DESIGNER_BRIDGE_UNAVAILABLE"
fi

# 参数一律用 Windows 形式传（interop 不保证翻译 /mnt 形式的 argv）
exec "$EXE" "$(wslpath -w "$CJS")" "$@"
