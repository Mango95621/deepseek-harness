# {{SPEC_ID}} — 软件需求规格说明书（SW-SRS）

<!-- MANDATORY -->
> **文档编号**：{{SPEC_ID}} | **版本**：{{VERSION}} | **日期**：{{DATETIME}} | **ASPICE**：SWE.1 | **状态**：Draft

## 封面

| 项目 | 内容 |
|------|------|
| **项目名称** | {{PROJECT_NAME}} |
| **产品型号** | {{PRODUCT_MODEL}} |
| **文档版本** | {{VERSION}} |
| **编制日期** | {{DATETIME}} |
| **父文档** | [{{PRD_FILENAME}}]({{PRD_LINK}}) |
| **生成方式** | PRD 直达路径（跳过 SYS-REQ）— SWE.1 软件需求分析 {{SWE_ANALYSIS_VERSION}} |

## 变更履历

| 序号 | 日期 | 版本 | 变更内容 |
|---|---|---|---|
| 1 | {{DATETIME}} | V1.0 | 初版 |

---

# 第1章：文档信息

## 1.1 目的与范围

| 项目 | 说明 |
|------|------|
| **文档目的** | 基于 PRD + 原始协议文档，按 {{SWE_ANALYSIS_VERSION}} 规则生成软件需求规格（FUN/IF 两类；安全约束内嵌 FUN 安全要求字段，性能指标内嵌 FUN 性能要求字段） |
| **适用范围** | 覆盖 PRD §3 全部功能需求条目；每条 SWR 强制带 PRD 追溯 + 原始文档来源 |

## 1.2 引用文件

### 1.2.1 PRD（上游父文档）

详见 [{{PRD_FILENAME}}]({{PRD_LINK}})。

### 1.2.2 项目原始文档

<!-- AI_FILL: 从 config.domains[*].docs[*] 自动生成 -->

| 序号 | 文档 | 用途 |
|---|---|---|

## 1.3 缩略语与约定

- **SWR**：Software Requirement（软件需求）
- **PRD**：Product Requirement Document（上游产品需求文档）
- **FUN**：功能需求（Functional Requirement）— 安全约束内嵌「安全要求」字段，性能指标内嵌「性能要求」字段
- **IF**：接口需求（Interface Requirement）
- **临时编号**：Worker 阶段 `D{N}-SWR-{CAT}-T{SEQ}`，merge 后正式 `{{SPEC_ID}}-SWR-{CAT}-{SEQ:4}`
- **TBD-UNRESOLVED**：待 SWE.2 阶段细化的未确定数值/参数

---

# 第2章：需求概述

## 2.1 需求分类（{{SWE_ANALYSIS_VERSION}}：2 类）

- **FUN（功能需求）**：业务功能与行为；**性能指标**（量化数值+单位）直接写入 FUN「性能要求」字段；**安全约束**（鉴权/加密/授权/防篡改/防重放/失效降级）直接写入 FUN「安全要求」字段；含资源/容量/功耗约束作为约束条件
- **IF（接口需求）**：对外接口规约

> {{SWE_ANALYSIS_VERSION}}+ 说明：取消独立 SAF/PERF 类。安全约束和性能指标作为 FUN 的内嵌字段存在；同一指标被多个 FUN 引用时各自重复写实际值，保证 FUN 自包含。ASIL 等级仍按 ISO 26262 保留在每条 SWR 上。

## 2.2 章节组织

§4~§5 两章按功能域细分为二级子节：

<!-- AI_FILL: 从 config.domains[] 自动生成域列表 -->

| 子节号 | 功能域 |
|--------|--------|

---

# 第3章：需求假设、依赖与约束

## 3.1 项目级约束（来自 constraint_files）

<!-- AI_FILL: 从 config.constraint_files 自动生成 -->

## 3.2 各功能域特殊约束（来自 swe-analysis-config.yaml）

<!-- AI_FILL: 从 config.domains[*].constraint_focus 自动生成 -->

---

# 第4章：功能需求（FUN）

<!-- AI_FILL: 按功能域逐子节展开，每子节列出本域所有 FUN 条目 -->

## 4.1 {{DOMAIN_1_NAME}}

<a id="{{SPEC_ID}}-SWR-FUN-0001"></a>
#### {{SPEC_ID}}-SWR-FUN-0001：<!-- AI_FILL: 功能名称 -->

