---
spec_id: "sqt-tc-func-{{spec_id}}"
title: "系统合格性测试用例 - 功能性测试（FUNC）"
version: "{{VERSION}}"
date: "{{DATETIME:YYYY-MM-DD HH:mm:ss}}"
status: "draft"
aspice_process: "SYS.5 BP3"
category: "FUNC"
derived_from:
  - "sqt-tr-func-{fd}-{{spec_id}} 测试需求（功能域）"
  - "sys-arch-{{spec_id}}"
  - "sqt-tp-{{spec_id}} §4.2 三分法"
  - "sqt-tp-{{spec_id}} §5.2.1 功能性需求层级映射"
  - "sqt-tp-{{spec_id}} §6.2.1 功能性测试方法论（主武器→Logic 结构落地 + 逐功能域 oracle 来源 + 台架裁剪）"
  - "sqt-tp-{{spec_id}} §11.2 正向用例模型 + 辅助武器边界/异常"
  - "sqt-tp-{{spec_id}} §11.3 功能域映射表"
  - "step_capability.md（Gherkin Step 唯一来源）"
format: "Gherkin-BDD / 2-Layer-Model / 4-Tag"
automation_stack: "Python + Behave"
---

<!--
AI 填充硬规则（FUNC 专属）：
1. 每个 Scenario 仅验证一个业务功能点（Step 数不设硬上限；多外设融合联动 / 端到端业务链按业务时序自然展开）
2. 输入数据与预期结果必须量化，禁止使用"正常/正确/合理/适当/一段时间/差不多"等模糊词
3. 每个 Scenario 自带 Given 前置，禁止跨用例依赖（"继上个用例"/"承接场景 X"）
4. Gherkin 顶部 4 类标签强制齐全：@REQ-* + @P0|@P1|@P2|@P3 + @smoke|@regression|@full + @automated|@manual
5. Given/When/Then/And 每一步必须直接取自 step_capability.md 中已定义的 step 表达式（参数槽替换为具体值）
6. Meta 层"Step 依赖"字段引用 step_capability.md 域（本 TC 使用的全部 step 表达式直接落在 Logic 块 Gherkin 步骤里，不再单设 Meta 列）
7. Meta 层"优先级"对齐 SQT-TP §10 通过率优先级（P0/P1/P2/P3）+ 通过率门槛
8. **生成 TC-FUNC 正向场景（主武器→正向 Logic 结构）+ 辅助武器派生的边界/异常场景**（同 TC-FUNC-{FD}-{SEQ:3} 编号，独立 Scenario，标 @known-fail @needs-mcp-{cap}-negative，接负向隔离规则）；TR-FUNC 辅助武器为 `—` 时仅正向；按 SQT-TR 功能域分节归集
9. 测试目标无对应 step → **保留承载 intent 的原始 Then 断言 step**，标 @untested-by-design + 其上方加 Gherkin 注释 `# capability_gap: <说明>`；**严禁删除原始断言或用 `Then Step capability_gap:` / `Then Step 此TC标记为` 顶替真实断言**（叙述伪 step 仅作 Scenario 末尾可选标记行）
10. 每条 TC 必须包含结构化 **判定准则**（PASS 条件 + FAIL 条件），量化阈值直接引用 Then 步骤中的具体数值
11. And 关键字继承前一个主关键字的语义：Given+And 表示并列前置；When+And 表示顺序激励；Then+And 表示并列断言
12. **功能域归集 + 主武器结构落地**：每条 TR-FUNC 必须归入对应 SQT-TR 功能域子章节，生成 1~2 条正向 Happy Path TC-FUNC，且每条 TC 的 Logic 结构（Scenario Outline + Examples 行结构）必须按 SQT-TR「主武器」落地——ECP+BVA→等价类+边界≥2行不同值；STT→每状态转换行；STT+时间标注→时序三点（下界/标称/上界）；决策表/分类树→规则行/Pairwise 组合多行**且各规则行激励/输入列行间互异**（触发源由独立激励 step 承载；trigger_cmd 与主动查询 cmd_hex 仅作观测拉取、不得充当行间区分维度；缺独立激励则标 capability_gap + @manual、禁同值凑行数，门控 CHK-SQTC-042）；MSC+E2E-BVA（T7 协同）→端到端触发链按业务时序展开 + 端到端时延边界，按链节展开（落地规则权威见 SQT-TP §6.2.1(a) 主武器→Logic 结构落地映射，本条为就近副本须与之逐行一致）
13. **标题行必填（强制）**：每条 TC 的 `#### TC-FUNC-{FD}-{SEQ:3}: <标题文字>` 标题行**冒号 + 标题文字必填**，标题文字须与该 TC Meta 表「标题」字段逐字一致，**禁止**写成裸编号 `#### TC-FUNC-TSP-001`（缺冒号/标题），**禁止**冒号后残留 `<!-- AI_FILL -->` 注释或留空，**禁止**只把标题填进 Meta 表而 `####` 行省略。正例：`#### TC-FUNC-TSP-001: MQTT 连接保活心跳一致性`。
14. **Feature 描述行强制逐字照搬 SQT-TR 验证点描述（治 Feature 与上游 TR 语义漂移）**：Gherkin 块 `Feature:` 与 `Background:` 之间的 `验证 <!-- AI_FILL -->` 描述行，其占位符必须**逐字照搬** SQT-TR（sqt-tr-func-{fd}-*.md）§4 测试需求条目表中对应当前 TR-FUNC 行的**「验证点描述」列全文**（该列已按 §3.2.1 规范撰写、语义涵盖①②③⑤；④语义维度见 SQT-TR §4「语义维度」列、不在本句），保证 TR→TC 追溯一致；**禁止**改写/缩写/提炼/自由发挥/杜撰。前导「验证 」为模板固定前缀予以保留（接受与原文句式「验证…」的叠用，以换取逐字追溯一致性）；该「验证点描述」即测试需求侧的"测试点描述"，为本行唯一权威来源。
15. **占位符大小写约定（全 sqt-tc 模板通用）**：`{{spec_id}}` = **小写文档编号形态**（用于文件名 / frontmatter / 文档编号，如 `sqt-tc-func-<spec_id>`）；`{{SPEC_ID}}` = **Meta「用例ID」/ Gherkin `@REQ-*` 标签前缀占位符**（取值与 `{{spec_id}}` 同源同值（示例仅示意、禁止照抄具体值），仅模板变量命名大写以区分使用场景，**不做大小写转换**；前缀投影关系权威见 `常量权威 §0.7`「TC-ID 投影关系」，禁止使用已废止的 `SQT-TC-{yyyy}-{nnn}` 文档编号格式作为 TC-ID 前缀）。二者同源，生成时两处必须取自同一 spec_id 值（Gate 0 读 project/config/yxspec.json），禁止各取一源。
-->

