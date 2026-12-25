
> **本步原则**：只做 AI 半——AUTOGEN 两行 marker 原样保留且区间禁预填（机器半归 /yxspec-sqt-script-gen --mode=sync-capability，本流程不得越界渲染）；域划分表以本项目能力手册 §1.2 为唯一依据，禁止照抄旧项目；sidecar 预适配边界：by_service 必登、step_descriptions 默认不动。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage sqt-scaffold --node scaffold-capability \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/traceability/sqt-scaffold/scope.json project/inputs/sqt-scaffold/readiness-summary.json project/specs/sqt-tp/peripheral_skill_capability_api.md; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（3 项）"
```

**策略：manual（step_capability 骨架与手维区，旧子流程 C「AI 半」）** —— Read `project/traceability/mounts/references/step-capability-scaffold-prompt.md`（标准提示词，**执行体**），按其「输入表」与「硬性规则」执行；本流程**只做 AI 半**。

> **分工边界（强制）**：**机器半**（`<!-- AUTOGEN:START/END -->` 区段渲染）由 `/yxspec-sqt-script-gen --mode=sync-capability` 执行，属该流程子流程 B，**本流程不得越界渲染**。

输入按提示词输入表绑定：旧项目 `step_capability.md` 参考 = ``（空 = 无旧项目参考，按提示词规则 3~5 从本项目能力手册重写）；本项目能力手册 = `project/specs/sqt-tp/peripheral_skill_capability_api.md`（重点 §1.2 服务总览）；auto_test 根 = `project/tests/auto_test`；两份 sidecar = `project/tests/auto_test/gen_code/domain_rules.yaml` / `project/tests/auto_test/gen_code/step_descriptions.yaml`。

核心硬规则（其余以提示词正文为准）：AUTOGEN 两行 marker **原样保留且区间禁预填**；前言统计行置初值 + 注记「待 sync-capability 渲染后自动刷新」；域划分表以**本项目**能力手册 §1.2 为准，禁止照抄旧项目；`domain_rules.yaml` 按服务登记 服务→域 映射（`by_service` 必登 / `step_descriptions.yaml` 默认不动）。

**输出报告（必做）**：① 新文件路径与行数；② 域划分表内容（供人工确认与能力手册一致）；③ **机器半前置条件核查**——`project/tests/auto_test/features/steps/*_steps.py` 是否已有 step 文件（无则提示「先落地 steps 代码再跑渲染」）、render 目标 `project/specs/sqt-tp/step_capability.md` 可写性。完成后**建议**用户执行 `/yxspec-sqt-script-gen --mode=sync-capability`（**不自动链入**——该流程 user-only）。

**验收**：逐项过 `project/traceability/mounts/rules/step-capability-manual-acceptance.md`，未过项不得自报完成。

> 若 Read `project/traceability/mounts/references/step-capability-scaffold-prompt.md` 失败或 `project/specs/sqt-tp/peripheral_skill_capability_api.md` 缺失 → **停步上报**（提示词缺失时不得凭记忆生成结构；能力手册缺失时不得凭猜测填域划分表）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/specs/sqt-tp/step_capability.md; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage sqt-scaffold \
  --node scaffold-capability --outputs "project/specs/sqt-tp/step_capability.md" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage sqt-scaffold \
  --node scaffold-capability --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
