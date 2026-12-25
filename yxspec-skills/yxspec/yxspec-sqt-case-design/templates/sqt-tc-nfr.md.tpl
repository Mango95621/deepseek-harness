---
spec_id: "sqt-tc-nfr-{{spec_id}}"
title: "系统合格性测试用例 - 非功能性测试（NFR）"
version: "{{VERSION}}"
date: "{{DATETIME:YYYY-MM-DD HH:mm:ss}}"
status: "draft"
aspice_process: "SYS.5 BP3"
category: "NFR"
derived_from:
  - "sqt-tr-nfr-{{spec_id}} 非功能测试需求"
  - "sys-arch-{{spec_id}}"
  - "sqt-tp-{{spec_id}} §4.2 三分法"
  - "sqt-tp-{{spec_id}} §5.2.2 非功能性需求层级映射"
  - "sqt-tp-{{spec_id}} §6.2.2 非功能性测试方法论（采样/容差准则 + 标准依据 + 台架可行性）"
  - "step_capability.md（Gherkin Step 唯一来源）"
format: "Gherkin-BDD / 2-Layer-Model / 4-Tag"
automation_stack: "Python + Behave"
nfr_subtypes: "PERF / ENV / COMPAT / SAFE / REL / USAB / REG / OTHER"
---

<!--
AI 填充硬规则（NFR 专属）：
1. 每个 Scenario 仅验证一个非功能指标（Step 数不设硬上限；多段激励 / 多采样 / 长时序耐久按指标语义自然展开）
2. 非功能指标必须量化（响应时间/吞吐量/资源占用/MTBF/温度范围等），禁止模糊表述
3. 每个 Scenario 自带 Given 前置，禁止跨用例依赖
4. Gherkin 顶部 4 类标签强制齐全：@REQ-* + @P0|@P1|@P2|@P3 + @smoke|@regression|@full + @automated|@manual
5. Given/When/Then/And 每一步必须直接取自 step_capability.md 中已定义的 step 表达式
6. Meta 层"Step 依赖"字段引用 step_capability.md 域（本 TC 使用的全部 step 表达式直接落在 Logic 块 Gherkin 步骤里，不再单设 Meta 列）
7. Meta 层"优先级"对齐 SQT-TP §10 通过率优先级（P0/P1/P2/P3）
8. **NFR 固定 8 子类**（清单权威见 `常量权威 §0.2`）：PERF/ENV/COMPAT/SAFE/REL/USAB/REG/OTHER，OTHER 为兜底
9. 测试目标无对应 step → **保留承载 intent 的原始 Then 断言 step**，标 @untested-by-design + 其上方加 Gherkin 注释 `# capability_gap: <说明>`；**严禁删除原始断言或用 `Then Step capability_gap:` / `Then Step 此TC标记为` 顶替真实断言**（叙述伪 step 仅作 Scenario 末尾可选标记行）
10. 每条 TC 必须包含结构化 **判定准则**（PASS 条件 + FAIL 条件），量化阈值直接引用 Then 步骤
11. SAFE 子类必须包含 ASIL 特定要求（故障注入/MC/DC 覆盖/独立验证）
12. REG 子类必须包含法规标准和适用条款
13. **标题行必填（强制）**：每条 TC 的 `#### TC-NFR-{SUB}-{FD}-{SEQ:3}: <标题文字>` 标题行**冒号 + 标题文字必填**，标题文字须与该 TC Meta 表「标题」字段逐字一致，**禁止**写成裸编号 `#### TC-NFR-PERF-TSP-001`（缺冒号/标题），**禁止**冒号后残留 `<!-- AI_FILL -->` 注释或留空，**禁止**只把标题填进 Meta 表而 `####` 行省略。正例：`#### TC-NFR-PERF-TSP-001: MQTT 上行时延性能基线`。
14. **Meta 字段集声明（唯一权威）**：全部 NFR 子类共用**基础 14 字段**（字段名与顺序以 §5.1 PERF 示例块为准：用例ID/标题/需求追溯/关联 TC-FUNC/优先级/测试方法/测试层级/Step 依赖/测试观察角色/主判定证据/协议\/接口依据/环境依赖/自动化覆盖等级/能力缺口ID）；**SAFE 子类额外追加第 15 字段 `ASIL特定要求`**（见 §5.4 示例块），**REG 子类额外追加 `法规标准`+`适用条款` 两字段**（见 §5.7 示例块）；其余子类禁止增删字段。
15. **占位符大小写约定（全 sqt-tc 模板通用）**：`{{spec_id}}` = 小写文档编号形态（文件名/frontmatter）；`{{SPEC_ID}}` = Meta「用例ID」/ `@REQ-*` 标签前缀占位符（取值与 `{{spec_id}}` 同源同值，不做大小写转换；前缀投影关系权威见 `常量权威 §0.7`「TC-ID 投影关系」）。生成时两处必须取自同一 spec_id 值（Gate 0 读 project/config/yxspec.json）。
-->

