
> **本步原则**：分发物落盘即停：Matrix 是给用户填的答题件不是终点——产物落盘并过机械复核后，向用户展示三阶段分工与 blocking 分布即结束本轮 run 停等作答（回收 = answer-import，禁止自行越过停等继续收段）；已回答 Matrix 在则生成幂等自跳（断点续传）。盲派发（LD-027）：本 agent 不得让渲染产物全文经过自身上下文——role prompt 由备料 run.py 机械渲染落盘并计 prompt_sha256，派发 payload 只给 prompt_file + prompt_sha256 + run_parameters + output_contract；worker 首个动作 Read 该文件核对 sha256（不符即 failed/prompt_hash_mismatch），核对通过后该文件即唯一 role 依据，禁为派发而 Read 渲染产物全文。worker 是 controller 的执行单元不是第二套编排：worker 不派 subagent、只写自己 output contract 的产物、终局瘦回报只带状态词 + 计数 + 产物路径 + 失败原因（产物全文落盘不回传），上下文不足以 NEEDS_CONTEXT 上报不猜测；workflow state / 阶段状态 / 人工决策 / attempt / retry / stop / commit authorization 独占归本 agent。并发话术落到工具调用粒度：本步单 worker 一条消息单 invoke 即全部派发；未来分片多 worker 必须同一批次发出全部窗口内派发（或 run_in_background 后统一等待），禁止逐个阻塞等待——单消息 tool_calls ≤100 为物理总控。worker 上游 CLQ 交叉引用防双源漂移（已被 clq_index 回答的主题不重复提问，只投影引用；该文件缺失属正常，跳过交叉引用不停步）；上游材料变更后下游产物标记 stale（重跑本步覆盖重出）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sys-clarify --node matrix-gen \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/prd project/inputs/extracted/sys/sys-baseline-binding.md; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：three-phase（三阶段澄清矩阵生成，LD-027 盲派发）** —— 旧 phase-3 resume-check + phase-4 matrix-generate 合并：先机械判续传，未跳过则备料渲染 role prompt → 盲派发 worker 生成 `project/inputs/clarify/clq_sys/clq-sys-matrix-{yyyy}-{nnn}.md` → 机械复核 4 项自检与锚定门。

**阶段 A · 断点续传（机械判定，先于一切派发）**：

```bash
python3 project/traceability/mounts/scripts/matrix-three-phase.py --mode seq --matrix-dir project/inputs/clarify/clq_sys --json
```

- rc=3 `matrix_already_answered` → **本步自跳生成**（已存在 `-answered` Matrix，断点续传 = 节点幂等）：直接向用户报告既有 Matrix 路径后 `--goto answer-import` 进回收段。
- rc=0 → 取 `seq`（如 `2026-001`）与 `matrix_file`（未答新矩阵路径）继续阶段 B；同轮重跑不换号（序号确定性）。
- rc=2 `matrix_dir_missing` → 按 `project/inputs/clarify/clq_sys` 建目录后重跑。

**阶段 B · 备料渲染（盲派发 LD-027；渲染/落盘/计 hash 全 shell 机械，零派发回合）**：

```bash
python3 project/traceability/mounts/scripts/matrix-three-phase.py --mode prepare \
  --prompt project/traceability/mounts/prompts/sys-clarify-worker.md \
  --rules project/traceability/mounts/rules/sys-clarify-rules.yaml \
  --matrix-seq <阶段 A 的 seq> \
  --dispatch-root project/traceability/dispatch \
  --json
```

- 渲染器 = `project/traceability/mounts/scripts/matrix-three-phase.py` 同 cell 的 `scripts/ops/render_prompt.py`（确定性锚点替换，最长锚点优先 + 哨兵通道，填值后不二次替换）；锚点映射表：`templates/rules/clarify/sys-clarify-rules.yaml` → `project/traceability/mounts/rules/sys-clarify-rules.yaml` 绝对路径、`clq-sys-matrix-2026-001.md` → 本轮实际产物文件名；两锚点 `--require` 缺失即渲染失败（不得带残留派发）。
- 输出：交付副本落 `project/traceability/dispatch/<sys-clarify-worker-{matrix_seq}.md>`，`--json` 回 `prompt_file`（绝对路径）/`prompt_sha256`（64 hex）/`prompt_bytes`/`replacements`/`channel`。
- **controller 不得让渲染产物全文经过自身上下文**——本命令只消费 run.py 的诊断 JSON；**禁止为派发而 Read 渲染产物全文**，禁止「Read 模板 → 物化 → 再 Read」多趟循环；原件 `project/traceability/mounts/prompts/sys-clarify-worker.md` 保持 byte-faithful，渲染只作用于交付副本。
- 通道判定：`prompt_bytes ≤ 4KB 且并发=1` 才可 inline `prompt_text`；否则 **spawn-file**（本 role 正文 ≫ 阈值 → 常态 spawn-file）。通道选择是主 agent 自主技术决策，不是用户决策点——禁止向用户提问；**并发 >1 或注入体大（≳10KB/份）必须 spawn-file，禁止降级串行**。

**阶段 C · 盲派发（main agent 动作，工具调用粒度）**——用宿主通用 subagent 原语派发 **1 个** matrix worker；payload 只带 `prompt_file` + `prompt_sha256` + 执行规则 + run_parameters + output_contract（**不含 role 正文**）：

