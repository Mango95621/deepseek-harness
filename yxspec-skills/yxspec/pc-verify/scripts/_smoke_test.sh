#!/usr/bin/env bash
# _smoke_test.sh — pc-verify 工具链完整性自检（不依赖 SIM 二进制 / 固件 / 基线）
#
# 目的：
#   - 新人 clone 后一行命令证明"工具链没坏"
#   - 跨项目迁移验收：schema + sidecar 锁机制 + 反向测试
#   - CI 接入：脚本退出码 + 末行 JSON 摘要可被 GitHub Actions / Jenkins 解析
#
# 设计原则（CLAUDE.md 强制项对齐）：
#   - 9 步全跑，任意步失败 fail-fast（set -e + 显式 step_guard）
#   - 不依赖 SIM 二进制 / 不编译 / 不启动进程 / 不抓基线
#   - 进度可见：每步打印 [i/9] step_name + OK / FAIL 标记
#   - 末行 machine-readable JSON 摘要（CI 解析友好）
#   - 篡改 sidecar 的反向用例被原子化处理：fail 后立即恢复 sidecar，**不留损坏状态**
#
# 用法：
#   bash tools/pc-verify/_smoke_test.sh
#   bash tools/pc-verify/_smoke_test.sh --no-reverse   # 跳过反向测试（CI 默认会跑反向）
#   bash tools/pc-verify/_smoke_test.sh --json-out <path>  # 把摘要写到文件
#
# 退出码：
#   0  全部用例通过（默认 9/9）
#   1  有用例失败（参见 stderr 中的 "💡 提示" 修复建议）
#   2  环境问题（python3 不在 PATH 等）
#
# 增量改动记录：
#   2026-08-21  v1.0  初版（9 步端到端自检 + sidecar 反向用例 + JSON 摘要）
#   2026-09-07  v1.1  移除 pc_req_trace 步骤（Req-Trace 子流程下线）
#   2026-09-07  v1.2  新增 pc_snapshot_run --help 步骤（V 快照产制入口），8 步 → 9 步

set -euo pipefail

# ====== 路径与常量 ======
# 本脚本已迁入 PCV_ROOT（tools/pc-verify/）自包含：SCRIPTS_DIR 即脚本所在目录，
# PROJECT_ROOT 向上两级 = yxspec 仓根（含 project/ 与 tools/）。
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SCRIPTS_DIR="$SCRIPT_DIR"
PROJECT_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
PROJECT_PARAMS="$PROJECT_ROOT/project/params.yaml"
BASELINE_DIR="$PROJECT_ROOT/project/visual/baseline"
PROJECT_MANIFEST="$BASELINE_DIR/baseline_manifest.json"
PROJECT_SIDECAR="$PROJECT_ROOT/project/visual/baseline/baseline_manifest.json.sha"
IDT_SPEC="$PROJECT_ROOT/project/visual/idt_spec_main.yaml"

# sha-lock 步自备 fixture（2026-09-07）：纯框架仓不带真实 idt_spec/baseline——
# 依赖仓内容曾在干净克隆上误报 FAIL。fixture 模式下 8/9 步全在临时目录跑。
SMOKE_TMP=""
if [ ! -f "$IDT_SPEC" ]; then
    SMOKE_TMP="$(mktemp -d)"
    mkdir -p "$SMOKE_TMP/baseline"
    printf -- '- id: "smoke.fixture"
  scene: fixture
  theme: default
  state: on
  widget: {path: "fixture", bbox: [0, 0, 1, 1]}
  expect: {mode: "on"}
'         > "$SMOKE_TMP/idt_spec_main.yaml"
    IDT_SPEC="$SMOKE_TMP/idt_spec_main.yaml"
    BASELINE_DIR="$SMOKE_TMP/baseline"
    PROJECT_MANIFEST="$BASELINE_DIR/baseline_manifest.json"
    PROJECT_SIDECAR="$BASELINE_DIR/baseline_manifest.json.sha"
    # refresh 模式要求 manifest 已存在（refresh=重算 sha 非创建）——预置最小合法 manifest
    printf '{"bundle": "smoke-fixture", "files": []}' > "$PROJECT_MANIFEST"
    echo "[smoke_test] ℹ 仓内无 project/visual/idt_spec_main.yaml → 8/9 步用临时 fixture"