# 系统合格性测试用例 - 非功能性测试（NFR）

## 1. 文档信息

| 字段 | 值 |
|------|-----|
| 文档编号 | sqt-tc-nfr-{{spec_id}} |
| 版本 | {{VERSION}} |
| 日期 | {{DATETIME:YYYY-MM-DD HH:mm:ss}} |
| 状态 | draft |
| ASPICE 过程 | SYS.5 BP3 |
| 测试类别 | 非功能性测试（NFR） |
| 上游追溯 | sqt-tr-nfr-{{spec_id}} NFR / sys-arch-{{spec_id}} / sqt-tp-{{spec_id}} |
| 用例格式 | Gherkin BDD（两层数据模型 Meta+Logic + 4 类标签） |
| 自动化技术栈 | Python + Behave |
| NFR 子类 | PERF / ENV / COMPAT / SAFE / REL / USAB / REG / OTHER |
| 组织结构 | 按 NFR 8 子类分节（§5.1~§5.8） |

## 2. 变更履历

| 版本 | 日期 | 作者 | 变更说明 |
|------|------|------|----------|
| 0.1 | {{DATETIME:YYYY-MM-DD HH:mm:ss}} | | 初始版本 |

## 3. 测试用例范围与目标

### 3.1 目的

本文档基于测试需求（SQT-TR 非功能测试需求）、系统架构（SYS-ARCH）和测试策略方案（SQT-TP），采用 Gherkin BDD 语法生成非功能性测试用例，覆盖性能、环境、兼容性、安全性、可靠性、可用性、法规符合性等 8 个子类。

### 3.2 两层数据模型（Meta + Logic）

```
+-----------------------------------------------------+
|                  元数据层 (Meta)                     |
|  TC 元数据字段集（基础 14 字段以 §5.1 PERF Meta 表 / |
|  sqt-tc-nfr.md.tpl 为唯一权威，此处不枚举；|
|  SAFE 追加 ASIL特定要求、REG 追加 法规标准+适用条款， |
|  见硬规则 14 与 §5.4/§5.7 示例块）                    |
+-----------------------------------------------------+
|                  逻辑层 (Logic)                      |
|  Gherkin BDD：顶部 4 类标签 + Feature / Background /  |
|  Scenario Outline + Examples（参数化承载数据）                      |
|  硬规则：单 Scenario 单非功能指标（Step 数不设硬上限）；   |
|  每一步直接取自 step_capability.md step 表达式         |
+-----------------------------------------------------+
```

### 3.3 非功能性测试范围

> 权威：NFR 8 子类清单与释义见 `常量权威 §0.2` + `sqt-tr-nfr.md.tpl §3.3`；本表承载 TC 生成规则落地。