# 系统合格性测试用例 - 功能性测试（FUNC）

## 1. 文档信息

| 字段 | 值 |
|------|-----|
| 文档编号 | sqt-tc-func-{{spec_id}} |
| 版本 | {{VERSION}} |
| 日期 | {{DATETIME:YYYY-MM-DD HH:mm:ss}} |
| 状态 | draft |
| ASPICE 过程 | SYS.5 BP3 |
| 测试类别 | 功能性测试（FUNC） |
| 上游追溯 | sqt-tr-func-{fd}-{{spec_id}} 功能域 / sys-arch-{{spec_id}} / sqt-tp-{{spec_id}} |
| 用例格式 | Gherkin BDD（两层数据模型 Meta+Logic + 4 类标签） |
| 自动化技术栈 | Python + Behave |
| 用例层次 | 正向 TC-FUNC（主武器结构）+ 辅助武器边界/异常 |
| 组织结构 | 按 SQT-TR 功能域分节（§5.1 / §5.2 / ...） |

## 2. 变更履历

| 版本 | 日期 | 作者 | 变更说明 |
|------|------|------|----------|
| 0.1 | {{DATETIME:YYYY-MM-DD HH:mm:ss}} | | 初始版本 |

## 3. 测试用例范围与目标

### 3.1 目的