fi

PYTHON="${PYTHON:-python3}"
NO_REVERSE=0
JSON_OUT=""

while [ $# -gt 0 ]; do
    case "$1" in
        --no-reverse) NO_REVERSE=1; shift ;;
        --json-out)   JSON_OUT="$2"; shift 2 ;;
        -h|--help)
            head -30 "$0" | tail -28
            exit 0
            ;;
        *) echo "[smoke_test] ✗ 未知参数: $1" >&2; exit 2 ;;
    esac
done

# ====== 通用工具 ======
log_step()  { printf "[%d/%d] %-44s " "$1" "$TOTAL_STEPS" "$2"; }
log_ok()    { printf "OK\n"; }
log_fail()  { printf "FAIL\n"; }

# step_guard <step_no> <step_name> <expect_rc> <cmd...>
# 期望 rc 命中即 OK；不命中即 FAIL + 给出错误诊断
step_guard() {
    local step_no="$1" step_name="$2" expect_rc="$3"; shift 3
    local actual_rc=0
    log_step "$step_no" "$step_name"
    # 用 subshell 捕获 rc，避免 set -e 直接退出
    set +e
    "$@" >/tmp/_smoke_stdout 2>/tmp/_smoke_stderr
    actual_rc=$?
    set -e
    if [ "$actual_rc" -eq "$expect_rc" ]; then
        log_ok
        RESULTS_OK+=("$step_no:$step_name")
        return 0
    else
        log_fail
        RESULTS_FAIL+=("$step_no:$step_name (期望 rc=$expect_rc, 实 rc=$actual_rc)")
        printf "  stderr 末尾: %s\n" "$(tail -3 /tmp/_smoke_stderr 2>/dev/null | head -3)" >&2
        case "$step_name" in
            *pc_log_search*)            printf "  💡 提示：pc_log_search.py 是否被改坏？检查 --log-file/--keywords-file 参数\n" >&2 ;;
            *pc_build_check*)          printf "  💡 提示：pc_build_check.py 是否被改坏？检查 --platform/--project-root 参数\n" >&2 ;;
            *pc_run*)                  printf "  💡 提示：pc_run.py 是否被改坏？检查 daemon/monitor/stop 三模\n" >&2 ;;
            *pc_smoke_run*)            printf "  💡 提示：pc_smoke_run.py 是否被改坏？检查 --mode {smoke,assert}\n" >&2 ;;
            *pc_visual_check*)         printf "  💡 提示：pc_visual_check.py 是否被改坏？检查 --baseline-manifest/--expected-sha/--refresh-manifest-sha\n" >&2 ;;
            *params_schema*)           printf "  💡 提示：project/params.yaml 是否合规？跑 tools/pc-verify/check_params_compat.py 看详细错误\n" >&2 ;;
            *sha_lock_refresh*)        printf "  💡 提示：baseline_manifest.json / .sha sidecar 文件是否被外部修改？跑 --refresh-manifest-sha 修复\n" >&2 ;;
            *reverse_lock*)            printf "  💡 提示：lock 机制可能失效——篡改 sidecar 居然没 FAIL，请立刻检查 _verify_manifest_sha 实现\n" >&2 ;;
        esac
        return 1
    fi
}

TOTAL_STEPS=9
RESULTS_OK=()
RESULTS_FAIL=()

# ====== 预检 ======
if ! command -v "$PYTHON" >/dev/null 2>&1; then
    echo "[smoke_test] ✗ python3 不在 PATH（请安装 Python 3.8+）" >&2
    exit 2
fi

# ====== 8 步 ======
# 每步用 if 包住确保 step_guard return 1 时真触发 fail-fast
# （bash 函数 return 不被 set -e 自动拦截——已知 bash 行为）

# 1. pc_log_search.py --help（rc=0）
step_guard 1 "pc_log_search.py --help (G1 接口)" 0 \
    "$PYTHON" "$SCRIPTS_DIR/pc_log_search.py" --help || FAIL_FAST=1