| NFR 子类 | 输入来源 | 生成规则 | 编号格式 |
|----------|----------|----------|----------|
| PERF | SQT-TR 性能 + SYS-ARCH 时序约束 | 多负载级别 → 响应时间/吞吐量/资源占用 | {{SPEC_ID}}-TC-NFR-PERF-{FD}-{SEQ:3} |
| ENV | SQT-TR 环境 + ISO 16750 等标准 | 温度/湿度/振动/EMC 条件下功能验证 | {{SPEC_ID}}-TC-NFR-ENV-{FD}-{SEQ:3} |
| COMPAT | SQT-TR 兼容性 + 基线/对端版本矩阵 | 交叉兼容矩阵（基线版本 × 对端版本） | {{SPEC_ID}}-TC-NFR-COMPAT-{FD}-{SEQ:3} |
| SAFE | SQT-TR 安全 + ASIL 等级 + SQT-TP §12.1 | 故障注入 + 安全机制 + 降级/恢复 | {{SPEC_ID}}-TC-NFR-SAFE-{FD}-{SEQ:3} |
| REL | SQT-TR 可靠性 + SQT-TP §12.5 长稳 | 耐久项 / MTBF / 重复次数 / 长稳 | {{SPEC_ID}}-TC-NFR-REL-{FD}-{SEQ:3} |
| USAB | SQT-TR 可用性 | 交互场景 + 可用性指标 | {{SPEC_ID}}-TC-NFR-USAB-{FD}-{SEQ:3} |
| REG | SQT-TR 法规 + SQT-TP §12.2 | 法规条款逐项 + 证据要求 | {{SPEC_ID}}-TC-NFR-REG-{FD}-{SEQ:3} |
| OTHER | SQT-TR 未归类 NFR | 兜底（无条目时保留空锚点） | {{SPEC_ID}}-TC-NFR-OTHER-{FD}-{SEQ:3} |

> FD 短码规则（含 NFR 的 FD 取值域 + SYS/ALL 兜底）见 `常量权威 §0.3`（全链权威）；本节仅承载 TC-NFR 编号格式 `TC-NFR-{SUB}-{FD}-{SEQ:3}` 与本地约束（按子类+FD 独立计数）。

### 3.4 NFR 子类汇总

| NFR 子类 | TR数 | TC数 | TC用例优先级P0/P1/P2/P3 | 自动化率 |
|----------|------|------|-----------------|----------|
| PERF | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| ENV | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| COMPAT | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| SAFE | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| REL | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| USAB | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| REG | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| OTHER | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| **合计** | **<!-- AI_FILL -->** | **<!-- AI_FILL -->** | **<!-- AI_FILL -->** | **<!-- AI_FILL -->** |

### 3.5 参考文档

| 文档编号 | 文档名称 | 版本 |
|----------|----------|------|
| sqt-tr-nfr-{{spec_id}} | 系统合格性测试需求（NFR 非功能性） | - |
| sys-arch-{{spec_id}} | 系统架构设计 | - |
| sqt-tp-{{spec_id}} | 系统合格性测试策略方案 | - |

## 4. 通过/失败判定标准（P0/P1/P2/P3 = tc_priority 四档门槛，域边界见 常量权威 §0.12）

> 通过率门槛取值权威见 `常量权威 §0.12.1`；执行率/未解决缺陷/MC/DC 行为 TC 文档级扩展指标（MC/DC 100% 权威见 §0.4）。

| 指标 | P0 要求 | P1 要求 | P2 要求 | P3 要求 |
|------|---------|---------|---------|---------|
| 测试用例执行率 | 100% | 100% | ≥ 80% | ≥ 70% |
| 测试通过率 | 100% | ≥ 98% | ≥ 95% | ≥ 90% |
| 未解决缺陷（严重/阻塞） | 0 | 0 | ≤ 2（需豁免） | ≤ 3（需豁免） |
| MC/DC 覆盖率（ASIL-C/D SAFE） | ≥ 100% | ≥ 100% | N/A | N/A |
| 需求覆盖率 | SQT-TR NFR 100% 覆盖 | - | - | - |

