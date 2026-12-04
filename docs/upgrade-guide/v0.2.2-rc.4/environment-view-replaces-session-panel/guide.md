---
kind: upgrade-guide
description: "The Session panel and its header toggle are replaced by the Environment View, a Conversation View tab; sections moved with it and the toggle-indicator slot is now the View tab's indicator slot."
---

# The Environment View replaces the Session panel

English | [中文](guide.zh.md)

## Change

The floating Session panel and the header toggle that showed it are gone. Their sections are now pages of the **Environment** View, a Conversation View tab beside Chat that renders one card per section in the same order. A section's own content is unchanged — the same markup, one card per section — but every slot it registers through is renamed.

- **The panel's slots are renamed.** `conversation.session.panel.section` → `conversation.environment.section`, `conversation.session.panel.section.actions` → `conversation.environment.section.actions`, `conversation.session.panel.environment.row` → `conversation.environment.row`, `conversation.session.panel.fold` → `conversation.environment.fold`, and `conversation.session.panel.details` → `conversation.environment.details`. A registration under an old name no longer reaches anything.
- **The indicator slot is replaced.** `conversation.session.panel.indicator` (a list over the toggle, owner prop `panelShown`) becomes `conversation.view.indicator`, a keyed slot under the marked View's `id` — `environment` for the sections that moved — whose owner prop is `viewShown`. Registrations move from `{ id, order }` to `{ key: 'environment', priority }`, and the tab sizes each occupant at the label's end rather than at a glyph's corner. A View the width budget folds into the More menu shows no marks there.
- **Sections lost their owner props.** `conversation.environment.section` has no owner: a section renders its body and renders nothing when it has nothing to show, which hides its card. `conversation.environment.row` likewise lost `presentation` and `dismissOverlay`. Code that closed the panel after an action no longer has anything to close: opening another surface does not hide the View.
- **The docking preference is gone.** `localStorage` key `dsh.sessionPanel.pinned`, the dock/overlay presentation, the dock probe, and the Escape/outside-press dismissal no longer exist. A stored value is ignored.
- **What the panel used to guarantee beside the transcript is now a page.** Selecting the View's tab replaces the conversation in the transcript column, so nothing covers the transcript and no layout depends on the available gutter.

## Migration

1. A plugin that registered a section renames the slots it registers and renders: the table above, and `renderSlot`/`renderFactorySlot` call sites with them. `label`, `order`, and the row markup are unchanged.
2. A plugin that read `presentation` or called `dismissOverlay` in a section or Environment row drops both. Where the call closed the panel before opening another surface, delete it: the View is not hidden by that action.
3. A plugin that registered an attention mark re-registers it on the View tab: `name: 'conversation.view.indicator'`, `key: 'environment'`, `priority` in place of `order`, and `viewShown` in place of `panelShown`.
4. A deployment that persisted the docking preference drops the key; the Client ignores a stored value.
5. Test helpers that pressed a header toggle or waited for `[data-session-panel]` select the `environment` tab and wait for `[data-environment-view]` instead. The `data-session-panel-*` row attributes are unchanged.
