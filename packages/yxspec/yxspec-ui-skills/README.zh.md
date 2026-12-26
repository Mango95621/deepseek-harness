---
description: "YXSpec UI 技能：把 MasterGo 转 LVGL 与 UI 自动调优脚本操作暴露为宿主工具。"
kind: "package-reference"
---

# @deepseek-ai/dsh-yxspec-ui-skills

[English](README.md) | 中文

## 概述

用 `dsh-yxspec-ui-skills` 以宿主工具执行 YXSpec UI 技能链的确定性操作，而不再在各 skill 中携带 Python 脚本：MasterGo 切图暂存、UIUE v4 文档重建、元素与文档审计、门禁、LVGL Designer 素材/建页操作、资源命名对照表与上游交接件生成，以及 UI 自动调优位置流水线。各工具保留原脚本的参数、文件、消息与退出码行为，并以 JSON 返回。这些工具只在项目声明了 YXSpec 流程的会话中激活。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

把插件挂载到领域服务旁边，声明了 YXSpec 流程的项目的会话就能使用 UI 技能链工具。

### 何时选用

任何运行 YXSpec MasterGo 转 LVGL 或 UI 自动调优技能的部署都应选用它，因为这些 skill 的步骤 cell 调用这些工具，而不再在每个技能包中携带 Python 脚本。不运行这些技能的部署无需安装。

### 最小配置

```yaml
- id: yxspec-ui-skills
  name: '@deepseek-ai/dsh-yxspec-ui-skills'
```

插件不接受配置字段。路径相对调用 agent 的工作目录解析。

### 工具

每个工具对应一个已转换 CLI 脚本，并返回 `{ exitCode, output, data }`。

| 工具 | 覆盖范围 |
|---|---|
| `yxspec_mastergo_asset_import_mcp` | 经 MCP bridge 导入 LVGL Designer 素材 |
| `yxspec_mastergo_asset_dedup_cluster` | 把重复素材成簇并统计每簇引用 |
| `yxspec_mastergo_asset_dedup_cross` | 检测跨尺寸重复素材候选 |
| `yxspec_mastergo_asset_dedup_plan` | 生成逐页素材路径改指向清单 |
| `yxspec_mastergo_asset_dedup_scan` | 扫描素材库内重复项 |
| `yxspec_mastergo_asset_dedup_usage` | 列出重复素材的页面引用 |
| `yxspec_mastergo_asset_index_regen` | 重建素材库索引与退化件普查 |
| `yxspec_mastergo_bulk_v4` | 批量重建 UIUE v4 文档 |
| `yxspec_mastergo_coverage_gap_audit` | 审计页面截图的覆盖缺口 |
| `yxspec_mastergo_dedup_library_chain` | 执行素材库去重全链 |
| `yxspec_mastergo_docgate_hard_gates` | 运行 UI/UE 文档硬门禁 |
| `yxspec_mastergo_docgen_manifest_io` | 读写生成文档清单 |
| `yxspec_mastergo_docverify_uiue` | 对照 UIUE 产物树校验文档 |
| `yxspec_mastergo_element_audit_five_checks` | 运行元素五项审计 |
| `yxspec_mastergo_element_geometry_audit` | 审计元素几何与 manifest 一致性 |
| `yxspec_mastergo_element_offset_audit` | 审计截图中元素位置偏移 |
| `yxspec_mastergo_gen_mapping_table` | 生成资源命名对照表 |
| `yxspec_mastergo_gen_transition_index` | 生成 UE 跳转索引与对账 |
| `yxspec_mastergo_gen_ui_lvgl_handoff` | 生成 ui-lvgl 上游交接件 |
| `yxspec_mastergo_gen_ui_md` | 从页面目录生成逐屏 UI 文档 |
| `yxspec_mastergo_ink_diff` | 对比渲染结果与预期图墨迹 |
| `yxspec_mastergo_mapping_table_gen` | 驱动对照表生成与交接命令 |
| `yxspec_mastergo_mcp_import_record` | 记录并检查 MCP 素材导入操作 |
| `yxspec_mastergo_page_build_mcp_batch` | 驱动批量 MCP 建页操作 |
| `yxspec_mastergo_page_build_record` | 记录并检查 MCP 建页操作 |
| `yxspec_mastergo_rebuild_v4` | 驱动 v4 树/屏/批量/反预乘重建命令 |
| `yxspec_mastergo_redundancy_audit` | 审计页面清单中的冗余元素 |
| `yxspec_mastergo_render_diff_composite` | 渲染校验差异合成报告 |
| `yxspec_mastergo_screen_dedup` | 分类重复或退化屏 |
| `yxspec_mastergo_stage_mastergo_assets` | 把切图包 PNG 暂存为 1x 素材集 |
| `yxspec_mastergo_staging_mastergo` | 驱动切图包暂存与导入清单操作 |
| `yxspec_mastergo_state_visibility_audit` | 审计屏状态可见性清单 |
| `yxspec_mastergo_uiue_gate` | 运行单屏 UIUE 门禁 |
| `yxspec_mastergo_uiue_gate_scan` | 运行全库 UIUE 门禁扫描 |
| `yxspec_mastergo_uiue_verify` | 校验 UIUE 文档拼装与健康检查 |
| `yxspec_mastergo_verify_render` | 对照暂存素材校验渲染截图 |
| `yxspec_autotune_closed_loop` | 驱动 UI 自动调优闭环 |
| `yxspec_autotune_specgen_multi_channel` | 驱动多通道自动调优规格生成 |
| `yxspec_autotune_ui_pos_detect` | 从截图或 dump 检测 UI 位置 |
| `yxspec_autotune_ui_pos_diff` | 对比检测位置与规格 |
| `yxspec_autotune_ui_pos_fix` | 按偏差应用位置修复 |
| `yxspec_autotune_ui_pos_spec` | 生成或校验 UI 位置规格 |

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