## 5. 非功能性测试用例（NFR 8 子类）

### 5.1 TC-NFR-PERF（性能）

#### TC-NFR-PERF-{FD}-001: <!-- AI_FILL: 测试名称 -->

**Meta（元数据层）**

| 字段 | 值 |
|------|-----|
| 用例ID | {{SPEC_ID}}-TC-NFR-PERF-{FD}-001 |
| 标题 | <!-- AI_FILL --> |
| 需求追溯 | TR-NFR-PERF-{FD}-xxx |
| 关联 TC-FUNC | <!-- AI_FILL: {{SPEC_ID}}-TC-FUNC-{FD}-xxx，无关联填 N/A --> |
| 优先级 | <!-- AI_FILL: P0/P1/P2/P3（tc_priority 域，列名锁定为「优先级」是下游统计工具的解析契约（禁止改名），域边界见 常量权威 §0.12） --> |
| 测试方法 | <!-- AI_FILL: 格式「<主>; <辅>」，分号前为主、分号后为辅，无辅助填 —。PERF 候选：负载阶梯+BVA / 时序三点（下界/标称/上界）/ 吞吐压测 / 长稳采样 / FI 退化注入。例：负载阶梯+BVA; 长稳采样 --> |
| 测试层级 | SIL + HIL |
| Step 依赖 | <!-- AI_FILL: step_capability.md 域 --> |
| 测试观察角色 | <!-- AI_FILL: 观察角色（取值见 `常量权威 §0.18`：black-box-platform / black-box-device-io / gray-box-log / white-box-internal / mixed） --> |
| 主判定证据 | <!-- AI_FILL: 主判定证据 --> |
| 协议/接口依据 | <!-- AI_FILL: 协议/接口依据（无则填 N/A） --> |
| 环境依赖 | <!-- AI_FILL: Mock/真机模式 + Mock 设备类型，如 Mock模式/Mock-MQTT、真机/真实GPS --> |
| 自动化覆盖等级 | <!-- AI_FILL: full-auto / partial-auto / manual / blocked_by_capability_gap（取值见 `常量权威 §0.17`） --> |
| 能力缺口ID | <!-- AI_FILL: 若存在 capability_gap 则填写 GAP-{DOMAIN}-{SEQ}，否则填 N/A --> |

**Logic（逻辑层）**

```gherkin
@REQ-{{SPEC_ID}}-TR-NFR-PERF-{FD}-xxx
@P0
@regression
@automated
Feature: <!-- AI_FILL: 性能特性 -->

  验证 <!-- AI_FILL: TR-NFR-PERF-{FD}-xxx 性能指标 -->

  Background:
    Given 系统处于 <!-- AI_FILL: 负载条件 -->
    And <!-- AI_FILL: 测量工具已就绪 -->

  Scenario Outline: <!-- AI_FILL: 性能场景 -->
    Given <!-- AI_FILL: 负载/频率/数据量 -->
    When <!-- AI_FILL: step_capability.md action step（触发性能测量） -->
    Then <!-- AI_FILL: step_capability.md timing assertion step（响应时间 <= X ms） -->
    And <!-- AI_FILL: step_capability.md range assertion step（资源占用） -->

    # 数据驱动：Examples 列名须与 step 内 <槽> 同名；纯存在性单值 1 行即可，存在可区分边界/等价类/负向取值时 ≥2 行且禁同值；负向变体另起独立 Scenario Outline
    Examples:
      | 参数槽1 | 参数槽2 | 说明 |
      | <!-- AI_FILL: 上提自上方 step 的 <参数槽1> 字面值 --> | <!-- AI_FILL --> | 典型值 |
```

**判定准则：**
- **PASS 条件**：<!-- AI_FILL: 时序阈值 + 资源阈值全部满足 -->
- **FAIL 条件**：<!-- AI_FILL: 任一时序或资源指标超阈值 -->

