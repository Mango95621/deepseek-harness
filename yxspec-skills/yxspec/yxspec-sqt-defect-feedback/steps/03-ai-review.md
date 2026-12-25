
> **本步原则**：AI 编辑区红线（最高优先）：补充仅允许改 §4 判定理由与 §8.2~§8.5 的 evidence/命令说明文本——禁止改表头、章节顺序、ID、状态、受控枚举、KPI 名称、Fix Group 编号；ASIL 判定属人工决策点，AI 补判值一律标 [AI_MANUAL] 后缀（脚本自动推断是 TODO，当前由主 agent 补判，不伪装机判）。uncertain 类 DEF 重点审核但只纠偏 classification 佐证文本，路由结论以 route_rule_id 为准不得人改。补充后必须重跑 lifecycle validate，失败即 blocked（禁止自评通过）；机械对账项不过 → 回 generate-dr 重生成或人工 triage，不进补充段。本命令职责边界 = 缺陷汇总/证据归类/路由：禁止为确认 app 责任重复扫描源码、协议全文或需求全文（该禁令不外溢下游修复链——app-coding 修复阶段允许经 wiki 检索契约出处）。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-defect-feedback --node ai-review \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/specs/sqt-dr project/tests/defect-reports; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（2 项）"
```

**策略：supplement（AI 审核 + 受控补充 + validate 复检）** —— 机械对账半是 checker 脚本，语义补充半是主 agent 受控编辑，复检是 lifecycle 脚本裁决。幂等：对账 rc=0 且补充后复检 rc=0 时本步自跳；SQT-DR 重新生成后删除留痕重跑。

**⇨ 模式自跳**：读 `project/inputs/extracted/sqt-defect-feedback/gate-status.json` 与本轮用户参数——生命周期模式 → 本步自跳（零产物零写入，直接 `--next`）；生成模式 → 继续。

**① 机械对账**（rc=1 停步，回 generate-dr 重生成或人工 triage，不进补充段）：

```bash
python3 project/traceability/mounts/scripts/checker.py \
  --dr-glob "project/specs/sqt-dr/**/sqt-dr-*.md" --index-marker "index-" \
  --defect-reports project/tests/defect-reports \
  --dr-authority project/traceability/mounts/rules/dr-authority.md \
  --out project/inputs/extracted/sqt-defect-feedback/ai-review-status.json --json
```

五项对账（机械半，run.py 裁决）：**[C1] DEF 数量契约**（§2 明细 = def-ctx 的 failed+errored）/**[C2] R0_KNOWN_FAIL 分流**（@known-fail 已走已知失败挂起，不进阻塞修复）/**[C3] 路由受控值**（责任分类/下一步/根因 ∈ dr-authority 权威全集）/**[C4] §8.1 互斥**（编码修复类不在上游反馈候选节）/**[C5] uncertain 清单**（`待确定` DEF 落留痕供重点审核）。

**② 对照二次纠偏**（语义半，主 agent）：对 [C5] `待确定` 类 DEF 逐条 Read 同目录 `def-*/report.md` 做二次纠偏——只在 §4 判定理由里补证据佐证文本；**路由结论以 route_rule_id 为准，禁止人改状态/分类字段**（def-ctx 预计算值与判定序冲突时 route_rule_id 命中结果为准，原值在 routing_reason 备查）。

**③ ASIL 分类 [AI_MANUAL]**（人工决策点，AI 补判值一律带 `[AI_MANUAL]` 后缀）：

- 经关联 TC.verifies 的 TR-ID：属 `TR-NFR-SAFE-*` 系列 → 读 sqt-tr-nfr §SAFE 分节的 ASIL 列取值；
- TR-FUNC-* / TR-IF-*（无 ASIL 承载列）→ 默认 QM，注明「关联 TR 无 ASIL 承载字段」；
- 信息安全类缺陷 → 追加 `[ESCALATION REQUIRED]`；
- ASIL 全集权威 = sqt-strategy references/rules/sqt-constants.md §0.20（vendor 引用节号，不内联）；脚本自动推断是 TODO，当前由主 agent 补判——**禁止伪装机判**。

**④ 受控补充**（编辑区红线）：仅允许修改——§4 判定理由（requirement_impact 的判定依据）；§8.2~§8.5 的 evidence/命令说明。**禁止改**：表头、章节顺序、ID、状态、受控枚举、KPI 名称、Fix Group 编号。补充内容不得与 `project/traceability/mounts/rules/dr-authority.md`（三字段规范值 + 路由判定序唯一权威）冲突。

**⑤ validate 复检**（收尾硬门，rc≠0 = blocked 停步修正）：

```bash
python3 project/traceability/mounts/scripts/sqt_defect_lifecycle.py validate --sqt-dr <审核对象 SQT-DR 路径>
```

复检 rc 与补充摘要（ASIL 标注数/补充区段计数/纠偏 DEF 数）并入 `project/inputs/extracted/sqt-defect-feedback/ai-review-status.json`；失败按输出 errors 修正后重跑本步，**禁止自评通过**。

**⑥ 台账**：对账五项结论 / uncertain 纠偏数 / ASIL 标注数 / 复检 rc 抄进 step 指标台账；`--summary` 一句话结论后 `--next`。

> 职责边界：本命令是缺陷汇总、证据归类与下游路由命令，禁止为确认 app 责任重复扫描源码、协议全文或需求全文（该禁令仅限分类/路由阶段，不外溢下游修复链——app-coding 修复阶段允许经 wiki 检索契约出处）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/extracted/sqt-defect-feedback/ai-review-status.json; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-defect-feedback \
  --node ai-review --outputs "project/inputs/extracted/sqt-defect-feedback/ai-review-status.json" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-defect-feedback \
  --node ai-review --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
