# {{SPEC_ID}}-PRD — 产品需求规格书

<!-- MANDATORY -->
> **文档编号**：{{SPEC_ID}}-PRD | **版本**：V{{VERSION}} | **日期**：{{DATE}} | **ASPICE**：SYS.1 | **状态**：Draft

## 封面

| 项目 | 内容 | 项目 | 内容 |
|---|---|---|---|
| **客户名称** | {{customer_name}} | **产品名称** | {{PROJECT_NAME}} |
| **产品型号** | {{product_model}} | **项目编号** | {{project_id}} |
| **文档版本** | V{{VERSION}} | **编制日期** | {{DATE}} |
| **编制人** | {{AUTHOR}} | **上级文档** | {{PARENT_ID}} |

## 变更履历

| 序号 | 日期 | 版本 | 变更内容 | 编制 | 审核 | 批准 |
|---|---|---|---|---|---|---|
| 1 | {{DATE}} | V1.0 | 初版 | {{AUTHOR}} | | |

---

# 第1章：文档信息 <!-- MANDATORY -->

## 1.1 目的与范围

| 项目 | 说明 |
|---|---|
| **文档目的** | <!-- AI_FILL: 文档目的 --> |
| **适用范围** | <!-- AI_FILL: 适用范围 --> |
| **预期读者** | 产品经理、系统工程师、硬件工程师、结构工程师、嵌入式软件工程师、测试工程师 |

## 1.2 引用文件

| 序号 | 文件编号 | 文件名称 | 版本 | 发布日期 | 来源 |
|---|---|---|---|---|---|
| <!-- AI_FILL --> | | | | | |

## 1.3 术语和定义

| 序号 | 术语 | 全称/英文 | 定义 | 来源/参考标准 |
|---|---|---|---|---|
| <!-- AI_FILL --> | | | | |

---

# 第2章：产品概述 <!-- MANDATORY -->

## 2.1 产品定位

| 维度 | 定位描述 |
|---|---|
| **产品形态** | <!-- AI_FILL --> |
| **目标车型/应用** | <!-- AI_FILL --> |
| **核心功能** | <!-- AI_FILL --> |
| **合规要求** | <!-- AI_FILL --> |

## 2.2 目标市场与用户

| 用户角色 | 使用场景 | 核心诉求 |
|---|---|---|
| <!-- AI_FILL --> | | |

## 2.3 产品组成

| 序号 | 零部件名称 | 零部件图号 | 数量 | 零部件描述 |
|---|---|---|---|---|
| <!-- AI_FILL --> | | | | |

---

# 第3章：功能需求 — F类 <!-- MANDATORY -->

## 3.1 功能清单总览

<!-- 由 tbox-anchor-template.yaml → categories 动态生成，仅列出 extract 有匹配条目的功能域 -->

| 功能编号 | 功能名称 | 功能简述 | 详细章节 |
|---|---|---|---|
| <!-- AI_FILL: 从prd-merged.md聚合，每个FC域取首条REQ为代表行。详细章节列指向对应§3.2.N --> |

## 3.2 功能详解

<!--
  TEMPLATE-ENGINE-NOTE: 3.2.x 子章节由 prd-anchor-list.md 的
  functional_class 列表动态生成。Generate Agent 读取 anchor-list
  获取实际功能域数量和名称，仅生成有条目的功能域章节。
  状态机定义、错误码、功能依赖矩阵、F-P追溯等内容归属 SYS.2/SYS.3 阶段，
  不在 PRD（SYS.1）阶段产出。第 3 章仅含 3.1 功能清单总览 + 3.2 功能详解。
-->