---

<!-- AI_FILL: 继续添加 TC-NFR-PERF-{FD}-002... -->

### 5.2 TC-NFR-ENV（环境适应性）

#### TC-NFR-ENV-{FD}-001: <!-- AI_FILL: 测试名称 -->

**Meta（元数据层）**

| 字段 | 值 |
|------|-----|
| 用例ID | {{SPEC_ID}}-TC-NFR-ENV-{FD}-001 |
| 标题 | <!-- AI_FILL --> |
| 需求追溯 | TR-NFR-ENV-{FD}-xxx |
| 关联 TC-FUNC | <!-- AI_FILL: {{SPEC_ID}}-TC-FUNC-{FD}-xxx，无关联填 N/A --> |
| 优先级 | <!-- AI_FILL: P0/P1/P2/P3（tc_priority 域，列名锁定为「优先级」是下游统计工具的解析契约（禁止改名），域边界见 常量权威 §0.12） --> |
| 测试方法 | <!-- AI_FILL: 格式「<主>; <辅>」，无辅助填 —。ENV 候选：温箱阶梯+功能基线 / 振动等级阶梯 / EMC 频段扫描 / 长稳-温度循环 / 退温后功能复测。例：温箱阶梯+功能基线; 长稳-温度循环 --> |
| 测试层级 | <!-- AI_FILL: 取自关联 TR 的测试层级（枚举权威见 `常量权威 §0.9`；ENV 典型 实车+台架） --> |
| Step 依赖 | <!-- AI_FILL: step_capability.md 域 --> |
| 测试观察角色 | <!-- AI_FILL: 观察角色（取值见 `常量权威 §0.18`：black-box-platform / black-box-device-io / gray-box-log / white-box-internal / mixed） --> |
| 主判定证据 | <!-- AI_FILL: 主判定证据 --> |
| 协议/接口依据 | <!-- AI_FILL: 协议/接口依据（无则填 N/A） --> |
| 环境依赖 | <!-- AI_FILL: Mock/真机模式 + 环境设备类型，如 真机/高低温箱、真机/振动台 --> |
| 自动化覆盖等级 | <!-- AI_FILL: full-auto / partial-auto / manual / blocked_by_capability_gap（取值见 `常量权威 §0.17`；需环境设备人工介入的标 manual） --> |
| 能力缺口ID | <!-- AI_FILL: 若存在 capability_gap 则填写 GAP-{DOMAIN}-{SEQ}，否则填 N/A --> |

**Logic（逻辑层）**

```gherkin
@REQ-{{SPEC_ID}}-TR-NFR-ENV-{FD}-xxx
@P1
@full
@manual
@needs-onsite-verify
Feature: <!-- AI_FILL: 环境适应性特性 -->
  验证 <!-- AI_FILL: TR-NFR-ENV-{FD}-xxx 环境需求 -->

  Background:
    Given 被测件已安装于环境试验箱
    And 功能基线测试已通过

  Scenario Outline: <!-- AI_FILL: 环境条件场景 -->
    Given 环境条件设置为 <!-- AI_FILL: 温度/湿度/振动 -->
    When <!-- AI_FILL: step_capability.md wait step（稳定时间） -->
    Then <!-- AI_FILL: step_capability.md assertion step（功能测试通过率 = 100%） -->

    # 数据驱动：Examples 列名须与 step 内 <槽> 同名；纯存在性单值 1 行即可，存在可区分边界/等价类/负向取值时 ≥2 行且禁同值；负向变体另起独立 Scenario Outline
    Examples:
      | 参数槽1 | 参数槽2 | 说明 |
      | <!-- AI_FILL: 上提自上方 step 的 <参数槽1> 字面值 --> | <!-- AI_FILL --> | 典型值 |
```

