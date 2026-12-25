
> **本步原则**：同一批次发出全部窗口内派发（一条消息 N 个 invoke），禁止逐个阻塞等待——串行化会把总耗时退化为各 worker 之和。派发契约（actor 契约，换调度实现仍为真）：派发载体 = 宿主通用 fresh subagent（非 named custom agent、无固定 model）；role prompt 原文随本 cell templates/prompts/（faithful 正文，含内联 worker 纪律切片），经渲染落盘盲派发（prompt_file + prompt_sha256，worker 首个动作 Read 并核对 hash，不符即 failed/prompt_hash_mismatch 上报；核对通过后该文件即唯一 role 依据，未渲染原件 worker 禁读）；worker 不派发 subagent、自审只读自己的输出与 diff、按 role prompt 状态词回报、越权或上下文不足时上报不猜测强做；单消息 tool_calls ≤100（含全部 worker spawn）。验证点唯一机器权威 = 编码计划 frontmatter（protocol_related/source_files/protocol_docs/protocol_field_anchors 已冻结），冲突时以 frontmatter 为准，不得从人读文档重新推导。review swe_coding 为编码完成机械门禁：verdict 缺位或未过均软读取不阻塞，plan.md 摘要注明「功能正确性由 verify 运行时验证兜底」。硬人工确认点：无（本步纯生成）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage swe-coding-verify --node verify-plan \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**策略：sliding-window（VP / C4 握手 worker 并发盲派发）** —— 批次反查定位 `$BDIR` → gate_check（done>0 内容级判定，收编本策略）→ 逐 done 模块读 plan frontmatter 判定信号 → 滑窗 ≤ 5 盲派发 verify-plan-worker（VP 矩阵，全 done 模块）+ protocol-handshake-worker（C4 握手规约，仅 protocol_related==true，与 VP 并入同一窗口）→ 收集合并 vp_list → 渲染 plan.md → C4 规约节追加。VP 矩阵生成规则（reconcile drift 处置 / plan_incomplete 降级 / worker 返回解析防御 / VP-S1 自动注入 / BLOCKED VP 渲染）见 `project/traceability/mounts/rules/vp-matrix-rules.md`；plan 模板见 `project/traceability/mounts/templates/coding-verify-plan.md.tpl`。

**包内依赖（LD-037 自包含，随包 vendored 于 `scripts/`，运行期经 `project/traceability/mounts/scripts/` 挂载）**：`gate_check.py`（原宿主 `coding-gate-reconcile`，`--command verify` 门控）、`track_env.py`（轨与路径单源，由批次 INDEX 反推）；`review-gate`（review swe_coding 机械门禁，软读取）。**worker role prompt 原文随本 cell `project/traceability/mounts/prompts/`**（`yxspec-verify-plan-worker.md` / `yxspec-protocol-handshake-worker.md`，faithful 正文含内联 worker 纪律切片）；派发载体 = 宿主通用 fresh subagent（**非 named custom agent、无固定 model**，prompt 注入制）；绑参与返回解析契约见 `project/traceability/mounts/prompts/vp-worker-prompt.md`。worker 返回的 `vp_list` 与 handshake.json 是产物，本策略只合并渲染不产 VP。

