# 决策点论证定义（SQT-TP 8 决策点 × SOR 逐条 ID 钉死）

> 本文件定义 sqt-tp-review 阶段 A2 的 8 个策略决策点、每个决策点的问题、SOR 检索要点与论证要求。论证产出落 `tp-review-{spec_id}-decision-args.md`（模板 `tp-review-decision-args.md.tpl`）。

## 用法

1. 对每个决策点：经 `project/knowledge/index.md` 定位 raw SOR 候选源行（无索引回退直接检索 `project/inputs/raw/`）。
2. Read 对应 raw 文档条文，记录 **SOR 依据逐条 ID + 文件路径 + 行号**。
3. 填论证表四列：SOR 依据逐条 ID / 文档落点 / 合理性结论 / 缺口与待确认。
4. 结论与缺口一律语言表述，禁止 ⚠️/🔀/✅ 符号。

---

## D1 功能域划分

**问题**：`§11.3` 功能域映射表（FD 短码全集）与 `§5.2.1` 功能域行是否真实来自 PRD 功能清单，而非臆造。

**SOR 检索要点**：产品需求规格书「产品功能清单 / 功能模块描述」章节；逐个功能核对是否进域表、域边界是否与 SOR 功能分组一致。

**论证要求**：逐功能域给 SOR 条文 ID + 行号；无法对应 → N1 偏离。

## D2 武器→结构落地

**问题**：`§6.2.1(a)` 主武器→Logic 结构落地映射（ECP+BVA/STT/STT+时间标注/决策表·分类树/MSC+E2E-BVA）是否针对本项目功能特征选择，而非套模板。

**SOR 检索要点**：SOR 功能描述中状态机/时序/组合逻辑/边界值的分布；功能是否含显式时序要求（等待/超时/并发）。

**论证要求**：每个 FUNC 域选型给 SOR 特征依据；选型与功能特征不匹配 → C6 偏离。

## D3 oracle 来源

**问题**：`§6.2.1(b)` 逐功能域 oracle 来源表是否锚定 `stimulus_observation_map.md`，观测通道与字段来源是否真实可观测。

**SOR 检索要点**：SOR 上报字段清单、观测通道描述、DUT 输出物（产物字段名 / 上报通道 / 触发指令）。

**论证要求**：oracle 行与 SOR 上报字段逐一对应；观测点非平凡而未引用 stimulus_observation_map → C5 偏离；观测通道不可达 → 登记 capability_gap（§11.5.6）。

## D4 层级选择

**问题**：`§5` 测试层级分配（单元/集成/系统/实车）是否符合 SOR 验证深度要求与 ASIL 等级。

**SOR 检索要点**：SOR 对验证深度/场景的明确要求；ASIL 等级标注；实车/台架强制项。

**论证要求**：层级选择给 SOR 依据；ASIL-C/D 相关行强制实车验证（§0.4）。

## D5 优先级预标注

**问题**：`§10.4` 域/协议级优先级预标注（频率 × 影响）是否真实反映 SOR 功能重要度与使用频次。

**SOR 检索要点**：SOR 功能重要度描述、使用频次、故障影响范围（安全/合规/可用性）。

**论证要求**：每个功能域/NFR子类/协议类型的预标注给 SOR 依据；P0（安全/法规/核心）判定与 SOR 一致。

## D6 裁剪排除降级

**问题**：`§4.4` 排除范围与 `§12` 特殊要求中的裁剪/排除/降级是否符合 SOR 明确不测项、硬件缺失项、SCOPE-EXCLUDED 标记。

**SOR 检索要点**：SOR 中明确的非需求项、SCOPE-EXCLUDED 标记、硬件不支持的声明。

**论证要求**：每项排除给 SOR 条文依据；无依据的排除 → N1/N2 偏离；SCOPE-EXCLUDED 标记与 `project/config/yxspec.json` 的 `product_scope.out_of_scope` 一致。

## D7 协议族完备性

**问题**：`§6.3` 协议一致性测试方法论是否覆盖本项目全部协议族（TSP/BLE/UART/SIF/OTA/GBT 等），与 SOR 通信通道清单一致。

**SOR 检索要点**：SOR 通信通道/协议清单；协议元数据 `project/specs/protocols/*.json`（缺失降级 `project/inputs/parsed/`）；raw 协议文档全集。

**论证要求**：协议族全集与 SOR 通道 1:1；缺协议 → C2 偏离；cmd_id 完备性口径锚定 §4.2（不重复展开，DRY）。

## D8 标签生命周期

**问题**：`§11.5.6` 生命周期表（@known-fail / @needs-{cap} / @manual @risky / @untested-by-design / blocked_by_capability_gap）的入列/清退条件是否与 SOR 已知缺陷、能力缺口契约一致。

**SOR 检索要点**：SOR 已知缺陷/限制声明；能力缺口；`stimulus_observation_map.md` verified=blocked 的链路。

**论证要求**：每标签入列条件给 SOR/映射表依据；标签取值全集引用 `_sqt-constants.md §0.15`（不内联）。