**判定准则：**
- **PASS 条件**：<!-- AI_FILL: 环境条件下功能/性能指标全部满足 -->
- **FAIL 条件**：<!-- AI_FILL: 环境条件下任一功能/性能指标不满足 -->

---

<!-- AI_FILL: 继续添加其他 NFR 子类... -->

### 5.3 TC-NFR-COMPAT（兼容性）

<!-- AI_FILL: 按 §5.1 PERF 同构展开（基础 Meta 14 字段 + Logic Gherkin Scenario Outline + Examples）；测试方法候选：交叉兼容矩阵（基线版本 × 对端版本）；子类测试方法候选见 SQT-TR-NFR §3.3 / SQT-TP §6.2.2 -->

### 5.4 TC-NFR-SAFE（安全性）

#### TC-NFR-SAFE-{FD}-001: <!-- AI_FILL: 测试名称 -->

**Meta（元数据层）**

| 字段 | 值 |
|------|-----|
| 用例ID | {{SPEC_ID}}-TC-NFR-SAFE-{FD}-001 |
| 标题 | <!-- AI_FILL --> |
| 需求追溯 | TR-NFR-SAFE-{FD}-xxx |
| 关联 TC-FUNC | <!-- AI_FILL: {{SPEC_ID}}-TC-FUNC-{FD}-xxx，无关联填 N/A --> |
| 优先级 | <!-- AI_FILL: P0/P1/P2/P3（tc_priority 域，列名锁定为「优先级」是下游统计工具的解析契约（禁止改名），域边界见 常量权威 §0.12） --> |
| 测试方法 | <!-- AI_FILL: 格式「<主>; <辅>」，无辅助填 —。SAFE 候选：MCDC（ASIL C/D 强制）/ FI组合; 决策表。例：FI组合; 决策表 --> |
| 测试层级 | <!-- AI_FILL: 取自关联 TR 的测试层级（枚举权威见 `常量权威 §0.9`；SAFE 典型 HIL+实车，ASIL-C/D 强制含实车） --> |
| Step 依赖 | <!-- AI_FILL: step_capability.md 域 --> |
| 测试观察角色 | <!-- AI_FILL: 取值见 `常量权威 §0.18` --> |
| 主判定证据 | <!-- AI_FILL: 主判定证据（故障注入后 DUT 降级/恢复行为的外设协议层证据：DTC 上行帧/状态迁移/驱动输出） --> |
| 协议/接口依据 | <!-- AI_FILL: 无则填 N/A --> |
| 环境依赖 | <!-- AI_FILL: Mock/真机模式 + 故障注入设备类型，如 Mock模式/Mock-CAN-FI、真机/程控电源 --> |
| 自动化覆盖等级 | <!-- AI_FILL: full-auto / partial-auto / manual / blocked_by_capability_gap（取值见 `常量权威 §0.17`） --> |
| 能力缺口ID | <!-- AI_FILL: 无则填 N/A --> |
| ASIL特定要求 | <!-- AI_FILL: 关联 TR 的 ASIL 等级（取值见 `常量权威 §0.20`）+ 专属要求——ASIL-C/D：故障注入 + MC/DC 覆盖率 100% + 独立验证（权威见 `常量权威 §0.4`）；ASIL-A/B：决策覆盖 + FI 推荐 + HIL 验证；QM 填 N/A --> |

**Logic（逻辑层）**

