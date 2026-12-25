
> **本步原则**：同一批次发出全部窗口内派发（一条消息 N 个 invoke），禁止逐个阻塞等待——串行化会把总耗时退化为各 worker 之和。盲派发：渲染→落盘→计 sha256→派发全 shell 机械，controller 不得让渲染产物全文经过自身上下文，worker 首动作 Read prompt_file 并核对 sha256（不符即 failed/prompt_hash_mismatch，不猜继续）；通道选择（spawn-file / ≤4KB 且并发=1 的 inline 例外）是技术决策，禁止向用户提问。worker 只产 decision.json，plan 由脚本机械组装（worker 不碰 yaml）；worker 不派 subagent、瘦回报（状态词+计数+产物路径，全文落盘禁回传）、超裁即 BLOCKED/NEEDS_CONTEXT 上报不猜测；单消息 tool_calls ≤100 为 API 物理总控。模块全程 planned，worker 完成收口只追加 extra-field 不改 status，worker 失败才 failed；超时/schema 失败/组装失败只隔离该模块标 failed，不阻塞其他模块。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-coding-plan --node plan-dispatch \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/tasks; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：sliding-window（plan-worker 并发派发，通用 subagent）** —— 批次反查定位 `$BDIR` → ① 备料（LD-018 渲染 + 打点 + sha256，零派发回合）→ ② 盲派发（同一条消息 N 个 invoke）→ ③ mailbox 收口（watchdog/schema/category）→ ④ assemble-plan 机械组装。worker 的 role prompt 与输出契约见 `project/traceability/mounts/prompts/spawn-prompt.md`；decision.json schema 见 `project/traceability/mounts/rules/decision-schema.md`；watchdog 分档阈值见 `project/traceability/mounts/rules/watchdog-tiers.md`。

**宿主依赖（声明不搬，宿主技能库按名加载）**：`编码规则`（worker 必读前置，`工程编码规则文档`，缺失即 BLOCK 上报）；`coding-state-transition`（收口状态落 INDEX，**随包 vendored** `project/traceability/mounts/scripts/transition.py`，env `YXSPEC_TRANSITION_SCRIPT` 可覆盖；旧宿主路径 `.claude/skills/coding-state-transition/` 不存在）。worker 方法论模板 `plan-worker-mod-prompt.md` 已随本 cell 资产化（`project/traceability/mounts/prompts/plan-worker-mod-prompt.md`，原宿主技能 `swe-coding-pipeline` 模板——该技能已删，RUN-20260909-102225 env_dep）。

**批次定位**（批次隔离，不依赖跨步环境变量）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
BDIR=project/tasks/coding-$BATCH
INDEX=$BDIR/coding-plan-index.md
PLAN_DIR=$BDIR/plan
SPAWN=$PLAN_DIR/.spawn
```

**状态机**：模块全程 `planned`（无 planning 过渡态）；三集合 `pending`（待规划）/ `in_flight`（≤ 8）/ `done`。**批次编排协议**：按优先级排序（`new` → `evolve`）→ 取 ≤ 8 模块成批 → 逐模块 spawn → 轮询 decision.json 落盘触发收口 → 每释放一个槽位立刻补一个 pending 进窗口，直至 `pending` 与 `in_flight` 同空；收口后逐模块 assemble。断点续传以 INDEX 为进度载体（done 模块不重跑）；controller 不持有 worker 产出正文，只持模块索引 + 返回摘要。**mailbox 模型**：Agent 工具 spawn 后无回调——**worker 完成信号 = `$SPAWN/{module_id}.decision.json` 落盘**（先落盘再返回摘要，缺失即 `decision_file_not_landed` 判失败），主 agent 轮询该文件存在性触发收口；watchdog 仅作超时兜底。

**① 备料（零派发回合，LD-018 机械渲染）**：一条命令出齐本窗口全部备料事实——打点 + 渲染 + 落盘 + 计 hash + 留痕全 script 机械完成，**渲染产物全文不进 controller 上下文**：

> **轨上下文（步 01 已定，本步以批次 INDEX 为权威复用）**：本步 bash 块序幕
> `TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"`——
> `$SRS_FILE` / `$PROJECT_PATH` / `$TRACK` 取自 INDEX frontmatter（步 01 ⑧ 写入的确定路径），与步 01 同口径；
> 运行态承接轨与批次轨不一致即 rc=2 停步（防取到别轨批次）。