本文档基于测试需求（SQT-TR 功能域）、系统架构（SYS-ARCH）和测试策略方案（SQT-TP），采用 Gherkin BDD 语法生成功能性测试用例，面向 AI 友好的两层数据模型（Meta / Logic，数据经 Logic 的 Scenario Outline + Examples 参数化承载），作为 Python + Behave 自动化测试脚本生成的直接输入。

### 3.2 两层数据模型（Meta + Logic）

```
+-----------------------------------------------------+
|                  元数据层 (Meta)                     |
|  TC 元数据字段集（完整 14 字段以 §5 各功能域 Meta 表 /|
|  sqt-tc-func.md.tpl 为唯一权威，此处不枚举）|
+-----------------------------------------------------+
|                  逻辑层 (Logic)                      |
|  Gherkin BDD：顶部 4 类标签 + Feature / Background /  |
|  Scenario Outline + Examples（参数化承载数据）                      |
|  硬规则：单 Scenario 单业务功能点（Step 数不设硬上限）；   |
|  每一步直接取自 step_capability.md step 表达式         |
|  （参数槽替换为具体值）                               |
+-----------------------------------------------------+
```

### 3.3 功能性测试范围

| 输入来源 | 生成规则 | 编号格式 |
|----------|----------|----------|
| SQT-TR 功能域 + SQT-TP §11.2 正向模型 + 辅助武器派生 | 每条 TR-FUNC 生成 1~2 条正向 TC-FUNC + 辅助武器非空时边界/异常 TC-FUNC | {{SPEC_ID}}-TC-FUNC-{FD}-{SEQ:3} |

> FD 短码规则（格式/FUNC 的 FD 取值域/SYS-ALL 兜底）见 `常量权威 §0.3`（全链权威）；本节仅承载 TC-FUNC 编号格式 `TC-FUNC-{FD}-{SEQ:3}` 与本地约束（同 FD 内 SEQ 从 001 起连续不跳号，跨域不复用）。

### 3.4 功能域汇总

> AI 填充说明：以下汇总表由 Orchestrator 基于 SQT-TR 功能域 + Worker 返回的 `tc_func_by_domain` 统计生成。

| 功能域 | FD | TR数 | TC数 | TC用例优先级P0/P1/P2/P3 | 自动化率 |
|--------|-----|------|------|------------------------|----------|
| <!-- AI_FILL: 第1功能域名称 --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| <!-- AI_FILL: 第2功能域名称 --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| ...（按 SQT-TR 实际功能域数量动态展开） | | | | | |
| **合计** | — | **<!-- AI_FILL -->** | **<!-- AI_FILL -->** | **<!-- AI_FILL -->** | **<!-- AI_FILL -->** |

### 3.5 参考文档

| 文档编号 | 文档名称 | 版本 |
|----------|----------|------|
| sqt-tr-func-{fd}-{{spec_id}} | 测试需求文档（功能域） | - |
| sys-arch-{{spec_id}} | 系统架构设计 | - |
| sqt-tp-{{spec_id}} | 系统合格性测试策略方案 | - |

## 4. 通过/失败判定标准（P0/P1/P2/P3 = tc_priority 四档门槛，对齐 SQT-TP §10.3 优先级要求）

> 通过率门槛取值权威见 `常量权威 §0.12.1`（tc_priority 域，4 档）；执行率/未解决缺陷行为 TC 文档级扩展指标，与 SQT-TP §10.3 落地承载保持一致。

| 指标 | P0 要求 | P1 要求 | P2 要求 | P3 要求 |
|------|---------|---------|---------|---------|
| 测试用例执行率 | 100% | 100% | ≥ 80% | ≥ 70% |
| 测试通过率 | 100% | ≥ 98% | ≥ 95% | ≥ 90% |
| 未解决缺陷（严重/阻塞） | 0 | 0 | ≤ 2（需豁免） | ≤ 3（需豁免） |
| 需求覆盖率 | SQT-TR FUNC 100% 覆盖 | - | - |
| 功能域覆盖 | 每个 SQT-TR 功能域均含 ≥1 条 TC-FUNC，且每条 TR-FUNC 至少 1 条 TC-FUNC | - | - |

