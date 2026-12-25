
> **本步原则**：修复 worker 注入制（盲派发）：role prompt 全文随派发注入，worker 不读定义/审计文件充当 role 依据、不派 subagent、只修分配的文件与问题、自审只读自己的 diff 与语法、按状态词如实回报（self_check=passed|failed + fixed[]/skipped[]，结果文件缺失视同 failed）——自检失败不中止整体流程，卡死检测只信机械计数。派发落到工具调用粒度：同一批次一次性发出全部窗口内派发、发完统一等待，禁止逐个阻塞等待（单消息 tool_calls ≤100，溢出按批）。逐文件修复后立即提交（宿主 submodule-aware-commit；status 非 ok 记警告不中止）。轮次判定只信机械计数（tally rc）：本轮实际修复数=0 → 提前终止防空转；round < max-rounds → 回扫；达上限 → 收口并上报残留。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-static-verify --node fix-workers \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/tests/static; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：batch-spawn（修复 worker 并发派发 + 逐文件提交 + 轮次判定，通用 subagent）** —— 读 `round-N/fix-plan.json`，每文件一个 worker（role prompt 全文随派发注入，见本步原则），**同一批次一次性发出全部窗口内派发、发完统一等待，禁止逐个阻塞等待**。

> **派发契约（对任何调度实现成立）** —— role 依据唯一 = 注入的 role prompt 全文（`project/traceability/mounts/prompts/fix-worker.md`）+ 本轮数据段；worker 禁读任何定义/审计文件充当 role 依据、禁派发 subagent、自审只读自己的 diff 与语法、按状态词回报（`self_check=passed|failed` + `fixed[]`/`skipped[]`）、需越权决策或无法安全修复时记 `skipped` 或 `self_check=failed` 不猜测强修。单消息 tool_calls ≤100（见 ② 分批规则）。

**① 备料（一条 bash 完成，零派发回合）** —— 定位本轮 fix-plan 与结果目录：

```bash
STATIC_ROOT="project/tests/static"
SESSION_DIR=$(ls -d "$STATIC_ROOT"/*/ 2>/dev/null | sort | tail -1); SESSION_DIR="${SESSION_DIR%/}"
LAST_ROUND=$(ls -d "$SESSION_DIR"/round-* 2>/dev/null | sed 's/.*round-//' | sort -n | tail -1)
ROUND_DIR="$SESSION_DIR/round-$LAST_ROUND"; ROUND="$LAST_ROUND"
mkdir -p "$ROUND_DIR/fix-results"
python3 -c "import json;p=json.load(open('$ROUND_DIR/fix-plan.json',encoding='utf-8'));print('\n'.join(f'{f}\t{d[\"issue_count\"]}' for f,d in p['issues_by_file'].items()))" | tr -d '\r'
```

**② 派发（全部文件一条 assistant 消息、一次性发出全部 invoke）** —— 先读一次 `project/traceability/mounts/prompts/fix-worker.md` 全文（role prompt，确认入参与输出契约），然后**同一条消息**里给 `issues_by_file` 的每个文件各发一个宿主通用 subagent invoke——一条消息 N 个 invoke，不是 N 条消息各 1 个；prompt = role prompt 全文 + 该文件绑参：

```yaml
file_path:  <该文件路径>
round:      <ROUND>
issues:
  - id: {issue.id}
    line: {issue.line}
    column: {issue.column}
    severity: {issue.severity}
    rule: {issue.rule}
    message: "{issue.message}"
    fix_guidance: "{issue.fix_guidance}"
  ...（该文件的全部 issues，逐条列全）
result_file: <ROUND_DIR>/fix-results/result-{sanitized}.json
```

