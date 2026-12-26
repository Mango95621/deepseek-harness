---
description: "分栏页面与项目配置弹窗：以其他插件注册的分栏为卡片，并内置「环境」分栏。"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-session-panel

[English](README.md) | 中文

## 概述

`dsh-client-ui-session-panel` 在对话中新增**环境**与**子智能体**两个视图：与「对话」并列、由视图标签行选择的页面，每个页面为注册进它自己分栏列表的每个分栏画一张卡片；「环境」页内置「环境」分栏及其工作目录行。页面关闭时也必须可见的信息标记在该页面的标签上。本包还在每个项目行的菜单中、「在文件夹显示」下方加入**编辑项目**，打开标题为「编辑项目」的项目配置弹窗。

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

`@deepseek-ai/dsh-web-app` 套件默认加载本包。一个页面是正文列里的一页：选中它的标签，对话就被卡片替换；选回「对话」即返回。它是滚动容器里的一页，而不是浮在正文上的面板，因此不遮挡任何内容，除了它自己的标签，没有别的控件显示或隐藏它。该滚动容器由所有视图共用，而页面不保留自己的阅读位置，因此选中标签时它总是从头部开始显示，无论上一个视图把它滚到多深。「环境」页在本部署中就是 ASPICE 界面，因此它的标签在每种语言下都读作 `ASPICE4.0`；该视图的 id 仍是 `environment`，已存的视图选择、角标与分栏注册都以它为名。

<a id="contribute-a-section"></a>
### 贡献分栏

页面画的是它自己注册所声明的那个列表，一个分栏就是该列表里的一次注册：`id` 用于寻址，`order` 升序排列，必填的 `label` 是标题，页面按当前语言画在分栏卡片上。分栏组件负责渲染正文，没有内容时什么都不渲染，卡片与标题随之隐藏。每个分栏收到一个 owner 值：`showChat()` 选中会话打开时所在的那个视图，也就是持有输入框的那个——把工作交还给会话 Agent 的分栏会把请求写进那里，并用它把操作者带到请求所在的位置。页面本身不点名别的视图 id：这个选择归 shell 所有。标题尾部的控件（例如计数或刷新按钮）注册到紧跟分栏列表、以分栏 `id` 为键的 actions slot。

| 页面（`conversation.view` 的 id） | 分栏注册进 | 标题尾部控件 |
|---|---|---|
| `environment` | `conversation.environment.section` | `conversation.environment.section.actions` |
| `subagents` | `conversation.subagents.section` | `conversation.subagents.section.actions` |

项目配置弹窗是一次 `shell.overlay` 注册，而不是对话视图。它声明 root 作用域的分栏列表 `conversation.config.section`；每个分栏收到弹窗的 owner 值 `{ workspaceId }`，编辑该弹窗所打开的项目，而不是从当前会话解析项目。弹窗不声明标题尾部控件 slot，操作者点击关闭控件、按 Esc 或点击遮罩时关闭。

缺少 label 的分栏会报告到控制台，并且不显示。内置的分栏依次是「环境」页上的「环境」（`order: 0`）、[forge 套件](../../experimental/client-ui-forge/README.zh.md)的「变更请求」（`100`）、[「共享任务」](../ui-agent-team/README.zh.md)（`250`）与[「后台任务」](../ui-jobs/README.zh.md)（`300`），同页还有 [YXSpec 流程](../ui-yxspec/README.zh.md)（`20`）；「子智能体」页上是[「子智能体」](../ui-subagent/README.zh.md)（`0`）；项目配置弹窗中是 [YXSpec 的代码库路径、输入物与编译服务器](../ui-yxspec/README.zh.md)（`0`、`5`、`10`）。

页面没有内容可显示时会画一个占位，而不是一列空白：该页类型的图标压在三级文字色的一行说明上，其下是更安静的一行、说明这里会出现什么，由分栏页面的样式表居中。有没有内容由页面自己测量——分栏在渲染时决定自己是否为空，也就是什么都不渲染——因此页面读它画出的正文，在没有一份正文含有内容时显示占位：一张卡片都没有、卡片的正文出口为空，或正文里只有一个空的行出口。卡片内容变化时页面会重新测量，因此分栏一旦有了行，占位就会消失。「环境」页说明暂无内容、本会话的信息会出现在这里；「子智能体」页说明暂无子智能体、智能体委派工作时它们会出现在这里；项目配置弹窗说明暂无配置项、项目的代码库目录、输入物与声明的编译服务器会出现在这里。无论哪种情况标签都在：页面由命名它的插件注册，而不是由填充它的插件注册。