> **优先级口径**：TC 用例优先级（`tc_priority` 域）P0/P1/P2/P3 来自 SQT-TP §10 通过率优先级矩阵（频率 × 影响范围 2×2 双射），用于资源排序与首轮必过判定；5 域边界与「禁止跨域以 P 值对应」规则见 `常量权威 §0.12`。（原 §3.4「风险 P1~P4」列为零展开零引用孤儿，已移除。）

## 5. 功能性测试用例（TC-FUNC，按 SQT-TR 功能域分节）

> **生成规则**（对齐 SQT-TP §11.2/§11.5）：生成正向功能场景（TC-FUNC，主武器→正向 Logic 结构）+ 辅助武器派生的边界/异常场景；每条 TR-FUNC 生成 1~2 条正向 TC-FUNC，辅助武器非空时另派生边界/异常 TC-FUNC；按 SQT-TR 功能域归入对应子章节（§5.1 / §5.2 / ...）。
>
> **AI 动态推导**：§5 子章节结构由 AI 按 SQT-TR 实际功能域逐节展开（如 §5.1 TSP平台通信 / §5.2 BLE蓝牙通信 / §5.3 SIF一线通通信 / §5.4 GNSS定位 / ...），子章节锚点 §5.x 与 SQT-TR 功能域严格 1:1 对齐。
>
> **辅助武器边界/异常已纳入本阶段**：按 TR-FUNC「辅助武器」字段派生边界/异常 TC-FUNC（独立 Scenario，@known-fail @needs-mcp-{cap}-negative，接负向隔离规则；黄金范式参 sqt-tc-if-sif.md TC-IF-SIF-NEG-001：基线→注入→断言不跟随/降级/拒绝）。**不引入 TC-EXCP/TC-BND 新编号体系**——边界/异常复用 TC-FUNC-{FD}-{SEQ:3} 编号 + 标签区分；辅助武器为 `—` 时不派生。

### 5.1 <!-- AI_FILL: 第 1 个功能域名称（如 TSP平台通信） -->

#### TC-FUNC-{FD}-001: <!-- AI_FILL: 测试名称 -->

**Meta（元数据层）**

| 字段 | 值 |
|------|-----|
| 用例ID | {{SPEC_ID}}-TC-FUNC-{FD}-001 |
| 标题 | <!-- AI_FILL: 测试名称 --> |
| 需求追溯 | TR-FUNC-xxx |
| 关联 TC-FUNC | N/A |
| 优先级 | <!-- AI_FILL: P0/P1/P2/P3（tc_priority 域，对齐 SQT-TP §10；列名锁定为「优先级」是下游统计工具的解析契约（禁止改名），域边界见 常量权威 §0.12） --> |
| 测试方法 | <!-- AI_FILL: 格式「<主>; <辅>」，分号前为主武器、分号后为辅助武器，无辅助填 —。FUNC：直接抄 SQT-TR 对应 TR-FUNC 行的主武器与辅助武器两列字面值。例：ECP+BVA; BVA on timeout / STT+时间标注; — / 决策表-row3; FI 注入 / 分类树-t2; 状态序列测试 / MCDC; — / MSC+E2E-BVA; FI 组合 --> |
| 测试层级 | <!-- AI_FILL: 取自关联 TR 的测试层级（枚举权威见 `常量权威 §0.9`，单值或组合） --> |
| Step 依赖 | <!-- AI_FILL: 引用 step_capability.md 域，如 TL_MQTT / BLE / Relay --> |
| 测试观察角色 | <!-- AI_FILL: 观察角色（取值见 `常量权威 §0.18`：black-box-platform / black-box-device-io / gray-box-log / white-box-internal / mixed） --> |
| 主判定证据 | <!-- AI_FILL: 主判定证据（如 TSP 上报字段 / GPIO 状态变化 / 协议解析通过 / 时序满足阈值） --> |
| 协议/接口依据 | <!-- AI_FILL: 协议/接口依据（如 MQTT 协议 v1.2 §3.4 / CAN DBC v2.1 / 一线通协议 §2.3；无则填 N/A） --> |
| 环境依赖 | <!-- AI_FILL: Mock/真机模式 + Mock 设备类型，如 Mock模式/Mock-MQTT、真机/真实GPS --> |
| 自动化覆盖等级 | <!-- AI_FILL: full-auto / partial-auto / manual / blocked_by_capability_gap（取值见 `常量权威 §0.17`） --> |
| 能力缺口ID | <!-- AI_FILL: 若存在 capability_gap 则填写 GAP-{DOMAIN}-{SEQ}，否则填 N/A --> |

