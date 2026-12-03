---
kind: upgrade-guide
description: "The Session panel and its header toggle are replaced by the Environment View, a Conversation View tab; sections moved with it and the toggle-indicator slot is now the View tab's indicator slot."
---

# The Environment View replaces the Session panel

English | [中文](guide.zh.md)

## Change

The floating Session panel and the header toggle that showed it are gone. Their sections are now pages of the **Environment** View, a Conversation View tab beside Chat that renders one card per section in the same order. Nothing about a section's own content changed: the section list, the title controls, the row marks, the fold control, and the hover-card details are the same slots and the same markup.

- **Two slots replace the indicator slot.** `conversation.session.panel.indicator` (a list over the toggle, owner prop `panelShown`) is replaced by `conversation.view.indicator`, a keyed slot under the marked View's `id` — `environment` for the sections that moved — whose owner prop is `viewShown`. Registrations move from `{ id, order }` to `{ key: 'environment', priority }`, and the tab sizes each occupant at the label's end rather than at a glyph's corner. A View the width budget folds into the More menu shows no marks there.
- **Sections lost their owner props.** `conversation.session.panel.section` no longer has an owner: a section renders its body and renders nothing when it has nothing to show, which hides its card. `conversation.session.panel.environment.row` likewise lost `presentation` and `dismissOverlay`. Code that closed the panel after an action no longer has anything to close: opening another surface does not hide the View.
- **The docking preference is gone.** `localStorage` key `dsh.sessionPanel.pinned`, the dock/overlay presentation, the dock probe, and the Escape/outside-press dismissal no longer exist. A stored value is ignored.
- **What the panel used to guarantee beside the transcript is now a page.** Selecting the View's tab replaces the conversation in the transcript column, so nothing covers the transcript and no layout depends on the available gutter.

## Migration

1. A plugin that registered a section keeps its registration unchanged; `label`, `order`, and the row slots behave as before.
2. A plugin that read `presentation` or called `dismissOverlay` in a section or Environment row drops both. Where the call closed the panel before opening another surface, delete it: the View is not hidden by that action.
3. A plugin that registered an attention mark re-registers it on the View tab: `name: 'conversation.view.indicator'`, `key: 'environment'`, `priority` in place of `order`, and `viewShown` in place of `panelShown`.
4. A deployment that persisted the docking preference drops the key; the Client ignores a stored value.
5. Test helpers that pressed a header toggle or waited for `[data-session-panel]` select the `environment` tab and wait for `[data-environment-view]` instead.
