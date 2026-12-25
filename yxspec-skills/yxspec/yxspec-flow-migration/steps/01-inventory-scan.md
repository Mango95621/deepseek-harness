
> **本步原则**：旧世界只读：旧角色目录（通常 `project/traceability/mounts/prompts/`）只是 source location——不创建新的全局角色目录，不向 target 复制旧载体；路径名以目标仓库事实为准，**不从示例猜测**。每个旧 live 组件必须有 source path + 调用证据 + 初步 target 映射；无法证明调用闭包的项标 **blocker**，不用邻近文件推断，也不标 verified。参考件只从本步策略 assets 的相对路径加载（本包自包含），不向目标仓库寻找另一套迁移规范。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage flow-migration --node inventory-scan \
  --action "<策略标识，<capability>/<impl>>" \
  --in <输入规模> --out <产出规模> --skipped <跳过数> --retry <重试数> --error <失败数> \
  --summary "<一句话 + 关键计数>"
```

**策略：component-inventory（旧世界事实源盘点）** —— 迁移第一步：**只读**地把旧入口的真实控制流盘成四份审计记录，落 `project/inputs/migration-records/<target>/`（`<target>` = 本轮要迁的 flow/stage 名，由用户给出）。这四份是本命令后续所有步骤唯一的事实基线。

边界与路径绑定全文先读 `project/traceability/mounts/references/standalone-contract.md`；记录字段模板见 `project/traceability/mounts/references/evidence-templates.md`（`## component-map.md`、`## Behavior ledger` 两节）；盘点口径见 `project/traceability/mounts/references/trace-and-test-checklists.md`（§1 组件清单 / §2 行为账本 / §3 数据流表 / §4 聚焦测试矩阵）。

1. **解析旧世界实际存在的入口、pipeline、角色、脚本、配置、模板、上游/最终产物与测试**。旧角色目录通常 `project/traceability/mounts/prompts/`，但它只是 source location——**不创建新的全局角色目录，不向 target 复制旧载体**。路径名以目标仓库事实为准，**不从示例猜测**。
2. **逐组件记录**：入口调用链、每个 worker 的 prompt 与返回状态、脚本的 CLI/退出码/读写、副作用、门禁、并发、重试、人工决策、停止与提交时机。
3. 落四份记录：`component-map.md`（组件 + source path + 初始 target 映射）、`behavior-ledger.md`、`data-flow.md`、`focused-test-matrix.md`。

```bash
# 只读盘点（示例取数；结果写审计记录，绝不落 project/ 之外）
ls -1 "<legacy-root>"
grep -rn "Agent(\|subagent\|spawn" "<legacy-root>" --include=*.md --include=*.py | head -50
python3 -c "import pathlib,sys;r=pathlib.Path(r'<legacy-root>');print(sum(1 for p in r.rglob('*') if p.is_file()))"
```

- **blocker 优先于完整**：无法证明调用闭包、workspace 不唯一、来源不明 → 在记录里标 **blocker** 并继续盘点其余部分；**不许**用邻近文件推断、不许复制一份「临时正确」的实现、不许把缺失证据标成 verified。
- **source 与决策冲突**：若 source 事实与裁决登记表（`project/traceability/mounts/references/locked-decisions.md`）冲突 → **停并报告冲突本身**，不自行改决策、不改 source。
- **幂等**：重跑只覆盖本命令自己写的四份记录，不动旧世界一个字节。
- **记录根口径覆盖（强制）**：本步所引参考件（`standalone-contract.md`、`trace-and-test-checklists.md`）里出现的历史审计目录 `<TARGET_SKILL_DIR 所属仓根>/.agents/migration-records/<target>/` **一律按本命令 `record_root` 落位**——即 `project/inputs/migration-records/<target>/`（新架构运行态三分区，拆分准则 §10.4）。参考件里那个路径只作溯源，**不是**运行期落点；`MIGRATION_RECORD_DIR` 类变量一律取本 cell config 的值。

**完成条件**：`project/inputs/migration-records/<target>/` 下 `component-map.md`、`behavior-ledger.md`、`data-flow.md`、`focused-test-matrix.md` 均落盘，且**每个旧 live 组件**都有 source path、调用证据、初步 target 映射；无法证明的项已列 blocker。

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
  --node inventory-scan --outputs "project/inputs/migration-records" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage flow-migration \
  --node inventory-scan --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
