---
kind: upgrade-guide
description: "会话面板及其标题栏开关被「环境」视图取代——一个对话视图标签页；分栏随之迁移，开关角标槽位改为视图标签角标槽位。"
---

# 「环境」视图取代会话面板

[English](guide.md) | 中文

## 变更

悬浮的会话面板和显示它的标题栏开关都不存在了。它们承载的分栏现在是**环境**视图的页面：一个与「对话」并列的对话视图标签页，按同样的顺序为每个分栏渲染一张卡片。分栏自身的内容没有变化——同一套标记、每个分栏一张卡片——但它注册所用的槽位全部改名了。

- **面板的槽位改名。** `conversation.session.panel.section` → `conversation.environment.section`，`conversation.session.panel.section.actions` → `conversation.environment.section.actions`，`conversation.session.panel.environment.row` → `conversation.environment.row`，`conversation.session.panel.fold` → `conversation.environment.fold`，`conversation.session.panel.details` → `conversation.environment.details`。继续用旧名注册的插件不会再渲染出任何东西。
- **角标槽位被替换。** `conversation.session.panel.indicator`（挂在开关上的 list，owner 属性 `panelShown`）改为 `conversation.view.indicator`——以被标记视图 `id`（迁移过来的分栏即 `environment`）为键的 keyed slot，owner 属性为 `viewShown`。注册从 `{ id, order }` 改为 `{ key: 'environment', priority }`；标签把每个占位排在文字末端，而不再是图标角上。宽度预算把某个视图折进「更多」菜单时，那里不显示标记。
- **分栏不再有 owner 属性。** `conversation.environment.section` 不再有 owner：分栏渲染自己的正文，没有内容时什么都不渲染，卡片随之隐藏。`conversation.environment.row` 同样去掉了 `presentation` 与 `dismissOverlay`。动作之后关闭面板的代码已无处可关：打开别的界面不再隐藏该视图。
- **停靠偏好被移除。** `localStorage` 键 `dsh.sessionPanel.pinned`、停靠/浮层两种呈现、停靠探针，以及 Esc 与外部点击关闭都不再存在。已存的值会被忽略。
- **过去在正文旁保证的常驻，现在是一页。** 选中该视图的标签会用卡片替换正文列里的对话，因此不遮挡正文，也没有任何布局依赖可用留白。

## 迁移

1. 注册了分栏的插件把注册与渲染用的槽位改成上表中的新名，`renderSlot`/`renderFactorySlot` 的调用点一并改。`label`、`order` 与行的标记都不变。
2. 在分栏或「环境」行中读取 `presentation` 或调用 `dismissOverlay` 的插件，把两者都去掉。若该调用原本是「打开别的界面前先关掉面板」，直接删除：该动作不会隐藏视图。
3. 注册提醒角标的插件改用视图标签：`name: 'conversation.view.indicator'`、`key: 'environment'`，`order` 换成 `priority`，`panelShown` 换成 `viewShown`。
4. 持久化了停靠偏好的部署可以删掉该键；客户端会忽略已存的值。
5. 按标题栏开关、或等待 `[data-session-panel]` 的测试辅助函数，改为选择 `environment` 标签并等待 `[data-environment-view]`。行的 `data-session-panel-*` 属性不变。