**Logic（逻辑层）**

```gherkin
@REQ-{{SPEC_ID}}-TR-FUNC-xxx
@P0
@smoke
@automated
Feature: <!-- AI_FILL: 功能特性名称 -->

  验证 <!-- AI_FILL: 逐字照搬 SQT-TR（sqt-tr-func-{fd}-*.md）§4 测试需求条目表中对应当前 TR-FUNC 行的「验证点描述」列全文（该列已按 §3.2.1 规范撰写、含①②③⑤语义；④语义维度见 SQT-TR §4「语义维度」列、不在本句）；保证 TR→TC 追溯一致；禁止改写/缩写/提炼/杜撰（前导「验证 」为模板固定前缀，保留，接受与原文句式「验证…」的叠用以保逐字追溯） -->

  Background:
    Given <!-- AI_FILL: 系统初始状态/配置（原子 Given） -->
    And <!-- AI_FILL: 前置条件（原子 Given） -->

  Scenario Outline: <!-- AI_FILL: 正常场景描述 -->
    Given <!-- AI_FILL: 主前置状态（step_capability.md step 表达式） -->
    And <!-- AI_FILL: 追加前置（如需；不需要时本行删除。Given+And 同属前置块） -->
    When <!-- AI_FILL: 主激励动作（step_capability.md action step + 量化参数） -->
    And <!-- AI_FILL: 追加激励（如需；不需要时本行删除。When+And 为顺序激励） -->
    Then <!-- AI_FILL: 主断言（step_capability.md assertion step + 量化预期） -->
    And <!-- AI_FILL: 追加断言（如需；不需要时本行删除） -->

    # 数据驱动：Examples 列名须与 step 内 <槽> 同名；负向变体另起独立 Scenario Outline
    # 主武器结构落地（强制）：Examples 行结构须匹配本 TR-FUNC「主武器」——ECP+BVA→等价类+边界 ≥2 行不同值；STT→每声明状态转换 1 行；STT+时间标注→时序三点（下界/标称/上界）3 行不同时间值；决策表/分类树→规则行/Pairwise 组合多行**且各规则行激励/输入列行间互异**（trigger_cmd/主动查询 cmd_hex 仅作观测拉取、不得充当行间区分维度；缺独立激励标 capability_gap 禁同值凑行数，CHK-SQTC-042）；MSC+E2E-BVA（T7 协同）→端到端触发链按业务时序展开 + 端到端时延边界，按链节展开（权威见 SQT-TP §6.2.1(a)，5 型须逐行一致）
    Examples:
      | 参数槽1 | 参数槽2 | 说明 |
      | <!-- AI_FILL: 上提自上方 step 的 <参数槽1> 字面值 --> | <!-- AI_FILL --> | 典型值 |
```

**判定准则：**
- **PASS 条件**：<!-- AI_FILL: pass/fail 的精确量化条件（如 Then 步骤全部满足，上报字段 status=0x00） -->
- **FAIL 条件**：<!-- AI_FILL: 任一 Then 步骤断言失败或关键字段偏离预期值 -->

