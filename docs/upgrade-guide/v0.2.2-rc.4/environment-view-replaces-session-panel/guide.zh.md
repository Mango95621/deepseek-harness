---
kind: upgrade-guide
description: "会话面板及其标题栏开关被「环境」「子智能体」「配置」三个页面取代；分栏、标题控件、行与 Factory 槽位全部改名并重新归属。"
---

# 分栏页面取代会话面板

[English](guide.md) | 中文

## 变更

悬浮的会话面板和显示它的标题栏开关都不存在了。它们承载的分栏现在是对话的页面——**环境**承载正文旁与工作相关的过程和宿主信息，**子智能体**承载某个会话委派出去的工作，**配置**承载项目自身的设置——每个页面为自己那份列表中的每个分栏画一张卡片。分栏的标记不变；它所用的槽位全部改名，而且一个页面只画它自己声明的列表。

- **槽位改名。** `conversation.session.panel.section` → `conversation.environment.section`（连同其 `.section.actions`），`.environment.row` → `conversation.environment.row`，`.fold`/`.details` → `conversation.section.fold`/`.details`（每个页面列表共用的 Factory）。继续用旧名注册的插件不会再渲染出任何东西。
- **每个页面声明一份分栏列表。** 「环境」页画 `conversation.environment.section`，并声明一个 keyed 的 actions slot；「子智能体」页声明 `conversation.subagents.section` 与其 actions slot；「配置」页只声明 `conversation.config.section`。注册到未挂载页面所辖列表的分栏永远不渲染。
- **已发布的分栏迁移了。** 「子智能体」从「环境」页移到「子智能体」页，项目的编译服务器从流程分栏移到「配置」页；阶段列表与信息项留在「环境」页。标记以它所标记页面的 `id` 为键：`environment`、`subagents`。
- **角标槽位被替换。** `conversation.session.panel.indicator`（挂在开关上的 list，owner 属性 `panelShown`）改为 `conversation.view.indicator`——以被标记页面 `id` 为键的 keyed slot，owner 属性为 `viewShown`。注册从 `{ id, order }` 改为 `{ key, priority }`；标签把每个占位排在文字末端。
- **分栏不再有 owner 属性。** `conversation.environment.section` 不再有 owner：分栏没有内容时什么都不渲染，卡片随之隐藏。`conversation.environment.row` 去掉了 `presentation` 与 `dismissOverlay`。
- **停靠偏好被移除。** `dsh.sessionPanel.pinned`、停靠/浮层两种呈现、停靠探针，以及 Esc 与外部点击关闭都不再存在；已存的值会被忽略。

## 迁移

1. 注册了分栏的插件把槽位与 `renderSlot`/`renderFactorySlot` 调用点一并改名；内容属于某个会话委派工作的分栏改注册到 `conversation.subagents.section`，陈述项目自身设置的分栏改注册到 `conversation.config.section`。`label` 不变；`order` 现在只在同一个页面内排序。
2. 在分栏或「环境」行中读取 `presentation` 或调用 `dismissOverlay` 的插件，把两者都去掉，包括原本「打开别的界面前先关掉面板」的那次调用。
3. 注册提醒角标的插件改用它所标记页面的标签：`key` 取 `environment` 或 `subagents`，`order` 换成 `priority`，`panelShown` 换成 `viewShown`。
4. 持久化了停靠偏好的部署可以删掉该键。
5. 按标题栏开关、或等待 `[data-session-panel]` 的测试辅助函数，改为选择页面的标签并等待 `[data-environment-view]`、`[data-subagents-view]` 或 `[data-config-view]`。行的 `data-session-panel-*` 属性不变。
6. 用 `pnpm run typecheck` 确认迁移，然后在 Web 中打开一个 Session：每个分栏都渲染在上面所列的页面上。
