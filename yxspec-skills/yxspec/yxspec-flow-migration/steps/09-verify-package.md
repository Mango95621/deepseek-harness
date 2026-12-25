
> **本步原则**：**终审硬门禁不可跳过**：静态与 fixture 验证完成后必须实跑 validator 并保留原始输出，退出码 0（`RESULT: PASS`）——任何 FAIL 先修 target 或审计记录再重跑，**不得用「模型自检通过」替代终审，也不得在 FAIL 状态下宣布迁移完成**。静态 package/hash 与终审通过只产生 `STATIC_PORTED`；`ENTRY_PORTED` 需显式 harness probe、`FLOW_PORTABLE` 需跨 harness E2E——**静态通过不得升级后两者**，不同模型的语义书写差异单独记录，不伪装成确定性或迁移失败。**结论先自查再落盘**：写进审计/治理文档的事实断言（引用计数、命名规则、覆盖范围、样板一致性）先用一条 grep/脚本对仓库现状证伪一遍再落笔。审计目录临时移走/改名后 target smoke 必须照常——target 不得因 contract/manifest/ledger 缺失而改变行为。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage flow-migration --node verify-package \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**gate（前置门控）** —— 本步开始前确认**所需输入**就绪；缺任 → 停步，不得自报完成：

```bash
for p in project/inputs/migration-records; do
  [ -e "$p" ] || { echo "gate: 输入缺失 $p"; exit 1; }
done
echo "gate: 输入就绪（1 项）"
```

**策略：package-validator（target 验证 + 终审门禁）** —— 三段，顺序不可换：① 先跑 source 的 focused baseline；② 在**隔离 fixture** 上验证 target；③ 实跑终审 validator 并留原始输出。

**① 聚焦基线 + ② 隔离 fixture 验证**（口径见 `project/traceability/mounts/references/trace-and-test-checklists.md` §4/§5）。至少覆盖：package/符号链接路径、workspace binding、空/坏输入、正常产物、gate envelope、退出码、阶段顺序、并发/重试上限、停止/确认/提交时机（**仅当 source 存在**）、重复运行与 dirty safety。fixture 骨架照 `project/traceability/mounts/references/fixture-prototype.md`（合成 workspace 清单 + gate rc 序列断言 + 半停止点断言 + 单 worker 注入断言 + 落盘要求 LD-021）。

**随 fixture 验证执行 `project/traceability/mounts/references/genericity-checklist.md` 全部条目**，逐项结论写入 `static-validation.md` 的 `## Genericity` 小节（validator 对该节有结构检查）。

**审计目录隔离性**：把整个审计记录目录临时移出或改名后再次运行 target smoke——target **不能**因为 `flow-contract.json`、manifest 或 ledger 缺失而改变行为。

**③ 终审硬门禁（不可跳过）**：

```bash
python3 project/traceability/mounts/scripts/validate-migration-package.py "steps/commands/<stage>" \
  --contract "project/inputs/migration-records/<target>/flow-contract.json" \
  --legacy-command "<legacy-root>/<旧入口>" \
  --record-root "project/inputs/migration-records/<target>"
```

- 退出码必须为 **0**（输出 `RESULT: PASS`）。任何 FAIL 先修 target 或审计记录再重跑；**不得**用「模型自检通过」替代终审，**不得**在 FAIL 状态下宣布迁移完成。
- `static-validation.md` 必须记录本次 validator 的**退出码**和 FAIL→修复→重跑的过程；没有 validator 证据的 `STATIC_PORTED=complete` 无效。
- 想拿机读结果加 `--json`（`checks[]` 可作台账计数来源）。

**状态三分（不得越级）**：静态 package/hash 与终审通过只产生 `STATIC_PORTED`。`ENTRY_PORTED` 需要显式 harness probe；`FLOW_PORTABLE` 需要跨 harness E2E。未完成的 runtime 状态、授权或 portability 一律保持 pending（留给 audit-deliver 登记），不粉饰成通过。

**结论先自查再落盘**：凡要写进审计/治理文档的事实断言（引用计数、命名规则、覆盖范围、样板一致性），先用一条 grep/脚本对仓库现状**证伪一遍**再落笔；被对抗性 review 发现的可证伪错误属本步失职。

**记录根口径覆盖（强制）**：本步所引参考件（`evidence-templates.md`、`trace-and-test-checklists.md`）里出现的历史审计目录 `<TARGET_SKILL_DIR 所属仓根>/.agents/migration-records/<target>/` **一律按本命令 `record_root` 落位**——即 `project/inputs/migration-records/<target>/`（运行态三分区，§10.4），validator 的 `--record-root` 取同一路径；参考件里那个路径只作溯源。

**完成条件**：全部静态检查与隔离测试有可复核证据；`project/traceability/mounts/references/genericity-checklist.md` 逐项有结论；validator `RESULT: PASS` 已入档 `static-validation.md`（记录字段模板见 `project/traceability/mounts/references/evidence-templates.md`）。

**post（后置门控）** —— 本步完成后确认**产出物**落盘；缺任 → 停步重做，不得自报完成：

```bash
for p in project/inputs/migration-records; do
  [ -e "$p" ] || { echo "post: 产物缺失 $p"; exit 1; }
done
echo "post: 产物就绪（1 项）"
```

**step 快照（全局回溯点）** —— post 通过后把**本步产物**单独提交并打快照 tag（幂等/非仓不停步；回溯用法见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/snapshot-git-checkpoint.py --trace-root project/traceability --stage flow-migration \
  --node verify-package --outputs "project/inputs/migration-records" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage flow-migration \
  --node verify-package --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