> **通用表头（各小节一致）**：
> `| REQ-ID | 名称 | 描述 | 优先级 | 触发条件 | 预期输出 | 验收准则 | 通道 | 来源 |`
> **ID格式**：功能需求ID = `REQ-F-{fc:02d}{seq:04d}`（fc=2位功能域编号，seq=4位域内序号）。其余类别（P/H/M/T/R）ID格式与完整定义见 `tbox-anchor-template.yaml` → `id_format_spec`
>
> <!-- COLUMN-SEMANTICS (EQ-9 层级分离)：
>   描述列 = 一句话产品行为语义概述（允许行为语义级数值：周期/阈值/时长/精度/功耗/数量）；
>   协议编码级 token（0x命令ID/Bit位图/帧字段布局/字节序/BCC·CRC校验细节/消息ID词）
>   禁止入描述列，合法落位 = 验收准则列（首选）/ A.3 审计表 / value_anchors 附属；
>   条目名称列允许保留命令 ID 供检索（advisory）。机械防线见 prd_gate_hygiene
>   detect_protocol_tokens_in_desc（[PROTOCOL-IN-DESC]）。 -->
> <!-- COLUMN-ANTI-NOISE：描述 / 预期输出 / 验收准则 三列语义互斥——预期输出只写触发后的
>   可观测结果、验收准则只写 PASS/FAIL 判据，禁止整句照抄描述列；占位符/待客户确认项
>   一律路由附录 A.2 开放问题，禁止残留在正文（浮语探测器 7 模式机械审计）。 -->
> **清单类条目（V8.3，规范#11）**：EQ-10 合并提取的清单类条目（DTC 故障映射表 / 逐信号清单 / 逐枚举值表）在描述列渲染通用解析/处理行为，全量子项（码/名称/显示代码/优先级）渲染到附录 A.6 清单数据表，验收准则列标注"参见附录 A.6"，正文不逐项堆砌。
>
> <!-- HYPERLINK-RULE: `来源` 列渲染为 `[来源文本](source_path)` 格式的 markdown 链接，规则详见 §4 -->

### 3.2.N <!-- AI_FILL: 功能域名称 --> (<!-- AI_FILL: ID范围 -->)
<!-- 编号从 3.2.N 起，因 §3.1 为功能清单总览 -->

| REQ-ID | 名称 | 描述 | 优先级 | 触发条件 | 预期输出 | 验收准则 | 通道 | 来源 |
|:---|:---|:---|:---:|:---|:---|:---|:---|:---|
| <!-- AI_FILL --> | | | | | | | | |

# 第4章：性能需求 — P类 <!-- MANDATORY -->

> 所有性能指标必须可量化、可测试。禁止"良好/优秀/稳定"等主观词汇。

<!--
  TEMPLATE-ENGINE-NOTE: 4.x 子章节由 tbox-anchor-template.yaml 的
  nfr_sub_anchors.P 列表动态生成。Generate Agent 读取 nfr_sub_anchors.P[*]
  获取实际子类名称(nfr_anchor_id + name)，仅生成 Extract 阶段有匹配条目
  （或 typical_count>0）的子节。空锚点不生成子节，不留占位。

  子节排序：按 nfr_sub_anchors.P[*] 的定义顺序，自 P-001 起递增编号 4.N。
  编号规则：N = 1-based index of anchor in nfr_sub_anchors.P 有内容列表。

  SAFETY-NET（防遗漏，详见 tbox-anchor-template.yaml → unmatched_safety_net）：
  1. Extract Worker 对无法匹配任何 P 类锚点 keywords 的条目，
     标记 [UNMATCHED:P] 并保留原文，禁止丢弃。
  2. Generate Agent 在按锚点生成子节后，扫描 [UNMATCHED:P]：
     a. 可归入已有锚点子节 → 并入对应表格，标记 [UNMATCHED-MERGED]
     b. 不可归入 → AI 基于条目内容建议新子节，追加在锚点子节之后，
        名称格式：「{建议名称} [AI-SUGGESTED]」
     c. 无法判定 → 追加到 §4.Z 待分类需求表，归入附录 A.2 开放问题
  3. AI-SUGGESTED 子节经人工确认后回写为正式锚点（pending_anchors）。
-->

