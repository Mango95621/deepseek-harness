
> **本步原则**：**来源强制**：只能从 v2 模板复制后填充（schema `yxspec-flow-contract/v2`），**不得自造 schema 或省略段落**——validator 的 required keys / schema 校验是格式守门员，自造格式在终审直接 FAIL。**项目绑定守门必须实例化**：顶层 `project_binding_tokens` 列出本项目专名（客户名、产品型号、项目 slug 等，≥2 字符；匹配前做 NFKC 归一）；tokens 留空数组 = 门 **inactive**（无拦截力，可区分「门通过」与「门未运行」，但迁移器**不得留空了事**）。contract 是审计件：target 运行时不得引用它。

## 会话台账（Step级）

**step 指标台账** —— post 通过后**必须**追加一行（append-only；停步也照记；字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/ledger-step.py --trace-root project/traceability --stage flow-migration --node contract-assemble \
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

**策略：assemble（flow contract 装配）** —— 从 `project/traceability/mounts/references/flow-contract.template.json` **复制后**按 source 事实填充，落 `project/inputs/migration-records/<target>/flow-contract.json`（schema `yxspec-flow-contract/v2`）。它是终审 validator 的必需输入（`--contract`），也是审计记录的一件。

- **不得自造 schema、不得省略段落**：required keys = `schema / flow / roots / source / target / invocation / authority / dispatch / phases / gates / artifacts / status`；`phases[]` 每项 required = `id / name / workers / inputs / outputs / gates / user_decisions / completion_criteria`。按盘点记录（component-map / behavior-ledger / data-flow）与三 manifest 逐段填实；缺哪段就回上游步补，不许留空壳。
- `roots.repository` = 本仓根（`.`，单仓基线：宿主 cwd 即仓根）；`roots.target_skill_root` = `<steps/commands>/<stage>`。validator 会校验 `records.target_skill_root` 与实参 `skill_dir` 一致。
- `source.baseline.revision` 取自 baseline-freeze 步的 `source-baseline.json`；`source.entrypoint` 指旧世界真实入口（validator 校验 `legacy.command_preserved`：入口仍在、且在冻结 revision 可取字节）。

**项目绑定守门（project_binding）——必须实例化，不得留空**：顶层 `project_binding_tokens` 列出本项目专名（客户名、产品型号、项目 slug 等，≥2 字符；匹配前做 NFKC 归一）。validator 扫 target 全部运行时文件的**正文与文件相对路径**：顶层 prompts 目录下的 *.md 命中属 faithful source 事实（豁免）；`transformation: byte-identical` 的 manifest 条目同样豁免（validator 交叉校验 source_hash == canonical/target_hash 与 source≠target 反自指，谎报即 FAIL）；控制面（SKILL.md / adapted scripts / templates / rules）命中在新记录为**硬 FAIL**。tokens 留空数组时守门 **inactive**——审计仍会显式输出 `gate inactive` 行（可区分「门通过」与「门未运行」），但**无拦截力，迁移器不得留空了事**。

- **记录根口径覆盖（强制）**：模板里的 `migration_record_root`（旧形 `<repository-root>/.agents/migration-records/<target-skill-name>`）**填新架构落点**：`project/inputs/migration-records/<target>`（项目仓内、运行态三分区；旧 `.agents/` 落点已按 §10.4 清零）。模板内其余旧世界字面只作溯源示例，不得原样填进 target 或 contract 的运行期字段。

**幂等**：contract 已存在且各段 hash 与上游记录一致 → 跳过；上游记录变了（如补登裁决、重算 manifest hash）→ 整份重装配（不做局部打补丁，防段间口径漂移）。

**完成条件**：`flow-contract.json` 落盘、required keys/schema 齐备、`project_binding_tokens` 已实例化（或显式声明 gate inactive 并给出理由），且 `roots.target_skill_root` 指向本轮 target。字段模板与清单见 `project/traceability/mounts/references/evidence-templates.md`。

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
  --node contract-assemble --outputs "project/inputs/migration-records" --repo "" \
  --tag True --tag-prefix "yxspec"
```

**失败埋点（on-failure 协议）** —— 本步**任何失败先记 fault 再停步**（不记就停 = 丢现场；severity/字段纪律与可选参数见总纲 §步协议）：

```bash
python3 project/traceability/mounts/scripts/fault-capture.py record --trace-root project/traceability --stage flow-migration \
  --node contract-assemble --phase <gate|execute|post|dispatch|other> \
  --category <gate_missing_input|exec_error|post_missing_output|contract_mismatch|env_dep|prose_ambiguity|other> \
  --rc <失败命令退出码，机械抄> --repro "<可重放的失败命令行，机械抄>" \
  --evidence "<错误输出头几行/缺失路径，机械抄>"
```

> 本步收尾（台账/快照/埋点）按总纲「## 步协议」执行，收尾命令在同一轮响应中一并提交；未按协议收尾 = 本步未完成。
