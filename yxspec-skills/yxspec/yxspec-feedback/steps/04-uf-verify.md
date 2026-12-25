
> **本步原则**：真实证据才落状态——closed 须由真实重跑报告或真实产物核对支撑，result 与 evidence 缺一或判不准即半停保持 fixed 不误流转，禁止臆断与合成成功；pass 与 fail 均必须提供 evidence；AI 禁自批 close——closed 只能由用户提供的真实证据触发，不得以「应该没问题」推定；close 仅允许 fixed→closed（open/verify_failed 的关闭企图由状态机 rc≠0 拒绝）；派发盲执行——brief 落盘 + prompt_sha256 核对，worker 瘦回报只回状态词+result+证据路径，状态流转/半停/提交授权独占归主 agent；verify 不自动重修、不自动推进下游。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage feedback --node uf-verify \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**策略：scoped-subagent（UF 验证执行档；默认档）** —— 读 UF → 状态门控（`status=fixed`）→ 按 `origin.stage` 与 `root_cause_layer` 选定验收路径 → 派发核定（或路径 A 直跑重跑命令）→ 拿到**真实证据**后由 record 槽落 `closed`/`verify_failed`。本策略不改状态。

```bash
python3 project/traceability/mounts/scripts/verify-close-scoped-subagent.py --uf <UF-ID> --feedback-dir project/feedback --repo-root <workspace 根> \
  --dispatch-root project/traceability/dispatch [--validation-command "<重跑命令>"] --json
```

**rc 语义**：0=机械段完成或**半停**（`--json` 吐 `verify_path` + `prompt_file`/`prompt_sha256`，或 `halt:true` + `halt_reason`）；2=门控不过（UF 不存在 / `status≠fixed`）。

**验收路径选择**（旧【verify 派发表】逐行迁入，`origin.stage` → 方式）：

| origin.stage / 条件 | 路径 | 方式 |
|---|---|---|
| `sqt_auto_test` | A | 重跑 `downstream.validation_command`（如对应行为标签的 `behave` 自动化测试），新 TEST_REPORT 作 evidence |
| `sqt_script_gen` | A | 重新 `sync_tc` + `behave`，sync_report + TEST_REPORT 作 evidence |
| `swe_unit_verify` / `swe_integration_verify` | A | 重跑对应验证能力，报告作 evidence |
| `swe_arch` / `swe_analysis` / `swe_arch_if` / `swe_coding_plan` | B | 重跑该阶段 review/gate，或对 `fix.fixed_artifacts` 做产出物核对（路径 B） |
| `root_cause_layer=tooling` | A→B | 重跑受影响的生成器命令产一份新样本，确认 §2.3 缺陷**不再复现**（路径 A）；无法重跑时核对被改 command/skill/agent 文件是否已落实计划修正（路径 B） |
| 无可重跑命令但产物可判定 | B | 核对 `fix.fixed_artifacts` 是否满足 §2.3 期望 |
| 路径 A 但 `validation_command` 缺失 / 两者都不可得 | — | **半停**（`halt:true`）：不落状态，保持 `fixed`，按 HALF-STOP 回报 |

**派发（主 agent 动作，工具调用粒度）**：脚本返回 `prompt_file` + `prompt_sha256` 后，**在同一条 assistant 消息内**用宿主通用 subagent 原语派发 **一个** 核定 worker；路径 A 亦可由主 agent 直跑确定性重跑命令（更省一步，二者择一）。**禁止**为把 brief 读进上下文而 Read 它（盲派发：controller 不读全文本）。派发后一条 bash 批量写留痕 `project/traceability/dispatch/<UF-ID>.invocation.json`。

**派发协议（对任何调度实现成立）**：worker 首动作 Read `prompt_file` 并核对 sha256，不符立即 `failed/prompt_hash_mismatch`，不猜继续；核对通过后该文件即唯一 role 依据。worker **禁读**未渲染定义件；**瘦回报**——终局只回状态词 + `result` + 证据路径，逐条核定明细落同前缀 `.detail.md`，禁回传明细正文；worker **不写** UF / 索引 / 任务台账、**不改状态**。

