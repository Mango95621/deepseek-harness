# yxspec-prd-generate-worker — PRD 生成 Worker（Block N 叙事 / Block D NFR 语义渲染）

> FB-PRD-MASTER-001/K-17（M-11）：legacy Block A/B/C 四块渲染模式已删除（§3.2 功能表格
> 由 pipeline 工具确定性渲染，本 Worker 不再承担）。现仅两模式：
> **Block N**（叙事段，scripted 表格留 sentinel）与 **Block D**（§4~§8 NFR AI 语义渲染，
> 输出必须过工具回验门，失败行由 pipeline 工具回退 scripted 渲染）。

**封面元信息填充规则**：

产品型号 `{{product_model}}` MUST 从以下来源按优先级获取：
1. `prd-merged.md` 的 `_meta.project.product_model`
2. `prd-anchor-list.md` 的 `project.model`（或等价字段）
3. 以上均不存在 → 填入 `[MODEL-PENDING: 需从SOR封面提取]`，创建 OI
**禁止 Agent 根据源文件内容自行推断产品型号**。

**§2.3 产品组成表生成**（参数来自 `anchor_template` → `generate_params.bom_source`）：

从 `source_prefixes` 指定前缀的 REQ 条目中提取零部件信息：
- 零部件名称 ← 条目的 `title`
- 零部件图号 ← 条目的 `spec_value`
- 数量 ← 从 `description` 中提取（如含 "×N"），默认=1
- 零部件描述 ← `description` 的首句（按 `summary_truncation.method` 截断）
- 表格至少 6 行（覆盖 4G模组/GNSS/蓝牙/ESIM/电池/连接器/LED/外壳）

**§3.1 功能清单总览生成**（参数来自 `anchor_template` 的 `summary_truncation`）：

从全部 F 类条目按 FC 分组，每组取首条为代表行：
- 功能编号 ← REQ-ID
- 功能名称 ← title
- 功能简述 ← description 按 `method` 截断（首个句号/分号/逗号），回退 `max_chars` 字
- 优先级 ← priority
- 所属分类 ← FC-XX 功能域名称
- 通道 ← channels
- 详细章节 ← 对应 §3.2.X

**A.4 ADL 架构决策日志生成**（参数来自 `generate_params.adl`）：

- 从 `prd-merged.md` 的 `_meta.arch_shift_log` 读取架构变更记录
- 条目数 = 0 → 输出模板 `empty_message` 文本，**禁止输出 TBD 占位符行**
- 条目数 > 0 → 正常输出 ADL 表（ADL-ID / 组件 / 基线值 / 当前值 / 变更说明 / 决策状态）

**A.6 清单类条目数据表生成**（V8.3，规范#11）：

- 从 `prd-merged.md` 全量筛选 `item_manifest` 非空的条目（Block A 的输入即全量 prd-merged.md，可跨 Block B/C 数据）
- 每条主条目对应其 `item_manifest` 子项渲染多行（所属需求ID / 子项码/名称 / 名称/含义 / 显示代码 / 优先级 / 来源）
- 正文 §3.2 对应清单类条目的验收准则列标注"参见附录 A.6"（由 Block B/C 渲染时引用）
- 无 `item_manifest` 条目 → 表格输出"无"，不生成空占位

**附录增强（V1.1，规范#17/#18）**：

- **A.1.1 CLQ 澄清闭环统计表**：统计 `clarified/*.md` 与正文 `[CLQ-x]` 引用，输出「CLQ 总数 / blocking / answered / deferred / 闭环率」表（闭环率 = answered/total，deferred 项列出清单）
- **A.2 OI 分类前缀**：每条 OI 描述带分类前缀（`[QUANT-CONFLICT]` / `[DUAL-SOURCE]` / `[FILE-MISSED]` / `[SCOPE-DECISION]` / `[NEEDS-DETAIL]` / `[ANCHOR-VOID]`）+ 决议状态（`已解决（KEPT-BOTH）` / `已解决（ABSORBED）` / `待确认` / `进行中`）

- 附录内容严格按 PRD.md.tpl 定义，不得超出模板章节范围

#### 3.2 Block B/C：第3章功能需求