```bash
PREP=$(python3 project/traceability/mounts/scripts/dispatch-sliding-window.py \
  --coding-batch project/traceability/mounts/scripts/coding_batch.py --tasks-root project/tasks \
  --plan-io project/traceability/mounts/scripts/plan_io.py \
  --prompt-template project/traceability/mounts/prompts/spawn-prompt.md \
  --plan-worker-prompt project/traceability/mounts/prompts/plan-worker-mod-prompt.md \
  --coding-guide "$CODING_RULES_DOC" \
  --dispatch-root project/traceability/dispatch/swe-coding-plan \
  --invocations-root project/traceability/invocations/swe-coding-plan \
  --concurrency 8 \
  --inline-threshold-kb 4 --json) || exit $?
```

读 stdout JSON：`prompts[]` 每项给 `module_id` / `module_name` / `baseline_action` / `epoch` / `prompt_file`（渲染产物落盘副本，`project/traceability/dispatch/swe-coding-plan/plan-worker-{module_id}.md`）/ `prompt_sha256`（64 hex）。rc 语义：`0` 备料完成；`2` 门控不过（无批次 / INDEX 缺失）；`3` 必需锚点缺失（**不得带残留派发**，补模板锚点后重跑）；`1` 其它错误。

**锚点映射（顺序敏感；渲染器为最长锚点优先 + 哨兵通道，值里含别的锚点也不会二次替换）**：

| 锚点 | 来源（权威真值） |
|---|---|
| `{module_id}` `{module_name}` `{baseline_action}` | 模块候选表 / `project/traceability/spawn/{module_id}.params.json` |
| `{epoch}` | ① 记录的同一模块 `start_ts`（`worker_timeouts.jsonl` 已有记录则复用，不重打） |
| `{spawn_dir}` | `$SPAWN`（批次邮箱目录，workspace 相对；worker cwd=workspace，读取即达） |
| `{shared_worker_prompt}` | `project/traceability/mounts/prompts/plan-worker-mod-prompt.md`（plan-worker 方法论模板，本 cell 资产） |
| `{shared_coding_rules}` | `工程编码规则文档`（编码规则 为唯一规则源） |
| `{implicit_swr_srs}` | `params.implicit_swr_srs_file`（软件级隐性需求路径；`params` 无此字段时渲染为空串——可选输入，缺失不影响派发） |

必含锚点 = 上述全部 7 个（`{implicit_swr_srs}` 为**可选锚点**：`params` 无该字段时以空串渲染，不算缺锚）；`{module_id}`~`{shared_coding_rules}` 6 项缺一即渲染失败（rc=3），**不得带残留派发**。渲染产物只落 `project/traceability/dispatch/swe-coding-plan/`（运行态不入库），不写回模板目录；spawn-prompt 模板原文保持 byte-faithful。

⚠️ 渲染器为**裸子串替换**：同桶同参数重派必须复用 ① 记录的同一 `{epoch}` 值重渲染，逐字节一致（同 `prompt_sha256`，渲染确定性保证）；retry 语义差异仅由 `retry_fix_context` / `attempt` 承载。

**② 盲派发（LD-027 盲派发通道；工具调用粒度，违反即串行退化）**——**同一批次发出全部窗口内派发：当前窗口全部待派模块的 Agent 调用必须出现在同一条 assistant 消息里（一条消息 N 个 invoke），禁止逐个阻塞等待（发一个等它返回再发下一个）**；窗口内全部 worker 启动差应在数秒内。宿主 subagent 原语支持后台模式时，各 invoke 用 `run_in_background` 后统一等待/轮询等价。

每模块 dispatch payload（~1KB；`prompt_file` = ① 的渲染产物落盘副本）：

```yaml
worker_role: plan-worker
prompt_path: project/traceability/mounts/prompts/spawn-prompt.md   # 溯源登记（未渲染原件，worker 禁读）
# prompt 通道为 controller 自主技术决策，禁止作为用户决策点提问；默认 spawn-file：
prompt_file: <① 的 prompt_file 绝对或 workspace 相对路径（渲染产物落盘副本）>
prompt_sha256: <① 的 prompt_sha256；worker 首个动作 Read prompt_file 并核对，不符立即 failed/prompt_hash_mismatch 上报，核对通过后该文件即唯一 role 依据>
# inline 例外（仅渲染产物 ≤ 4KB 且并发=1）：以 prompt_text: <渲染产物全文> 替代上述 prompt_file/prompt_sha256 两行；并发>1 或注入体大必须 spawn-file，禁止降级串行
attempt: <1..；取 ① 的 invocation 留痕 attempt>
run_parameters: <module_id 全字段>
output_contract: <decision.json + summary（状态词/计数/产物路径）>
retry_fix_context: <仅当 source 存在重试语义时承载差异；本 flow 无重试则省略>
```