> `result-{sanitized}.json` 命名规则：`file_path` 中 `/`、`\`、`.` 全部替换为 `_`，前缀 `result-`（如 `project/source/link/link.c` → `result-project_source_link_link_c.json`）——不同目录同名文件不碰撞。
> **单消息 tool_calls ≤100（含全部 worker spawn 数）**：源「并行度不设硬上限」受此 API 物理上限约束，文件数超过时按 ≤(100−其余调用) 分批；**每批仍一条消息发全批 invoke**，发完统一等待本批全部返回，**禁止逐个阻塞等待**（逐文件等返回会把并行压成串行）。
> 派发消息发出后一条 bash 批量写留痕 `project/traceability/invocations/swe-fix/round-{ROUND}-batch-{批次序号}.json`（agent/version/status；按批次一件——源「每文件一件」在注入制下无 per-file 派发副本，收敛为批次粒度，逐文件结果仍由 `fix-results/result-*.json` 承载）。

**③ 回收（全部 worker 返回后）** —— 逐个读 `$ROUND_DIR/fix-results/result-*.json`：

- 文件存在 → 读 `fixed` / `skipped` / `self_check` 列表
- 文件不存在 → 视为 `self_check: failed`，记「结果文件缺失」；**worker 失败不中止整体流程**，继续处理其余文件
- `self_check: failed` 的问题进 fix-log「跳过项（需人工处理）」表

**④ 逐文件提交（宿主技能 `submodule-aware-commit`）** —— 每个文件读完结果后，若 `fixed` 非空，立即提交该文件（按 .gitmodules 自动归属 submodule 或主仓提交，封装 git-ai 锁规避与未初始化容错）：

```bash
# rules_summary = fixed 列表 rule 去重前 3 项，超出写 "等{N}项"
python3 .claude/skills/submodule-aware-commit/scripts/submodule_commit.py \
  --files "<file_path>" \
  --prefix Fixed \
  --message-body "静态分析 第{ROUND}轮 <file_name> 修复{fixed_count}个问题（{rules_summary}）" \
  --json
```

> 返回 JSON `status` 非 `ok` 或 `blockers` 非空（文件未追踪 / 工作区无变更 / submodule 未初始化 / **宿主无该技能**）→ 记警告进 fix-log，不提交、不中止流程。

**⑤ fix-log 记账** —— 本轮修复记录追加 `$SESSION_DIR/fix-log.md`：

```markdown
## 第{ROUND}轮修复（{当前时间}）

| 文件 | 已修复 | 跳过 | self_check |
|------|--------|------|------------|
| link.c | 7 | 1 | passed |
| net.c | 6 | 1 | passed |

### 跳过项（需人工处理）
| ID | 文件 | 行号 | 规则 | 原因 |
|----|------|------|------|------|
| FIX-R1-005 | link.c | 120 | misra-c2012-15.5 | 函数结构复杂 |
```

**⑥ 轮次判定（只信机械计数，不凭记忆估数）** —— 从本轮 fix-log 解析已修复总数，rc 表达判定结果：

```bash
SESSION_DIR="$SESSION_DIR" ROUND="$ROUND" python3 - <<'PY'
import json, os, re, sys
from pathlib import Path
session = Path(os.environ["SESSION_DIR"]); rnd = int(os.environ["ROUND"])
log = (session / "fix-log.md").read_text(encoding="utf-8")
sec = re.split(r"^## ", log, flags=re.M)
cur = next((s for s in sec if s.startswith(f"第{rnd}轮修复")), "")
fixed = sum(int(n) for n in re.findall(r"^\| [^|]+ \| (\d+) \| \d+ \|", cur, flags=re.M))
plan = json.loads((session / f"round-{rnd}" / "fix-plan.json").read_text(encoding="utf-8"))
print(json.dumps({"fixed": fixed, "fixable": plan["stats"]["fixable_count"]}, ensure_ascii=False))
sys.exit(0 if fixed > 0 else 3)   # rc=0 有实际修复；rc=3 零修复（空转预警）
PY
```

- **rc=3（本轮实际修复数 = 0）→ 提前终止防空转**：向用户提示「本轮无实际修复，残留问题无法自动处理」，设计内跳转 `session-report`。
- **rc=0 且 ROUND < 3** → 设计内跳转 `scan` 重扫开下一轮（scan 幂等自增 round 目录；tally 的 `fixed` 计数抄进本步指标台账）。
- **rc=0 且 ROUND ≥ 3** → 提示已达最大轮次（3），`--goto session-report` 收口（残留问题在 SESSION-REPORT 列出，建议增大 max-rounds 重跑）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tests/static; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-static-verify \
  --node fix-workers --outputs "project/tests/static" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-static-verify \
  --node fix-workers --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