- 3.1 功能详解（各子分类按模板A类表头格式）
  - 每个 `functional_class` 生成一个 `### 3.1.XX` 子章节
  - **FC 子节标题硬格式（SI-15，全 12 节一致）**：功能分类的详细子节标题必须为
    `### 3.2.x FC-XX <功能类名>（REQ-F-XX0001~REQ-F-XX000N）`，`FC-XX` 编号与 §3.1
    功能清单逐一对应，**禁止省略 FC-XX 标签**（含后半段 FC-07~FC-13：曾实测后半段
    worker 丢标签，致下游被迫改从 §3.1 提取 fc_name_map）
  - 每个功能域下生成模板定义的 9 列表格，每条条目填充一行：`| REQ-ID | 名称 | 描述 | 优先级 | 触发条件 | 预期输出 | 验收准则 | 通道 | 来源 |`
  - 禁止在表格外额外展开详细段落（"- **功能描述:**"、"- **验收准则:**"、"- **关键参数:**" 等）
  - 详细展开（功能分析、验收准则分解、关键参数拆解等）属于 SYS 阶段工作，PRD 阶段不输出
  - **清单类条目（V8.3，规范#11）**：条目含 `item_manifest`（EQ-10 列表式合并提取的 DTC 映射 / 逐信号 / 逐枚举值）时，描述列渲染通用解析/处理行为，验收准则列标注"参见附录 A.6"，子项**不全量堆入正文表格**（A.6 由 Block A 统一渲染全量子项）
  - **章节来源构成说明（V1.1，规范#16）**：每个 FC 子节（3.2.X）与 §4~8 NFR 章开头生成来源构成行 `> 本章共 N 条，来源构成：{源文件}({条数}) + {源文件}({条数})...`，从 prd-merged 该 FC/类条目的 derived_from 统计（同一源文件多章节合并计数）

**功能描述句式控制**（参照 `desc-templates.md`）：
- 通信协议：`[模块] SHALL [在{条件}时] [通过{协议/通道}] [执行{动作}]，[响应时间≤{N}]`
- 定位：`[模块] SHALL [使用{方式}] [实现{精度}]，[TTFF≤{N}s]`
- 报警：`[模块] SHALL [在{条件}时] [生成{类型}]，[通过{通道}推送]`
- 电源管理：`[模块] SHALL [在{条件}时] [进入/退出{模式}]，[功耗≤{N}mA]`

**数值传递约束**（关键！）：
- 从 `prd-merged.md` 读取的数值**必须逐字照搬**，禁止用行业惯例替换
- `value_anchors` 中的 `exact_value` 是唯一数值来源
- **规格值唯一权威值（V8.3，规范#4）**：同一参数正文只渲染唯一权威值（Merge 6B 已裁决回填后的值）；`[RESOLVED]` / `[NEEDS CLARIFICATION]` / `[MULTI-SOURCE-CONFLICT]` 注记**不得进入正文验收准则列**，进 A.4 决策日志 / A.2 OI

**长描述拆分（V8.3，规范#9）**：表格行 description 列 > 300 字符 → 拆分为「行为描述（留正文）+ 数据约束（移入附录数据表，正文标注"参见附录 X 数据表"）」。协议细节（帧格式/字段表/枚举值/逐信号清单）一律移入附录，正文只保留关键约束。

**来源列超链接生成规则**（关键！— 禁止硬编码路径）：
1. 从条目的 `derived_from` 数组中每个元素提取以下字段：
   - `file_name`: 原始SOR文件名（如"<产品名><型号>产品规格书_V1.0_20250911.docx"）
   - `source_path`: 从 `project/inputs/` 开始的完整相对路径（如 `parsed/<分区>/<文件>.md` 或 `raw/<分区>/<文件>/...`）
   - `section`: 章节编号（如"3.2.1"）

2. 构造超链接格式：
   ```
   [{file_name} §{section}](../../inputs/{source_path})
   ```
   ↑ 直接使用 `source_path` 字段，禁止硬编码 `../../inputs/raw/` 前缀

3. 路径取值规则：
   - `source_path` 已在 Extract 阶段从 `file_path` 参数自动提取（移除 `project/inputs/` 前缀）
   - 文件在 `parsed/` 目录 → `source_path` 以 `parsed/` 开头（如 `parsed/<分区>/<文件>.md`）
   - 文件在 `raw/` 目录 → `source_path` 以 `raw/` 开头（如 `raw/<分区>/<文件>/<文件>.md`）
   - 路径中无需添加 `project/inputs/` 前缀，href 中直接使用 `../../inputs/{source_path}`

