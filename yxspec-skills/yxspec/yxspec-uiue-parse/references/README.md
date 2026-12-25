# legacy-chain —— 旧 15 大屏链与退役工具（源 §6 · 现役不跑 · 单副本整体搬运）

> 本目录**不是**本命令的现役执行面，任何步骤都不得调用它。它是源技能 SKILL.md §6「legacy（现役不跑，保留历史/兼容）」明示保留的兼容件，按迁移「单源不重复」原则整体搬来一份（不散落到各 step、不做副本），用途只有两个：
> ① 历史/兼容用途（旧链路若被仓外流程直接调用，仍可按旧 CLI 跑）；
> ② 迁移对账时「源每个文件都有去向」的落位凭据。
>
> 新功能**禁止**基于本目录开发；现役链路见各 step cell 的 `strategies/*/scripts/`。

## 一、旧 Part A（V2.x/V3.x）15 大屏链 —— 已被 A0–A8 逐屏 `ui/`+`ue/`+`澄清/` + `uiue_complete` 门禁取代

| 文件 | 源用途（自述） | 退役依据 |
|---|---|---|
| `mg_organize.py` | 按大屏组织到 `parsed/01_原始客户输入/uiue` | 源 §6：旧根与 15 大屏链已弃；现役 = `uiue_rebuild.py` 直出 `parsed_ui_ue` |
| `mg_finalize.py` | 三集中文件夹（效果图/校验图/大屏级交互说明） | 源 §1 明示「不要为了对齐旧正文回退到 mg_organize/mg_finalize/mg_ue_facts 的 15 大屏链」 |
| `mg_ue_facts.py` | 聚合生成 `UE_*.md` 界面事实源 | 同上（现役 UE 事实源 = 逐屏 `ue/<大仓>/<小仓>.md`） |
| `mg_icons_bs.js` | 大屏级屏外独立图标收集 | 源 §6：大屏图标链退役 |
| `mg_pull.js` | 旧 MCP 全量拉取（`.mg_token` 来源之一） | 源 §6：旧产物根 `mg-pull` 不再作为本轮落位；现役 = CDP 直连 `mg_enum_prefix_tree.js` |
| `mg_build.py` | 从 DSL+SVG 建每屏元素模型 | 旧链（`mg_pull` → `mg_build` → `mg_render`/`mg_export`），现役 = `mg_exportapi.js` |
| `mg_render.js` / `mg_export.js` | 旧整屏渲染 / 逐元素 PNG 导出 | 同上 |
| `mg_md.py` | 由 `mg_build` 产物按**位置**配图生成屏文档 | 源 node-flow §四.1 明文「禁用 mg_md 的按位置配图」；现役 = 直读 `elements.json` 的 idx→file |
| `mg_icons.py` | 由 `mg_build` 的 SVG 生成图标明细 | 旧链（数据源已不在现役链上） |
| `mg_extract_ue.js` | 递归扫「79 帧」提取关键词节点 | 源自述即旧口径（79 帧=旧快照），且需 playwright-core（现役零该依赖） |
| `uiue_parse.py` | 双用途：`task` 子命令（现役可选）+ 旧「raw/uiue → 聚合 UE」引擎（LEGACY） | `task` 子命令 = 旧任务台账 → 按映射总表删（core ledger 三层遥测取代）；其余部分源自标 LEGACY |
| `uiue_vnext_build.py` | vNext 骨架构建（源 §1 标「早期骨架构建，保留参考」） | 现役骨架生产方 = `uiue_rebuild.py`；本件在现役 cell `scripts/` 另存一份参考副本 |

## 二、2026-09-11 退役（源 §6 用户裁决）

| 文件 | 退役依据 |
|---|---|
| `mg_overview.py` | 源件头注「⚠ 已退役（2026-09-11）：产物不再生成 `ui/_总览.html`（用户裁决）。索引以 总览.md 为准」 |
| `mg_regionfilter.py` | 源 §6：元素集只含设计侧明确标注的 `qt_`；隐藏/全透明由 A4 按导出错误文本 `transparent or invisible` 确定性归类，**不用启发式删元素** |
| `mg_cleanannotations.py` | 同上（标注清理启发式链退役） |
| `mg_remove_annotations.py` | 同族更早实现（`mg_cleanannotations` 的旧版），单源不重复 → 随该链一并移入 legacy |

## 三、源内漂移登记（迁移时发现，不静默）

- 源 §1「scripts 现役主链」仍把 `mg_cleanannotations.py` / `mg_regionfilter.py` / `mg_overview.py` / `mg_md.py` / `mg_icons.py` 列为现役，与 §6（退役裁决）和 node-flow §四.1（禁用按位置配图）冲突。本次迁移按**更具体、更晚的 §6 + node-flow 口径**处置（即不迁入现役面），并在迁移报告 §5 登记。
- 源 node-flow §四.2 要求「最终产物不设 `_meta/`」，而 A3 的 `name_map.json` 由 `uiue_nn_name.py --out <语料根>` 写在 `<语料根>/_meta/`。本迁移把语料根移到运行态（`project/traceability/uiue-parse/corpus`），两者不再冲突。
- `mg_topo_check.js` 源版硬编码写 `.claude/tmp/topology.json`（project/ 之外的旧运行态路径）：现役面那一份已改为必填 `--out`（业务口径零改动）；本目录不另存该件（它是现役探针，不是 legacy）。
