# {{SPEC_ID}}-TS-UT — 单元测试规范 (TS-UT)

**文档编号：** {{SPEC_ID}}-TS-UT
**项目名称：** {{PROJECT_NAME}}
**版本：** {{VERSION}}
**日期：** {{DATETIME:YYYYMMDD hh:mm:ss}}
**ASPICE过程：** SWE.4
**作者：** {{AUTHOR}}
**父文档：** {{PARENT_ID}}
**状态：** Draft

---

## 变更历史 / Change History

| 版本 | 日期 | 作者 | 变更描述 |
|------|------|------|----------|
| {{VERSION}} | {{DATETIME:YYYYMMDD hh:mm:ss}} | {{AUTHOR}} | 初始版本 |

---

## 1. 测试目的与范围 / Purpose and Scope

<!-- AI_FILL: 明确针对各被测模块的单元级验证逻辑，覆盖语句/分支/MC/DC 等覆盖率指标 -->

**测试范围：**
- 被测模块：<!-- AI_FILL: 列出所有被测模块ID -->
- 排除范围：<!-- AI_FILL: 说明不纳入单元测试的模块及原因 -->

---

## 2. 测试环境 / Test Environment

### 2.1 硬件环境 / Hardware Environment

| 项目 | 描述 |
|------|------|
| 测试平台 | <!-- AI_FILL: 例如 PC仿真 / HIL台架 / 目标板 --> |
| 处理器 | <!-- AI_FILL --> |
| 内存配置 | <!-- AI_FILL --> |
| 调试接口 | <!-- AI_FILL: JTAG / SWD --> |

### 2.2 软件环境 / Software Environment

| 项目 | 版本 | 说明 |
|------|------|------|
| 操作系统 | <!-- AI_FILL --> | <!-- AI_FILL --> |
| 编译器 | <!-- AI_FILL --> | <!-- AI_FILL --> |
| 单元测试框架 | <!-- AI_FILL: Unity / GoogleTest / VectorCAST --> | <!-- AI_FILL --> |
| 覆盖率工具 | <!-- AI_FILL: gcov / BullseyeCoverage --> | <!-- AI_FILL --> |
| 静态分析工具 | <!-- AI_FILL: PC-lint / Polyspace --> | <!-- AI_FILL --> |

### 2.3 桩模块与驱动 / Stubs and Drivers

| 桩/驱动名称 | 替代对象 | 说明 |
|-------------|----------|------|
| <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |

---

## 3. 测试策略 / Test Strategy

| 测试项 | 覆盖率目标 | 验证方法 | ASIL等级 | 备注 |
|--------|------------|----------|----------|------|
| 行覆盖率 (Line Coverage) | >=80% | Unity/CMock + gcov/lcov 动态测试 | 全部 | 仅统计模块自有生产源码，过滤 Unity/CMock/Mock/support/test 文件 |
| 分支覆盖率 (Branch Coverage) | >=70% | Unity/CMock + gcov/lcov branch coverage | 全部 | `lcov_branch_coverage=1`；无分支模块可标记 N/A 并说明原因 |
| 函数覆盖率 (Function Coverage) | 信息项；未覆盖需说明 | lcov function summary | 全部 | 未覆盖函数必须补充场景或记录 N/A/waiver |
| MC/DC | 按安全需求适用性确定 | 动态测试/人工分析 | ASIL C~D | 本阶段记录适用性，强制项需关联安全需求 |

### 3.1 覆盖率统计范围 / Coverage Scope

| 项目 | 规则 |
|------|------|
| 纳入统计 | 模块自有生产源码 `.c` 文件 |
| 排除统计 | Unity、CMock、生成 Mock、support stub、测试源码 `test_*.c` |
| 原始数据 | `project/tests/reports/coverage/{module}.raw.info` |
| 模块过滤数据 | `project/tests/reports/coverage/{module}.module.info` |
| 汇总命令 | `lcov --rc lcov_branch_coverage=1 --summary {module}.module.info` |

### 3.2 覆盖率未达标处理 / Coverage Gap Handling

