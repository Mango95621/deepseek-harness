#!/usr/bin/env bash
# mqtt-check skill 运行器（完全自包含，不依赖 project/tests/auto_test）
# 对指定 IMEI 设备执行 MQTT 协议合规测试套件（TC-TSK-001/002/004/005/006/007）。
#
# 用法：
#   run_mqtt_check.sh [--imei <IMEI>] [--base-url <URL>] [--product-key <PK>]
#                     [--report <PATH>] [--json <PATH>] [-k <表达式>] [pytest 透传参数...]
#
# 默认：
#   --imei         860000000001076   （即 86*1076）
#   --base-url     http://127.0.0.1:8080
#   --product-key  C25
#   --report       <skill>/reports/mqtt-check-<IMEI>.md
#   --json         （空，不写机读 JSON；给出路径则额外 dump 字段级结果供 fix loop 消费）
#
# 依赖：系统 python3 自带 pytest（zero 三方依赖，测试路径仅用标准库 urllib）。
#       全部运行时依赖已 vendoring 在本 skill 的 lib/mqtt_check_lib/ 下。
#
# 示例：
#   run_mqtt_check.sh                                   # 默认设备全量
#   run_mqtt_check.sh --imei 868471086583873           # 指定设备
#   run_mqtt_check.sh --imei 86...1076 -k test_login_compliance   # 只跑 LOGIN
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"   # <skill>/scripts
SKILL_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"                    # <skill>

IMEI="860000000001076"
BASE_URL="http://127.0.0.1:8080"
PRODUCT_KEY="C25"
REPORT=""
JSON=""
PYTEST_EXTRA=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --imei)          IMEI="$2"; shift 2 ;;
    --base-url)      BASE_URL="$2"; shift 2 ;;
    --product-key)   PRODUCT_KEY="$2"; shift 2 ;;
    --report)        REPORT="$2"; shift 2 ;;
    --json)          JSON="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,25p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *)               PYTEST_EXTRA+=("$1"); shift ;;
  esac
done

if [[ ! -f "$SCRIPT_DIR/test_mqtt_check.py" ]]; then
  echo "[mqtt-check] 错误：找不到 $SCRIPT_DIR/test_mqtt_check.py" >&2
  exit 2
fi

# 探测带 pytest 的 python 解释器（BUG-3 修复）。
# 为什么不用裸 `python3`：MSYS2 ucrt64/bin 自带一个无 pytest 的 python3.exe，当外层
# PATH 含 ucrt64（pc-verify 编译/运行所需 gcc + libmosquitto.dll）时会抢占 `python3`，
# 致 mqtt-check 报"未安装 pytest"。改为遍历 PATH 找真正带 pytest 的解释器（如 Python311）。
# 优先级：$PC_PYTHON 显式指定 > PATH 中首个带 pytest 的 python3/python。
detect_python() {
  if [[ -n "${PC_PYTHON:-}" ]] && "${PC_PYTHON:-}" -c "import pytest" >/dev/null 2>&1; then
    echo "${PC_PYTHON:-}"; return 0
  fi
  local IFS=':' dir cand
  for dir in $PATH; do
    for cand in "$dir/python3.exe" "$dir/python3" "$dir/python.exe" "$dir/python"; do
      if [[ -x "$cand" ]] && "$cand" -c "import pytest" >/dev/null 2>&1; then
        echo "$cand"; return 0
      fi
    done
  done
  return 1
}
PYBIN="$(detect_python)" || {
  echo "[mqtt-check] 错误：PATH 中找不到带 pytest 的 python（pip install pytest，或用 PC_PYTHON 环境变量指定解释器）。" >&2
  exit 2
}

if [[ -z "$REPORT" ]]; then
  REPORT="$SKILL_DIR/reports/mqtt-check-${IMEI}.md"
fi
mkdir -p "$(dirname "$REPORT")"

# 转绝对路径：下方会 cd 到 SCRIPT_DIR，相对路径会解析错位（相对调用方 cwd）。
# 先 mkdir 保证目录存在，再用 cd/pwd 取绝对路径（win bash 无 realpath 时也可用）。
abspath() { echo "$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"; }
REPORT="$(abspath "$REPORT")"

echo "[mqtt-check] IMEI=$IMEI  base-url=$BASE_URL  product-key=$PRODUCT_KEY"
echo "[mqtt-check] report=$REPORT"
echo "[mqtt-check] skill=$SKILL_DIR"

# --json 仅在显式给出时透传（默认不写机读 JSON）
JSON_ARG=()
if [[ -n "$JSON" ]]; then
  mkdir -p "$(dirname "$JSON")"
  JSON="$(abspath "$JSON")"
  JSON_ARG=(--json="$JSON")
  echo "[mqtt-check] json=$JSON"
fi

cd "$SCRIPT_DIR"
exec "$PYBIN" -m pytest test_mqtt_check.py -v \
  --imei="$IMEI" \
  --base-url="$BASE_URL" \
  --product-key="$PRODUCT_KEY" \
  --report="$REPORT" \
  "${JSON_ARG[@]}" \
  "${PYTEST_EXTRA[@]}"
