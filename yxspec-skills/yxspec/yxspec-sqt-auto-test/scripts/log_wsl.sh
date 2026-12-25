#!/usr/bin/env bash
# log_wsl.sh — 从 WSL 驱动 Windows LogviewCmd.exe 抓取设备日志（C 工程 平台）
# 位置：与 cat_log.py / search_log.py 同目录（.claude/skills/设备日志采集技能/scripts/）
#
# 原理
#   设备留在 Windows 主机，LogviewCmd.exe（Windows PE32）在 Windows 上采集
#   CAT1 日志并流式写文件。WSL 经 python.exe 互操作跑【未改码】cat_log.py 管理其
#   生命周期（start/status/stop）。日志写 UNC 路径 = WSL 文件系统里的 trace.txt，
#   WSL 可直接读。USB 设备【不需要】usbipd attach。
#
# 分工（重要）
#   采集 cat_log.py   → 本脚本（python.exe Windows 互操作）
#   检索 search_log.py → 直接 python3（WSL 原生，纯文件读，不走本脚本）
#
# 用法
#   bash log_wsl.sh --start     启动后台采集（watchdog + LogviewCmd.exe，自动重连）
#   bash log_wsl.sh --status    查看状态
#   bash log_wsl.sh --stop      停止并释放日志口
#   检索：python3 search_log.py --latest --count --filter KW  （再 --search --head N）

set -euo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CAT_LOG="$SELF_DIR/cat_log.py"
if [ ! -f "$CAT_LOG" ]; then
    echo "[ERROR] cat_log.py not found next to log_wsl.sh: $CAT_LOG" >&2
    exit 1
fi

# WSL 环境守卫
if ! grep -qi microsoft /proc/version 2>/dev/null; then
    echo "[ERROR] log_wsl.sh 只能在 WSL 下运行（检测到非 WSL 环境）。" >&2
    echo "        原生 Windows 请直接：python ${CAT_LOG} --start" >&2
    exit 1
fi

# 绝对路径 → 正斜杠 UNC（绕开 interop argv 反斜杠转义）
CAT_UNC="$(wslpath -w "$SELF_DIR" | sed 's|\\|/|g')/cat_log.py"

case "${1:-}" in
    --start|--stop|--status) ;;
    ""|-h|--help)
        echo "Usage: bash log_wsl.sh {--start|--stop|--status}"
        echo "  采集经 Windows python 互操作驱动 LogviewCmd.exe（设备须接在 Windows 上）"
        echo "  检索直接用：python3 ${SELF_DIR}/search_log.py --latest --count --filter KW"
        exit 0 ;;
    *)
        echo "[ERROR] 未知参数 '$1'（仅支持 --start/--stop/--status）。检索请用 search_log.py。" >&2
        exit 1 ;;
esac

[ "${1:-}" = "--start" ] && echo "[log_wsl] driver: python.exe (Windows interop, device stays on Windows host)"
exec python.exe "$CAT_UNC" "$@"