> **通用表头（各小节一致）**：
> `| REQ-ID | 指标项/规格项 | 规格值/要求 | 优先级 | 验收准则/判据 | 来源 |`
> **ID格式**：性能需求ID = `REQ-P-{domain:02d}{seq:04d}`（domain=2位子类编号，按 nfr_sub_anchors.P 定义顺序分配）。完整格式见 `tbox-anchor-template.yaml` → `id_format_spec`
>
> <!-- HYPERLINK-RULE: `来源` 列渲染为 `[来源文本](source_path)` 格式的 markdown 链接。
>     source_path 来自 prd-merged.md 中各条目的 source_path 字段，或包内 rules/source-catalog.yaml#source_file_map。
>     无匹配 source_path 时保留纯文本。§1.2 引用文件表的文件名同样渲染为超链接。§5~§8 同此规则。 -->

### 4.N <!-- AI_FILL: nfr_sub_anchors.P[*].name，仅 extract 有匹配条目或 typical_count>0 者生成 -->

> **锚点ID**：<!-- AI_FILL: nfr_anchor_id --> | **引导说明**：<!-- AI_FILL: note -->

| REQ-ID | 指标项/规格项 | 规格值/要求 | 优先级 | 验收准则/判据 | 来源 |
|:---|:---|:---|:---:|:---|:---|
| <!-- AI_FILL: 从 prd-merged.md 筛选 nfr_class='P' 且匹配当前 anchor keywords 的条目 --> | | | | | |

<!-- SAFETY-NET: 以下仅在存在 [UNMATCHED-PENDING] 且不归属任何 anchor 时生成 -->

### 4.Z 待分类性能需求 [UNMATCHED-PENDING]
<!-- AI_FILL: 仅当存在无法归类的 [UNMATCHED:P] 条目时生成此节 -->

| REQ-ID | 指标项/规格项 | 规格值/要求 | 优先级 | 验收准则/判据 | 来源 | 标记 |
|:---|:---|:---|:---:|:---|:---|:---|
| <!-- AI_FILL: [UNMATCHED-PENDING] 条目，保留标记 --> | | | | | | |

---

# 第5章：硬件需求 — H类 <!-- MANDATORY -->

<!-- 子节由 nfr_sub_anchors.H 动态生成，规则与 SAFETY-NET 同 §4 -->

> **通用表头**：
> `| REQ-ID | 指标项/规格项 | 规格值/要求 | 优先级 | 验收准则/判据 | 来源 |`
> **ID格式**：硬件需求ID = `REQ-H-{domain:02d}{seq:04d}`。完整格式见 `tbox-anchor-template.yaml` → `id_format_spec`
>
> <!-- HYPERLINK-RULE: `来源` 列渲染为 `[来源文本](source_path)` 格式的 markdown 链接。 -->

### 5.N <!-- AI_FILL: nfr_sub_anchors.H[*].name，仅 extract 有匹配条目或 typical_count>0 者生成 -->

> **锚点ID**：<!-- AI_FILL: nfr_anchor_id --> | **引导说明**：<!-- AI_FILL: note -->

| REQ-ID | 指标项/规格项 | 规格值/要求 | 优先级 | 验收准则/判据 | 来源 |
|:---|:---|:---|:---:|:---|:---|
| <!-- AI_FILL: 从 prd-merged.md 筛选 nfr_class='H' 且匹配当前 anchor keywords 的条目 --> | | | | | |

<!-- SAFETY-NET: 以下仅在存在 [UNMATCHED-PENDING] 且不归属任何 anchor 时生成 -->

### 5.Z 待分类硬件需求 [UNMATCHED-PENDING]
<!-- AI_FILL: 仅当存在无法归类的 [UNMATCHED:H] 条目时生成此节 -->

| REQ-ID | 指标项/规格项 | 规格值/要求 | 优先级 | 验收准则/判据 | 来源 | 标记 |
|:---|:---|:---|:---:|:---|:---|:---|
| <!-- AI_FILL: [UNMATCHED-PENDING] 条目 --> | | | | | | |

