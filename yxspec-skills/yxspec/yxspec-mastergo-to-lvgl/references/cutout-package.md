# 切图包与路径约定（源 §1.1 / §1.2 / §3 步骤 1 / §6 / §7 收编）

> 本文件是 stage-assets 步的规则型附件（agent 按需读）。源 SKILL.md 的对应节已整段迁入，不再在别处保留副本。

## 1 工作区与路径约定（**仓库相对，禁写死绝对路径**）

本命令随团队仓分发到不同机器，**所有路径一律用仓库根相对写法**（`<repo>` = 含 `project/` 的仓根）：

| 角色 | 相对路径 | 说明 |
| --- | --- | --- |
| **输入**：UIUE 双文档 | `project/inputs/parsed_ui_ue/` | **uiue-parse 命令的独占产物**（本命令只读不改）：`ui/<域>/<屏>/`（manifest + 元素表 md + 设计切片 + 效果图）、`ue/<域>/*.md`、`澄清/`、`总览.md`。文档验证闭环的**只读源** |
| **输出**：v4 重建作业树 | `project/inputs/parsed_ui_ue/ui-v4/` | 本命令独占产出：`ui` 源树经 `stage-tree` 复制后就地重建的 UIUE 元素表 v4（`<域>/<屏>/`：manifest + `<屏>.md` + `assets/design/` + `_verify/`）。**文档验证闭环的作业对象**（doc-audit / doc-gate / build-page / asset-refine 一律读它） |
| **输入**：MasterGo 切图包 | 外部提供，默认根 `project/inputs/mastergo-src/`（逐作业以 `src` 覆盖） | 仅作**取材来源**；产物必须**自包含**——切片 `cp` 进页面 `assets/design/`，manifest 的 `file` 只指页面内路径 |
| **暂存**（入库前） | `project/inputs/mastergo-lvgl/staging/` | 唯一 1x PNG + `import_list.json` +（验收时）`expected_composite.png` |
| **输出**：Designer 工作区 | `project/specs/mastergo-lvgl/` | **LVGL UI Designer 打开的工程工作区就在此处**（`.bkprj` 工程 + `.ai-workspace/` + 素材库 `assets/`）。MCP 的 `aiWorkspacePath` 指向其下 `.ai-workspace/` |
| **输出**：生成的 C 代码 | 同上 `project/specs/mastergo-lvgl/` | Designer 导出的 C/H（页面初始化、素材 `.c`、事件运行时）落在同一工作区内 |
| **交付**：资源命名对照表 | `project/specs/mastergo-lvgl/资源命名对照表.md` | 交 UE 逻辑层（mapping-table 步产出） |

> **禁止**把 `/home/...`、`F:\...` 之类绝对路径写进本命令或任何产物文档——团队仓跨机器分发会失效。
> 需要绝对路径时由调用方推导：`REPO=$(git rev-parse --show-toplevel)`，再拼上表中的相对路径。
> Designer 是 Windows 进程，`aiWorkspacePath` **仍需转成 Windows 侧形态**（见 import-assets 步 `win-path.sh`）；但仓内记录一律用相对路径。

## 2 切图文件夹结构（源 §1.2）

切图包通常三层同名嵌套目录，**最内层为工作目录**：

| 文件/目录 | 作用 |
| --- | --- |
| `manifest.json` | **坐标权威来源**：`elements[]` 含 `z/x/y/w/h/file`（1x 逻辑坐标），`canvas:{w,h}`，`exportScale`（=2 即 @2x 导出） |
| `图片/z*.png` | 切图本体，**@2x 像素**（例：标注 18×28 的图实际 36×56） |
| `00-*_切图注释.md` | 分区语义注释（元素含义、动态性：点亮/闪烁/数值刷新），写对照表时参考 |
| `组装渲染.png` | 官方按 manifest 合成的基准图，用作还原验收基准 |
| `组装预览.html` / `差异图.png` / `门禁报告.md` | 人工核对用，流水线不消费 |

> 注意 manifest 的 `x/y/w/h` 是 **1x 逻辑值**；PNG 是 **2x**。所有 Designer 内坐标/尺寸用 1x 值。

## 3 解析口径（源 §3 步骤 1）

读 `manifest.json`（z 序与坐标）、`切图注释.md`（语义/动态性）、用 Read 看 `组装渲染.png`（心里有成品预期）。
确认 `exportScale==2`（@2x）——本步由 `yxspec_mastergo_staging_mastergo` 断言承载（`rc=3` 停步），不靠目测。