```gherkin
@REQ-{{SPEC_ID}}-TR-NFR-SAFE-{FD}-xxx
@P0
@regression
@automated
Feature: <!-- AI_FILL: 安全机制/故障容错特性 -->

  验证 <!-- AI_FILL: TR-NFR-SAFE-{FD}-xxx 安全需求（故障注入→检出时延→降级行为→恢复） -->

  Background:
    Given <!-- AI_FILL: 系统正常运行基线（step_capability.md step） -->

  Scenario Outline: <!-- AI_FILL: 故障注入场景（注入步与断言步硬隔离，接负向隔离规则） -->
    Given <!-- AI_FILL: 故障注入前置（step_capability.md step） -->
    When <!-- AI_FILL: 注入故障 <fault_type>（step_capability.md FI step + 量化参数） -->
    Then <!-- AI_FILL: 断言检出时延 ≤ 阈值（step_capability.md timing assertion step） -->
    And <!-- AI_FILL: 断言降级行为/DTC 上行（锚定 DUT 产物，禁工装自证） -->

    # 数据驱动：故障类型枚举（stuck-at/offset/drift/spike/packet-loss 等）按 Pairwise 组合上提 Examples；每行完整可执行
    Examples:
      | fault_type | 参数槽2 | 说明 |
      | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL: 故障类型对 --> |
```

**判定准则：**
- **PASS 条件**：<!-- AI_FILL: 故障检出时延 + 降级行为 + DTC 全部满足量化阈值 -->
- **FAIL 条件**：<!-- AI_FILL: 任一故障未检出 / 检出超时 / 降级行为不符 / DTC 缺失 -->

---

<!-- AI_FILL: 继续添加 TC-NFR-SAFE-{FD}-002...；ASIL-C/D 关联 TC 必须含故障注入 Scenario + MC/DC 覆盖注解 + 独立验证标注 -->

### 5.5 TC-NFR-REL（可靠性）

<!-- AI_FILL: 按 §5.1 PERF 同构展开（基础 Meta 14 字段 + Logic）；测试方法候选：耐久/长稳采样 + MTBF 统计 -->

### 5.6 TC-NFR-USAB（可用性）

<!-- AI_FILL: 按 §5.1 PERF 同构展开（基础 Meta 14 字段 + Logic）；测试方法候选：交互场景 + 可用性指标（响应时间/错误率） -->

### 5.7 TC-NFR-REG（法规符合性）

#### TC-NFR-REG-{FD}-001: <!-- AI_FILL: 测试名称 -->

**Meta（元数据层）**

| 字段 | 值 |
|------|-----|
| 用例ID | {{SPEC_ID}}-TC-NFR-REG-{FD}-001 |
| 标题 | <!-- AI_FILL --> |
| 需求追溯 | TR-NFR-REG-{FD}-xxx |
| 关联 TC-FUNC | <!-- AI_FILL: 无关联填 N/A --> |
| 优先级 | <!-- AI_FILL: P0/P1/P2/P3（tc_priority 域，域边界见 常量权威 §0.12） --> |
| 测试方法 | <!-- AI_FILL: 格式「<主>; <辅>」，无辅助填 —。REG 候选：法规条款逐项 + 证据清单。例：法规条款逐项; — --> |
| 测试层级 | <!-- AI_FILL: 取自关联 TR 的测试层级（枚举权威见 `常量权威 §0.9`；REG 典型 HIL+实车） --> |
| Step 依赖 | <!-- AI_FILL: step_capability.md 域 --> |
| 测试观察角色 | <!-- AI_FILL: 取值见 `常量权威 §0.18` --> |
| 主判定证据 | <!-- AI_FILL: 法规条款要求的可采信证据（外设协议层报文/波形记录/认证测试报告锚点） --> |
| 协议/接口依据 | <!-- AI_FILL: 无则填 N/A --> |
| 环境依赖 | <!-- AI_FILL: Mock/真机模式 + 设备类型 --> |
| 自动化覆盖等级 | <!-- AI_FILL: 取值见 `常量权威 §0.17`；需认证机构/现场取证的标 manual --> |
| 能力缺口ID | <!-- AI_FILL: 无则填 N/A --> |
| 法规标准 | <!-- AI_FILL: 标准号（关联 TR 的法规标准，如 EU 2015/758 / GB/T XXXXX / ISO 14229），来自 SQT-TR-NFR §4.7「法规条款」列 --> |
| 适用条款 | <!-- AI_FILL: 条款号 + 一句话条款要义（逐条验证，禁笼统"符合法规"） --> |