**回收判定（真实证据才落状态）**：只有 `result ∈ {pass, fail}` 且 `evidence` 为**真实**重跑报告或**真实**产物核对结论时，才进 record 槽（`pass→closed` / `fail→verify_failed`）；`uncertain` / 证据缺失 / 半停 → **保持 `fixed` 不流转**，按下面格式回报：

```text
[HALF-STOP] UF-YYYYMMDD-NNN verify 需要决策
- 触发点：<具体分叉/无法判定项>
- 候选走向：A. <...>  B. <...>（含各自影响）
- 已确认事实：<支撑判断的证据>
- 当前状态保持：fixed（未流转）
```

用户决议后带决策续跑，再记账落状态。**禁止臆断**——凭记忆/凭推断的结论一律不落 `closed`。

**闭环边界（命令级纪律，随 UF 状态机全程生效）**：`fix 不自动接 verify、verify 不自动推进下游`（闭环 remediation 止于状态落定）；UF 修复若引入客户/SOR/需求范围变化，先经 change 建 CR 再在 `fix.related_cr_id` 关联；`closed` 后不再阻塞项目状态与下一步建议能力。

---

**策略：record-only（UF 验证记账 + 关闭）** —— 验收证据已由执行档派发 / 人工 / 宿主 skill 真实产出后**补登记**。两个动作：**verify 记账**（`record-verify` 按 result 落 `closed`/`verify_failed`）与 **close 显式关闭**（不经重跑，仅 `fixed → closed`）。记账档**不重跑、不改流程状态以外的东西**——路径选择与核定派发归同能力的 `scoped-subagent`（执行档，见本步第 3 步正文的执行段）。

**前置**：先经 uf-query 确认目标 UF `status=fixed`；证据必须已在手（**AI 禁自批 close**——`closed` 只能由用户提供的真实证据触发）。

**动作 1 · verify 记账**：

```bash
python3 project/traceability/mounts/scripts/feedback_ops.py record-verify <UF-ID> --feedback-dir project/feedback --repo-root <workspace 根> \
  --result <pass|fail> \
  --verified-by-command "<实际执行验收的命令，或 manual artifact-check>" \
  --evidence "<真实证据：报告路径或核对结论>" [--evidence "<...>" ...] \
  [--summary "<一句话验收摘要>"] --json
```

`pass → closed`；`fail → verify_failed`（verify_failed 后建议再次走 uf-fix 二次修复——**不自动重修**）。

**动作 2 · close 显式关闭**（已验证通过或有正文明确关闭原因、不经重跑时用）：

```bash
python3 project/traceability/mounts/scripts/feedback_ops.py set-status <UF-ID> closed --feedback-dir project/feedback --repo-root <workspace 根> --summary "<关闭原因>" --json
```

仅 `fixed → closed`；`open→closed`、`verify_failed→closed` 一律 rc≠0 拒绝（问题不成立时的关闭也应先有验证记录说明原因）。

**rc 语义（两动作通用）**：0=已流转（正文 §6 验证记录、§7 状态历史已追加，§9 NEXT-ACTION 已刷新：closed=已闭环无下一步 / verify_failed=提示二次修复；索引已重建）；1=**状态机非法转移**（如 `open→closed`、`verify_failed→closed`、`closed→*`）；2=`not found` 或缺 `--evidence`（pass 与 fail 均必须 ≥1 条证据）。

**证据前置判据**（人工核对后传参，脚本机械校验 rc=2 兜底）：`evidence` ≥1 且为**真实**重跑报告或**真实**产物核对结论；缺真实证据不得落 `closed`，判不准**半停保持 fixed**——不误流转、不臆断。

**状态机（唯一权威，与 `feedback_ops.ALLOWED_TRANSITIONS` 同源）**：`open →(fix)→ fixed`；`fixed →(verify pass / close)→ closed`；`fixed →(verify fail)→ verify_failed`；`verify_failed →(fix)→ fixed`。**禁止状态** `draft`/`accepted`/`fixing`/`rejected`/`deferred`/`converted_to_change`——出现即为越界实现。

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage feedback \
  --node uf-verify --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
