---
kind: upgrade-guide
description: "The Config Conversation View and its `conversation.config.section` session-scoped list are replaced by the Edit project dialog and a root-scoped slot."
---

# The Config page becomes the Edit project dialog

English | [中文](guide.zh.md)

## Change

The Conversation's **Config** View and its `conversation.view` registration (`id: 'config'`, order `40`) are gone. A section registered there never renders.

The project's settings surfaces now live in a modal titled Edit project, opened from the project row's three-dot menu directly below Show in folder. The dialog is a `shell.overlay` registration of `dsh-client-ui-session-panel`, and its section list keeps the `conversation.config.section` key with two contract changes:

- **The scope is `root`, not `session`.** The slot is declared by the dialog overlay, so sections render wherever the frame is mounted rather than only inside a Conversation.
- **The owner value is `{ workspaceId }`.** Sections receive the project the operator chose and must edit exactly that project; a section that resolved the project from the current Session drops that resolution.

## Migration

1. Register sections in `conversation.config.section` as before, but as a root-scoped contribution (`ctx.slots.inject('conversation.config.section', ...)`); remove the session-scope registration and any dependency on receiving `sessionId` or the page's `showChat` owner value.
2. Read the project from `workspaceId`, the owner prop of the slot, instead of `resolveConversationProjectId(...)` or the Session hooks.
3. Tests that opened `[data-config-view]` or selected a `config` tab wait for the dialog instead: trigger the `workspace` menu action `session-panel.edit-project/edit` and assert on the `shell.overlay` entry `session-panel.project-config` and its `[data-config-dialog]` body.
4. Confirm with `pnpm run typecheck`, then open a project row's menu in Web: Edit project sits between Show in folder and Delete project, and the dialog lists the project's sections.
