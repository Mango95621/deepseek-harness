
> **本步原则**：真实改动文件才落状态——fixed 须由派发返回或人工提供的真实改动文件（git diff 可确认）支撑，无 diff 不流转；scoped 修复禁全量重生成——只改 upstream.item_ids + §2.3 期望，其余产物一律不动；tooling 层计划-审核门强制生效——编辑任何 command/skill/agent 文件前必须先出修改计划并经人工批准，批准前不触碰工具文件、不改状态，AI 无自批路径；派发盲执行——brief 落盘 + prompt_sha256 核对（不符即 failed/prompt_hash_mismatch），worker 瘦回报只回状态词+计数+产物路径，状态流转/半停/审核门/提交授权独占归主 agent；遇分叉即半停保持原状态，不误流转；fix 不自动接 verify。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage feedback --node uf-fix \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**策略：scoped-subagent（UF 修复执行档；默认档）** —— 读 UF → 状态门控（`status ∈ {open, verify_failed}`）→ 根因分流 → **artifact 层派发 scoped 修复** / **tooling 层计划-审核门**。本策略不写 UF、不改状态：真实改动拿到后由 record 槽记账落 `fixed`。

```bash
python3 project/traceability/mounts/scripts/fix-dispatch-scoped-subagent.py --uf <UF-ID> --feedback-dir project/feedback --repo-root <workspace 根> \
  --dispatch-table project/traceability/mounts/assets/fix-dispatch-scoped-subagent/fix-dispatch-table.json --dispatch-root project/traceability/dispatch \
  --plan-dir project/feedback/plans [--scope "<覆盖 scope>"] --json
```

**rc 语义**：0=机械段完成（`--json` 吐 `prompt_file` + `prompt_sha256` 或 `plan` 路径）；2=门控不过（UF 不存在 / status 不在 `{open, verify_failed}` / artifact 层缺 `item_ids` / tooling 层缺 `tooling_targets` / 派发表无匹配 → 回退 record 槽）。

**分支 A —— `root_cause_layer=artifact`（数据产物层）**：run.py 用 `upstream.stage` 查派发表（`project/traceability/mounts/assets/fix-dispatch-scoped-subagent/fix-dispatch-table.json`，9 行映射）路由修复能力，拼装派发 brief 落 `project/traceability/dispatch/uf-fix-<UF-ID>.md` 并算 sha256。**scoped 铁律**：只改 `upstream.item_ids` 指定条目（叠加 UF 正文 §2.3 期望 / `--scope`），**禁止全量编排重生成**。表中无匹配 → 回退 record 槽（提示人工修复后登记）。

**派发（主 agent 动作，工具调用粒度）**：脚本返回后，**在同一条 assistant 消息内**用宿主通用 subagent 原语派发 **一个** worker（`prompt_file` = 返回的绝对路径，`prompt_sha256` = 返回的 64 hex）；brief < 4KB 且并发=1 时可 inline。**禁止**为把 brief 读进上下文而 Read 它（盲派发：controller 不读全文本），**禁止**逐轮试探性重复派发。派发后一条 bash 批量写留痕 `project/traceability/dispatch/<UF-ID>.invocation.json`（agent / status / 输入输出 / prompt_sha256）。

**派发协议（对任何调度实现成立，subagent 侧即 brief 内固定段）**：worker 首动作 Read `prompt_file` 并核对 sha256，不符立即 `failed/prompt_hash_mismatch`，不猜继续；核对通过后该文件即唯一 role 依据。worker **禁读**未渲染定义件（command/skill/agent 定义原件、切片库、迁移审计目录）；**瘦回报**——终局只回状态词 + 计数 + 产物路径，明细落 `project/traceability/dispatch/` 同前缀结果文件，禁回传明细正文；worker **不写** UF / 索引 / 任务台账、**不改状态**。状态流转、半停决策、审核门、提交授权独占归主 agent。同工作单元同参数重派逐字节一致（同 hash）。

**回收判定**：只有返回 `ok` 且 `git diff` 确认**真实改动文件**（≥1）才可进 record 槽落 `fixed`；无改动 / 半停 → **保持原状态不流转**并报告原因。派发空转、修复未完成一律不落成功态。

**分支 B —— `root_cause_layer=tooling`（生成器层；强制计划-审核门）**：**不查派发表、不派发上游命令重生成产物**。run.py 读 `upstream.tooling_targets` + UF 正文 §2.3，生成修改计划骨架落 `project/feedback/plans/<UF-ID>-fix-plan.md`（改什么 / 为什么 / 爆炸半径 / 预期效果）并**强制 HALT**——此时状态保持 `open|verify_failed` 不流转、**不触碰任何工具文件**。计划已存在则保持 HALT（不覆盖用户批注）。审核格式：