```yaml
worker_role: sys-clarify-worker
prompt_file: <阶段 B 的 prompt_file 绝对路径>
prompt_sha256: <阶段 B 的 64 hex>
执行规则: 你的第一个动作是 Read prompt_file 并核对 sha256；不符立即返回 failed/prompt_hash_mismatch，
  不猜测继续。核对通过后该文件即你的唯一 role 依据（禁止反向读取 prompts/ 原件 / 切片库 / 迁移审计目录）。
workspace_root: <repo 根绝对路径>
attempt: 1   # 自检 fail 时修正后重写属 worker 内自修复循环；重派附 retry_fix_context
run_parameters:
  mode: full_matrix                     # source 固定字面常量（非锚点）
  prd_file: <本轮 PRD 文件相对路径：project/specs/prd project/inputs/extracted/sys/sys-baseline-binding.md 投影里 `prd` 那一项的 prd-*.md 实际命中件>
  binding_file: project/inputs/extracted/sys/sys-baseline-binding.md
  clarify_rules: project/traceability/mounts/rules/sys-clarify-rules.yaml（包内绝对路径机械注入）
  upstream_clq_index: project/inputs/clarify/clq_index.json（缺失则如实告知 worker 跳过交叉引用）
  upstream_decisions: project/inputs/clarify/answered-decisions.md（若存在）
  matrix_out: <阶段 A 的 matrix_file>
output_contract:
  - matrix_out 唯一 Write 产物（frontmatter 必填 + 三阶段视图 + 边界过滤 defer 附录）
  - worker 4 项自检（frontmatter 完整性 / CLQ 计数一致 / phase_label 全覆盖 / deferred 一致）全 pass
  - anchoring_rate ≥ 80%
retry_fix_context: <仅重派轮携带：上轮自检失败项 / [BATCH-ALERT] 明细>（同参重派逐字节同 hash，语义差异只由本字段承载）
rules_inline: [worker-doc-base, dispatch-protocol, orchestrator-gate]   # 切片溯源登记（已内联，运行时不读切片库）
```

**并发纪律（落到工具调用粒度）**：本步只派 1 个 matrix worker——**同一条 assistant 消息单 invoke 发出后等待其返回**即本步全部派发，禁止拆成多次试探性调用；发一个等它返回再发下一个已无对象，但**若未来按 PRD 分片多 worker，必须同一批次发出全部窗口内派发（或 run_in_background 后统一等待），禁止逐个阻塞等待**（总耗时应为最慢分片，非各片之和；单消息 tool_calls ≤100 为物理总控）。

派发消息发出后一条 bash 写留痕 `project/traceability/invocations/sys-clarify-worker/<seq>.json`（agent / attempt / status / prompt_file / prompt_sha256 / 输入输出）。worker 边界：**worker 不派 subagent**；终局**瘦回报**只带状态词 + 统计计数 + 产物路径清单 + 失败原因（自检/[BATCH-ALERT] 明细），**产物全文落盘禁止回传**；上下文不足以 `NEEDS_CONTEXT` 上报，不猜测。controller 独占 workflow state / 阶段状态 / attempt / retry / stop / commit authorization。

**阶段 D · 回收与机械复核（worker 返回后；任一不满足按 Failure 处置，不得合成成功）**：

```bash
python3 project/traceability/mounts/scripts/matrix-three-phase.py --mode verify --matrix <matrix_file> --anchoring-gate 80 --json
```

- 4 项自检（frontmatter 完整性 / `total_clq` 与 `^### CLQ-` 计数一致 / `phase_label` 全覆盖 / `deferred` 一致）逐项复核 worker 结论，不全 pass → 按失败项退回 worker 修正重写（`[MATRIX-SELFCHECK-FAIL]`）。
- `anchoring_rate` < 80 → `[BATCH-ALERT]`：阻塞 Matrix 发布，退回 worker 按明细补锚后重出（verify rc=4）。
- rc=0 → 本步完成，**进入分发停等**（见 step principle：向用户展示 Matrix 路径、SYS.2/SYS.3/IFACE 三阶段分工、blocking 分布，然后结束本轮 run；作答后由 answer-import 回收）。

**降级与审查标注**（worker 按规则表处置，verify 逐一核）：`[RULES-DEGRADED]`（规则缺失，按 prompt 内置表）/ `[BINDING-MISSING]`（Binding 缺失或信息不足，按需回退原始 DS）/ `[BOUNDARY-REVIEW]`（未命中 include/exclude，保守生成）/ `[LABEL-REVIEW]`（sub_type 无匹配，默认 `[SYS.2-P2]`）。`project/inputs/clarify/clq_sys/clq-sys-matrix-*-answered*.md` 已存在时阶段 A 即短路——**禁止重复生成同主题新矩阵**。

**执行环境纪律（编排器侧）**：临时文件（渲染产物、probe 结果）一律落 `project/traceability/dispatch` 等 `project/` 内运行态路径，**禁止 `/tmp/*`**（Windows / Linux 均生效）；Bash 中执行多行 Python 禁止 heredoc 内嵌——写 `scripts/_tmp_*.py` 再执行并清理。上游变更后下游产物标记 stale（重跑本步覆盖重出）。

**台账**：`seq`/`total_clq`/`coverage`/`anchoring_rate`/`self_check` 从三次 `--json` 抄。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/clarify/clq_sys; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sys-clarify \
  --node matrix-gen --outputs "project/inputs/clarify/clq_sys" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sys-clarify \
  --node matrix-gen --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