多个插件共用一个标题时，把行注册到分栏拥有者的行 slot 中。内置「环境」分栏（`id: 'environment'`，`order: 0`）声明 `conversation.environment.row`，其中的 `project` 行（`order: 0`）显示会话的工作目录：`workingDirectory` 投影记录的当前目录；投影尚未送达或没有记录时，依次取会话创建时所在的目录、列出本会话的工作区目录。该行先显示目录名，再以三级文字色显示父目录，放不下时以省略号截断；悬停 500ms 后出现的提示写明工作目录并给出完整路径。两处都把宿主家目录缩写为 `~`。右键该行或点其「更多」按钮会打开共享的 `directory` 上下文菜单。forge 套件在 order 20 与 30 处添加检出行与本地变更行。拥有共享分栏的插件用同样方式声明自己的行 slot。

页面关闭时也要可见的标记（例如提醒需要处理的圆点）放进以被标记页面 `id` 为键的 keyed slot `conversation.view.indicator`：该页持有的分栏用 `environment`，子智能体分栏的运行圆点用 `subagents`。每个占位是一个元素：标签把它排在文字末端，占位负责设置 `background`，并带有说明自身的文字，这些文字会成为标签无障碍名称的一部分。占位会重叠，`priority` 高的画在低的上方。owner 属性 `viewShown` 让只是重复页面内容的标记在页面打开时不渲染。「子智能体」与「后台任务」在任务运行且各自页面关闭时显示蓝点（`priority` 10 和 20）；forge 套件的红色提醒点（`priority` 100）画在它们上方，「环境」页打开时也保留。

各行共享同一外观，但不共享组件。分栏的组件或「环境」分栏的行条目自己写行的标记并标出各个部分，由页面的样式表统一排版，因此不同包的图标、文字与尾部区域对齐，而行里放什么由各包自己决定。

| 标记 | 部分 |
|---|---|
| `data-session-panel-row` | 行：占 28px 一行。带操作或菜单的行在悬停时以及其菜单打开期间整行高亮。 |
| `data-row-part="body"` | 图标与文字。用 `<button>` 作为 body 时，它就是这一行的操作，点击区域覆盖整行；尾部区域与菜单仍是位于其上的独立控件。可见文字不足以说明操作时，给按钮一个以可见文字开头的 `aria-label`。 |
| `data-row-part="icon"` | body 内的 16px 装饰图标，沿用行文字颜色；需标记 `aria-hidden`。 |
| `data-row-part="content"` | body 内的单行文字，溢出时以省略号截断。 |
| `data-row-part="lines"` | 两行的行里，body 内包住 content 与 detail 的容器。 |
| `data-row-part="detail"` | content 下方的第二行，使用较小的三级文字并以省略号截断，例如某个状态的后果或要运行的命令。行变为两行：图标留在第一行旁，尾部区域与菜单在整行上居中。 |
| `data-row-part="trailing"` | body 之后的数值或控件。 |
| `data-row-part="menu"` | 行操作（例如「更多」按钮），位于 16px 宽的一列，中心距行末端 14px。其中的普通 `button` 有 24px 点击区和三级文字色图标，悬停时图标变深、没有底色，因此不需要自己的 tooltip。鼠标悬停在行上、焦点在行内或其菜单打开时显示，没有悬停能力的设备上始终显示。 |

行没有的部分就不要写：有 `<button>` body 或菜单部分的行才会高亮。没有渲染任何内容的菜单部分（例如目标没有菜单项时的共享菜单按钮）视同不存在：不占位置，行也不会因它高亮。每条针对某个部分的规则只有一个类的优先级，因此行自己的类可以调整它。

列表可能很长的分栏会把它收起：只显示列表（或列表里每个分组）的前五行，然后以收起控件作为最后一行，用来显示其余的行或再次收起。只有这样做能收起两行及以上时才收起，因为控件自己也占一行；列表按顺序排列，使被收起的是最不需要看的行。插件把这个控件作为 Component Factory `conversation.section.fold` 提供：`renderFactorySlot('conversation.section.fold', { expanded, label, name, onToggle })` 渲染一个标记为 `data-session-panel-row="fold"` 的行，body 就是按钮，使用分栏计数的 12px 三级文字，图标列里是 14px 的箭头，还有行被收起时朝下，全部显示后朝上。`label` 是当前状态的可见文字，例如「显示其余 14 个」或「收起」；`name` 是无障碍名称，以 `label` 开头并说明列表里是什么。收起状态由分栏保存，显示哪些行也由分栏决定；在注册上声明 store 可以让这个选择在打开别的页面期间保留。