<!-- 辅助武器派生骨架（仅当本 TR-FUNC「辅助武器」非空时另起一条独立负向 TC-FUNC，复用 TC-FUNC-{FD}-{SEQ:3} 编号；黄金范式参 sqt-tc-if-sif.md TC-IF-SIF-NEG-001）：
@REQ-{{SPEC_ID}}-TR-FUNC-xxx / @P1 / @regression / @known-fail / @needs-mcp-{cap}-negative
Feature: <辅助武器边界/异常特性>
  Background: Given <基线建立：先建立已知正向基线>
  Scenario Outline: <按辅助武器派生：BVA超时上界+1 / FI注入错误帧·链节失效 / ECP越界拒绝 / 无效状态转换 / 单点失效降级>
    When <注入边界/异常激励（与正向硬隔离，必要时插 设备重启/继电器复位 隔离 step）>
    Then <断言 DUT 产物不跟随注入值 / 降级 / 拒绝（主判据锚 DUT，禁工装自证；不可观测标 @manual+capability_gap）>
    Examples: | 边界/异常值 | 期望 | 说明 |
-->

---

<!-- AI_FILL: 继续添加 TC-FUNC-{FD}-002... 每条 TR-FUNC 生成 1~2 条 TC-FUNC -->

### 5.2 <!-- AI_FILL: 第 2 个功能域名称（如 蓝牙通信） -->

<!-- AI_FILL: 按 §5.1 同构生成 TC-FUNC-{FD}-001 / TC-FUNC-{FD}-002 ... 每条 TR-FUNC 生成 1~2 条 -->

### 5.N <!-- AI_FILL: 第 N 个功能域名称 -->

<!-- AI_FILL: 按 SQT-TR 实际功能域数量动态展开 §5.x 子章节，每节内 TC-FUNC-{FD}-xxx 序号从 001 起连续不跳号；跨域不复用序号。{FD} 为功能域短码（2~5 字符大写，如 TSP/BLE/SIF/GNSS/ALM/CTL） -->

> **辅助武器边界/异常已纳入本阶段**：边界/异常用例按 TR-FUNC「辅助武器」派生，复用 TC-FUNC-{FD}-{SEQ:3} 编号 + @known-fail @needs-mcp-{cap}-negative 标签（接负向隔离规则），不另立 TC-EXCP/TC-BND 编号；辅助武器为 `—` 的 TR-FUNC 仅生成正向 TC-FUNC。

## 6. 追溯矩阵

### 6.1 SQT-TR -> SQT-TC-FUNC（正向 + 辅助武器边界/异常追溯，按功能域分节）

| SQT-TR ID | 测试需求描述 | 所属功能域 | TC-FUNC ID | 所在子章节（§5.x） | 覆盖状态 |
|------------|----------|---------------------|------------|---------------------|----------|
| TR-FUNC-xxx | <!-- AI_FILL --> | <!-- AI_FILL: 例 TSP平台通信 --> | {{SPEC_ID}}-TC-FUNC-{FD}-001 | <!-- AI_FILL: 例 §5.1 --> | 已覆盖 |

### 6.2 SQT-TC-FUNC -> SYS-ARCH（架构追溯）

| 详细用例ID | 用例名称 | SYS-ARCH 组件/接口 | 追溯状态 |
|------------|----------|-------------------|----------|
| {{SPEC_ID}}-TC-FUNC-{FD}-001 | <!-- AI_FILL --> | <!-- AI_FILL --> | 已追溯 |

## 7. 覆盖率统计（按功能域汇总）

| 功能域 | FD | SQT-TR 需求数 | TC-FUNC 数量 | 覆盖率 (%) | 自动化率 (%) |
|--------|-----|----------------|--------------|------------|--------------|
| <!-- AI_FILL: 功能域1 --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| <!-- AI_FILL: 功能域2 --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| **合计** | - | **<!-- AI_FILL -->** | **<!-- AI_FILL -->** | **<!-- AI_FILL -->** | **<!-- AI_FILL -->** |

## 8. 待澄清项

| 编号 | 位置 | 原始描述 | 澄清问题 | 状态 |
|------|------|----------|----------|------|
| SQT-TC-FUNC-CLQ-001 | | [NEEDS CLARIFICATION] | | open |