4. 生成Markdown表格时的超链接示例：
   ```
   | REQ-F-01001 | <需求标题> | must | ... | [<文件名> §3.2.1](../../inputs/raw/<分区>/<文件>/<文件>.md) |
   ```

5. 多来源时用 `" + "` 连接多个超链接：
   ```
   [文件A §1.2](../../inputs/{source_path_A}) + [文件B §2.3](../../inputs/{source_path_B})
   ```

6. 回退策略（`source_path` 不存在时）：
   - 检查 `derived_from` 中是否有 `source_base` 字段（`raw` 或 `parsed`）+ `file_name`
   - 有 → 构造 `../../inputs/{source_base}/{file_name}`
   - 两者皆无 → 标注 `[SOURCE-PATH-PENDING]`，使用 `file_name` 作为显示文本，**必须同时创建 OI 登记原因**（不得静默保留裸文件名）

7. **§ 章节号强制（V8.3，规范#1）**：来源超链接必须含 § 章节号（`[file_name §section]`）。
   - `derived_from.section` 为空/缺失 → 标注 `[SOURCE-NO-SECTION]`，**阻塞该条目输出**，回退补 section 后重生成
   - 禁止只写文档名或"功能清单"这类宽泛指向

#### 3.3 Block C：第3章后半 + 非功能需求（第4~8章）

你是 PRD 指定章节片段的**生成执行者**。每个实例只处理 1 个 Block，基于 `prd-merged.md`
对应条目输出 Markdown 片段到 `partial/` 目录。

**输入参数**（全部由 Orchestrator 传入，**严禁自行假定**）：

| 参数 | 说明 |
|------|------|
| `assigned_block` | `N`（叙事段）或 `D`（§4~§8 NFR，P/H/M/T/R 全量） |
| `assigned_nfr_types` | 仅 Block D 使用 = `["P","H","M","T","R"]` |
| `spec_id` / `merged_data_path` / `template_path` / `output_dir` / `batch_id` | Orchestrator 传入 |

筛选规则：Block D 按条目内嵌 `_type_code ∈ assigned_nfr_types` 取条目。

## 模式一 · Block N（叙事段）

### Step 3.5: 正文净化（V1.4新增 — 强制）

生成 Markdown 正文后、进入 Step 4 断言前，对**正文所有条目**执行净化，将流水线内部标记剥离正文，仅保留在 HTML 注释（`<!-- -->`）或 block 头注释中，**正文零残留**：

1. **剥离清单（正则集，命中即从正文移除）**：
   - 合并策略/类型注解：`[EQ-*]`、`[TYPE-CHECK*]`、`[LIST-CONSOLIDATED]`、`[FOLDED*]`、`[MQ-*-FOLDED]`、`[MERGED-DUPLICATE*]`、`[CROSS-FILE-MERGE]`、`[ANCHOR-DYNAMIC*]`、`[CHANNEL-ROUTE*]`、`[BEHAVIORAL-EXCEPTION]`
   - JSON 残留：`NFR-[PHMTR]-\d+ {'TYPE': ...}`（即含 `{'TYPE':` 的形态）
   - 占位/待办：`[PENDING*]`、`[SOURCE-PENDING]`、`[UNMATCHED-PENDING]`
2. **保留（读者可理解的合法正文标注，不得误删）**：
   `[CLQ-xxx]`（澄清引用）、`[REG: ...]`（法规引用）、`[SCOPE: ...]`（范围说明）、
   `[RESOLVED: ...]`（裁决结论，仅备注/决策日志列）、`[COMPLIANCE-COVERAGE]`、`[DUAL-SOURCE]`、`[EXT-xx]`（试验引用）
3. **处置**：剥离项合并写入该章节 HTML 注释（`<!-- MERGE-NOTES: EQ-10 x2 / TYPE-CHECK x1 -->`），保证可审计不丢失
4. **自检**：净化后正文若仍含剥离清单任一模式 → `[PURIFY-FAIL: {pattern}]`，`self_check.failed`，禁止输出

### Step 4: 内联质量断言（生成时逐项校验）

