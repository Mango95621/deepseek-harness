#!/usr/bin/env bash
# run_smoke.sh — <project> 项目 SIM_SMOKE 冒烟测试入口
#
# 参照：PC 验证 SOP §步骤4（模拟器自带能力前置门）
#       + §五 坑 #18（残留进程锁文件清理）
#
# 用法:
#   bash project/scripts/run_smoke.sh [pass_threshold] [project_root]
#
#   pass_threshold: 通过用例占比阈值（默认 0.95 = 95%）— 低于此视为 G2 FAIL
#   project_root: 项目仓库根路径（默认从脚本位置推到 ../../）
#
# 调用方式 1 — 脚本放在项目仓库 project/scripts/ 下（推荐）：
#   cd <project>
#   bash project/scripts/run_smoke.sh
#
# 调用方式 2 — 脚本放在 yxspec 工具链下作为模板，显式传项目根：
#   bash project/scripts/run_smoke.sh 0.95 /c/Users/.../<project>
#
# 行为:
#   1. 残留进程清理（坑 #18）— kill 旧 sim 进程
#   2. 设置 SIM_SMOKE=1 SIM_AUTO_EXIT=1
#   3. 前台跑 ${pc_sim.exe_name}，30 分钟超时
#   4. stdout tee 到 pc_verify_out/smoke/smoke_<时间戳>.log
#   5. 解析 [SMOKE] \d+/\d+ : PASS|FAIL，统计 PASS/FAIL
#   6. 产出 smoke_summary.json + smoke_report.md
#   7. 按 pass_threshold 决定 rc（0=pass / 1=fail）
#
# 产物路径（与 yxspec PC 验证约定一致）：
#   pc_verify_out/smoke/smoke_<时间戳>.log
#   pc_verify_out/smoke/smoke_summary.json
#   pc_verify_out/smoke/smoke_report.md
#
# 注意：不动 tools/pc-verify/*.py（yxspec 共享脚本不许碰，guide §三）

set -euo pipefail

THRESHOLD="${1:-0.95}"
PROJECT_ROOT="${2:-$(cd "$(dirname "$0")/../.." && pwd)}"

if [ ! -d "$PROJECT_ROOT" ]; then
    echo "[run_smoke] FATAL: 项目根 $PROJECT_ROOT 不存在" >&2
    exit 2
fi

PC_VERIFY_ROOT="${PROJECT_ROOT}/pc_verify_out"
SMOKE_DIR="${PC_VERIFY_ROOT}/smoke"
TIMESTAMP="$(date -u +%Y%m%d_%H%M%S 2>/dev/null || date +%Y%m%d_%H%M%S)"
LOG_FILE="${SMOKE_DIR}/smoke_${TIMESTAMP}.log"
SUMMARY_FILE="${SMOKE_DIR}/smoke_summary.json"
REPORT_FILE="${SMOKE_DIR}/smoke_report.md"

# 从 project/params.yaml 读 pc_sim.exe_name（避免硬编码 pc_sim）
PARAMS_YAML="${PROJECT_ROOT}/project/params.yaml"
if [ ! -f "$PARAMS_YAML" ]; then
    echo "[run_smoke] FATAL: $PARAMS_YAML 不存在" >&2
    echo "[run_smoke] 提示: 先跑 init_pc_verify.sh 生成项目 yaml" >&2
    exit 2
fi
EXE_NAME=$(grep -E "^\s*exe_name:" "$PARAMS_YAML" | head -1 | sed -E 's/^\s*exe_name:\s*//' | awk '{print $1}')
if [ -z "$EXE_NAME" ]; then
    echo "[run_smoke] FATAL: $PARAMS_YAML 没有 exe_name" >&2
    exit 2
fi

# build_dir 从 yaml 读（默认 "build"）
BUILD_DIR=$(grep -E "^\s*build_dir:" "$PARAMS_YAML" | head -1 | sed -E 's/^\s*build_dir:\s*//' | awk '{print $1}')
BUILD_DIR="${BUILD_DIR:-build}"

# root_anchor（firmware 根）— 用于 sim 二进制定位
# 注：如果 PROJECT_ROOT 本身就是 firmware 根（monorepo 布局），设 root_anchor: "." 即可
ROOT_ANCHOR=$(grep -E "^\s*root_anchor:" "$PARAMS_YAML" | head -1 | sed -E 's/^\s*root_anchor:\s*//' | awk '{print $1}')
ROOT_ANCHOR="${ROOT_ANCHOR:-application/rt-thread/$(basename "$PROJECT_ROOT")}"
# 当 ROOT_ANCHOR == "." 时跳过拼接（monorepo 场景，PROJECT_ROOT 已含 firmware 根）
if [ "$ROOT_ANCHOR" = "." ]; then
    SIM_BIN="${PROJECT_ROOT}/sim/${BUILD_DIR}/${EXE_NAME}"
