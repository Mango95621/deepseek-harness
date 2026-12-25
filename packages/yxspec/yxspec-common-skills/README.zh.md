---
description: "YXSpec 通用技能：把缺陷报告、评审、项目引导与子模块提交脚本操作暴露为宿主工具。"
kind: "package-reference"
---

# @deepseek-ai/dsh-yxspec-common-skills

[English](README.md) | 中文

## 概述

用 `dsh-yxspec-common-skills` 以宿主工具执行 YXSpec 通用技能的确定性操作，而不再在各 skill 中携带 Python 脚本：缺陷上下文聚合与报告生成、SQTP/TC/TR 评审门禁与评分、项目引导结构校验与收口检查，以及按 `.gitmodules` 分组的子模块提交。各工具保留原脚本的参数、文件、消息与退出码行为，并以 JSON 返回。这些工具只在项目声明了 YXSpec 流程的会话中激活。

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

把插件挂载到领域服务旁边，声明了 YXSpec 流程的项目的会话就能使用通用技能工具。

### 何时选用

任何运行 YXSpec 通用技能的部署都应选用它，因为这些 skill 的步骤 cell 调用这些工具，而不再在每个技能包中携带 Python 脚本。不运行这些技能的部署无需安装。

### 最小配置

```yaml
- id: yxspec-common-skills
  name: '@deepseek-ai/dsh-yxspec-common-skills'
```

插件不接受配置字段。路径相对调用 agent 的工作目录解析。

### 工具

每个工具对应一个已转换脚本，并返回 `{ exitCode, output, data }`。

| 工具 | 覆盖范围 |
|---|---|
| `yxspec_apply_enhancement_patches` | 应用缺陷报告增强补丁 |
| `yxspec_build_def_context` | 构建缺陷报告上下文 JSON |
| `yxspec_context_build` | 驱动缺陷上下文步骤入口 |
| `yxspec_enhance_patches` | 生成、应用并校验增强补丁 |
| `yxspec_find_module_candidates` | 为缺陷报告定位候选模块 |
| `yxspec_generate_defect_reports` | 生成逐缺陷与汇总报告 |
| `yxspec_generate_enhancement_patches` | 生成增强补丁文件 |
| `yxspec_report_render` | 渲染缺陷报告步骤产物 |
| `yxspec_verify_defect_enhancement` | 校验生成报告中的增强锚点 |
| `yxspec_gates_sqt_tp` | 运行 SQTP 机械门禁检查 |
| `yxspec_score_weighted` | 运行加权 SQTP 评审评分引擎 |
| `yxspec_blocks_regex_split` | 切分并索引 TC 块，执行幂等预检 |
| `yxspec_render_json2md` | 把 TC 评审 JSON 结果渲染为 Markdown |
| `yxspec_sources_map` | 为 TC 评审索引原始文档源 |
| `yxspec_score_engine` | 运行 TR 人工评审评分引擎包装 |
| `yxspec_score_tr_engine` | 运行八维 TR 评分引擎 |
| `yxspec_target_scan` | 为 TR 人工评审扫描目标项 |
| `yxspec_verdict_counts` | 统计 TR 裁决计数 |
| `yxspec_writeback_inline` | 原地写回 TR 评审结果 |
| `yxspec_bootstrap_check_structure` | 校验项目引导的文档结构 |
| `yxspec_bootstrap_collect_check` | 校验 code-to-SRS worker 结果 |
| `yxspec_bootstrap_collect_check_prd` | 校验 SWR/SRS-to-PRD worker 结果 |
| `yxspec_bootstrap_render_prompt` | 渲染项目引导 worker 提示词 |
| `yxspec_bootstrap_scan_srs` | 扫描 SW-SRS 输入用于 PRD 生成 |
| `yxspec_submodule_commit` | 按 `.gitmodules` 分组提交子模块变更 |

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

插件声明 `inject = ['tools', 'workingDirectory', 'workspaceRegistry']`，并按与 `yxspec-step` 相同的 YXSpec 项目守卫，为每个已转换 CLI 脚本注册一个 `defineTool` 定义。每个工具解析调用 agent 的工作目录，并委派给 `src/scripts/` 下的模块。

共享库模块（`module-map-io.ts`、`commit-helpers.ts`）与 CLI 脚本一并转换，并由其消费者导入。脚本模块只使用 Node 内置模块。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件身份、注入与 `apply` 入口 |
| [`src/tools.ts`](src/tools.ts) | 工具注册与工作目录解析 |
| [`src/scripts/`](src/scripts/) | 已转换通用技能脚本与内部库 |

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

### YXSpec 通用技能工具结果

#### 模型看到什么

每次调用返回一个 JSON 对象 `{ exitCode, output, data }`：`exitCode` 保留原脚本的进程式退出码（`0` 成功），`output` 承载打印文本，`data` 对这些工具为 `null`。

#### Token 影响

调用前不占 token。每次调用追加一个 JSON 结果；大多数工具只打印简短摘要，缺陷上下文与评审报告占满生成报告的大小。

#### KV Cache 影响

仅追加。每个结果都是 Session 日志的普通新增，既不改写系统提示词，也不改写任何先前消息，因此对话已产生的 provider 缓存可继续复用。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **已转换脚本正文不纳入逐文件覆盖率** — 本包的注册与执行路由受门禁约束，脚本转换保留聚焦测试与覆盖率豁免。
- **旧版重复通用技能目录** — 同一批次移除 `common/` 下的四个镜像副本；这些评审流程只保留规范版 `yxspec/yxspec-*` 技能。
- **项目引导工具保留技能前缀** — 项目引导检查以 `yxspec_bootstrap_` 前缀注册，避免与其他技能包中的同名工具冲突。
- **外部 Python 与 git 仍属外部** — 子模块提交仍调用宿主 git CLI；其他工具也可能像原脚本一样调用外部检查器。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

无。

</details>