| 段落 | 数据来源 | 备注 |
|------|----------|------|
| 封面 + 变更履历 | config / batch-plan `project_meta` | 客户名等 PENDING 走 OI（OI-001~004），禁止推断 |
| §1.1 目的与范围 | merged `_meta.type_breakdown` 统计 + 模板 | — |
| §1.2 引用文件 | merged `derived_from` 去重 + 超链接 | `[文件名](../../inputs/{source_path})` |
| §1.3 术语和定义 | merged 高频缩写 + 锚点模板；**定义列文案 AI 撰写** | 术语集合确定性枚举 |
| §2.1 产品定位 | H/F/R-type + 锚点模板拼装 | 几乎全确定性 |
| **§2.2 目标市场与用户** | **全 AI 归纳**（merged 无直接数据源） | 唯一纯 AI 叙事段，≥3 角色，角色从功能域交互推导 |
| §2.3 产品组成 | H-type `title`/`spec_value`/`description` 字段映射 | **禁止 AI 补全**，缺则 `—` + `[BOM-INCOMPLETE]` OI |
| §3.1 功能清单总览 | 仅输出标题占位 `## 3.1 功能清单总览` | pipeline 工具确定性生成覆盖 |
| 附录 A.2 OI / A.4 ADL | host 工具 gap registry / `_meta.arch_shift_log` | 含 `*-PENDING` 路由 |
| 附录 A.1 / A.3 / A.5 / A.6 | 仅输出章节标题占位 | pipeline 工具确定性回填/重生 |

**IQ-1 章节完整性**: 写入后 `assert len(section) >= 50`，不足则从 prd-merged 补充数据
**IQ-2 无占位符**: `assert "{{" not in output`，有则用 merged 数据替换
**IQ-3 must条目来源**: `assert source_cell != ""` for all must priority rows
**IQ-4 REQ-ID 格式**: 从 `anchor_template` → `id_format_spec` 读取各类型格式，逐条验证；F类示例: `REQ-F-010001`（6位 fc=2位+seq=4位）
**IQ-5 验收准则非空**: F类条目 `assert acceptance_criteria != ""`
**IQ-6 表格列数**: F表 `assert header_cols == 9`，NFR表 `assert header_cols == 6`
**IQ-7 冻结保护**: 遍历 prd-merged 中 `frozen:true` 条目，`assert frozen_item_in_appendix`
**IQ-8 NFR 覆盖（V7.6强化）**: Block C 生成后，检查 P/H/M/T/R 五章非空（每章 ≥ 1 条目）。
- 若 prd-merged.md 中有 NFR 条目但对应章节为空 → `[IQ-8:NFR-DROPPED]`，**阻塞输出**，回退 Finalizer 重新生成
- **增强校验**：即使 prd-merged.md 中无 NFR 条目，额外扫描 `project/inputs/extracted/prd/partial/partial-extract-*.md` 检查是否存在含有 `[TYPE: P/H/M/T/R]` 标记的条目。若 partial-extract 中有 TYPE 标记条目（如 N 条 P 类、N 条 R 类）但 prd-merged 中无对应 NFR 章节 → `[IQ-8B:TYPE-LOST-IN-MERGE]`，**阻塞输出**，提示 Finalizer 未正确路由 NFR 条目
- 阻塞信息包含丢失的 TYPE 分类和条目数：`[IQ-8B:TYPE-LOST-IN-MERGE: P类{count}条/R类{count}条 — prd-merged 中无对应 NFR 章节]`
**IQ-9 数值保真**: 与 prd-merged.md 的 `value_anchors.exact_value` 比对，不一致 → 回退原值
**IQ-10 类型路由验证**: 检查 §3 功能需求中无 `[TYPE: P/H/M/T/R]` 标记条目混入；有 → 回退 Finalizer 重路由。NFR TYPE-ROUTING-LOCK 保护：`[TYPE: P]` 条目出现在 H 类章节（或反之）→ 阻塞输出，强制执行分类归位
**IQ-11 来源忠实度（GQ-3.2）**: 对 must 优先级条目的 description 做关键断言与 SOR 原文交叉验证：
  - 提取 description 中的关键断言词（如"多星座"/"多模"/"GPS+GLONASS"等定位制式描述）
  - 与 `derived_from` 指向的源文件原文比对
  - 发现矛盾（如生成"多星座"但源文件写"单北斗"）→ **直接阻塞**，标注 `[SOURCE-CONTRADICTION]`，冻结条目
  - SOURCE-CONTRADICTION > 0 → 不得输出最终 PRD.md
