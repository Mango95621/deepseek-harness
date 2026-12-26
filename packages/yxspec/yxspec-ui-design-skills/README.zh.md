---
description: "YXSpec UI 设计技能：把 LVGL 设计复刻、UI LVGL、可视化看稿台与 UI 素材族脚本操作暴露为宿主工具。"
kind: "package-reference"
---

# @deepseek-ai/dsh-yxspec-ui-design-skills

[English](README.md) | 中文

## 概述

用 `dsh-yxspec-ui-design-skills` 以宿主工具执行 YXSpec UI 设计技能的确定性操作，而不再在各 skill 中携带 Python 脚本：LVGL 设计复刻图像对比与切片、UI 绑定与门禁检查、可视化看稿台 HTML/EEZ/板级生成，以及 UI 素材族与去重分析。各工具保留原脚本的参数、文件、消息与退出码行为，并以 JSON 返回。这些工具只在项目声明了 YXSpec 流程的会话中激活。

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

把插件挂载到领域服务旁边，声明了 YXSpec 流程的项目的会话就能使用该技能工具。

### 何时选用

任何运行 YXSpec LVGL 设计复刻、UI LVGL、看稿台或 UI 素材族技能的部署都应选用它，因为这些 skill 的步骤 cell 调用这些工具，而不再在每个技能包中携带 Python 脚本。不运行这些技能的部署无需安装。

### 最小配置

```yaml
- id: yxspec-ui-design-skills
  name: '@deepseek-ai/dsh-yxspec-ui-design-skills'
```

插件不接受配置字段。路径相对调用 agent 的工作目录解析。

### 工具

每个工具对应一个已转换 CLI 脚本或合并后的脚本族，并返回 `{ exitCode, output, data }`。

| 分组 | 工具 |
|---|---|
| LVGL 设计复刻 | `yxspec_ui_design_approx_ingest` `yxspec_ui_design_contact_sheet` `yxspec_ui_design_diffregions` `yxspec_ui_design_downscale_2x` `yxspec_ui_design_find_image` `yxspec_ui_design_ink_boxes` `yxspec_ui_design_label_fit` `yxspec_ui_design_normalize_slices` `yxspec_ui_design_postfix_semantic_names` `yxspec_ui_design_refcheck` |
| UI LVGL | `yxspec_ui_design_binding_registry_anchor` `yxspec_ui_design_freshness_stale_report` `yxspec_ui_design_gatecheck_nine_gates` `yxspec_ui_design_match_evidence` `yxspec_ui_design_probe_designer_caps` `yxspec_ui_design_triggers_extract` |
| 可视化看稿台 | `yxspec_ui_design_board` `yxspec_ui_design_eez_project` `yxspec_ui_design_simulator` |
| UI 素材去重 | `yxspec_ui_design_dedupe` |
| UI 素材族 | `yxspec_ui_design_family` |

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

插件声明 `inject = ['tools', 'workingDirectory', 'workspaceRegistry']`，并按与 `yxspec-step` 相同的 YXSpec 项目守卫，为每个已转换 CLI 操作注册一个 `defineTool` 定义。每个工具解析调用 agent 的工作目录，并委派给 `src/core/` 或 `src/scripts/` 下的模块。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件身份、注入与 `apply` 入口 |
| [`src/tools.ts`](src/tools.ts) | 工具注册与工作目录解析 |
| [`src/core/`](src/core/) | 共享转换辅助与合并脚本族 |
| [`src/scripts/`](src/scripts/) | 各 skill 的已转换脚本 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [YXSpec 子系统](../../../docs/subsystems/yxspec.zh.md) — 这些技能所属的阶段模型。
- [技能运行时](../yxspec-skill-runtime/README.zh.md) — 这些技能使用的共享步骤协议工具。
- [工具子系统](../../../docs/subsystems/tools.zh.md) — 这些工具经过的注册与执行管线。

-----

<a id="model-experience"></a>
## 模型体验

### YXSpec 技能工具结果

#### 模型看到什么

每次调用返回一个 JSON 对象 `{ exitCode, output, data }`：`exitCode` 保留原脚本的进程式退出码（`0` 成功），`output` 承载打印文本，`data` 在脚本产出结构化 JSON 时承载该数据。

#### Token 影响

调用前不占 token。每次调用追加一个 JSON 结果；大多数工具只打印简短摘要，分析、评审与审计报告占满生成报告的大小。

#### KV Cache 影响

仅追加。每个结果都是 Session 日志的普通新增，既不改写系统提示词，也不改写任何先前消息，因此对话已产生的 provider 缓存可继续复用。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **已转换脚本正文不纳入逐文件覆盖率** — 本包的注册与执行路由受门禁约束，脚本与核心正文保留覆盖率豁免。
- **Python 子进程包装器已退役** — 已转换模块在进程内运行，旧 `*_subprocess.py` 入口没有宿主工具对应项。
- **外部工具链仍属外部依赖** — 构建、设备、仿真器与可视化操作仍需原脚本调用的本地工具。
- **部分 Python 重复辅助已移除** — 共享辅助与重复脚本副本已由 `src/core/` 下的共享核心模块取代。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

无。

</details>