---

# 第6章：结构需求 — M类 <!-- MANDATORY -->

<!-- 子节由 nfr_sub_anchors.M 动态生成，规则与 SAFETY-NET 同 §4 -->

> **制造可行性要点**（章节级，非子节级）：
> - 装配验证须在 **DVT 前 2 周** 完成，结构冻结日期为 **EVT + 5 工作日**
> - 开模周期与可靠性试验存在最小排期约束，延误将直接影响 PPAP 节点
> - 客户图号应在 **DVT 结束前 2 周** 锁定
> - 标签制备需与镭雕工艺同步验证
>
> **通用表头**：
> `| REQ-ID | 指标项/规格项 | 规格值/要求 | 优先级 | 验收准则/判据 | 来源 |`
> **ID格式**：结构需求ID = `REQ-M-{seq:04d}`。完整格式见 `tbox-anchor-template.yaml` → `id_format_spec`
>
> <!-- HYPERLINK-RULE: `来源` 列渲染为 `[来源文本](source_path)` 格式的 markdown 链接。 -->

### 6.N <!-- AI_FILL: nfr_sub_anchors.M[*].name，仅 extract 有匹配条目或 typical_count>0 者生成 -->

> **锚点ID**：<!-- AI_FILL: nfr_anchor_id --> | **引导说明**：<!-- AI_FILL: note -->

| REQ-ID | 指标项/规格项 | 规格值/要求 | 优先级 | 验收准则/判据 | 来源 |
|:---|:---|:---|:---:|:---|:---|
| <!-- AI_FILL: 从 prd-merged.md 筛选 nfr_class='M' 且匹配当前 anchor keywords 的条目 --> | | | | | |

<!-- SAFETY-NET: 以下仅在存在 [UNMATCHED-PENDING] 且不归属任何 anchor 时生成 -->

### 6.Z 待分类结构需求 [UNMATCHED-PENDING]
<!-- AI_FILL: 仅当存在无法归类的 [UNMATCHED:M] 条目时生成此节 -->

---

# 第7章：试验验证 — T类 <!-- MANDATORY -->

> T类试验项继承自§4性能(P类)环境适应性指标和§6结构需求(M类)相关指标，用于验证产品在极端环境、机械应力条件下的可靠性。

<!-- 子节由 nfr_sub_anchors.T 动态生成，每位锚点含 总览 + 详情 两个子节。规则与 SAFETY-NET 同 §4 -->

## 7.1 试验验证项目总览
<!-- AI_FILL: 从全部 T 类锚点聚合，每个有内容的锚点一行 -->

| 试验大类 | 编号范围 | 关联需求ID | 引用标准 | 优先级 |
|---|---|---|---|---|
| <!-- AI_FILL: nfr_sub_anchors.T[*].name → 试验大类，关联 P/M 类来源锚点 --> | | | | |

## 7.2 试验详情

<!-- 子节按 nfr_sub_anchors.T[*] 定义顺序生成 -->

### 7.2.N <!-- AI_FILL: nfr_sub_anchors.T[*].name，仅 extract 有匹配条目或 typical_count>0 者生成 -->

> **锚点ID**：<!-- AI_FILL: nfr_anchor_id --> | **引导说明**：<!-- AI_FILL: note -->
> **通用表头**：
> `| REQ-ID | 指标项/规格项 | 规格值/要求 | 优先级 | 验收准则/判据 | 来源 |`
> **ID格式**：试验需求ID = `REQ-T-{seq:04d}`。完整格式见 `tbox-anchor-template.yaml` → `id_format_spec`

| REQ-ID | 指标项/规格项 | 规格值/要求 | 优先级 | 验收准则/判据 | 来源 |
|:---|:---|:---|:---:|:---|:---|
| <!-- AI_FILL: 从 prd-merged.md 筛选 nfr_class='T' 且匹配当前 anchor keywords 的条目 --> | | | | | |