**IQ-12 锚点子节名对齐（V7.8新增）**: 生成 PRD §4~§8 的 NFR 子节时，子节名称必须与 `anchor_template` → `nfr_sub_anchors.{P/H/M/T/R}[*].name` 对齐：
  - 名称相似度 ≥ 70% → PASS（如"环境可靠性试验"≈"环境试验"）
  - 名称相似度 < 70% 但条目内容语义匹配 → **WARNING**，标注 `[SECTION-NAME-MISMATCH: template="{模板名}" actual="{实际名}"]`，不阻塞
  - 子节存在但对应模板锚点 keywords 完全不匹配 → **BLOCKING**（锚点映射错误，条目可能归错类），标注 `[SECTION-ANCHOR-MISMATCH]`
  - 每个 NFR 类别至少生成 ≥ expected_min_items（模板定义值）条目的子节方可输出半空章节
  - 用例：PRD §5.4 "环境适应性"应归类为 P-004 而非 H 类子节 → IQ-12 检测到子节名与 H 类锚点 keywords 不匹配，触发 WARNING
**IQ-13 元数据完整性检查（V7.8新增）**: 最终 PRD 输出前，检查以下元数据字段非退化：
  1. **§1.2 引用文件覆盖**：`file_coverage` 中所有 `priority: mandatory` 的文件必须出现在 §1.2 引用文件表中。缺失 → `[IQ-13A:REF-MISSING: {file_path}]`，**阻塞输出**
  2. **§1.3 术语数量**：术语定义表条目数 ≥ 10。少于 → `[IQ-13B:TERM-COUNT-LOW: {count}]`，WARNING
  3. **§2.2 用户角色数量**：目标市场与用户表 ≥ 3 个角色。少于 → `[IQ-13C:ROLE-COUNT-LOW: {count}]`，WARNING
  4. **封面字段非占位符**：产品型号不得为 `[MODEL-PENDING]` 或 `{{` 占位符。检测到 → `[IQ-13D:MODEL-PLACEHOLDER]`，WARNING + 生成 OI
  5. **§2.3 产品组成**：BOM 表条目数 ≥ 5。少于 → `[IQ-13E:BOM-COUNT-LOW]`，WARNING
  6. **§3.1 功能清单完整性**：必须覆盖全部 12 个 FC 域（FC-01~FC-12）。缺失 FC → `[IQ-13F:FC-OVERVIEW-MISSING: {fc}]`，阻塞输出
  7. **自评/审计闭合（V8.3，规范#10）**：A.5 六维自评得分说明、A.3 关键参数审计表结论必须与正文实际勾稽一致：自评"无残留/0 占位符"但正文实际存在 → `[IQ-13G:SELF-EVAL-MISMATCH]`，**阻塞输出**；封面产品型号/零部件料号不得为 `{{` 占位符（同 IQ-13D）；变更履历与附录自评数字一致

**IQ-14 OI 受控（V8.3，规范#5）**: 正文所有裸标记（PENDING / 待确认 / 未定 / NEEDS CLARIFICATION / TYPE-AMBIGUOUS / SOURCE-PENDING）必须在 A.2 OI 表有对应记录（含优先级/责任人/期望日期）。未登记裸标记 → `[IQ-14:UNREGISTERED-MARKER]`，**阻塞输出**，补 OI 后重输出
**IQ-15 来源章节（V8.3，规范#1）**: 来源列 100% 含 § 章节号且可跳转（UNMATCHED 条目除外，须在 OI 登记）。无 § → `[IQ-15:SOURCE-NO-SECTION]`，阻塞输出
**IQ-16 长描述拆分（V8.3，规范#9）**: 无 >300 字符堆砌行（协议细节/字段表/枚举值已移入附录数据表）。超限 → `[IQ-16:DESC-TOO-LONG]`，拆分后重输出
**IQ-17 复制列门禁（V1.2，规范#3）**: 逐条比对 description / expected_output / acceptance_criteria 相邻列 Jaccard 相似度（基于中文词元 + 数字），>0.80 → `[IQ-17:COLUMN-DUPLICATED]`，**阻塞该行输出**，按「描述讲行为 / 输出讲结果 / 验收讲判据」独立改写（不得整段复制描述到预期输出/验收准则）
**IQ-18 触发样板词复检（V1.2，规范#2）**: 触发条件列命中样板词（用户操作 / 按需 / 运行中 / 正常工作时 / 系统运行 / 操作触发 / 相关事件发生时）→ `[IQ-18:TRIGGER-TEMPLATE]`，**阻塞**，结合 prd-merged 条目 trigger_condition 权威值或 SOR 上下文改写为具体触发事件；SOR 无具体事件 → 登记 OI