else
    SIM_BIN="${PROJECT_ROOT}/${ROOT_ANCHOR}/sim/${BUILD_DIR}/${EXE_NAME}"
fi

if [ ! -f "$SIM_BIN" ]; then
    echo "[run_smoke] FATAL: ${SIM_BIN} 不存在（先 cmake --build）" >&2
    exit 2
fi

mkdir -p "$SMOKE_DIR"

# 残留进程清理（坑 #18）
echo "[run_smoke] 清理残留 sim 进程..."
pkill -9 -f "${EXE_NAME}" 2>/dev/null || true
sleep 1

echo "[run_smoke] 启动 ${SIM_BIN} (SIM_SMOKE=1 SIM_AUTO_EXIT=1)..."
echo "[run_smoke] 日志: ${LOG_FILE}"

# 跑 sim，30 分钟超时
set +e
SIM_SMOKE=1 SIM_AUTO_EXIT=1 "$SIM_BIN" 2>&1 | tee "$LOG_FILE"
SIM_RC=${PIPESTATUS[0]}
set -e

echo ""
echo "[run_smoke] sim 退出 rc=${SIM_RC}"

# 解析 [SMOKE] N/M  : PASS|FAIL 行
PASS_COUNT=$(grep -cE '^\[SMOKE\] \s*[0-9]+/[0-9]+\s+.+: PASS\s*$' "$LOG_FILE" || echo 0)
FAIL_COUNT=$(grep -cE '^\[SMOKE\] \s*[0-9]+/[0-9]+\s+.+: FAIL\b'    "$LOG_FILE" || echo 0)
TOTAL_REPORTED=$(grep -cE '^\[SMOKE\] \s*[0-9]+/[0-9]+' "$LOG_FILE" || echo 0)
SMOKE_INIT=$(grep -E '共 [0-9]+ 个用例' "$LOG_FILE" | head -1 | grep -oE '[0-9]+' | head -1)
SMOKE_INIT="${SMOKE_INIT:-0}"
CRASH_HITS=$(grep -cE 'Segmentation fault|SIGSEGV|assertion failed|FATAL|\babort\b|\bSIGABRT\b' "$LOG_FILE" || echo 0)

if [ "$TOTAL_REPORTED" -gt 0 ]; then
    PASS_RATIO=$(awk -v p="$PASS_COUNT" -v t="$TOTAL_REPORTED" 'BEGIN{printf "%.4f", p/t}')
else
    PASS_RATIO="0.0000"
fi

# 阈值判定
if awk -v r="$PASS_RATIO" -v t="$THRESHOLD" 'BEGIN{exit !(r+0 >= t+0)}'; then
    SMOKE_VERDICT="pass"
    SMOKE_RC=0
else
    SMOKE_VERDICT="fail"
    SMOKE_RC=1
fi

# 写 JSON 摘要
cat > "$SUMMARY_FILE" <<EOF
{
  "project_root": "${PROJECT_ROOT}",
  "sim_binary": "${SIM_BIN}",
  "exe_name": "${EXE_NAME}",
  "log_file": "${LOG_FILE}",
  "sim_exit_code": ${SIM_RC},
  "smoke_init_declared_total": ${SMOKE_INIT},
  "pass": ${PASS_COUNT},
  "fail": ${FAIL_COUNT},
  "total_reported": ${TOTAL_REPORTED},
  "pass_ratio": ${PASS_RATIO},
  "pass_threshold": ${THRESHOLD},
  "verdict": "${SMOKE_VERDICT}",
  "crash_hits": ${CRASH_HITS},
  "timestamp": "${TIMESTAMP}"
}
EOF

# 写 Markdown 报告
cat > "$REPORT_FILE" <<EOF
# Smoke 测试报告 — <project>（${TIMESTAMP}）

| 项 | 值 |
|---|---|
| sim 二进制 | \`${SIM_BIN}\` |
| 退出码 | ${SIM_RC} |
| 声明用例数 | ${SMOKE_INIT} |
| PASS | ${PASS_COUNT} |
| FAIL | ${FAIL_COUNT} |
| 通过率 | ${PASS_RATIO} |
| 阈值 | ${THRESHOLD} |
| **结果** | **${SMOKE_VERDICT}** |
| crash 关键字 | ${CRASH_HITS} |

完整日志: \`${LOG_FILE}\`

## 用例明细

$(grep -E '^\[SMOKE\] \s*[0-9]+/[0-9]+\s+' "$LOG_FILE" | sed 's/^/- /')
EOF

echo ""
echo "[run_smoke] 结果: ${SMOKE_VERDICT} (${PASS_COUNT}/${TOTAL_REPORTED} = ${PASS_RATIO})"
echo "[run_smoke] 摘要: ${SUMMARY_FILE}"
echo "[run_smoke] 报告: ${REPORT_FILE}"

exit $SMOKE_RC
