---
schema: "yxspec.upstream-feedback/v1"
feedback_id: "UF-{{YYYYMMDD}}-{{NNN}}"
title: "{{TITLE}}"
status: "open"
severity: "{{SEVERITY:blocking|major|minor|advisory}}"
created_at: "{{DATETIME:YYYY-MM-DD HH:mm:ss}}"
updated_at: "{{DATETIME:YYYY-MM-DD HH:mm:ss}}"
origin:
  stage: "{{ORIGIN_STAGE}}"
  command: "{{ORIGIN_COMMAND}}"
  artifact: "{{ORIGIN_ARTIFACT}}"
  anchors: []
  evidence_summary: "{{EVIDENCE_SUMMARY}}"
upstream:
  stage: "{{UPSTREAM_STAGE}}"
  command: "{{UPSTREAM_COMMAND}}"
  artifacts: []
  item_ids: []
  issue_type: "{{ISSUE_TYPE:missing|ambiguous|conflict|trace_gap|contract_gap|stale_input|wrong_level|protocol_gap|other}}"
  root_cause_layer: "{{ROOT_CAUSE_LAYER:artifact|tooling}}"
  tooling_targets: []
downstream:
  blocked_stages: []
  blocked_artifacts: []
  validation_command: "{{VALIDATION_COMMAND}}"
fix:
  fixed_at: ""
  fixed_by_command: ""
  fixed_artifacts: []
  summary: ""
  related_cr_id: ""
  plan_approved_at: ""
  plan_summary: ""
verification:
  verified_at: ""
  verified_by_command: ""
  evidence: []
  result: ""
---

# Upstream Feedback {{feedback_id}} — {{TITLE}}

## 1. 反馈基本信息

| 字段 | 值 |
|------|----|
| Feedback ID | {{feedback_id}} |
| 标题 | {{TITLE}} |
| 状态 | open |
| 严重度 | {{SEVERITY}} |
| 问题类型 | {{ISSUE_TYPE}} |
| 根因层级 | {{ROOT_CAUSE_LAYER}}（artifact=数据产物错 / tooling=command/skill/agent 生成器错） |
| 发现阶段 | {{ORIGIN_STAGE}} |
| 上游责任阶段 | {{UPSTREAM_STAGE}} |
| 创建时间 | {{DATETIME:YYYY-MM-DD HH:mm:ss}} |
| 最近更新时间 | {{DATETIME:YYYY-MM-DD HH:mm:ss}} |

## 2. 问题描述

### 2.1 问题摘要

{{EVIDENCE_SUMMARY}}

### 2.2 不能本地修复的原因

{{WHY_NOT_LOCAL_FIX}}

### 2.3 期望上游修复结果

> 描述上游产物应补充、修正或澄清的内容；修复后下游应能恢复的门禁或产物生成动作。
>
> **若 `root_cause_layer=tooling`**：此处改为记录待修的 command/skill/agent 文件（见 `upstream.tooling_targets`）应如何修正其指令/模板/规则，以及修正后**生成器在下次运行时应不再复现该缺陷**的期望行为。被坏工具污染的既有下游产物，其重生不在本 UF 的 fix 内完成（留给 verify 重跑或后续阶段）。

## 3. 证据

| 来源 | 位置 / 锚点 | 证据 |
|------|-------------|------|
| {{ORIGIN_ARTIFACT}} | {{ORIGIN_ANCHOR}} | {{EVIDENCE_SUMMARY}} |

## 4. 影响分析

| 影响对象 | 路径 / 阶段 | 影响说明 |
|----------|-------------|----------|
| 阻塞阶段 | {{BLOCKED_STAGE}} | {{BLOCKING_REASON}} |
| 阻塞产物 | {{BLOCKED_ARTIFACT}} | {{BLOCKING_REASON}} |

## 5. 上游修复记录

> `root_cause_layer=tooling` 时，`fixed_artifacts` 为被修改的 command/skill/agent 文件；`plan_approved_at` 为人工批准 tooling 修改计划的时间，`plan_summary` 为计划要点。

| fixed_at | fixed_by_command | fixed_artifacts | plan_approved_at | related_cr_id | summary |
|----------|------------------|-----------------|------------------|---------------|---------|
| | | | | | |

## 6. 下游验证记录

| verified_at | verified_by_command | result | evidence | summary |
|-------------|---------------------|--------|----------|---------|
| | | | | |

## 7. 状态流转历史

| 时间 | from | to | 命令 | 说明 |
|------|------|----|------|------|
| {{DATETIME:YYYY-MM-DD HH:mm:ss}} | - | open | /yxspec:feedback create | 正式登记上游反馈 |

## 8. 追溯链

```text
{{ORIGIN_STAGE}}: {{ORIGIN_ARTIFACT}}
  └── feedback {{feedback_id}} ({{ISSUE_TYPE}} / {{SEVERITY}})
        ├── root_cause_layer: {{ROOT_CAUSE_LAYER}}
        ├── upstream: {{UPSTREAM_STAGE}} {{UPSTREAM_ARTIFACT}}
        ├── upstream items: {{UPSTREAM_ITEM_IDS}}
        ├── tooling targets: {{TOOLING_TARGETS}}
        ├── blocked: {{BLOCKED_STAGE}} {{BLOCKED_ARTIFACT}}
        └── validation: {{VALIDATION_COMMAND}}
```

## 9. 下一步操作建议（Next Actions）

> 本节命令随 UF 落盘，复制即可推进状态机：`open` →(fix)→ `fixed` →(verify pass)→ `closed`。
> 「当前下一步」块由 `/yxspec:feedback fix|verify` 在每次状态流转时自动刷新（勿手工改 `NEXT-ACTION` 标记内内容）。

<!-- NEXT-ACTION:BEGIN -->
**▶ 当前下一步（status=open）**：上游修复完成后执行 —— 落 fixed

```bash
/yxspec:feedback fix {{feedback_id}}
```
<!-- NEXT-ACTION:END -->

### 命令清单

| 时机 | 命令 |
|------|------|
| 修复完成·自动派发（默认执行档，scoped 修复 {{UPSTREAM_STAGE}}） | `/yxspec:feedback fix {{feedback_id}}` |
| 修复完成·人工已修仅记账 | `/yxspec:feedback fix {{feedback_id}} --record-only --fixed-by-command "{{UPSTREAM_COMMAND}}" --fixed-artifact "{{UPSTREAM_ARTIFACT}}" --summary "<一句话修复摘要：修复了 {{UPSTREAM_ITEM_IDS}}>"` |
| 修复后验证（重跑 `{{VALIDATION_COMMAND}}`，pass→closed / fail→verify_failed） | `/yxspec:feedback verify {{feedback_id}}` |
| 查看状态与历史 | `/yxspec:feedback status {{feedback_id}}` |
| 关闭（已验证通过或有明确关闭原因） | `/yxspec:feedback close {{feedback_id}}` |
