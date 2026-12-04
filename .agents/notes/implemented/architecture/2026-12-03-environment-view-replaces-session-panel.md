# Agent Note: The Environment View replaces the Session panel

Status: implemented

English | [中文](2026-12-03-environment-view-replaces-session-panel.zh.md)

## Problem

Facts about a Session — its working folder, its ASPICE stage model, its subagents, its background jobs, its change requests — lived in a floating panel the header toggle showed over, or beside, the transcript. The panel had to be asked for, and it took its own layout decisions: a dock when the end gutter was wide enough, an overlay when it was not, a persisted docking preference, a probe element whose stylesheet width reported whether the gutter fit, Escape and outside-press dismissal, and a "switch to the Chat view" state for every other View. Each was a rule an operator had to learn to read facts that are not optional to the work, and the marks that reported the panel's own hidden state (a job running, a subagent active) existed only to undo the hiding.

## Decision

The sections are pages of a Conversation **Environment** View. It is one `conversation.view` registration beside Chat and Trajectory, so the header's existing tab row selects it, `dsh-client-ui-conversation` persists the selection per Session, and nothing covers the transcript. Every section registration, row mark, fold control, and hover-card detail is unchanged: only the host moved, from a `conversation.chat.aside` occupant to a View page.

The marks moved with it. `conversation.session.panel.indicator` (a list over the toggle) became `conversation.view.indicator`, keyed by the marked View's id, so a mark belongs to the View it reports on rather than to one global control; the owner prop is `viewShown` where it was `panelShown`. Sections and Environment rows lost their owner props entirely — `presentation` and `dismissOverlay` described a panel that no longer exists, and a section that renders nothing already hid its own title.

## Alternatives considered

**Keep the panel and add the View.** Two hosts for one roster means every section must render in both, the indicator slot needs two meanings, and a reader can find the same fact in two places; the panel's docking rules would have to be maintained for the benefit of sections that also have a page.

**Keep the panel, drop the toggle.** A panel without a control to show it is a panel that is always there, which is the same as a View page except that it still needs the layout decisions.

**Rename the slots with the host.** `conversation.environment.section` now names a panel that does not exist. The rename would touch every registrant, its tests, the client slot catalog, and every README that names the slot, in the same change that already moves the host; the names are a follow-up.

**Marks in the More menu too.** A View the width budget folds into the More menu shows no marks there, because that menu's rows come from `ui-entry-customization` and would need a per-entry indicator contract. A mark is an at-a-glance cue; the overflow menu is where an operator looks deliberately.

## Consequences

- Selecting the Environment tab is the whole gesture; there is no docking preference, no `dsh.sessionPanel.pinned` key, no dock probe, and no dismissal handling. A stored preference is ignored.
- A section that opened another surface while closing the panel now opens it and leaves the View as it was; the View is not a covering layer.
- The indicator slot is keyed by View id, so a future View can carry marks without another slot, and an occupant's `priority` orders it against other occupants of the same View.
- The `data-session-panel-*` row attributes keep their panel-era spelling: they are CSS hooks inside one stylesheet and its tests, not a plugin contract, and they are the one name the migration did not spend.
- The panel's design note, [Session panel in the Chat View's end gutter](../feature/2026-11-05-session-panel.md), is superseded for the host: its docking, overlay, and indicator-over-the-toggle decisions no longer describe what ships, while its section-registration rationale still holds.
- Tests that pressed the header toggle and waited for `[data-session-panel]` now select the `environment` tab and wait for `[data-environment-view]`; `apps/web/tests/session-panel-layout.e2e.ts` and `apps/web/tests/jobs-panel-layering.e2e.ts` measured the dock and overlay geometry and were removed with it.
