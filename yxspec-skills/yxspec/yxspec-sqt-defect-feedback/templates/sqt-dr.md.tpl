---
spec_id: "sqt-dr-{{spec_id}}"
title: "系统合格性测试缺陷闭环报告"
version: "{{VERSION}}"
date: "{{DATETIME:YYYY-MM-DD HH:mm:ss}}"
status: "draft"
aspice_process: "SUP.8"
derived_from: ["project/tests/defect-reports/*/def-*/report.md", "project/tests/defect-reports/*/DEF-*/report.md"]
---

<!-- 模板书写约定：§1~§8 章节标题与 §8.1~§8.5 子章节标题为「生成工具章节替换锚点」，逐字冻结禁改。
     取值域权威：_sqt-constants.md §0.x；缺陷分类/路由/展示映射权威：sqt-defect-feedback 命令「缺陷分类与字段体系」「路由判定序」节；
     缺陷状态机与生命周期操作速查见 sqt-defect-feedback 命令「缺陷生命周期状态机与操作参考」节。 -->

# 系统合格性测试缺陷闭环报告

## 目录

1. [批次概览](#1-批次概览)
2. [开发定位视图（fix group）](#2-开发定位视图fix-group)
3. [缺陷密度分析](#3-缺陷密度分析)
4. [需求影响状态表](#4-需求影响状态表)
5. [追溯矩阵](#5-追溯矩阵)
6. [ci 回归计划](#6-ci-回归计划)
7. [kpi 汇总](#7-kpi-汇总)
8. [下一步推荐修复命令](#8-下一步推荐修复命令)

## 1. 批次概览

| 指标 | 值 |
|------|-----|
| 文档编号 | sqt-dr-{{spec_id}} |
| 生成时间 | {{DATETIME:YYYY-MM-DD HH:mm:ss}} |
| run id | <!-- AI_FILL --> |
| imei | <!-- AI_FILL --> |
| 总用例 / 通过 / 失败 / 错误 / 跳过 | <!-- AI_FILL --> |
| def 总数 | <!-- AI_FILL --> |
| 输入文档 | <!-- AI_FILL: sqt_tc=N；sqt_tp=N；sys_req=N --> |
| 已关闭 def | <!-- AI_FILL --> |
| 预期失败 def（@known-fail，不进阻塞修复） | <!-- AI_FILL: @known-fail 标签权威见 §0.15，分流规则见 sqt-defect-feedback 路由判定序 R0_KNOWN_FAIL --> |
| 待修复/复测/补证据 def | <!-- AI_FILL: def 总数 − 已关闭 − 预期失败 --> |

## 2. 开发定位视图（fix group）

> 本节「缺陷优先级」列属 `defect_priority` 域（取值 P1-Immediate~P4-Low），权威定义见 `_sqt-constants.md §0.12.2`；「责任分类」列使用中文规范值。

| 修复组 | def列表 | 责任分类 | 缺陷优先级 | 失败模式 | 建议定位链路 | 推荐处理 | 回归TC | 完成条件 |
|--------|---------|----------|--------|----------|--------------|----------|--------|----------|
| fix-grp-001 | def-xxxx | 测试环境/待确定/测试用例/测试脚本/编码修复/UF阻塞 | <!-- AI_FILL: 同组取最高 defect_priority --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | TC-xxx | <!-- AI_FILL --> |

### 2.N <!-- AI_FILL: responsibility_class 中文展示；N 从 1 开始按 fix group 出现顺序连续编号，不得重复 -->

#### fix-grp-001：<!-- AI_FILL: 失败模式 -->

| def列表 | tc-id | 缺陷id | 缺陷优先级 | 严重度 | 状态 | 现象摘要 | target_root_cause | def报告位置 | 下一步 | 闭环证据 |
|---------|-------|--------|--------|--------|------|----------|-------------------|-------------|--------|----------|
| def-xxxx | TC-xxx | {{SPEC_ID}}-def-0001 | <!-- AI_FILL: 取自 def-ctx.json defects[].def_priority（P1-Immediate~P4-Low，defect_priority 域 §0.12.2，由 severity 推导）；与 tc_priority(P0~P3，§0.12.1) 是独立 P 体系，禁跨域映射 --> | <!-- AI_FILL: 取自 def-ctx.json defects[].severity（Critical/Major/Minor/Trivial，defect_severity 域 §0.21，由 tc_priority 推导） --> | <!-- AI_FILL: defect_status 域 open/assigned/fixing/fixed/verified/closed/reopened，权威见 §0.22 --> | <!-- AI_FILL --> | `<!-- AI_FILL: project/tests/defect-reports/.../report.md -->` | <!-- AI_FILL: next_action 中文展示 --> | <!-- AI_FILL: closure evidence or n/a --> |

### 2.N+1 分类统计与根因分布

| 责任分类 | 数量 | 代表 def | 处理路径 |
|----------|------|----------|----------|
| UF阻塞 | <!-- AI_FILL --> | <!-- AI_FILL --> | 等待 UF 关闭后重新分流 |
| 测试环境 | <!-- AI_FILL --> | <!-- AI_FILL --> | 环境修复/复测 |
| 待确定 | <!-- AI_FILL --> | <!-- AI_FILL --> | 补证据/人工 triage |
| 测试用例 | <!-- AI_FILL --> | <!-- AI_FILL --> | 反馈 SQT-TC / sqt_case_design |
| 测试脚本 | <!-- AI_FILL --> | <!-- AI_FILL --> | 修复测试脚本 / sqt-script-gen |
| 编码修复 | <!-- AI_FILL --> | <!-- AI_FILL --> | app-coding 编码修复 |

| target_root_cause | 数量 | 占比 |
|-------------------|------|------|
| 协议/字段问题 | <!-- AI_FILL --> | <!-- AI_FILL --> |
| 业务逻辑问题 | <!-- AI_FILL --> | <!-- AI_FILL --> |
| 测试环境问题 | <!-- AI_FILL --> | <!-- AI_FILL --> |
| 需求/协议歧义 | <!-- AI_FILL --> | <!-- AI_FILL --> |

<!-- 禁止：§2 中禁止生成 `### 2.x app-coding 推荐入口` 小节；所有 app-coding 推荐唯一合法位置为 §8.2 -->

## 3. 缺陷密度分析

### 3.1 总体 TC 失败率

| 总TC数 | 失败TC数 | 失败率 |
|--------|----------|--------|
| <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |

### 3.2 模块 TC 失败率

| 模块 | 模块路径 | 模块TC数 | 模块失败TC数 | 模块失败率 |
|------|----------|----------|--------------|------------|
| <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |

### 3.3 失败模块率

| 项目总模块数 | 本轮测试模块数 | 失败模块数 | 失败模块率 |
|--------------|----------------|------------|------------|
| <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |

## 4. 需求影响状态表

| 缺陷id | tc-id | requirement_impact.action | 判定理由 | upstream_stage | target_root_cause |
|--------|-------|---------------------------|----------|----------------|-------------------|
| {{SPEC_ID}}-def-0001 | TC-xxx | <!-- AI_FILL: none/stale/review_required --> | <!-- AI_FILL --> | <!-- AI_FILL: none/sys_analysis/swe_analysis/sqt_case_design/... --> | <!-- AI_FILL --> |

## 5. 追溯矩阵

| 来源 def | 缺陷id | tc id | 责任模块 | 模块路径(app_src代码模块目录) | trace_status | trace_gap_reason |
|----------|--------|-------|----------|------------------------------|--------------|------------------|
| def-xxxx | {{SPEC_ID}}-def-0001 | TC-xxx | <!-- AI_FILL --> | <!-- AI_FILL: 仅允许 project/source/app_src/... 或 TBD — 待人工确认 --> | <!-- AI_FILL: complete/partial/missing --> | <!-- AI_FILL --> |

## 6. ci 回归计划

> ci 状态（`ci_status` 域 planned/active/verified/reopened/enforced/skipped/retired，权威见 `_sqt-constants.md §0.23`）；ci 要求（`ci_regression_required` 域 required/skipped，权威见 sqt-defect-feedback 命令「缺陷分类与字段体系」节，登记见 §0.24 块3）。

| 缺陷id | tc-id | ci 状态 | ci 要求 | 证据状态 |
|--------|-------|---------|---------|----------|
| {{SPEC_ID}}-def-0001 | TC-xxx | planned | required | n/a |

## 7. kpi 汇总

| KPI | 当前值 | 目标值 | 状态 |
|-----|--------|--------|------|
| def追溯链完整率 | <!-- AI_FILL --> | 100% | <!-- AI_FILL --> |
| 四类根因分类覆盖率 | <!-- AI_FILL --> | 100% | <!-- AI_FILL --> |
| 责任分类覆盖率 | <!-- AI_FILL --> | 100% | <!-- AI_FILL --> |
| 需求影响标记率 | <!-- AI_FILL --> | 100% | <!-- AI_FILL --> |
| 缺陷闭环率 | <!-- AI_FILL --> | ≥95% | <!-- AI_FILL --> |
| ci回归沉淀率 | <!-- AI_FILL: n/a 或百分比 --> | 100% | <!-- AI_FILL: n/a/pass/fail --> |

## 8. 下一步推荐修复命令

### 8.1 上游反馈候选命令

- <!-- AI_FILL: 当 requirement_impact.action=stale/review_required 或 upstream_stage != none 时，输出 `/yxspec:feedback create --from sqt_defect_feedback --to <stage> --severity <blocking|major|minor|advisory> --issue-type <missing|ambiguous|conflict|trace_gap|contract_gap|stale_input|wrong_level|protocol_gap|other> --title "..." --origin-command /yxspec:sqt-defect-feedback --origin-artifact <SQT-DR> --evidence "..."`；无候选时写“无” -->

### 8.2 app-coding 推荐入口

执行约束：app-coding 必须按本节 def-id 列表逐项读取 §2 明细表 `def报告位置` 指向的 `report.md`，并结合同目录 `def-ctx.json`、`api_calls.jsonl`、`assertions.json`、设备日志自行提取单 DEF 的报文/字段/日志细节；SQT-DR 不重复展开单 DEF 证据字段。

- <!-- AI_FILL: `fix-grp-xxx`: `/app-coding 基于 <SQT-DR>，优先修复 fix-grp-xxx（def列表）。失败模式：... 建议定位链路：... 处理要求：... 完成条件：...` -->

### 8.3 缺陷生命周期状态更新命令

开发完成 app-coding 修复后，按 DEF 或 fix group 更新缺陷生命周期状态：

- 修复开始：`/yxspec:sqt-defect-feedback update --def <DEF-ID> --event fix_start --sqt-dr <SQT-DR> --summary "开始修复 <fix-grp-ID>"`
- 修复完成：`/yxspec:sqt-defect-feedback update --def <DEF-ID> --event fix_pass --sqt-dr <SQT-DR> --commit <commit-id> --build-result pass --build-log <build-log> --summary "<fix-grp-ID> 修复完成"`
- 修复失败：`/yxspec:sqt-defect-feedback update --def <DEF-ID> --event fix_fail --sqt-dr <SQT-DR> --build-result fail --build-log <build-log> --summary "修复失败原因"`
- 补证据：`/yxspec:sqt-defect-feedback backfill --def <DEF-ID> --sqt-dr <SQT-DR> --evidence-file <补充证据>`

### 8.4 测试复测与关闭命令

测试人员读取本章最新状态后执行复测：

- 修复状态为 `fixed` 且 ci 状态为 `active`：`/yxspec:sqt-auto-test --retest-tc=<TC-ID[,...]> --device=<profile>`（原子复测，仅跑受影响 TC，多个用逗号）
- 环境假失败裸复测通过：`/yxspec:sqt-defect-feedback update --def <DEF-ID> --event triage_pass --sqt-dr <SQT-DR> --report <retest-batch-dir> --summary "裸复测通过，环境假失败"`
- 回归通过：`/yxspec:sqt-defect-feedback update --def <DEF-ID> --event regression_pass --sqt-dr <SQT-DR> --report <retest-batch-dir> --summary "回归通过"`
- 回归失败：`/yxspec:sqt-defect-feedback update --def <DEF-ID> --event regression_fail --sqt-dr <SQT-DR> --report <retest-batch-dir> --failure-signature "<失败签名>" --summary "回归失败"`
- 关闭确认：`/yxspec:sqt-defect-feedback close --def <DEF-ID> --sqt-dr <SQT-DR> --evidence-file <关闭确认记录> --summary "缺陷关闭"`

### 8.5 闭环执行顺序

1. 若 `8.1 上游反馈候选命令` 存在候选，负责人先执行对应 `/yxspec:feedback create`，明确上游需求/接口/用例口径后再闭环相关 DEF。
2. 开发按 `8.2 app-coding 推荐入口` 执行对应 fix-grp 修复。
3. 开发验证编译和基础证据后，按 `8.3` 将 DEF 状态更新为 `fixed`，同步刷新本章下一步推荐。
4. 测试读取最新 SQT-DR；若 DEF 已 fixed / CI active，按 `8.4` 执行 `/yxspec:sqt-auto-test` 回归。
5. 测试回归通过后更新为 `verified`，项目负责人确认后执行 close，ci 状态进入 `enforced`。
6. 若回归失败，状态更新为 `reopened`，回到 `8.2` 重新派发修复。
