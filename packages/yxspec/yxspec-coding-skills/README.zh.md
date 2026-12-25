---
description: "YXSpec 编码技能：把修复循环、发布、静态核查与单元测试流水线脚本操作暴露为宿主工具。"
kind: "package-reference"
---

# @deepseek-ai/dsh-yxspec-coding-skills

[English](README.md) | 中文

## 概述

用 `dsh-yxspec-coding-skills` 以宿主工具执行 YXSpec 编码技能的确定性操作，而不再在各 skill 中携带 Python 脚本：修复循环上下文构建与驱动、发布与 SDK 版本/状态操作、MISRA 静态核查流水线，以及单元测试流水线的检查与报告生成。各工具保留原脚本的参数、文件、消息与退出码行为，并以 JSON 返回。这些工具只在项目声明了 YXSpec 流程的会话中激活。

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

把插件挂载到领域服务旁边，声明了 YXSpec 流程的项目的会话就能使用编码技能工具。

### 何时选用

任何运行 YXSpec 编码技能的部署都应选用它，因为这些 skill 的步骤 cell 调用这些工具，而不再在每个技能包中携带 Python 脚本。不运行这些技能的部署无需安装。

### 最小配置

```yaml
- id: yxspec-coding-skills
  name: '@deepseek-ai/dsh-yxspec-coding-skills'
```

插件不接受配置字段。路径相对调用 agent 的工作目录解析。

### 工具

每个工具对应一个已转换脚本，并返回 `{ exitCode, output, data }`。

| 工具 | 覆盖范围 |
|---|---|
| `yxspec_fix_loop` | 驱动编码修复循环动作 |
| `yxspec_build_fix_context` | 从一条失败记录构建带类型的修复上下文 |
| `yxspec_version_state` | 读写发布版本状态账本 |
| `yxspec_version_bump_macro` | 执行发布 bump 门禁检查 |
| `yxspec_release_pack` | 打包发布报告与产物 |
| `yxspec_version_promote_macro` | 通过阶段门控推进应用版本宏 |
| `yxspec_version_macro_sync` | 把 BSP 版本回灌到主仓宏 |
| `yxspec_tag_bsp` | 对 BSP 版本执行门控、打 tag 与推送 |
| `yxspec_state_writeback` | 把 SDK 发布状态写回账本 |
| `yxspec_misra` | 运行离线 MISRA C 2012 检查器 |
| `yxspec_issue_parser` | 从分析 XML 解析生成修复计划 |
| `yxspec_runner` | 驱动静态核查扫描器 |
| `yxspec_translator` | 把 HTML 报告翻译为中文 |
| `yxspec_brief_check` | 对照模板与任务队列检查单元测试 brief |
| `yxspec_collect_check` | 收集并检查模块测试结果 |
| `yxspec_dep_scan` | 为 UT brief 扫描依赖与公开接口 |
| `yxspec_gate_check` | 检查 UT 流水线门禁项 |
| `yxspec_render_prompt` | 从模板与映射渲染 issue prompt |
| `yxspec_report_check` | 检查 UT 报告族与覆盖率产物 |
| `yxspec_scenario_check` | 对照矩阵检查场景文档 |
| `yxspec_scope_scan` | 扫描范围并写出任务队列 |
| `yxspec_ut_report` | 生成逐模块与汇总 UT 报告 |

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节 — 点击展开</summary>

插件声明 `inject = ['tools', 'workingDirectory', 'workspaceRegistry']`，并按与 `yxspec-step` 相同的 YXSpec 项目守卫，为每个已转换 CLI 脚本注册一个 `defineTool` 定义。每个工具解析调用 agent 的工作目录，并委派给 `src/scripts/` 下的模块。

共享库模块（`cppcheckdata.ts`、`misra-9.ts`、`subprocess-helper.ts`）与 CLI 脚本一并转换，并由其消费者导入。脚本模块只使用 Node 内置模块；XML、CSV 与文件转换在本地实现。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件身份、注入与 `apply` 入口 |
| [`src/tools.ts`](src/tools.ts) | 工具注册与工作目录解析 |
| [`src/scripts/`](src/scripts/) | 已转换编码技能脚本与内部库 |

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

### YXSpec 编码技能工具结果

#### 模型看到什么

每次调用返回一个 JSON 对象 `{ exitCode, output, data }`：`exitCode` 保留原脚本的进程式退出码（`0` 成功），`output` 承载打印文本，`data` 对这些工具为 `null`。

#### Token 影响

调用前不占 token。每次调用追加一个 JSON 结果；大多数工具只打印简短摘要，静态核查报告与修复计划占满生成报告的大小。

#### KV Cache 影响

仅追加。每个结果都是 Session 日志的普通新增，既不改写系统提示词，也不改写任何先前消息，因此对话已产生的 provider 缓存可继续复用。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **外部工具链仍需外部安装** — 静态核查仍需要 cppcheck 及其 addons；本包只宿主已转换的编排与分析脚本。
- **已转换脚本正文不纳入逐文件覆盖率** — 本包的注册与执行路由受门禁约束，脚本转换保留聚焦测试与覆盖率豁免。
- **旧版重复编码技能目录** — 同一阶段移除 `coding/swe-*` 镜像副本；这四个流程只保留规范版 `yxspec/yxspec-*` 技能。
- **XML 与 CSV 解析为本地实现** — 已转换的静态核查工具只覆盖脚本使用的 cppcheck 报告结构，不提供通用 XML 或 CSV 库。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

无。

</details>
