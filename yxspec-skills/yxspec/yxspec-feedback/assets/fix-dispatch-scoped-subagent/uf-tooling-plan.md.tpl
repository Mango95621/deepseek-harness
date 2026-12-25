# TOOLING-FIX-PLAN {{UF_ID}} — 强制人工审核门（root_cause_layer=tooling）

```text
[TOOLING-FIX-PLAN] {{UF_ID}} 需人工审核（root_cause_layer=tooling）
- 修复目标：<生成器定义文件清单>
- 根因推理：<为何是生成器系统性缺陷而非单条产物>
- 逐文件计划：
    1. <file> | 改：<章节/规则/指令> | 前→后：<要点>
- 爆炸半径：<引用/依赖该资产的 agent/command/skill 及外溢评估>
- 预期效果：<修正后下次生成应不再复现的判定>
- 计划文件：project/feedback/plans/{{UF_ID}}-fix-plan.md
- 当前状态保持：{{STATUS}}（未流转，未改任何文件）
请审核：批准执行 / 驳回 / 要求修改计划
```

## 工单

| 项 | 值 |
|---|---|
| UF ID | `{{UF_ID}}` |
| 当前状态 | `{{STATUS}}` |
| 发现阶段（origin.stage） | `{{ORIGIN_STAGE}}` |
| 责任上游阶段（upstream.stage） | `{{UPSTREAM_STAGE}}` |
| UF 文件 | `{{UF_PATH}}` |
| tooling 目标（待修生成器定义文件） | 见下 |

{{TOOLING_TARGETS}}

## 待人工填写（逐目标文件）

1. **改什么**：目标文件 + 拟修改的具体章节/规则/指令/模板段落 + 修改前后要点。
2. **为什么**：从 UF 证据到「该生成器系统性产出此缺陷」的根因推理。
3. **爆炸半径**：grep 还有哪些 agent/command/skill 引用或依赖这些资产（被软链、被流水线 spawn、
   被其它命令 Read），评估改动外溢影响。
4. **预期效果**：修正后生成器**下次运行应不再复现**该缺陷的判定方式。

> 批准前：**不触碰任何工具文件、状态不流转**。
> 批准后：人工按计划编辑工具文件 → `git diff` 确认真实改动 → 跑 uf-fix 记账档（record 槽）
> 带 `--plan-summary "<计划要点>"` / `--plan-approved-at <批准时间>` 落 `fixed`。
> 驳回/要求改计划：不动文件、不流转，修订本计划后重新 HALT。