单行显示会截断名称，或放不下负责人、状态、度量的行，把这些内容放进悬停卡片。插件把卡片内容作为 Component Factory `conversation.section.details` 提供：用 `HoverCard` 包住行，并把 `renderFactorySlot('conversation.section.details', { title, lines, status, facts })` 作为它的 `content`。所有属性都是可选的数据。`title` 是行的完整名称，可以换行；名称可能很长（例如命令）而行自己的视图会完整显示它时，不要传。`lines` 是负责人等次要文字行，每行最多显示六行。`status` 是 `StateDot` 的状态及其文字。`facts` 是排在一行里的度量，每种 `kind` 最多一个：`tokens` 前面是数据库图标，`duration` 前面是时钟图标，各带自己的 `label`。卡片内容在两种主题下都使用卡片的深色底面。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内幕——点击展开</summary>

每个页面都是 [`dsh-client-ui-conversation`](../ui-conversation/README.zh.md) 中 `conversation.view` 的一次注册，与「对话」「轨迹」同属一个列表，因此由会话标题栏的标签行选中，并在常驻滚动容器里一次渲染一页。`conversation.view` 的注册把子 slot 声明在注册自身，这两个注册各自声明一个分栏列表，因此名单归该页面所有，`dsh-client-ui-conversation` 无需了解它。选中标签就是全部操作：除了会话的视图选择（由 `dsh-client-ui-conversation` 按会话持久化）之外，不保存其他状态。

项目配置弹窗是一次 `shell.overlay` 注册，其 `inject` face 暴露请求 store 与 `conversation.config.section` 名单。插件向 `workspace` 上下文菜单贡献 `session-panel.edit-project`，`order: 250` 使它位于「在文件夹显示」（`200`）之后、「删除项目」（`300`）之前；选中它把 `{ workspaceId }` 写进请求 store。弹窗只在有请求时渲染标题为「编辑项目」的 `Modal`，用与页面相同的组件与样式表画分栏卡片，并在关闭时清空请求。root 作用域的分栏列表由这次 overlay 注册自身声明。

页面与弹窗各自把它所辖分栏列表的实时注册（`entriesOfSlot`，因此同 `id` 且优先级更高的注册会替换已发布的分栏）投影为 `{ id, label }` 行，只在该台账版本或语言版本变化时重新计算。它用 `renderSlot(..., { only: id })` 在各分栏自己的卡片里渲染内容；CSS `:has()` 规则隐藏正文出口为空的卡片，也包括行出口为空的共享分栏。页面与弹窗共用一个卡片组件和一份样式表，因此分栏在它们之间移动时标记无需改动。

| 文件 | 作用 |
|---|---|
| [`src/client/index.ts`](src/client/index.ts) | 字典、两个页面注册、项目配置弹窗与「编辑项目」命令、「环境」分栏与项目行 |
| [`src/client/slots.ts`](src/client/slots.ts) | Slot 声明与组件 props |
| [`src/client/sections.ts`](src/client/sections.ts) | 单个分栏列表的分栏名单投影 |
| [`src/client/SectionPages.tsx`](src/client/SectionPages.tsx) | 每个分栏一张卡片，含标题、标题尾部操作与正文；项目配置弹窗 |
| [`src/client/SectionPages.module.css`](src/client/SectionPages.module.css) | 页面、卡片，以及带标记的行的样式规则 |
| [`src/client/ProjectRow.tsx`](src/client/ProjectRow.tsx) | 工作目录行 |
| [`src/client/PanelFold.tsx`](src/client/PanelFold.tsx) | 被收起列表的收起控件，以 Component Factory 提供 |
| [`src/client/PanelDetails.tsx`](src/client/PanelDetails.tsx) | 行的悬停卡片里的详情，以 Component Factory 提供 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [Web Client Slots](../../../docs/subsystems/slots.zh.md)——分栏依赖的 list、keyed 与 owner props 语义。
- [`dsh-client-ui-conversation`](../ui-conversation/README.zh.md)——视图标签行、视图选择与 `conversation.view.indicator` 标记。
- [`dsh-client-ui-primitives`](../ui-primitives/README.zh.md#component-catalog)——`Button`、`Tooltip`、图标，以及输入法组合的判断。

-----

<a id="model-experience"></a>
## 模型体验

无。本包为用户展示客户端已有的信息，不涉及任何 prompt、消息、schema、流或工具结果。

#### KV 缓存影响

无；本包从不组装或发送模型请求。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

以下限制定义的是当前包的约束，而非任务待办清单。

- **没有运行环境行**——客户端没有区分本机、SSH 主机或沙箱模式的会话级信息，因此「环境」分栏只显示工作目录。
- **不能自定义分栏**——所有有内容的分栏都会显示；页面不提供隐藏或重新排序分栏的功能。
- **页面标签始终存在**——页面由本包注册，而不是由填充它的插件注册，因此没有挂载对应分栏的部署会得到一个标签及其空状态占位，而不是没有标签。
- **标记只出现在标签行上**——宽度预算把某个视图折进「更多」菜单时，那里不显示标记，因为该菜单由另一个包渲染。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作语境——点击展开</summary>

无。

</details>