## 4 产物清单（源 §6，本步相关行）

| 产物 | 位置 |
| --- | --- |
| `import_list.json` + 唯一 1x PNG 暂存集 | `{{%artifact.staging}}`（留档备查） |
| `expected_composite.png` | 同暂存目录（verify-render 步回写；组装验收的期望图） |
| Designer 页面（全部图层组件） | `project/specs/mastergo-lvgl/<名>.bkprj`（用户保存后落盘） |
| 素材库 PNG（去重后唯一） | `project/specs/mastergo-lvgl/assets/` |
| **生成的 C 代码**（页面初始化 / 素材 `.c` / 事件运行时） | `project/specs/mastergo-lvgl/`（Designer 导出目录） |
| `资源命名对照表.md` | `project/specs/mastergo-lvgl/`，交 UE 逻辑层 |
| **UIUE 元素表 v4 作业树** | `project/inputs/parsed_ui_ue/ui-v4/`（build-doc 步重建；下游校验/建页/去重的作业对象） |
| **ui-lvgl 上游交接件** | `project/specs/ui-lvgl/pages/<page>/`：`ui-ue-mapping-v1.md`（v1 对照表）+ `dynamic-elements.json`（动态元素登记）——mapping-table 步产出，下游 `ui-lvgl` 硬门⑤⑥ 消费 |

## 5 脚本归属（源 §7 收编，本命令内已按策略 cell 下放）

宿主工具随 UI 工具链包提供（不再有 `~/…/scripts/` 的运行时安装位）：

| 工具 | 所属 cell | 作用 |
| --- | --- | --- |
| `yxspec_mastergo_stage_mastergo_assets` | stage-assets / staging·mastergo | 暂存去重（本步） |
| `yxspec_mastergo_verify_render` | verify-render / render-diff·composite | 合成验收 |
| `yxspec_mastergo_gen_mapping_table` | mapping-table / mapping·table-gen | 命名对照表 |
| `yxspec_mastergo_uiue_verify` / `yxspec_mastergo_uiue_gate` / `yxspec_mastergo_uiue_gate_scan` / `yxspec_mastergo_state_visibility_audit` / `yxspec_mastergo_element_geometry_audit` / `yxspec_mastergo_redundancy_audit` / `yxspec_mastergo_coverage_gap_audit` / `yxspec_mastergo_element_offset_audit` | doc-audit、doc-gate 两 cell | 文档验证闭环：拼装/分区差异/健康检查、单屏收工门控、全库体检与提交前置、状态白名单、逐元素坐标、冗余粗筛、覆盖缺口 |
| `yxspec_mastergo_bulk_v4` / `v4-lib.ts` / `unpremultiply-crop.ts` | build-doc / rebuild·v4 | v4 元素表重建生产线 + 压平层裁切 |
| `yxspec_mastergo_gen_ui_md` / `yxspec_mastergo_gen_transition_index` | build-doc / docgen·manifest-io | UI md 机读生成 + 页面跳转索引机械重建 |
| `yxspec_mastergo_asset_index_regen` / `yxspec_mastergo_asset_dedup_scan` / `yxspec_mastergo_asset_dedup_cross` / `yxspec_mastergo_asset_dedup_cluster` / `yxspec_mastergo_asset_dedup_usage` / `yxspec_mastergo_asset_dedup_plan` / `asset-metrics.ts`（7 件） | asset-refine / dedup·library-chain | **入库后**素材库去重全链（判据/阈值/SOP 见该 cell `references/asset-dedup.md`） |
| `wsl-launch-mcp.sh` / `win-path.sh` | import-assets / asset-import·mcp | WSL→Windows 拉起 MCP server（`--check` 体检、`--print-config` 打配置）/ 路径转 Windows 形态 |
| `resize-image.py`（官方上游文件） | 上游 `beken-lvgl-ui-designer/scripts/`（不在本命令内执行） | 官方原件仅作诊断/参照；@2x→1x 缩放由 `yxspec_mastergo_staging_mastergo` / `yxspec_mastergo_stage_mastergo_assets` 内建（sharp）完成 |
| `hooks/pre-commit` | doc-gate / docgate·hard-gates 的 `templates/hooks/` | UIUE 提交前置门控。**本命令不代装**——钩子作用于该仓所有协作者与并发会话 |
| 历史一次性探针（未迁移） | **不迁** | 自述「历史一次性探针（00-00 试点期），日常不用」；判据已由底图同源判定 + doc-gate 检查 7 机制化 |