- **功能描述**: <!-- AI_FILL: 功能的外部行为描述，含 §章节号引用 -->
- **输入信息**: <!-- AI_FILL: 触发条件或输入信息 -->
- **前置条件**: <!-- AI_FILL: 功能执行前必须满足的状态或条件 -->
- **处理规则**: <!-- AI_FILL: RUL-FUN-0001，业务规则/计算公式/判断逻辑，数值需含 §章节号 -->
- **预期输出**: <!-- AI_FILL: 功能正常执行后的结果 -->
- **流程逻辑**: <!-- AI_FILL: 功能内部的步骤编排，状态机/时序 -->
- **异常处理**: <!-- AI_FILL: 异常场景下的软件行为 -->
- **安全要求**: <!-- AI_FILL: 涉及安全约束时直接写具体约束+证据（鉴权/加密/防篡改等）；无则 N/A -->
- **接口依赖**: N/A <!-- AI_FILL: 或 见 {{SPEC_ID}}-SWR-IF-NNNN -->
- **关联需求**: <!-- AI_FILL: merger 自动注入，Worker 不填 -->
- **约束条件**: <!-- AI_FILL: 业务约束 + 资源约束 -->
- **性能要求**: <!-- AI_FILL: 有量化指标时写具体数值+单位+证据；无则 N/A -->
- **优先级**: <!-- AI_FILL: P0-Critical / P1-High / P2-Medium / P3-Low -->
- **ASIL等级**: <!-- AI_FILL: QM / A / B / C / D；含安全约束须 ≥ A -->
- **需求来源**: <!-- AI_FILL: [文档名 §x.y](<../../inputs/parsed/路径/文件.md>)；跨章节并列多个 -->
- **上层追溯**: <!-- AI_FILL: [PRD-ID 标题]({{PRD_LINK_PREFIX}}{{PRD_FILENAME}}#锚点) -->
- **触发源**: <!-- BUS/MSG[/SIGNAL] 可机检 token（V2.17）；非信号驱动填 N/A -->

<!-- AI_FILL: 按上述格式继续添加 FUN 条目 -->

---

# 第5章：接口需求（IF）

<!-- AI_FILL: 按功能域逐子节展开，每子节列出本域所有 IF 条目 -->

## 5.1 {{DOMAIN_1_NAME}}

<a id="{{SPEC_ID}}-SWR-IF-0001"></a>
#### {{SPEC_ID}}-SWR-IF-0001：<!-- AI_FILL: 接口名称 -->

- **功能描述**: <!-- AI_FILL: 必须写接口用途与职责（连接谁/承载什么/方向/关键能力），严禁 N/A — V26 强校验 -->
- **输入信息**: N/A
- **前置条件**: N/A
- **处理规则**: <!-- AI_FILL: RUL-IF-0001，协议规约/报文格式/字段定义 + §章节号引用 -->
- **预期输出**: N/A
- **流程逻辑**: N/A
- **异常处理**: N/A
- **安全要求**: N/A <!-- AI_FILL: 如接口含鉴权则填具体约束 -->
- **接口依赖**: N/A <!-- AI_FILL: 如确实依赖另一个 IF 则填链接 -->
- **关联需求**: <!-- AI_FILL: merger 自动注入，Worker 不填 -->
- **约束条件**: <!-- AI_FILL: 接口约束（协议版本、波特率、重试策略等） -->
- **性能要求**: N/A <!-- AI_FILL: 如接口有超时/速率要求则填数值+证据 -->
- **优先级**: <!-- AI_FILL: P0-Critical / P1-High / P2-Medium / P3-Low -->
- **ASIL等级**: <!-- AI_FILL: QM / A / B / C / D -->
- **需求来源**: <!-- AI_FILL: [文档名 §x.y](<../../inputs/parsed/路径/文件.md>) -->
- **上层追溯**: <!-- AI_FILL: [PRD-ID 标题]({{PRD_LINK_PREFIX}}{{PRD_FILENAME}}#锚点) -->
- **触发源**: <!-- N/A（IF 描述接口规约本身，不承载触发；确有周期/事件触发时可填 token） -->

<!-- AI_FILL: 按上述格式继续添加 IF 条目 -->

---

# 第6章：需求追溯矩阵（RTM）

每条 SWR 的上层追溯（PRD 编号）+ 需求来源文档构成三层追溯链：
**SWR → PRD 需求编号 → 原始协议/规格文档**

<!-- AI_FILL: merger 自动生成 -->

| SWR-ID | 上层追溯 PRD 编号 | 需求来源文档（章节） |
|--------|-------------------|----------------------|

---

# 第7章：开放问题（TBD-UNRESOLVED）

<!-- AI_FILL: merger 自动生成 TBD 汇总 + 指向独立 tbd-{spec_id}.md 工作面 -->

---

# 第8章：需求统计

## 8.1 类别分布

<!-- AI_FILL: merger 自动生成 -->

| 类别 | 条数 | 占比 |
|------|------|------|

## 8.2 功能域分布

<!-- AI_FILL: merger 自动生成 -->

## 8.3 ASIL 分布

<!-- AI_FILL: merger 自动生成 -->

---

> **模板版本**：{{SWE_ANALYSIS_VERSION}}（{{DATETIME}}）— 对齐当前 2 类 FUN/IF + 16 字段（含 V2.17 触发源）+ PRD 直达体系