# 2. pc_build_check.py --help（rc=0）
step_guard 2 "pc_build_check.py --help (G0 接口)" 0 \
    "$PYTHON" "$SCRIPTS_DIR/pc_build_check.py" --help || FAIL_FAST=1

# 3. pc_run.py --help（rc=0）
step_guard 3 "pc_run.py --help (run 接口)" 0 \
    "$PYTHON" "$SCRIPTS_DIR/pc_run.py" --help || FAIL_FAST=1

# 4. pc_smoke_run.py --help（rc=0）
step_guard 4 "pc_smoke_run.py --help (G2/G3 接口)" 0 \
    "$PYTHON" "$SCRIPTS_DIR/pc_smoke_run.py" --help || FAIL_FAST=1

# 5. pc_visual_check.py --help（rc=0）
step_guard 5 "pc_visual_check.py --help (V 接口 + sha-lock 参数)" 0 \
    "$PYTHON" "$SCRIPTS_DIR/pc_visual_check.py" --help || FAIL_FAST=1

# 6. pc_snapshot_run.py --help（rc=0）
step_guard 6 "pc_snapshot_run.py --help (V 快照产制入口)" 0 \
    "$PYTHON" "$SCRIPTS_DIR/pc_snapshot_run.py" --help || FAIL_FAST=1

# 7. check_params_compat.py（rc=0）
step_guard 7 "check_params_compat.py (params_schema 合法)" 0 \
    "$PYTHON" "$SCRIPTS_DIR/check_params_compat.py" || FAIL_FAST=1

# 7. pc_visual_check.py --refresh-manifest-sha（rc=0）
#    校验 sha 自洽：refresh 后的 manifest sha == .sha sidecar 内容
if [ "${FAIL_FAST:-0}" -eq 0 ]; then
    step_guard 8 "sha_lock_refresh (sidecar 自洽)" 0 \
        "$PYTHON" "$SCRIPTS_DIR/pc_visual_check.py" \
            --spec "$IDT_SPEC" \
            --baseline-dir "$BASELINE_DIR" \
            --baseline-manifest "$PROJECT_MANIFEST" \
            --refresh-manifest-sha || FAIL_FAST=1
fi

# 自洽硬校验：sidecar 内容必须 == 此刻 manifest 文件的 sha256
if [ "${FAIL_FAST:-0}" -eq 0 ]; then
    # Windows cp936 + 含中文路径：$() 内嵌 heredoc 不可靠，改用临时脚本
    SIDE_CAR_SHA="$(awk '{print $1}' "$PROJECT_SIDECAR" 2>/dev/null || echo "")"
    TMP_HASH="$SCRIPT_DIR/_tmp_hash.py"
    cat > "$TMP_HASH" <<PYEOF
import hashlib, sys
print(hashlib.sha256(open(sys.argv[1],'rb').read()).hexdigest())
PYEOF
    MANIFEST_SHA="$("$PYTHON" "$TMP_HASH" "$PROJECT_MANIFEST")"
    rm -f "$TMP_HASH"
    if [ "$SIDE_CAR_SHA" != "$MANIFEST_SHA" ]; then
        printf "[8/9] %-44s FAIL (sidecar 自洽破缺：sidecar=%s, manifest=%s)\n" "sha 自洽硬校验" "$SIDE_CAR_SHA" "$MANIFEST_SHA"
        RESULTS_FAIL+=("8:sha_consistency (sidecar 不等于 manifest sha)")
        printf "  💡 提示：sidecar 与 manifest sha 不一致，可能是外部工具改动 manifest。重新跑 --refresh-manifest-sha\n" >&2
        FAIL_FAST=1
    else
        printf "[8/9] %-44s OK (sha=%s)\n" "sha 自洽硬校验" "${MANIFEST_SHA:0:16}…"
    fi
fi