| 场景 | 处理规则 |
|------|----------|
| 可达代码未覆盖 | 生成 coverage-gap，补充定向 UT 用例后重新采集 |
| static/callback 函数未覆盖 | 建立 public/callback 可达路径；无法触达则记录 N/A |
| 防御性代码/平台特定代码 | 记录 waiver，说明不可达条件和风险 |
| 分支无数据 | 若源码无条件分支则 N/A；否则视为 coverage 配置/采集失败 |
| 轮次耗尽仍未达标 | 阶段状态标记 partial/failed，并列出剩余 gap |


---

## 4. 测试用例矩阵 / Test Case Matrix

| 用例ID | 对应模块 | 测试类型 | 输入/预置条件 | 执行路径/步骤 | 期望结果 | 实际结果 | 状态 |
|--------|----------|----------|---------------|---------------|----------|----------|------|
| {{SPEC_ID}}-UT-{{MOD_ID}}-001 | <!-- AI_FILL --> | 正常路径 | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | Pending |
| {{SPEC_ID}}-UT-{{MOD_ID}}-002 | <!-- AI_FILL --> | 边界值 | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | Pending |
| {{SPEC_ID}}-UT-{{MOD_ID}}-003 | <!-- AI_FILL --> | 异常路径 | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | Pending |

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

### 5.2 覆盖率统计 / Coverage Statistics

| 模块ID | 模块名 | 行覆盖率目标 | 行覆盖率实际 | 分支覆盖率目标 | 分支覆盖率实际 | 函数覆盖率 | 覆盖率数据 | 达标 |
|--------|--------|--------------|--------------|----------------|----------------|------------|------------|------|
| {{SPEC_ID}}-UT-{{MOD_ID}}-001 | <!-- AI_FILL --> | >=80% | <!-- AI_FILL -->% | >=70% | <!-- AI_FILL -->% | <!-- AI_FILL -->% | <!-- AI_FILL: .module.info路径 --> | ✅/❌ |

### 5.3 覆盖率缺口与豁免 / Coverage Gaps and Waivers

| 模块ID | 源文件 | 行/分支 | 所属函数 | 缺口类型 | 可达性 | 处理动作 | 状态 |
|--------|--------|---------|----------|----------|--------|----------|------|
| <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL: DA/FNDA/BRDA --> | <!-- AI_FILL --> | uncovered_line/uncovered_branch/unreachable/waived | reachable/N/A | 补测/豁免/阻塞 | fixed/waived/pending |

### 5.4 覆盖率执行证据 / Coverage Execution Evidence

| 模块ID | 测试目标 | CTest结果 | lcov raw info | lcov module info | lcov summary |
|--------|----------|-----------|---------------|------------------|--------------|
| <!-- AI_FILL --> | test_<!-- AI_FILL --> | passed/failed | `project/tests/reports/coverage/{module}.raw.info` | `project/tests/reports/coverage/{module}.module.info` | <!-- AI_FILL: lines/functions/branches --> |

---

## 6. 问题记录 / Issue Log

| 问题ID | 关联用例ID | 问题描述 | 严重级别 | 发现日期 | 负责人 | 状态 | 解决日期 |
|--------|------------|----------|----------|----------|--------|------|----------|
| UT-BUG-001 | {{SPEC_ID}}-UT-{{MOD_ID}}-001 | <!-- AI_FILL --> | Critical/Major/Minor | {{DATETIME:YYYYMMDD hh:mm:ss}} | <!-- AI_FILL --> | Open/Fixed/Closed | <!-- AI_FILL --> |

---

## 7. 追溯矩阵 (SW-ARCH/SW-IF/SW-SRS → UT) / Traceability Matrix

| SW-ARCH/SW-IF 模块ID | 单元测试用例ID | 验证方法 | 覆盖状态 |
|---------------|----------------|----------|----------|
| {{PARENT_ID}}-MOD-001 | {{SPEC_ID}}-UT-{{MOD_ID}}-001 | 单元测试 | ✅已覆盖 |
| {{PARENT_ID}}-MOD-002 | {{SPEC_ID}}-UT-{{MOD_ID}}-002 | 单元测试 | ⏳待覆盖 |
