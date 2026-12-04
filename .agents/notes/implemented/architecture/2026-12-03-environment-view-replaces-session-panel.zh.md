# Agent Note：会话面板被「环境」视图取代

Status: implemented

[English](2026-12-03-environment-view-replaces-session-panel.md) | 中文

## Problem

关于一个会话的事实——工作目录、ASPICE 阶段模型、子智能体、后台任务、变更请求——都住在一块悬浮面板里，由标题栏开关在正文旁或正文上打开。面板得先被叫出来，而且自带一套布局决策：留白够宽就停靠、不够就浮层、一份持久化的停靠偏好、一个用样式表宽度报告留白是否够用的探针元素、Esc 与外部点击关闭，以及在其他视图中「请切换到『对话』视图」的状态。每条规则都是操作者为了读到本来就不该是可选信息而必须记住的东西；而报告面板自身隐藏状态的角标（有任务在跑、有子代理活跃）存在的唯一理由，就是抵消这种隐藏。

## Decision

这些分栏现在是对话**环境**视图的页面。它是与「对话」「轨迹」并列的一次 `conversation.view` 注册，因此由标题栏既有的标签行选中，由 `dsh-client-ui-conversation` 按会话持久化选择，也不遮挡正文。每个分栏注册、行标记、收起控件与悬停卡片详情都没有变化：变的只是宿主，从 `conversation.chat.aside` 的占位组件变成视图页面。

角标随之迁移。`conversation.session.panel.indicator`（挂在开关上的 list）改为 `conversation.view.indicator`，以被标记视图的 id 为键，于是角标属于它所报告的视图，而不属于某个全局控件；owner 属性由 `panelShown` 改为 `viewShown`。分栏与「环境」行则完全去掉了 owner 属性——`presentation` 与 `dismissOverlay` 描述的是一个已不存在的面板，而没有内容的分栏本来就会隐藏自己的标题。

## Alternatives considered

**保留面板，另加视图。** 同一份名单有两个宿主，意味着每个分栏都要在两边渲染，角标槽位要有两套含义，读者能在两处看到同一件事；面板的停靠规则还得为「同时也有页面」的分栏继续维护。

**保留面板，去掉开关。** 没有控件打开的面板就是一直在那里，与视图页面无异，只是仍然要背那套布局决策。

**随宿主一起改名。** `conversation.environment.section` 现在命名的是一个不存在的面板。改名会牵动每个注册方、它们的测试、客户端 slot catalog，以及每一处提到该槽位的 README，而这次改动已经在迁移宿主；名字留作后续。

**角标也画在「更多」菜单里。** 被宽度预算折进「更多」菜单的视图在那里不显示角标，因为该菜单的行来自 `ui-entry-customization`，需要新加一套按条目渲染角标的契约。角标是「一眼看到」的提示；溢出菜单是操作者主动查看的地方。

## Consequences

- 选中「环境」标签就是全部操作；不再有停靠偏好、`dsh.sessionPanel.pinned` 键、停靠探针，也没有关闭处理。已存偏好会被忽略。
- 打开别的界面时顺手关闭面板的分栏，现在只是打开该界面，视图保持原样；视图不是一层遮盖物。
- 角标槽位以视图 id 为键，因此将来的视图无需新槽位就能带角标，占位的 `priority` 决定它与同一视图其他占位的先后。
- 行的 `data-session-panel-*` 属性保留面板时期的拼写：它们是某张样式表与其测试内部的 CSS 钩子，而不是插件契约，也是本次迁移唯一没有清算的名字。
- 面板自身的设计笔记[「停靠在 Chat 视图末端留白的会话面板」](../feature/2026-11-05-session-panel.zh.md)在宿主这一面已被取代：其中关于停靠、浮层与「开关上的角标」的决策已不再描述实际实现，而关于分栏注册的理由仍然成立。
- 按下标题栏开关并等待 `[data-session-panel]` 的测试，现在选择 `environment` 标签并等待 `[data-environment-view]`；测量停靠与浮层几何的 `apps/web/tests/session-panel-layout.e2e.ts` 与 `apps/web/tests/jobs-panel-layering.e2e.ts` 随之一并移除。