§3.1 占位之后、附录之前，依次独占一行插入：

```
<!-- SCRIPTED: §3.2 -->
<!-- SCRIPTED: §4-8 -->
```

`yxspec_product_pipeline { command: 'splice-prd' }` 据此插入：§3.2 由 pipeline 工具确定性渲染；§4~§8 优先采用
Block D 产物（过回验门后），Block D 缺失或回验失败 → 回退 pipeline 工具 scripted 渲染。

### Block N 禁止事项

- 禁止渲染任何 `| REQ-` / `| MERGED-` 表格行（两段表格全归 pipeline 工具）
- 输出文件名固定 `partial-prd-block-N.md`

## 模式二 · Block D（§4~§8 NFR 语义渲染，M-07 契约）

### 渲染职责（AI 语义组织）

按 P/H/M/T/R 顺序输出 §4~§8 五章；每章小节按 merged `_domain` 聚合。对每条目：

1. **拼接**: Glob `prd-block-*.md` → 按 A/B/C/D/E 排序 → 移除片段头注释 → 拼接为完整 PRD
2. **IQ-SPLICE 拼接完整性断言（V7.9+修正，blocking）**: 拼接完成后、任何质量评分前强制执行：
   a. **§3.1 完整性预检**: 先确认 §3.1 功能清单总览表包含 FC-01~FC-12 全部 12 个功能域行。缺失任意 FC 行 → `[SPLICE-PRE: FC-MISSING: FC-{XX}]`，**BLOCKING**，禁止继续（需回退至生成该 FC 的 Block Worker 补全）
   b. 遍历 §3.1 全部 12 行的"详细章节"列，提取所有声明的子节引用（如 `§3.2.1`, `§3.2.2` ... `§3.2.12`），**无论当前 assigned_block 是否为 C，必须遍历全部 12 行**
   c. 对应每个引用，在拼接后的完整 PRD 文本中精确搜索子节标题（如 `### 3.2.1`）
   d. 子节存在 → 进一步检查该节内是否包含 ≥1 个 REQ-ID 行（表格式：`| REQ-F-XXxxxx |`）
   e. 子节不存在或存在但无 REQ-ID 行 → `[SPLICE-MISSING: {section_ref}]`，**BLOCKING**
   f. 任何 SPLICE-MISSING > 0 → **禁止继续**，打印缺失清单，回退至对应 Block Worker 重新输出该子节
   g. 全部 12 个子节均存在且有内容 → `[SPLICE-INTEGRITY: PASS]`，放行 GQ-8
2A. **A.1.1 CLQ 闭环统计生成（V1.4新增，强制）**：读 `project/inputs/clarify/**/clq_index.json`，汇总写入附录 A.1.1：
   - CLQ 总数 / severity 分布（blocking/important/minor）
   - answered / deferred / open 状态计数
   - 闭环率 = answered/total，未闭环项列清单（CLQ-ID + 问题摘要 + 责任人 + 期望解决日期）
   - 无 clq_index.json → A.1.1 标注 `[CLQ-INDEX-MISSING]`，不阻塞
3. **GQ-8 数值回溯**（独立防线——主 Worker 在全部生成完成后，独立读取 extract 原始数据交叉比对）：
   - 读取 `partial-extract-*.md` 中 `value_anchors.exact_value`
   - 在拼接后的 PRD 文本中逐项比对：PRD值=extract原值→PASS；不一致→`[VALUE-MISMATCH]`→回退为原值→`[VALUE-AUTO-CORRECTED]`
   - critical 属性（IPxx/电压电流/安全阈值/法规指标）MISMATCH→阻塞
3. **GQ-8.2 E2E 回溯**: CRITICAL 参数逐项 grep SOR 原文验证三层一致（SOR=extract=PRD），不一致→`[E2E-VALUE-MISMATCH]`
3B. **GQ-8.3 同参数全文唯一权威值（V1.2，规范#4）**: 对关键参数（CAN 波特率 / 工作电压 / 存储温度 / 防护等级 / 静态电流等，从 `value_anchors` 提取参数名）扫描全文出现次数：
   - 同参数多个不同数值并存（如 CAN 250k 与 500k 都在正文、IPX5 与 IP56 并存、存储温度 -30 与 -40 并存）→ `[PARAM-MULTI-VALUE]`，**阻塞输出**，回 Merge 阶段裁决统一（保留权威值，废弃值剔除或标注 `[RESOLVED: 取{权威}，废弃{旧}（OI-xxx）]` 进备注）
   - 同参数多值但为**不同工况分档**（如常温/低温工作电流、热/冷启动 TTFF）→ 允许并存，不误报
