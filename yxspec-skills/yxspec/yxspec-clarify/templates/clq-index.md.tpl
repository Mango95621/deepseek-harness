# CLQ 全局索引 — 澄清问题目录

**生成时间**：{generated_at}
**CLQ 总数**：{total}
**优先级分布**：blocking={blocking} / important={important} / minor={minor}

---

> **说明**：本索引由 yxspec-clarify 命令的 clq-template 步生成。
> 所有 CLQ 均来源于上游 init 产出的 amb_index.json（共 {amb_count} 条 AMB），
> 规则引擎按 category / 来源分区 / 关键词自动判定 severity。
> **LLM 未参与问题生成**（所有 suggested_question 来自 init 阶段的 worker 输出）。

---
{body}
---

## 与其它文件的关系

| 产物 | 位置 | 说明 |
|---|---|---|
| 原始 AMB | `project/inputs/extracted/init/amb_index.json` | init 阶段产出 |
| CLQ 结构化索引 | `project/inputs/clarify/clq_index.json` | 本阶段主数据源（含 severity / status / answer） |
| 桶级答题模板 | `project/inputs/clarify/batches/clq-batch-*.md` | 分发给负责人填写（每 bucket 一份） |
| parsed/ 副本 | `project/inputs/parsed/**/*.md` | `## Clarification Notes` 段将被原位替换为 `[CLARIFIED: CLQ-xxxx \| ...]` |
| 澄清决策 | `project/inputs/clarify/answered-decisions.md` | 回收段产出，下游 SPEC 生成的最高优先级约束 |
| 最终日志 | `project/traceability/clarify/clarify-log.md` | 回收段收尾产出（幂等覆盖更新） |