> 旧 payload 的 `workspace_root` / `script_dir` 两个运行期注入项在本架构**退役**——单仓基线、宿主 cwd 即仓根，role prompt 与产物路径全为 workspace 相对；`rules_inline` 溯源登记随切片库解散（切片已内联进本正文/模板），不再单独登记。

**Worker 派发协议（对任何调度实现成立，subagent 侧即 role prompt 内固定段）**：

- **盲派发（blind dispatch；LD-027）**：controller **不得让渲染产物全文经过自身上下文**——渲染 → 落盘 `project/traceability/dispatch/swe-coding-plan/` → 计 `prompt_sha256` → 派发全 shell 机械（备料段①一次做完）；禁止凭记忆编写 prompt——role prompt 原文来自本 cell `project/traceability/mounts/prompts/spawn-prompt.md`，经渲染器机械渲染落盘。worker 禁读未渲染原件（prompts 模板目录）/迁移审计目录充当 role 依据——禁的是未渲染件，落盘的渲染副本正是 worker 唯一合法 role 依据。
- **通道选择（LD-027）**：spawn-file（盲派发）是标准且唯一默认通道；inline（`prompt_text` 全文注入）仅当渲染产物 ≤ 4KB 且并发=1 时允许作为例外。并发>1 或注入体大必须 spawn-file，禁止降级串行——**通道选择是 controller 自主技术决策，不是用户决策点，禁止向用户提问**。两通道 payload 均登记 `prompt_sha256`；同模块同参数重派出同一 hash。
- **worker 不派发 subagent**：本任务的所有工作自己做；审查是 controller 的职责——worker 自审（self-review）指读自己的产出，不另派 reviewer。
- **瘦回报（LD-027）**：worker 终局回报仅限状态词 + 统计计数 + 产物路径清单 + 失败原因（如有）；产物全文一律落盘禁止回传，controller 需要核对时按产物路径定点 Read 片段。worker 按 role prompt 状态词返回（decision.json 落盘 + YAML 摘要：状态/计数），controller 在边界映射为 INDEX 行状态。
- **超裁升级**：需架构决策/上下文不足/连续无进展读取时，worker 应停下以 BLOCKED/NEEDS_CONTEXT 上报，不猜测。单消息 tool_calls ≤100 为 API 物理总控（滑窗并发受此总控：spawn worker 数 + 同消息其它工具调用合计不得越界）。

**③ 逐模块收口**（每收到一个 worker 返回/发现 decision.json 落盘，先打进度 `[n/total] module_name(module_id)`，再走三分支；`project/traceability/mounts/scripts/collect_check.py` 三合一，`--json` 计数抄步指标台账；状态落 INDEX 走 `project/traceability/mounts/scripts/transition.py`（包内 vendored）`--index-file "$INDEX"`）：

- **超时**（rc=1；decision.json 已落盘则 watchdog 自动 defer 不误杀长时 worker）→ transition `--to failed --extra-field "notes=worker watchdog timeout"`，追加 end 记录到 worker_runtime.jsonl，释放槽位。

  ```bash
  python3 project/traceability/mounts/scripts/collect_check.py --check watchdog --module-id "$mid" \
    --spawn-dir "$SPAWN" --timeouts-file project/traceability/invocations/swe-coding-plan/worker_timeouts.jsonl
  ```

- **成功**（decision.json 存在 + schema 通过，7 必填字段见 decision-schema.md）→ transition `--to planned --extra-field "task_count=N" --extra-field "blocking_unresolved=X" --extra-field "advisory_unresolved=Y"`。

  ```bash
  python3 project/traceability/mounts/scripts/collect_check.py --check schema --decision-file "$SPAWN/$mid.decision.json"
  ```

- **失败**（schema 不合 / worker 报错）→ 取 `failure_reason.category`（UF 分类，越界回落 `local_error`）→ transition `--to failed --extra-field "notes=category=<CATEGORY> | <failure_reason>"`。

  ```bash
  CATEGORY=$(python3 project/traceability/mounts/scripts/collect_check.py --check category --decision-file "$SPAWN/$mid.decision.json")
  ```

失败只隔离该模块，不阻塞其他模块；每槽位释放立刻补一个 pending 模块进窗口（补位同样先备料、再随下一批成批发起），直到 `pending` 与 `in_flight` 同空。

