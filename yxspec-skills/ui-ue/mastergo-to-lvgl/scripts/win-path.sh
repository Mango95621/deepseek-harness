#!/usr/bin/env bash
# -*- coding: utf-8 -*-
# 把路径转成「Designer(Windows 侧) 能识别的 Windows 形式」。
#
# 为什么必须转：Designer 是 Windows 应用，MCP 的 aiWorkspacePath 参数会被原样
# 送进 Windows 进程做匹配。在 WSL 里直接传 /mnt/f/xxx/.ai-workspace，
# Designer 认不出来 → 报 NOT_IN_WORKSPACE / AI_WORKSPACE_MISMATCH。
#
# 用法:
#   win-path.sh <路径> [<路径>...]    转换（默认取 $PWD）
#
# WSL  → wslpath -w 转换      /mnt/f/proj/.ai-workspace → F:\proj\.ai-workspace
# Windows 原生（git-bash/MSYS/Cygwin）→ 原样输出，本脚本等价于恒等函数
set -euo pipefail

if [ "$#" -eq 0 ]; then
  set -- "$PWD"
fi

for p in "$@"; do
  if command -v wslpath >/dev/null 2>&1 && [ -e /proc/sys/fs/binfmt_misc/WSLInterop ]; then
    # 已经是 Windows 形式（F:\... 或 \\...）就原样返回
    case "$p" in
      [A-Za-z]:[\\/]*|\\\\*) printf '%s\n' "$p" ;;
      *) wslpath -w "$p" ;;
    esac
  else
    # Windows 原生 shell：原样输出
    printf '%s\n' "$p"
  fi
done