```text
[TOOLING-FIX-PLAN] UF-YYYYMMDD-NNN 需人工审核（root_cause_layer=tooling）
- 修复目标：<生成器定义文件清单>
- 根因推理：<为何是生成器系统性缺陷而非单条产物>
- 逐文件计划：
    1. <file> | 改：<章节/规则/指令> | 前→后：<要点>
- 爆炸半径：<引用/依赖该资产的 agent/command/skill 及外溢评估>
- 预期效果：<修正后下次生成应不再复现的判定>
- 计划文件：project/feedback/plans/<UF-ID>-fix-plan.md
- 当前状态保持：<open|verify_failed>（未流转，未改任何文件）
请审核：批准执行 / 驳回 / 要求修改计划
```

**批准后**：人工按计划编辑工具文件 → `git diff` 确认真实改动 → 跑 record 槽 `--fixed-by-command "manual tooling-edit"` + `--fixed-artifact <被改工具文件>` + `--plan-summary "<计划要点>"` + `--plan-approved-at <批准时间>` 落 `fixed`。**驳回/要求改计划** → 修订计划重新 HALT，不动文件、不流转。批准前 AI **无任何自批路径**（爆炸半径大的框架资产）。**被坏工具污染的既有下游产物的重生不在本次 fix 内做**——留给 uf-verify 重跑或后续阶段。

**半停（遇分叉才停）**：过程遇多个合理走向且产物无法唯一决定（判据方向 / 删除 vs 降级 / 协议路径选择）→ 停手**保持原状态**，回报：

```text
[HALF-STOP] UF-YYYYMMDD-NNN fix 需要决策
- 触发点：<具体分叉/无法判定项>
- 候选走向：A. <...>  B. <...>（含各自影响）
- 已确认事实：<支撑判断的证据>
- 当前状态保持：<open|verify_failed>（未流转）
```

用户决议后带决策续跑，再记账落状态。**不自动接 verify**（闭环 remediation 止于状态落定）。

---

**策略：record-only（UF 修复记账档）** —— 修复已由执行档派发 / 人工 / 宿主 skill 真实完成后**补登记**：`record-fix` 落 `fixed`（`open|verify_failed → fixed` 之外的状态转移由脚本 rc≠0 拒绝）。记账档**不派发、不编辑任何目标文件**——派发与审核门归同能力的 `scoped-subagent`（执行档，见本步第 2 步正文的执行段）。

**前置**：先经 uf-query 确认目标 UF `status ∈ {open, verify_failed}`；若修复扩大或改变需求范围，已先经 change 建 CR 并取得 CR 编号（本步 `--related-cr-id` 填入，UF 状态仍按本命令状态机流转）。

**记账命令**：

```bash
python3 project/traceability/mounts/scripts/feedback_ops.py record-fix <UF-ID> --feedback-dir project/feedback --repo-root <workspace 根> \
  --fixed-by-command "<实际执行修复的命令或 manual / manual tooling-edit>" \
  --fixed-artifact "<真实改动文件>" [--fixed-artifact "<...>" ...] \
  --summary "<一句话修复摘要>" \
  [--related-cr-id <CR-ID>] \
  [--plan-summary "<人工批准的修改计划要点>"] [--plan-approved-at "YYYY-MM-DD HH:mm:ss"] --json
```

**rc 语义**：0=已落 `fixed`（正文 §5 修复记录、§7 状态历史已追加，§9 NEXT-ACTION 已刷新为 verify，索引已重建）；1=**状态机非法转移**（如 `open→closed`、`fixed→fixed`——如实上报，保持原状态，不得绕过）；2=`not found`（UF 不存在）或缺 `--fixed-artifact`（≥1）。

**记账前置判据**（人工核对后传参，脚本机械校验 rc=2 兜底）：`fixed_artifacts` ≥1 且为**真实改动文件**（git diff 可确认）；无改动不记账、状态保持原状——不误流转。tooling 层还须 `--plan-summary` + `--plan-approved-at`（人工批准的修改计划）齐备，缺一不落 `fixed`。

**何时用记账档**（执行档不适用的三种情形）：① 派发表无匹配 `upstream.stage`（执行档 rc=2 `no_fix_command`）；② 执行档派发空转、无真实改动（修复实际由人工/外部完成）；③ tooling 层人工按计划改完工具文件后（`--fixed-by-command "manual tooling-edit"` + `--fixed-artifact <被改工具文件>` + `--plan-summary` + `--plan-approved-at`）。三种情形下的派发表与 tooling 计划-审核门说明见同能力的执行档（本步 `execute` 槽 / `scoped-subagent`）。

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage feedback \
  --node uf-fix --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