<!-- SAFETY-NET: 以下仅在存在 [UNMATCHED-PENDING] 且不归属任何 anchor 时生成 -->

### 7.2.Z 待分类试验需求 [UNMATCHED-PENDING]
<!-- AI_FILL: 仅当存在无法归类的 [UNMATCHED:T] 条目时生成此节 -->

---

# 第8章：法规认证 — R类 <!-- MANDATORY -->

<!-- 子节由 nfr_sub_anchors.R 动态生成，规则与 SAFETY-NET 同 §4 -->

> **通用表头**：
> `| REQ-ID | 指标项/规格项 | 规格值/要求 | 优先级 | 验收准则/判据 | 来源 |`
> **ID格式**：法规需求ID = `REQ-R-{domain:02d}{seq:04d}`。完整格式见 `tbox-anchor-template.yaml` → `id_format_spec`
>
> <!-- HYPERLINK-RULE: `来源` 列渲染为 `[来源文本](source_path)` 格式的 markdown 链接。 -->

### 8.N <!-- AI_FILL: nfr_sub_anchors.R[*].name，仅 extract 有匹配条目或 typical_count>0 者生成 -->

> **锚点ID**：<!-- AI_FILL: nfr_anchor_id --> | **引导说明**：<!-- AI_FILL: note -->

| REQ-ID | 指标项/规格项 | 规格值/要求 | 优先级 | 验收准则/判据 | 来源 |
|:---|:---|:---|:---:|:---|:---|
| <!-- AI_FILL: 从 prd-merged.md 筛选 nfr_class='R' 且匹配当前 anchor keywords 的条目 --> | | | | | |

<!-- SAFETY-NET: 以下仅在存在 [UNMATCHED-PENDING] 且不归属任何 anchor 时生成 -->

### 8.Z 待分类法规需求 [UNMATCHED-PENDING]
<!-- AI_FILL: 仅当存在无法归类的 [UNMATCHED:R] 条目时生成此节 -->

---

# 附录A <!-- MANDATORY -->

## A.1 需求统计摘要

| 统计维度 | 数量 | 备注 |
|---|---|---|
| 功能需求数(F) | <!-- AI_FILL --> | must:__ / should:__ / could:__ |
| 性能指标数(P) | <!-- AI_FILL --> | <!-- AI_FILL: 按 nfr_sub_anchors.P 有内容子类动态列出 --> |
| 硬件规格数(H) | <!-- AI_FILL --> | <!-- AI_FILL: 按 nfr_sub_anchors.H 有内容子类动态列出 --> |
| 结构特性(M) | <!-- AI_FILL --> | <!-- AI_FILL: 按 nfr_sub_anchors.M 有内容子类动态列出 --> |
| 试验验证项(T) | <!-- AI_FILL --> | <!-- AI_FILL: 按 nfr_sub_anchors.T 有内容子类动态列出 --> |
| 法规认证项(R) | <!-- AI_FILL --> | <!-- AI_FILL: 按 nfr_sub_anchors.R 有内容子类动态列出 --> |
| **总计** | **<!-- AI_FILL -->** | |

## A.2 开放问题（OI）

| 问题编号 | 问题描述 | 来源 | 优先级 | 状态 | 责任人 | 期望解决日期 |
|---|---|---|---|---|---|---|
| OI-001 | <!-- AI_FILL --> | | P0/P1/P2 | 待确认/进行中/已解决 | | |

## A.3 关键参数审计表

> **生成说明**：本表由 GQ-8 阶段生成，基于 value_anchors 逐项审计参数值一致性。

| 序号 | 参数名称 | 规格值 | 所在需求ID | 来源 | Fidelity | 审计结论 |
|:---:|:---|:---|:---:|:---|:---:|:---|
| <!-- AI_FILL: 从value_anchors生成 --> | | | | | | |

### 审计汇总