插件声明 `inject = ['tools', 'workingDirectory', 'workspaceRegistry']`，并按与 `yxspec-step` 相同的 YXSpec 项目守卫，为每个已转换 CLI 脚本注册一个 `defineTool` 定义。每个工具解析调用 agent 的工作目录，并委派给 `src/scripts/` 下的模块。

共享库模块（`asset-metrics.ts`、`unpremultiply-crop.ts`、`v4-lib.ts`）与 CLI 脚本一并转换，并由其消费者导入。图像操作使用 `sharp` 依赖，YAML 解析使用 `yaml`；不启动 Python 进程。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件身份、注入与 `apply` 入口 |
| [`src/tools.ts`](src/tools.ts) | 工具注册与工作目录解析 |
| [`src/scripts/`](src/scripts/) | 已转换 UI 技能链脚本与内部库 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [YXSpec 子系统](../../../docs/subsystems/yxspec.zh.md) — 这些技能所属的阶段模型。
- [技能运行时](../yxspec-skill-runtime/README.zh.md) — 这些技能使用的共享步骤协议工具。
- [UIUE 解析工具](../yxspec-uiue-parse/README.zh.md) — UIUE 解析 skill 的工具包。
- [工具子系统](../../../docs/subsystems/tools.zh.md) — 这些工具经过的注册与执行管线。

-----

<a id="model-experience"></a>
## 模型体验

### YXSpec UI 技能链工具结果

#### 模型看到什么

每次调用返回一个 JSON 对象 `{ exitCode, output, data }`：`exitCode` 保留原脚本的进程式退出码（`0` 成功），`output` 承载打印文本，`data` 对这些工具为 `null`。

#### Token 影响

调用前不占 token。每次调用追加一个 JSON 结果；大多数工具只打印简短摘要，审计、门禁与交接报告占满生成报告的大小。

#### KV Cache 影响

仅追加。每个结果都是 Session 日志的普通新增，既不改写系统提示词，也不改写任何先前消息，因此对话已产生的 provider 缓存可继续复用。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **图像计算使用 sharp 而非 Pillow/NumPy** — 重采样、合成与 SSD 评分保持原脚本公式，可能存在轻微数值差异。
- **已转换脚本正文不纳入逐文件覆盖率** — 本包的注册与执行路由受门禁约束，脚本转换保留聚焦测试与覆盖率豁免。
- **LVGL Designer 与 MCP 仍属外部依赖** — 素材导入与建页工具仍需原脚本使用的 Designer 安装、bridge 端口与 MCP 端点。
- **不执行官方 resize-image.py** — 切图暂存使用 sharp 按 manifest 的 1x 尺寸缩放；legacy 参考副本已退役。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

无。

</details>
