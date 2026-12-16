---
description: "Web GUI 里的 IDE 风格 Git 面板：分支与提交历史、暂存与提交/amend 未提交变更、差异评审，以及面板按需向模型索取的提交信息草稿。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-client-ui-git-panel

[English](README.md) | 中文

## 概述

用 `dsh-client-ui-git-panel` 在对话里操作项目的 Git 历史，而不必另开终端：面板给出提交图与未提交变更（暂存、提交、amend、丢弃、推送）、任意提交或引用对之间的差异视图、worktree 与 Git Flow 操作，以及输入框上的分支标记。它随 `web` profile 一起发布，可作为对话区标签页、右侧边栏面板或两者同时出现，并在操作者按下时让模型起草一条提交信息。命令都走宿主自己的 subprocess 与 Session 服务；编辑器与图形预览按需加载。

## 目录

- [使用本包](#use-this-package)
- [实现说明](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与待办事项](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

启动 `dsh --profile web` 并打开 Git 标签页：面板读取 Session 工作目录所在的仓库，首次读取无需任何配置。

部署若组合了 harness 的工作区注册表（workspace registry），Session 所属**项目**声明的仓库也会进入这份列表：项目记录了自己跨越的若干目录，因此会话位于其中任意一个目录、或位于其下任意深度时（子包目录、模型移动进去的检出），无需 `.code-workspace` 文件就能切换到该项目的其余仓库；多个项目都覆盖该目录时取最近（最长）的那个根。这份列表来自项目自身的持久记录，不是插件设置——没有配置仓库路径的配置字段——因此未组合该注册表的部署（headless、acp）看到的仍然只是工作目录所在的仓库。工作在多仓库项目里的会话，其列表会比此前更长：这些新增行就是项目声明的其余仓库，面板此前不会读取它们。

无法用相对路径表达（另一个 Windows 盘符、UNC 共享）的声明根与其余行一样可选，按**绝对路径**抵达。选中它即把面板切到该路径：仓库列表此后就以它为基准计算，因此它之下的检出（嵌套仓库与 `git worktree` 检出）会被逐层列出，而会话自己的仓库与项目的其余根仍留在列表里作为返回之路。host 只在该路径位于项目声明的某个根之内、且确为工作树顶时才放行，因此客户端无法让面板读取项目未声明的目录；其余仓库请求依旧使用相对于会话工作目录的路径。

列表分两段。第一段是可切换的根：会话自己的检出（带 `Session` 标签）、面板当前锚定的根，以及项目与 `.code-workspace` 文件声明的每一个根。第二段是该根之下的检出：扫描在它内部找到的仓库，以及它的 `git worktree` 检出。项目根因此一次点击即可切换，而不是先点开某个根才看到它自己的树；某个根属于哪一段也不随它被选中而改变。两段都有行时才画段标题。文件标签页状态栏的浏览根菜单按同一规则分段，因此两处切换路径的地方对同一个根的说法一致。

### 何时选择它

当操作者希望在 harness 内而不是另一个终端里提交、评审与推送，并且交付所用的检出对 Session 是已知的时候选它。把 Git 完全留在操作者自己工具里的部署，从 profile 里去掉这个 bundle 不会有任何损失；agent 自己的 `bash` 工具照样能跑 Git。

### 最小配置

```yaml
- id: git-panel
  config:
    placement: sidebar
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `placement` | `all` | 面板显示为对话区标签页、右侧边栏面板，或两者都要。 |
| `markerStyle` | — | 输入框分支标记的外观；缺省表示该 profile 从未选择过。 |
| `hideComposer` | `false` | 在对话区 Git 标签页隐藏底部输入框，把高度让给面板。 |
| `defaultDiffView` | `unified` | 差异视图打开时的布局：unified 或 split。 |
| `changesView` | — | 未提交变更为平铺还是目录树。 |
| `graphStyle` | — | 提交图的绘制风格。 |
| `detectCheckouts` | `true` | 是否查找工作目录之外的检出（Android 式代码树、worktree）。 |
| `followSessionCheckout` | `true` | 是否跟随 Session 工作目录的变化。 |
| `repoLimit` | — | 单个面板读取仓库数量的上限。 |
| `filesFollowRepo`、`collapseReposOnPick` | `false` | 文件列表是否跟随所选仓库，以及选中一个仓库时是否收起其余仓库。 |
| `allowFileEdit` | `true` | 是否允许在面板编辑器里改动文件。 |
| `codeWorkspace`、`compactPackages` | `off`、`true` | VS Code workspace 文件处理，以及紧凑的包视图。 |
| `flowEnabled` | `true` | 分支菜单里是否提供 Git Flow 入口。 |
| `suggestEnabled` | `true` | 是否提供提交信息建议控件。 |
| `suggestLanguage`、`suggestPrompt` | — | 建议使用的语言，以及操作者自己的撰写规则。 |
| `suggestProvider`、`suggestModel`、`suggestReasoningEffort` | — | 把建议固定路由到某个 provider、模型与推理强度，而不是用 Session 默认值。 |
| `suggestMaxBytes`、`suggestMaxOutputTokens`、`suggestTimeoutMs` | — | 对建议的差异输入、输出与调用时间的约束。 |

除运行上限（仅限 profile 配置）外，每个字段都可以在插件详情页实时编辑（[配置目录](../../../docs/config-catalog.zh.md)）。

-----

<a id="understand-the-implementation"></a>
## 实现说明

<details>
<summary>实现细节——点击展开</summary>

Host 半边是一条 cordis 配置行：`GitPanelService` 绑定 `dbGitPanel` typert Remote 命名空间，暴露七个端点——`snapshot`、`run`、`query`、`suggest`、`version`、`openFile`、`writeFile`——并把宿主的 `subprocess`、`sessions`、`sessionPersistence` 适配成结构化的 `SnapshotDeps`。Git 本身以普通子进程命令运行；除了操作者要求的操作之外不写入仓库（`run` 执行一份已规划的动作，每份计划都要通过 `src/host/validate.ts` 里的路径、修订、分支与远端守卫）。

规划与执行分开：`src/host/actions.ts` 与 `src/host/flow-ops.ts` 决定要跑什么，`src/host/action-ops.ts` 负责执行，`src/host/parser.ts` 里的解析器把 porcelain 输出变成 `src/types.ts` 声明的线上类型。浏览器半边注册三个槽位——对话视图、输入框标记、插件详情页自己的配置表单——文案都放在 `dbGitPanel` 命名空间下的多语言字典里。编辑器（CodeMirror）与图形预览（Mermaid）是包内 chunk，由客户端打包器产出在 `lib/client.js` 旁边，浏览器首次使用时通过 `require.async` 拉取。

</details>

-----

<a id="further-exploration"></a>
## 延伸阅读

- [Subprocess](../../subprocess/subprocess/README.zh.md) —— 每条 Git 命令所经的服务。
- [Typert 协议](../../typert/protocol/README.zh.md) —— 面板 host 半边绑定的 Remote 缝。
- [客户端槽位](../ui-slots/README.zh.md) —— 面板三处注册的落点。

-----

<a id="model-experience"></a>
## 模型体验

### 提交信息建议

#### 模型看到什么

面板的建议控件是本包唯一发起的模型请求，由操作者的手势触发而非在 agent loop 内：一次请求，system 提示词是任务与语言包装加上操作者自己的撰写规则（`suggestPrompt`），唯一的 user 消息携带差异帧。`suggestProvider`、`suggestModel`、`suggestReasoningEffort` 决定路由；未设置时使用 Session 的默认路由。

#### Token 影响

差异输入受 `suggestMaxBytes` 约束，输出受 `suggestMaxOutputTokens` 约束，因此每次按下最多付出包装文本加上该输入的量，一次。

#### KV Cache 影响

对 Session 的缓存前缀没有影响：该请求不属于任何 Session 轮次，面板也从不为 Session 添加提示词段落或工具 schema。

## 已知限制与待办事项

<a id="known-limitations-and-deferred-work"></a>

- **Git 以子进程命令逐份计划运行** —— 面板不是 Git 库绑定：每个手势规划命令再执行，因此读取与写入之间仓库状态发生变化的仓库会被如实报告，而不是被合并。
- **面板的仓库来自 Session** —— 包括工作目录自身所在的仓库、`detectCheckouts` 在其下扫描到的仓库、Session 所属项目声明的根，以及 `.code-workspace` 文件列出的文件夹。除此之外不会提供其它仓库；声明了但不是 work tree 顶层、或已经消失的根不会成为行。
- **项目按目录解析，不按会话归属** —— 会话的工作目录必须位于项目某个声明根之内（含根本身）；在所有根之外时仍是单仓库行为，被移动到任何项目都未覆盖的目录的会话也不会跟随它最初所属的项目。
- **没有任何声明覆盖的检出仍不可选** —— 项目声明的根都不包含、且任何相对路径都无法抵达的 `git worktree` 检出（例如另一个盘符上的目录）会带着原因列出而不是可选；按绝对路径可达的只有项目或 `.code-workspace` 文件声明过的树。
- **建议在 agent loop 之外** —— 它的请求与回答不属于 Session 记录的一部分；面板展示它收到的草稿。
- **编辑器与图形 chunk 按需加载** —— CodeMirror 编辑器与 Mermaid 预览是独立 chunk，首次使用要等一次拉取才渲染。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作背景——点击展开</summary>

本包是独立插件 `@xbzbing/dsh-git-panel` 的移植，本仓库现在是它的唯一源（[迁移说明](../../../docs/upgrade-guide/v0.2.2-rc.4/web-profile-git-panel/guide.zh.md)）。移植保留了上游的模块边界，把入口改成仓库的插件协议（具名 `name`/`inject`/`Config`/`apply`，无 default 导出），把线上类型移到 `src/types.ts` 以便 typert 从非根子路径发布，并用仓库的客户端打包 preset 取代上游的 esbuild 构建。

</details>
