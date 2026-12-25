# 缺陷报告: {def.id}

> 模板版本: v1.1.0 | 适用范围: SYS-QT / SWE-UT / SWE-IT 各层级自动化测试缺陷反馈
> 使用说明: 本模板为精简版 DEF report；结构化主证据优先来自 def-ctx.json，report.md 保留人工可读证据入口与 sqt-defect-feedback 分类纠偏稳定章节。

---

## 基本信息

| 字段 | 值 |
|------|-----|
| 缺陷 ID | {def.id} |
| 标题 | {def.title} |
| 报告时间 | {report.time} |
| 报告人 | {reporter} |
| 状态 | open |
| 严重度 | {severity} |
| 优先级 | {priority} |
| 缺陷类型 | {def.type} |
| 关联测试用例 | {tc.id} |
| 关联需求 | {requirement.ids} |
| ASIL 等级 | {asil} |

---

## §1 缺陷摘要（Q1: 这是个什么缺陷？）

### 现象描述
{def.summary.phenomenon}

### 责任归属特别说明（AI 增强占位）
{def.summary.responsibility_anchor}

### 期望行为
{def.expected_behavior}

### 实际行为
{def.actual_behavior}

### 失败判据
{def.failure_criterion}

---

## §2 环境与版本（精简）

| 项目 | 值 |
|------|-----|
| 设备/Run | IMEI={run.imei} / run_id={run.id} |
| 被测版本 | {version.app} / commit={version.commit} / branch={version.branch} |
| 测试窗口 | {run.started_at} ~ {run.finished_at} |

---

## §3 复现步骤（Q3: 我怎么复现？）

### 前置条件
1. {precondition.device_online}
2. {precondition.test_env}
3. {precondition.feature_ref}
4. {precondition.tags}

### 复现操作

| 步骤 | 操作 | 期望结果 | 实际结果 |
|------|------|---------|---------|
| 1 | {repro.step.action} | {repro.step.expected} | {repro.step.actual} |
| N | {repro.failure_step} | {repro.step.expected} | {repro.failure_actual} |

### 复现率
本轮 {repro.current_hits}/{repro.current_total} 复现；历史复现次数：{history.count}。

### 最小复现集
{repro.minimal_set}

---

## §4 证据摘要（Q4: 报文/日志里到底发生了什么？）

### 关键日志片段

```log
{evidence.console_slice}
```

### 报文记录

| 时间戳 | 方向 | 总线 | ID | 数据(HEX/JSON) | 说明 |
|--------|------|------|-----|----------------|------|
| {evidence.message.ts} | TX/RX | {evidence.message.bus} | {evidence.message.id} | {evidence.message.data} | {evidence.message.note} |

### 错误码/异常信息

| 错误码 | 含义 | 触发位置 |
|--------|------|---------|
| {evidence.error.code} | {evidence.error.meaning} | {evidence.error.location} |

### 完整日志路径
- 控制台日志: `../logs/console.log`
- 设备日志: `{evidence.device_log_path}`
- 本用例 API/MCP 调用: `{evidence.api_calls_path}`
- 本用例断言: `{evidence.assertions_path}`

---

## §5 初步定位与修复建议

### 显著声明（AI 增强占位）
{def.location.statement_anchor}

### 脚本初步定位（非 enhance 锚点，AI 不得直接改写）
- 根因假设 1: {location.root_cause_hypothesis_1}
- 根因假设 2: {location.root_cause_hypothesis_2}
- 根因假设 3: {location.root_cause_hypothesis_3}

### 建议排查位置
| 模块路径 / 测试资产路径 | 排查方向 |
|-------------------------|----------|
| {module.path} | {module.check_direction} |

### 建议修复方向
1. {fix.direction_1}
2. {fix.direction_2}

### 修复后验证
- 回归用例: {regression.tc_ids}
- 补充用例: {regression.additional_tc}
- 验证环境: {regression.env}

---

## 追溯与反馈字段

| 字段 | 值 |
|------|-----|
| trace_status | {trace.status} |
| trace_gap_reason | {trace.gap_reason} |
| target_root_cause | {root_cause.target} |
| root_cause_confidence | {root_cause.confidence} |
| root_cause_reason | {root_cause.reason} |
| root_cause_signals | {root_cause.signals} |
| recommended_next_action | {recommended.next_action} |
| responsibility_class | {responsibility.class} |
| responsibility_confidence | {responsibility.confidence} |
| responsibility_reason | {responsibility.reason} |
| classification_basis | {classification.basis} |
| module_path | {module.path} |
| requirement_impact.action | {requirement_impact.action} |
| requirement_impact.reason | {requirement_impact.reason} |
| ci_regression_required | {ci.regression_required} |
| regression_tcs | {regression.tc_ids} |
| history_count | {history.count} |
| cluster_id | {cluster.id} |
| cluster_sibling_count | {cluster.sibling_count} |
| closure_evidence.fix_evidence | tbd — 待缺陷修复阶段补充 |
| closure_evidence.verification_evidence | tbd — 待回归验证阶段补充 |
| closure_evidence.close_condition | {closure.close_condition} |

---

## 追溯信息

| 追溯项 | ID |
|--------|-----|
| 测试用例 | {tc.id} |
| 系统需求 | {trace.sys_req_ids} |
| 软件需求 | {trace.swr_ids} |
| 架构模块 | {trace.module_id} |
| 详细设计 | {trace.ddd_id} |
| 变更单 | {trace.cr_id} |
