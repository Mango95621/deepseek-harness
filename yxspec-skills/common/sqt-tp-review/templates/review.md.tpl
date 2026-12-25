# {{STAGE_NAME}} 审查报告 / Review Report

**文档编号：** REVIEW-{{STAGE}}-{{YYYY}}-{{NNN}}
**审查对象：** {{SPEC_FILE}}
**审查依据：** {{CHECKLIST_FILE}}
**审查日期：** {{DATETIME:YYYYMMDD hh:mm:ss}}
**审查方式：** AI 预审 + 人工确认
**ASPICE 过程域：** {{ASPICE_PROCESS}}
<!-- machine-readable：下游 gate 逐字解析 final_verdict 行（sqt-case-design / sqt-script-gen /
     swe-integration-verify / swe-coding-verify-pc / sys-arch），勿改格式勿删 -->
final_verdict: {{VERDICT}}

---

## 变更历史

| 版本 | 日期 | 作者 | 变更描述 |
|------|------|------|----------|
| V1.0 | {{DATETIME:YYYYMMDD hh:mm:ss}} | AI Review | 初始审查 |

---

## 1. 审查摘要

| 指标 | 值 |
|------|-----|
| 检查项总数 | {{TOTAL}} |
| 通过（Pass） | {{PASS}} |
| 偏离（Deviation） | {{DEVIATION}} |
| 不适用（N/A） | {{NA}} |
| Major 偏离数 | {{MAJOR_COUNT}} |
| Minor 偏离数 | {{MINOR_COUNT}} |
| **审查结论** | **{{VERDICT}}** |

> 审查结论枚举：
> - **approved** — 全部通过或仅有 Minor 偏离且已确认可接受
> - **conditional** — 存在 Minor 偏离，附条件放行（Major 必须为 0）
> - **rejected** — 存在未关闭的 Major 偏离，不予放行

---

## 2. 检查明细

| 编号 | 类别 | 检查项 | 严重度 | 结果 | 说明 |
|------|------|--------|--------|------|------|
<!-- AI_FILL: 逐项填写 -->

---

## 3. 偏离项明细

> 仅当存在偏离时填写本节。

| 偏离编号 | 检查项编号 | 严重度 | 偏离描述 | AI 建议修正 | 人工判定 |
|----------|-----------|--------|----------|------------|---------|
| DEV-001 | CHK-xxx-xxx | Major/Minor | <!-- AI_FILL --> | <!-- AI_FILL --> | ☐ 接受 / ☐ 豁免(附理由) / ☐ 需修正 |

---

## 4. 放行条件

- [ ] 所有 Major 偏离已关闭或不存在
- [ ] Minor 偏离已逐项确认（接受/豁免/已修正）
- [ ] 技术负责人已签名
- [ ] 审查结论为 approved 或 conditional

---

## 5. 审查签名

| 角色 | 姓名 | 意见 | 签名 | 日期 |
|------|------|------|------|------|
| AI 审查 | Claude | {{VERDICT}} | [AUTO] | {{DATETIME:YYYYMMDD hh:mm:ss}} |
| 技术负责人 | ______ | ☐ approved ☐ conditional ☐ rejected | ______ | ______ |
| 质量负责人 | ______ | ☐ approved ☐ conditional ☐ rejected | ______ | ______ |

---

## 6. 备注

> 审查过程中的补充说明。