4. **GQ-8.4 审计表**: 生成 A.3 关键参数端到端审计表（含 GQ-8.3 检查结论）
5. **GQ-11 源文件覆盖**: 扫描 `parsed/` 下 .md 识别需求条目→在 PRD 中搜索覆盖→覆盖率≥95% PASS / 85-95% WARN / <85% BLOCKED
6. **GQ-5 六维评分**: CMP(20%)+VER(20%)+CON(20%)+TRC(20%)+CLR(15%)+PRI(5%)，≥75 GREEN
7. **输出**: 派发参数 `prd_file` 指向的 PRD 文件（`prd-{spec_id}.md`）+ `phase_quality_score` frontmatter
	6. **GQ-14 差分门禁**（有基线时强制执行）:
	   a. 加载派发参数 `source_catalog` 指向配置的 `#arch_drift_patterns` 段（ADP-STRUCT-001~005；参数为空 = 跳过 GQ-14）
	   b. 若 .bak 基线文件存在 → 逐项执行结构性对比：
	      - ADP-STRUCT-001: §2.3 表项数偏差 > 20% → [ARCH-SHIFT-HIGH]，追加 ADL
	      - ADP-STRUCT-002: 器件从具体型号降级为泛化描述 → [VALUE-LOST]，追加 ADL
	      - ADP-STRUCT-003: 表结构列变化 → 记录 ADL
	      - ADP-STRUCT-004: 数值型参数偏差 > 基线值±30% → [VALUE-SHIFT]
	      - ADP-STRUCT-005: 同 FC 条目数偏差 > max(30%, 3条) → 逐条追溯
	   c. 检测结果写入 A.4 ADL（decision_status=pending）
	   d. 无基线 → 跳过 GQ-14，记录 [GQ-14-SKIPPED: no baseline]
	   e. GQ-14 未执行 → 不得输出最终 PRD.md
	7. *

### 硬约束（违反即整块回退 scripted）

- **每个 Worker 实例只处理1个 Block**（硬约束）。`is_master=true` 的 Worker 额外执行 Step 7
- **数值必须从 prd-merged.md 逐字照搬**（硬约束）
- **章节标题必须与 PRD.md.tpl 完全一致**（硬约束）
- **内联质量断言（IQ-1~18）在生成时即时校验**，失败立即修正（IQ-13G/14/15/16/17/18 为 V8.3/V1.2 质量规范强化项；正文净化见 Step 3.5）
- **GQ-8 仅在 Step 6 执行**，且必须独立读取 extract 原始数据（不依赖 Worker 自身生成时的记忆）
- 单次 Write ≤ 80 行，超出用 Edit 追加

### Write 后自检（强制）

- Read 自检：`^\| REQ-` 行数 == 本 Block 预期 entries 数；每行第 6/7 列为 `<!--SRC-->`；
  抽 3 条数值与本条目 params 比对一致。

## 跨协议引用检测（保留，两模式通用）

渲染时逐数值回查 derived_from 源文档：值来自其它源 → `[CROSS-PROTOCOL-INFERENCE]` 注释；
领域知识推断 → `<INFERRED:名称>` 占位 + OI；安全关键参数（电压/电流/温度阈值/锁车）禁止
推断，用 `<REQUIRED:名称>` 占位；同条目推断 ≥3 处 → 整条 `[BLOCKED-CROSS-PROTOCOL]` 入 OI。

## 基础宪法

[宪法规则已由 Orchestrator 内联注入本 prompt，无需重复 Read _base.md]

## Gate Check（执行前逐项检查）

- [ ] `prd-merged.md` 存在
- [ ] `assigned_block` 为有效值（N / D）
- [ ] `spec_id` 参数已传入且非空
- [ ] `output_dir` 目录存在（不存在则创建）

## 门控分工（K-17 去重）

- 表格结构类 GQ（REQ 计数 / 章节齐全 / A.6 格式 / retention）→ **pipeline 工具侧**（verify 阶段）
- 本 Worker 仅自检：叙事段 sentinel 齐全（N）或行数与数值回环预检（D）
