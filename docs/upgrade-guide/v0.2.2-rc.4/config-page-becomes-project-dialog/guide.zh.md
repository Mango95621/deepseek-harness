---
kind: upgrade-guide
description: "对话中的「配置」视图及其 `conversation.config.section` 会话作用域分栏列表，被「编辑项目」弹窗与 root 作用域的 slot 取代。"
---

# 「配置」页面改为「编辑项目」弹窗

[English](guide.md) | 中文

## 变更

对话中的**配置**视图及其 `conversation.view` 注册（`id: 'config'`，order `40`）已被移除。注册到那里的分栏不再渲染。

项目自身的设置现在位于一个标题为「编辑项目」的弹窗中，从项目行的三点菜单里、紧接「在文件夹显示」下方打开。该弹窗是 `dsh-client-ui-session-panel` 的一次 `shell.overlay` 注册，其分栏列表保留 `conversation.config.section` 这个键，但契约有两处变化：

- **作用域是 `root`，不再是 `session`。** 该 slot 由弹窗 overlay 声明，因此分栏在应用框架挂载的任何地方都能渲染，而不是只在对话内部。
- **owner 值是 `{ workspaceId }`。** 分栏收到的是操作者选择的项目，必须只编辑这个项目；原来从当前会话解析项目的分栏应去掉那次解析。

## 迁移

1. 按原样把分栏注册进 `conversation.config.section`，但作为 root 作用域的贡献（`ctx.slots.inject('conversation.config.section', ...)`）；删除 session 作用域的注册，以及任何对 `sessionId` 或页面 `showChat` owner 值的依赖。
2. 从 slot 的 owner 属性 `workspaceId` 读取项目，而不是 `resolveConversationProjectId(...)` 或会话 hooks。
3. 原先打开 `[data-config-view]` 或选择 `config` 标签的测试改为等待弹窗：触发 `workspace` 菜单动作 `session-panel.edit-project/edit`，并断言 `shell.overlay` 条目 `session-panel.project-config` 及其 `[data-config-dialog]` 主体。
4. 用 `pnpm run typecheck` 确认，然后在 Web 中打开某个项目行的菜单：「编辑项目」位于「在文件夹显示」与「删除项目」之间，弹窗列出该项目的分栏。
