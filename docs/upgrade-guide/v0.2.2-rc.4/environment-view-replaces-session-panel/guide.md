---
kind: upgrade-guide
description: "The Session panel and its header toggle are replaced by the Environment, Subagents, and Config pages, and every section, title-control, row, and factory slot is renamed and re-pointed."
---

# The section pages replace the Session panel

English | [中文](guide.zh.md)

## Change

The floating Session panel and the header toggle that showed it are gone. Their sections are now pages of the Conversation — **Environment** for the process and host facts beside the work, **Subagents** for a Session's delegated work, **Config** for the project's own settings — each drawing one card per section in its own list. A section's markup is unchanged; its slots are renamed, and a page draws only the list it declares.

- **The slots are renamed.** `conversation.session.panel.section` → `conversation.environment.section` (with its `.section.actions`), `.environment.row` → `conversation.environment.row`, and `.fold`/`.details` → `conversation.section.fold`/`.details` (the Factories every page's lists use). An old name reaches nothing.
- **Each page declares one section list.** Environment draws `conversation.environment.section` with a keyed actions slot; Subagents declares `conversation.subagents.section` and its actions slot; Config declares `conversation.config.section` alone. A section in a list whose page is not mounted never renders.
- **The shipped sections moved.** Subagents left the Environment page for the Subagents page, and the project's build servers left the process section for the Config page; stage list and information items stay on the Environment page. A mark is keyed by the page it marks: `environment`, `subagents`.
- **The indicator slot is replaced.** `conversation.session.panel.indicator` (a list over the toggle, owner `panelShown`) becomes `conversation.view.indicator`, keyed by the marked page's `id`, owner `viewShown`. Registrations move from `{ id, order }` to `{ key, priority }`, and the tab sizes each occupant at the label's end.
- **Sections lost their owner props.** `conversation.environment.section` has no owner; a section renders nothing when it has nothing to show, which hides its card. `conversation.environment.row` lost `presentation` and `dismissOverlay`.
- **The docking preference is gone.** `dsh.sessionPanel.pinned`, the dock/overlay presentation, the dock probe, and Escape/outside-press dismissal no longer exist; a stored value is ignored.

## Migration

1. A plugin that registered a section renames its slots and its `renderSlot`/`renderFactorySlot` call sites; a section stating a Session's delegation moves to `conversation.subagents.section`, and one stating the project's settings to `conversation.config.section`. `label` is unchanged; `order` sorts within one page.
2. A plugin that read `presentation` or called `dismissOverlay` drops both, including the call that closed the panel before opening another surface.
3. A plugin that registered an attention mark re-registers it on the page it marks, with `key` `environment` or `subagents`, `priority` in place of `order`, and `viewShown` in place of `panelShown`.
4. A deployment that persisted the docking preference drops the key.
5. Test helpers that pressed a header toggle or waited for `[data-session-panel]` select the page's tab and wait for `[data-environment-view]`, `[data-subagents-view]`, or `[data-config-view]`. The `data-session-panel-*` row attributes are unchanged.
6. Confirm with `pnpm run typecheck`, then open a Session in Web: every section renders on the page named above.
