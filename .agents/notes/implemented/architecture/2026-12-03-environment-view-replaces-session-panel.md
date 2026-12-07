# Agent Note: The Environment View replaces the Session panel

Status: implemented

English | [中文](2026-12-03-environment-view-replaces-session-panel.zh.md)

## Problem

Facts about a Session — its working folder, its ASPICE stage model, its subagents, its background jobs, its change requests — lived in a floating panel the header toggle showed over, or beside, the transcript. The panel had to be asked for, and it took its own layout decisions: a dock when the end gutter was wide enough, an overlay when it was not, a persisted docking preference, a probe element whose stylesheet width reported whether the gutter fit, Escape and outside-press dismissal, and a "switch to the Chat view" state for every other View. Each was a rule an operator had to learn to read facts that are not optional to the work, and the marks that reported the panel's own hidden state (a job running, a subagent active) existed only to undo the hiding.

## Decision

The sections are pages of Conversation Views. The **Environment** page holds the process and host facts beside the work; the **Subagents** page holds one Session's delegated work; the **Config** page holds the project's own settings. Each is one `conversation.view` registration beside Chat and Trajectory, so the header's existing tab row selects it, `dsh-client-ui-conversation` persists the selection per Session, and nothing covers the transcript.

Every page draws the section list its own registration declares — `conversation.environment.section`, `conversation.subagents.section`, `conversation.config.section` — so a section's registration decides which page shows it, and `ui-session-panel` needs no registry of ids to page names. Two kinds of fact are read on them: the Environment and Config pages state a project's own process, directories, and servers, while the Subagents page states the current Session's delegated work. A section that reads a project's own state therefore resolves the project the Conversation belongs to — the Session's project row, else the nearest ancestor Session a project lists, else the project whose root contains the Session's working directory — so a child conversation opened from a member's row reads its parent's project rather than nothing. A page draws each section through `renderSlot(..., { only: id })` inside one card, and the three pages share that card component and stylesheet so a section can move between them unchanged. Section content, row marks, fold control, and hover-card detail are otherwise unchanged: what moved is the host, from a `conversation.chat.aside` occupant to a page, and then from one page to three.

A page that has nothing to show says so: it draws the glyph of its kind over the line that states it is empty, and the quieter line that says what will appear there, instead of an empty column. Emptiness is the page's own measurement — a section decides it at render time, by rendering nothing — so the page reads the bodies it drew, and re-reads them when their contents change.

The marks moved with it. `conversation.session.panel.indicator` (a list over the toggle) became `conversation.view.indicator`, keyed by the marked View's id, so a mark belongs to the page it reports on rather than to one global control; the owner prop is `viewShown` where it was `panelShown`. Sections and Environment rows lost their owner props entirely — `presentation` and `dismissOverlay` described a panel that no longer exists, and a section that renders nothing already hid its own title. The list furniture took page-neutral names when the second page arrived: `conversation.section.fold` and `conversation.section.details` furnish every page's lists.

## Alternatives considered

**Keep the panel and add the View.** Two hosts for one roster means every section must render in both, the indicator slot needs two meanings, and a reader can find the same fact in two places; the panel's docking rules would have to be maintained for the benefit of sections that also have a page.

**Keep the panel, drop the toggle.** A panel without a control to show it is a panel that is always there, which is the same as a View page except that it still needs the layout decisions.

**One page for every section, with a per-page id filter.** The section registration would carry the page it belongs to and the page would filter its roster, so a section's placement would be stated twice — once where it registers and once where it renders — and a page could show a section whose plugin the deployment does not mount. Registering into the page's own list makes the placement and the rendering the same statement as the registration.

**Rename the slots in the same change that moved the host.** Rejected then and taken later: it would have touched every registrant, its tests, the client slot catalog, and every README that names the slot, in a change that already moved the host. It landed as its own change, and the pages' split renamed the shared Factories with it.

**Marks in the More menu too.** A View the width budget folds into the More menu shows no marks there, because that menu's rows come from `ui-entry-customization` and would need a per-entry indicator contract. A mark is an at-a-glance cue; the overflow menu is where an operator looks deliberately.

## Consequences

- Selecting a page's tab is the whole gesture; there is no docking preference, no `dsh.sessionPanel.pinned` key, no dock probe, and no dismissal handling. A stored preference is ignored.
- A section that opened another surface while closing the panel now opens it and leaves the page as it was; a page is not a covering layer.
- A page is registered by the plugin that owns its name, not by the plugin that fills it, so a deployment that mounts no section for one of the three offers a tab and its placeholder rather than no tab at all.
- The Environment page's tab is named for the process this deployment follows (`ASPICE4.0` in every locale) while the View's id stays `environment`: a stored View selection, an indicator key, and a section registration name the id, and only the label follows the product.
- The indicator slot is keyed by View id, so a fourth page can carry marks without another slot, and an occupant's `priority` orders it against other occupants of the same page.
- The `data-session-panel-*` row attributes keep their panel-era spelling: they are CSS hooks inside one stylesheet and its tests, not a plugin contract, and they are the one name the migration did not spend.
- The panel's design note, [Session panel in the Chat View's end gutter](../feature/2026-11-05-session-panel.md), is superseded for the host: its docking, overlay, and indicator-over-the-toggle decisions no longer describe what ships, while its section-registration rationale still holds.
- Tests that pressed the header toggle and waited for `[data-session-panel]` now select the page's tab and wait for `[data-environment-view]`, `[data-subagents-view]`, or `[data-config-view]`; `apps/web/tests/session-panel-layout.e2e.ts` and `apps/web/tests/jobs-panel-layering.e2e.ts` measured the dock and overlay geometry and were removed with it.
