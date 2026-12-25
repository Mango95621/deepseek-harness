# {{SPEC_ID}}-TS-IT — 集成测试规范 (TS-IT)

**文档编号：** {{SPEC_ID}}-TS-IT
**项目名称：** {{PROJECT_NAME}}
**版本：** {{VERSION}}
**日期：** {{DATETIME:YYYYMMDD hh:mm:ss}}
**ASPICE过程：** SWE.5
**作者：** {{AUTHOR}}
**父文档：** {{PARENT_ID}} (SW-ARCH)
**状态：** Draft

---

## 变更历史 / Change History

| 版本 | 日期 | 作者 | 变更描述 |
|------|------|------|----------|
| {{VERSION}} | {{DATETIME:YYYYMMDD hh:mm:ss}} | {{AUTHOR}} | 初始版本 |

---

## 1. 测试目的与范围 / Purpose and Scope

<!-- AI_FILL: 明确模块间接口、核间通信、时序逻辑的集成验证范围 -->

**测试范围：**
- 被测接口：<!-- AI_FILL: 列出所有被测接口ID（来自 SW-ARCH / SW-IF） -->
- 集成策略：<!-- AI_FILL: 自底向上 / 自顶向下 / 大爆炸 / 三明治 -->
- 排除范围：<!-- AI_FILL -->

---

## 2. 测试环境 / Test Environment

### 2.1 硬件环境 / Hardware Environment

| 项目 | 描述 |
|------|------|
| 测试平台 | <!-- AI_FILL: 例如 HIL台架 / 目标板 / 仿真器 --> |
| ECU型号 | <!-- AI_FILL --> |
| 外部激励设备 | <!-- AI_FILL: CAN卡 / 信号发生器 --> |
| 电源 | <!-- AI_FILL --> |

### 2.2 软件环境 / Software Environment

| 项目 | 版本 | 说明 |
|------|------|------|
| 固件版本 | <!-- AI_FILL --> | <!-- AI_FILL --> |
| 测试框架 | <!-- AI_FILL: CANoe / CAPL / Python-CAN --> | <!-- AI_FILL --> |
| 仿真工具 | <!-- AI_FILL --> | <!-- AI_FILL --> |
| 日志工具 | <!-- AI_FILL --> | <!-- AI_FILL --> |

### 2.3 测试拓扑图 / Test Topology

```mermaid
graph TD
    TC[测试控制器] -->|CAN/LIN/SPI| DUT[被测ECU]
    DUT -->|内部接口| M1[模块A]
    DUT -->|内部接口| M2[模块B]
    M1 <-->|集成接口| M2
    TC -->|监控| LOG[日志采集]
```

---

## 3. 测试策略 / Test Strategy

| 集成层级 | 测试对象 | 重点关注 | 验证方法 |
|----------|----------|----------|----------|
| L1 子系统内 | 模块间接口 | 接口协议正确性 | 黑盒/白盒 |
| L2 子系统间 | 跨子系统通信 | 时序、数据一致性 | 协议分析 |
| L3 系统级 | 整机功能联调 | 端到端功能 | 场景测试 |

---

## 4. 集成测试矩阵 / Integration Test Matrix

| 用例ID | 测试对象(模块组) | 接口ID | 测试类型 | 执行步骤 | 期望结果 | 实际结果 | 状态 |
|--------|-----------------|--------|----------|----------|----------|----------|------|
| {{SPEC_ID}}-IT-{{GRP_ID}}-001 | <!-- AI_FILL --> | {{PARENT_ID}}-IF-001 | 正常流 | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | Pending |
| {{SPEC_ID}}-IT-{{GRP_ID}}-002 | <!-- AI_FILL --> | {{PARENT_ID}}-IF-001 | 异常注入 | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | Pending |
| {{SPEC_ID}}-IT-{{GRP_ID}}-003 | <!-- AI_FILL --> | {{PARENT_ID}}-IF-002 | 边界压力 | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | Pending |

---

## 5. 测试结果汇总 / Test Result Summary

### 5.1 执行统计 / Execution Statistics

| 统计项 | 数量 |
|--------|------|
| 计划用例总数 | <!-- AI_FILL --> |
| 已执行用例数 | <!-- AI_FILL --> |
| 通过用例数 | <!-- AI_FILL --> |
| 失败用例数 | <!-- AI_FILL --> |
| 阻塞用例数 | <!-- AI_FILL --> |
| 通过率 | <!-- AI_FILL -->% |

### 5.2 接口覆盖率 / Interface Coverage

| 接口ID | 接口描述 | 用例数 | 覆盖状态 |
|--------|----------|--------|----------|
| {{PARENT_ID}}-IF-001 | <!-- AI_FILL --> | <!-- AI_FILL --> | ✅/❌ |

---

## 6. 测试报告结构 / Test Report Structure

### 6.1 回归测试记录 / Regression Test Record

| 测试轮次 | 执行日期 | 版本 | 通过率 | 主要问题 | 结论 |
|----------|----------|------|--------|----------|------|
| Round-1 | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL -->% | <!-- AI_FILL --> | Pass/Fail |

---

## 7. 问题记录 / Issue Log

| 问题ID | 关联用例ID | 接口ID | 问题描述 | 严重级别 | 发现日期 | 负责人 | 状态 | 解决日期 |
|--------|------------|--------|----------|----------|----------|--------|------|----------|
| IT-BUG-001 | {{SPEC_ID}}-IT-{{GRP_ID}}-001 | <!-- AI_FILL --> | <!-- AI_FILL --> | Critical/Major/Minor | {{DATETIME:YYYYMMDD hh:mm:ss}} | <!-- AI_FILL --> | Open/Fixed | <!-- AI_FILL --> |

---

## 8. 追溯矩阵 (SW-ARCH → IT) / Traceability Matrix

| SW-ARCH 接口ID | 集成测试用例ID | 验证方法 | 覆盖状态 |
|----------------|----------------|----------|----------|
| {{PARENT_ID}}-IF-001 | {{SPEC_ID}}-IT-{{GRP_ID}}-001 | 集成测试 | ✅已覆盖 |
| {{PARENT_ID}}-IF-002 | {{SPEC_ID}}-IT-{{GRP_ID}}-002 | 集成测试 | ⏳待覆盖 |