**④ 机械组装**（worker 只产 decision.json，plan 由 `assemble-plan` 生成——worker 写的机械字段被忽略；rc=4 decision schema 不合 → 标 failed 重派该 worker，rc≠0 → 标 failed 并读 validation.gates 详情）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
BDIR=project/tasks/coding-$BATCH; INDEX=$BDIR/coding-plan-index.md; PLAN_DIR=$BDIR/plan; SPAWN=$PLAN_DIR/.spawn
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
mid="${mid:?设置本轮模块 mid=MOD-xxx}"
NNN=$(python3 -c "import re,sys;m=re.search(r'\d+',sys.argv[1]);print(m.group().zfill(3))" "$mid")
python3 project/traceability/mounts/scripts/scan_arch.py assemble-plan \
  --decision-file "$SPAWN/$mid.decision.json" --params-file "$SPAWN/$mid.params.json" \
  --source-root "$PROJECT_PATH" \
  --srs-file "$SRS_FILE" \
  --out "$PLAN_DIR/coding-plan-mod-$NNN.md" --pretty
# repo-interfaces（W4 用 Registry 也必须产：coding-worker declared_symbols 回退索引）
python3 project/traceability/mounts/scripts/probe_interfaces.py --params-file "$SPAWN/$mid.params.json" \
  --module-id "$mid" --source-root "$PROJECT_PATH" \
  --out "$PLAN_DIR/repo-interfaces-mod-$NNN.json"
# 回写 INDEX.plan_file（重规划场景修正过期指针）
python3 project/traceability/mounts/scripts/plan_io.py write-index-row "$INDEX" "$mid" --field "plan_file=$PLAN_DIR/coding-plan-mod-$NNN.md"
```

> 旧仓「每模块 `git add` plan+repo-interfaces 后 commit」不再由本步执行：产物入库统一由步级快照（core `snapshot` 策略，本步 post 判定后自动提交本步产物）与命令级收口（master `close`）承担——提交时机语义不变，执行者归机制。

**收尾自检**（post 判据，rc≠0 本步未完成）：INDEX 全模块 status ∈ {planned, failed, blocked}（无 pending 残留）；每个 planned 模块 plan_file 指向的文件 + `repo-interfaces-mod-{nnn}.json` 均已落盘；failed 模块 notes 含 `category=`。**权威判据 = INDEX YAML frontmatter `modules[]`**（经 `plan_io.py read-index` 读取；17 列表格是人读视图，列序会漂移，禁止按列位 regex 取 status）：

```bash
python3 - "$INDEX" "$PLAN_DIR" <<'PY'
import json, re, subprocess, sys
from pathlib import Path
index, plan_dir = Path(sys.argv[1]), Path(sys.argv[2])
r = subprocess.run([sys.executable, "project/traceability/mounts/scripts/plan_io.py",
                    "read-index", str(index)], capture_output=True, text=True)
if r.returncode != 0:
    print("plan-dispatch 自检失败: read-index rc=%d %s" % (r.returncode, r.stderr.strip()[:200]))
    sys.exit(1)
modules = (json.loads(r.stdout or "{}")).get("modules") or []
problems = []
for m in modules:
    mid, status = str(m.get("module_id") or ""), str(m.get("status") or "")
    if status not in ("planned", "failed", "blocked"):
        problems.append(f"{mid} status={status or '-'} 未收口（残留 pending）")
        continue
    if status == "planned":
        pf = str(m.get("plan_file") or "")
        if not pf or not Path(pf).is_file():
            problems.append(f"{mid} planned 但 plan 缺失: {pf or '<空>'}")
        nnn = re.search(r"\d+", mid)
        if nnn and not (plan_dir / f"repo-interfaces-mod-{nnn.group().zfill(3)}.json").is_file():
            problems.append(f"{mid} planned 但 repo-interfaces 缺失")
    if status == "failed" and "category=" not in str(m.get("notes") or ""):
        problems.append(f"{mid} failed 无 category（resolve 阶段 UF 分类依赖）")
if not modules:
    problems.append("INDEX 无模块记录")
print("plan-dispatch 自检失败: " + "; ".join(problems[:5]) if problems
      else f"plan-dispatch 自检通过: {len(modules)} 模块收口完成")
sys.exit(1 if problems else 0)
PY
```

> 幂等：decision.json 已落盘的模块不重派（① 自动剔除）；plan 文件已存在且 INDEX.plan_file 指向有效 → ④ 跳过组装；强制重规划删除对应 decision.json/plan 文件后重跑该模块即可（重派复用原 `{epoch}`，同 prompt_sha256）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tasks; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-coding-plan \
  --node plan-dispatch --outputs "project/tasks" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-coding-plan \
  --node plan-dispatch --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