| 审计项 | 结果 |
|:---|---|
| 总锚点数 | <!-- AI_FILL --> |
| fidelity_check=pass | <!-- AI_FILL --> |
| fidelity_check=fail | <!-- AI_FILL --> |
| ARCH-SHIFT（已记录ADL） | <!-- AI_FILL --> |
| ARCH-SHIFT（未记录ADL） | <!-- AI_FILL --> |
| 审计日期 | <!-- AI_FILL --> |
| 结论 | <!-- AI_FILL: PASS / WARNING / FAIL --> |

## A.4 架构决策日志（ADL）

> **生成说明**：本表由 GQ-14/GQ-15 差分门禁自动触发，记录版本间架构变更决策。
> 每轮生成时，GQ-14 检测到 ARCH-SHIFT 后自动追加条目，decision_status 默认为 pending。

| ADL-ID | 组件/参数 | 基线值 | 当前值 | 来源文件 | 变更说明 | 决策状态 | 决策日期 | 决策人 |
|:---:|:---|:---|:---|:---|:---|:---:|:---:|:---:|
| ADL-001 | <!-- AI_FILL: 组件名 --> | <!-- AI_FILL: 基线值 --> | <!-- AI_FILL: 当前值 --> | <!-- AI_FILL: SOR来源 --> | <!-- AI_FILL: 变更原因 --> | pending/confirmed/rejected | <!-- AI_FILL --> | <!-- AI_FILL --> |

**决策状态说明**：
- **pending**：架构变更已被检测但尚未经人工确认。SYS阶段前必须完成决策。
- **confirmed**：变更经评审确认，是产品真实方案。
- **rejected**：变更为误报或生成偏差，须回退为基线值。

## A.5 六维自评

> **生成说明**：GQ-5 评分体系，加权平均 ≥75 分方可通过。本表由 Verifier 阶段生成。

| 维度 | ID | 权重 | 得分(0-100) | 说明 |
|:---|:---:|:---:|:---:|:---|
| 完整性 | CMP | 0.20 | <!-- AI_FILL --> | <!-- AI_FILL: 覆盖度/占位符/锚点等 --> |
| 可验证性 | VER | 0.20 | <!-- AI_FILL --> | <!-- AI_FILL: 模糊词/性能量化等 --> |
| 一致性 | CON | 0.20 | <!-- AI_FILL --> | <!-- AI_FILL: 逻辑矛盾/优先级等 --> |
| 追溯性 | TRC | 0.20 | <!-- AI_FILL --> | <!-- AI_FILL: 无源项/Must来源等 --> |
| 明确性 | CLR | 0.15 | <!-- AI_FILL --> | <!-- AI_FILL: 术语/缩写等 --> |
| 优先级 | PRI | 0.05 | <!-- AI_FILL --> | <!-- AI_FILL: 优先级分布合理性等 --> |
| **加权总分** | | **1.00** | **<!-- AI_FILL -->** | **≥75 PASS / <75 FAIL** |

### GQ-14 差分门禁结果

| 检测项 | 数量 | 严重度 | 状态 |
|:---|:---:|:---:|:---:|
| DRIFT（条目数超差） | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| MISSING（功能缺失） | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| VALUE-SHIFT（参数偏移） | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| PRIORITY-REGRESSION（降级） | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| ARCH-SHIFT（架构变更） | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |
| APPENDIX-MISSING（附录缺失） | <!-- AI_FILL --> | <!-- AI_FILL --> | <!-- AI_FILL --> |

---

## A.6 清单类条目数据表

> **生成说明**：由 Generate 阶段渲染各清单类条目的 item_manifest 全量子项（DTC 映射 / 逐信号 / 逐枚举值）。正文 §3.2 对应条目的验收准则列引用"参见附录 A.6"。无清单类条目时输出"无"。

| 所属需求ID | 子项码/名称 | 名称/含义 | 显示代码 | 优先级 | 来源 |
|:---:|:---|:---|:---:|:---:|:---|
| <!-- AI_FILL: 从 item_manifest 渲染 --> | | | | | |

---

> **文档结束** — {{SPEC_ID}}-PRD V{{VERSION}}