**① 批次定位 + gate_check**（确定性脚本 rc≠0 停步；block = done==0 或 INDEX 必需文件缺——语义门槛 done>0 由本步判定，与上游 swe-coding-do 产物衔接对齐；源「--gate plan」的纯存在性门即此处 INDEX 输入检查，两层不重复）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
BDIR=project/tasks/coding-$BATCH
INDEX=$BDIR/coding-plan-index.md
[ -f "$INDEX" ] || { echo "gate: 批次 INDEX 缺失 $INDEX（上游 plan 未完成）"; exit 1; }
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
VDIR=$BDIR/verify
SEQ=$VDIR/sequence
mkdir -p "$VDIR/.spawn" "$SEQ"
python3 project/traceability/mounts/scripts/gate_check.py --command verify --index-file "$INDEX" --json > "$VDIR/.spawn/verify_gate.json"
```

读 `verify_gate.json`：`status=block` → 报告 + 停步（上游 /yxspec:swe-coding-do 未完成）；`status=pass` → 提取 `project_path` 与 `modules_by_status` 进入 ②。`reconcile_drift` 非空按 reason 决策（self_check=partial / worktree=clean,sha=empty / verdict!=approved 三行处置表见 vp-matrix-rules.md「reconcile drift」——均不硬停，block 才停）。review swe_coding 为**软读取**：`review-swe_coding-*.md` 缺位或 verdict∉{approved,conditional} 不阻塞，在 plan.md 摘要注明「编码完成机械门禁未执行，功能正确性由 verify 运行时验证兜底」。

**② plan frontmatter 信号判定**（对每个 done 模块；路径经 `plan_io.py read-index-module "$INDEX" --module <module_id> --field plan_file` 取 plan_file）：

```bash
BATCH=$(python3 project/traceability/mounts/scripts/coding_batch.py current-batch --root . | tr -d '\r')
INDEX=project/tasks/coding-$BATCH/coding-plan-index.md
TE=$(python3 project/traceability/mounts/scripts/track_env.py --index "$INDEX") || exit $?; eval "$TE"
MID="${MID:?设置本轮模块 MID=MOD-xxx（取自 verify_gate.json modules_by_status）}"
python3 project/traceability/mounts/scripts/plan_io.py read-index-module "$INDEX" --module "$MID" --field plan_file
```

读其 frontmatter：`protocol_related` / `protocol_docs[]` / `protocol_field_anchors[]` / `source_files`。任一关键字段缺失 → 该模块标 `plan_incomplete` **降级不硬停**（C4 握手跳过、worker 不 spawn；plan.md 人工介入点段登记模块 ID + 缺失字段清单，规则见 vp-matrix-rules.md「plan_incomplete 降级」）。

**③ 滑窗并发盲派发**（VP 生成与 C4 握手均只读 plan frontmatter，无写冲突，同批 spawn；`VERIFY_WORKER_CONCURRENCY` 可覆盖槽位）——**派发纪律（工具调用粒度，违反即串行退化）**：**同一批次发出全部窗口内派发：当前窗口全部待派 worker 的调用必须出现在同一条 assistant 消息里（一条消息 N 个 invoke），禁止逐个阻塞等待（发一个等它返回再发下一个）**；宿主 subagent 原语支持后台模式时各 invoke 用 `run_in_background` 后统一等待/轮询等价。每槽位释放即补下一模块（先备料、再随下一批成批发起），直到 pending 与 in_flight 同空。**单消息 tool_calls ≤100（含全部 worker spawn）**——模块多时按 ≤(100 − 其余调用) 分批滑窗。

**派发信封（盲派发 LD-027）**：role 原文全文**不进主 agent 上下文**——shell 机械把 role prompt 原文与本次 run_parameters/output_contract 渲染落盘 `$VDIR/.spawn/dispatch/prompt_<role>_<module_id>.md` 并计 sha256，信封只给路径与 hash；worker 首个动作 Read `prompt_file` 并核对 hash，不符立即 `failed/prompt_hash_mismatch` 上报（核对通过后该文件即唯一 role 依据）。**inline 例外**：仅渲染产物 ≲4KB 且并发=1 时可用 `prompt_text` 内联替代 `prompt_file`/`prompt_sha256` 两行；并发>1 或注入体大（≳10KB/份）必须 spawn-file，禁止降级串行。**worker 边界**：不派发 subagent；自审指读自己的输出与 diff、不另派 reviewer；按 role prompt 状态词回报；越权决策 / 上下文不足 / 无法安全处理时上报，不猜测强做。

```yaml
worker_role: verify-plan | protocol-handshake
prompt_path: <role 原文随包位置（project/traceability/mounts/prompts/<role>.md，仅渲染来源登记）>   # 未渲染原件，worker 禁读
prompt_file: <$VDIR/.spawn/dispatch/prompt_<role>_<module_id>.md 绝对路径（渲染产物落盘副本）>
prompt_sha256: <对 prompt_file 计算的 sha256>
workspace_root: <仓根绝对路径>
script_dir: <.claude/scripts>
attempt: 1                       # 源无重试的 worker 固定 1
run_parameters: {…}              # 见下方 VP / C4 绑参
output_contract: <role prompt 允许的写路径与 done 判据>
```

- **VP 生成**（所有 done 模块）——派 `worker_role=verify-plan`，run_parameters：`module_id` / `module_name` / `coding_plan_file`（=② 取到的 plan_file）/ `srs_file`（=INDEX srs_file 字段）。输出契约（status done/failed/parse_error 三态 + vp_list）见 `project/traceability/mounts/prompts/vp-worker-prompt.md`。
- **C4 握手**（仅 protocol_related==true）——派 `worker_role=protocol-handshake`（并入同一窗口），run_parameters：`module_id` / `module_name` / `coding_plan_file` / `source_files`（逗号分隔）/ `project_path`（gate JSON effective_path）/ `output_dir=$SEQ`。worker 直接写 `$SEQ/{module}_handshake.json`（mailbox：文件落盘即完成信号，主 agent 轮询存在性收口；无落盘判 `handshake_file_not_landed` 失败）。

**④ 收集 + 渲染**（每 worker 返回按 vp-matrix-rules.md「Worker 返回解析防御」三分支处置：done+vp_list→合并；failed→该模块 VP 记 failed 不重试；格式无法识别→单独重试一次（≤ 1），仍失败记 `parse_error`）。合并全部 `vp_list` 后按 `project/traceability/mounts/templates/coding-verify-plan.md.tpl` 渲染 `$VDIR/coding-verify-plan.md`：VP-S1 自动注入一行（跨模块共用、VP-ID 固定，窗口文案 = 120s）；BLOCKED VP（task_blockers 跳过的 VP）按规则渲染——验证组列 `BLOCKED`、关键词列 `N/A`、结果列直接填 `⏭️ blocked_by_unresolved`（不进「待执行」）。

**⑤ C4 规约节追加**——在 plan.md「验证组定义」后追加 C4 验证组定义节（适用模块 / 规约文件 `$SEQ/{module}_handshake.json` / 不适用模块）。本步不做任何验证判定，实际执行在 log-verify 步。

> 幂等：`$VDIR/coding-verify-plan.md` 已存在且各 done 模块 handshake.json 已落盘 → 本步自跳（重入即续）；强制重规划删除 plan.md 后重跑。plan.md 落盘但部分 `*_result.json` 缺失 = 下游 log-verify 步的续跑入口，不在本步重跑。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/tasks project/tasks; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（2 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage swe-coding-verify \
  --node verify-plan --outputs "project/tasks project/tasks" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage swe-coding-verify \
  --node verify-plan --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