**Logic（逻辑层）**

```gherkin
@REQ-{{SPEC_ID}}-TR-NFR-REG-{FD}-xxx
@P1
@full
@manual
@needs-onsite-verify
Feature: <!-- AI_FILL: 法规符合性特性 -->

  验证 <!-- AI_FILL: TR-NFR-REG-{FD}-xxx 法规条款要求 -->

  Background:
    Given <!-- AI_FILL: 法规验证前置状态（step_capability.md step 或标注 capability_gap） -->

  Scenario Outline: <!-- AI_FILL: 条款逐项验证场景 -->
    When <!-- AI_FILL: 触发条款对应行为 -->
    Then <!-- AI_FILL: 断言条款量化要求（含标准号+条款号锚点，证据可采信） -->

    Examples:
      | 参数槽1 | 参数槽2 | 说明 |
      | <!-- AI_FILL --> | <!-- AI_FILL --> | 条款要求值 |
```

**判定准则：**
- **PASS 条件**：<!-- AI_FILL: 条款量化要求全部满足且证据可归档 -->
- **FAIL 条件**：<!-- AI_FILL: 任一条款要求不满足或证据缺失 -->

---

### 5.8 TC-NFR-OTHER（兜底）

<!-- AI_FILL: 无法归入前 7 子类的 NFR，按 §5.1 PERF 同构展开（基础 Meta 14 字段 + Logic）；无条目时保留本节空锚点 -->

<!-- 生成说明：§5.3/§5.5/§5.6/§5.8 按 §5.1 PERF 基础 14 字段同构展开；§5.4 SAFE 另含第 15 字段「ASIL特定要求」、§5.7 REG 另含「法规标准」+「适用条款」两字段（字段集声明见头部硬规则 14）；子类测试方法候选见 SQT-TR-NFR §3.3「8 子类与枚举武器选择依据」/ SQT-TP §6.2.2 -->

<!-- 备注：模板层修复（2026-07-07）——ENV 块由 8 字段补齐至基础 14 字段；SAFE/REG 由裸标题补全完整示例块（含扩展字段），消除"14 字段唯一权威"与模板内部结构的自相矛盾（审计问题 TPL-01） -->

## 6. 追溯矩阵

### 6.1 SQT-TR -> SQT-TC-NFR（正向追溯）

| SQT-TR ID | 需求描述 | NFR 子类 | TC-NFR ID | 覆盖状态 |
|------------|----------|----------|-----------|----------|
| TR-NFR-PERF-{FD}-xxx | <!-- AI_FILL --> | PERF | {{SPEC_ID}}-TC-NFR-PERF-{FD}-001 | 已覆盖 |

### 6.2 SQT-TC-NFR -> SYS-ARCH（架构追溯）

| 详细用例ID | 用例名称 | SYS-ARCH 组件/接口 | 追溯状态 |
|------------|----------|-------------------|----------|
| {{SPEC_ID}}-TC-NFR-PERF-{FD}-001 | <!-- AI_FILL --> | <!-- AI_FILL --> | 已追溯 |

## 7. 覆盖率统计（按 NFR 子类汇总）

| NFR 子类 | SQT-TR 需求数 | TC 数量 | 覆盖率 (%) | 自动化率 (%) |
|----------|----------------|---------|------------|--------------|
| PERF | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| ENV | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| COMPAT | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| SAFE | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| REL | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| USAB | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| REG | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| OTHER | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| **合计** | **<!-- AI_FILL -->** | **<!-- AI_FILL -->** | **<!-- AI_FILL -->** | **<!-- AI_FILL -->** |

## 8. 待澄清项

| 编号 | 位置 | 原始描述 | 澄清问题 | 状态 |
|------|------|----------|----------|------|
| SQT-TC-NFR-CLQ-001 | | [NEEDS CLARIFICATION] | | open |