# 8. 反向测试：篡改 sidecar → visual_check 应 rc=1
#    反向用例原子化处理：篡改 → 跑 → 恢复 sidecar（保证不留损坏状态）
if [ "${FAIL_FAST:-0}" -eq 0 ] && [ "$NO_REVERSE" -eq 0 ]; then
    log_step 9 "reverse_lock (篡改 sidecar 应 FAIL)"
    BACKUP_SHA="$(cat "$PROJECT_SIDECAR")"
    printf "deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n" > "$PROJECT_SIDECAR"

    # 临时 out 文件放在 SCRIPT_DIR（同脚本目录）避免 cp936 中文路径
    TMP_REV_OUT="$SCRIPT_DIR/_tmp_reverse_out.json"

    set +e
    "$PYTHON" "$SCRIPTS_DIR/pc_visual_check.py" \
        --spec "$IDT_SPEC" \
        --baseline-dir "$BASELINE_DIR" \
        --baseline-manifest "$PROJECT_MANIFEST" \
        --out "$TMP_REV_OUT" >/dev/null 2>"$SCRIPT_DIR/_tmp_reverse_stderr"
    REVERSE_RC=$?
    set -e

    # 立即恢复 sidecar（不论后续结果如何——原子性）
    printf "%s" "$BACKUP_SHA" > "$PROJECT_SIDECAR"
    rm -f "$TMP_REV_OUT" "$SCRIPT_DIR/_tmp_reverse_stderr"

    if [ "$REVERSE_RC" -eq 1 ]; then
        log_ok
        RESULTS_OK+=("9:reverse_lock")
    else
        log_fail
        RESULTS_FAIL+=("9:reverse_lock (期望 rc=1, 实 rc=$REVERSE_RC)—— lock 机制可能失效！")
        printf "  💡 提示：lock 机制失效——篡改 sidecar 后未触发 FAIL，请立刻检查 _verify_manifest_sha 实现\n" >&2
    fi
elif [ "$NO_REVERSE" -ne 0 ]; then
    printf "[9/9] %-44s SKIP (--no-reverse)\n" "reverse_lock"
fi

# ====== 汇总 ======
TOTAL=$((${#RESULTS_OK[@]} + ${#RESULTS_FAIL[@]}))
PASS_COUNT=${#RESULTS_OK[@]}
FAIL_COUNT=${#RESULTS_FAIL[@]}
# FAIL_FAST=1 时 MANIFEST_SHA 未定义，给个空兜底
SIDE_CAR_DISPLAY="${MANIFEST_SHA:-${SIDE_CAR_SHA:-未读取}}"

echo ""
echo "===== 工具链自检汇总 ====="
echo "总用例: $TOTAL  |  通过: $PASS_COUNT  |  失败: $FAIL_COUNT"
echo "sidecar sha: ${SIDE_CAR_DISPLAY:0:16}…"

if [ "$FAIL_COUNT" -gt 0 ]; then
    echo ""
    echo "失败用例："
    for f in "${RESULTS_FAIL[@]}"; do
        echo "  ✗ $f"
    done
    echo ""
    echo "✗ 工具链验收未通过"
    SUMMARY_JSON="{\"result\":\"failed\",\"passed\":$PASS_COUNT,\"failed\":$FAIL_COUNT,\"total\":$TOTAL,\"sidecar_sha\":\"${MANIFEST_SHA:-${SIDE_CAR_SHA:-none}}\",\"timestamp\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo unknown)\"}"
    if [ -n "$JSON_OUT" ]; then echo "$SUMMARY_JSON" > "$JSON_OUT"; fi
    echo "$SUMMARY_JSON"
    # 显式 unset 避免 set -u 在 exit 后报错
    unset MANIFEST_SHA SIDE_CAR_SHA TMP_HASH TMP_REV_OUT FAIL_FAST
    exit 1
fi

echo ""
echo "✓ 工具链验收通过（$PASS_COUNT/$TOTAL 用例全绿）"
SUMMARY_JSON="{\"result\":\"passed\",\"passed\":$PASS_COUNT,\"failed\":0,\"total\":$TOTAL,\"sidecar_sha\":\"$MANIFEST_SHA\",\"timestamp\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo unknown)\"}"
if [ -n "$JSON_OUT" ]; then echo "$SUMMARY_JSON" > "$JSON_OUT"; fi
echo "$SUMMARY_JSON"
exit 0
