---
description: "The section pages and project configuration dialog: cards are the sections other plugins register, with the built-in Environment section."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-session-panel

English | [中文](README.zh.md)

## Summary

`dsh-client-ui-session-panel` adds the **Environment** and **Subagents** Views to the Conversation: pages beside Chat in the View tab row, each drawing one card per section registered in its own section list; the Environment page ships the Environment section with the working folder row. Facts that must stay visible while a page is closed mark that page's tab. It also adds **Edit project** to every project row's menu, below Show in folder, opening the project configuration dialog titled Edit project.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

The `@deepseek-ai/dsh-web-app` bundle loads this package by default. A page is one page of the transcript column: selecting its tab replaces the conversation with the cards, and selecting Chat returns. It is a page in the scrollport rather than a panel over the transcript, so it covers nothing and no control shows or hides it beyond its own tab. That scrollport is shared with every other View, and a page keeps no reading position of its own, so selecting its tab opens it at the head however far down the View before it had scrolled. The Environment page is the ASPICE surface in this deployment, so its tab reads `ASPICE4.0` in every locale; the View's id stays `environment`, which is what a stored View selection, an indicator, and a section registration name.

<a id="contribute-a-section"></a>
### Contribute a section

A page draws the list its own registration declares, and a section is one list registration there: `id` addresses it, `order` sorts it ascending, and the required `label` is its title, which the page draws on its card in the active locale. The section component renders its body and renders nothing when it has nothing to show, which hides its card and title with it. Every section receives one owner value: `showChat()` selects the View the Session opened in, which is the one holding the composer — a section that hands work to the Session's agent writes the request there and uses this to show the operator where it went. The page never names another View's id for it: the shell owns that choice. Register trailing title controls, such as a count or a refresh button, in the keyed actions slot beside the section's list under the section's `id`.

| Page (`conversation.view` id) | Sections register in | Trailing controls |
|---|---|---|
| `environment` | `conversation.environment.section` | `conversation.environment.section.actions` |
| `subagents` | `conversation.subagents.section` | `conversation.subagents.section.actions` |

The project configuration dialog is a `shell.overlay` entry rather than a Conversation View. It declares `conversation.config.section` as a root-scoped list; each section receives the dialog's owner value `{ workspaceId }` and edits that project rather than resolving one from the current Session. The dialog declares no trailing-actions slot and closes when the operator presses its close control, presses Escape, or clicks the mask.

A section without a label is reported to the console and not shown. The shipped sections are Environment (`order: 0`) with the [forge bundle](../../experimental/client-ui-forge/README.md) change requests (`100`) and [Shared tasks](../ui-agent-team/README.md) (`250`) and [Background jobs](../ui-jobs/README.md) (`300`) on the Environment page, the [YXSpec process](../ui-yxspec/README.md) (`20`) there too, [Subagents](../ui-subagent/README.md) (`0`) on the Subagents page, and the [YXSpec repositories, input documents, and build servers](../ui-yxspec/README.md) (`0`, `5`, `10`) in the project configuration dialog.

A page with nothing to show draws a placeholder instead of an empty column: the glyph of the page's kind over the line that states the page is empty in tertiary ink, and under it the quieter line that says what will appear there, which the section pages' stylesheet centers in the page. Nothing to show is the page's own measurement — a section decides its emptiness at render time, by rendering nothing — so the page reads the bodies it drew and says so while none of them holds content: no card at all, a card whose body outlet stayed empty, or a card whose body holds an empty row outlet. It re-measures when the cards' contents change, so a section that gains its rows takes the placeholder away. The Environment page states that nothing is there to show and that this Session's facts will appear here, the Subagents page that no subagents exist yet and that they appear when an agent delegates work, and the project configuration dialog that nothing is configured and that a project's repositories, input documents, and declared build servers appear there. The tab stays either way: a page is registered by the plugin that names it, not by the one that fills it.

Plugins share a title by registering rows in a section owner's row slot. The built-in Environment section (`id: 'environment'`, `order: 0`) declares `conversation.environment.row`; its `project` row (`order: 0`) shows the Session's working folder: the current directory from the `workingDirectory` projection, or, before the projection arrives or when it records none, the directory the Session was created in, then the directory of the Workspace that lists the Session. The row shows the folder name followed by its parent folder in tertiary ink, which clips with an ellipsis; its tooltip, shown after 500ms of hover, names the working folder and gives the full path. Both abbreviate the Host home to `~`. Right-clicking the row or pressing its More button opens the shared `directory` context menu. The forge bundle adds its checkout and local changes rows at orders 20 and 30. A plugin that owns a shared section declares its own row slot the same way.

Marks that must stay visible while a page is closed, such as an attention dot, go in the `conversation.view.indicator` keyed slot under the marked page's `id`: `environment` for the sections that page holds, `subagents` for the subagents section's running dot. Each occupant is one element: the tab sizes it at the label's end, and the occupant sets its `background` and includes text that names it, which becomes part of the tab's accessible name. Occupants overlap, and a higher `priority` paints above a lower one. The `viewShown` owner prop lets a mark that only repeats the page's content render nothing while the page is open. Subagents and Background jobs show a blue dot while work runs and their page is closed (`priority` 10 and 20); the forge bundle's red attention dot (`priority` 100) paints above them and stays while the Environment page is open.

Rows share one look without sharing a component. A section's component, or an Environment row entry, writes its row's markup and marks the parts, and the pages' stylesheet lays them out, so icon, text, and trailing areas line up across packages while each package owns what its row contains.

| Mark | Part |
|---|---|
| `data-session-panel-row` | The row: one 28px line. A row with an action or a menu highlights as a whole on hover and while one of its menus is open. |
| `data-row-part="body"` | The icon and the text. A `<button>` body is the row's action, and its press area covers the whole row; the trailing part and the menu stay separate controls above it. Give the button an `aria-label` that starts with its visible text when that text does not describe the action. |
| `data-row-part="icon"` | A 16px decorative glyph inside the body, in the row ink; mark it `aria-hidden`. |
| `data-row-part="content"` | One line of text inside the body, clipped with an ellipsis. |
| `data-row-part="lines"` | Inside the body of a two-line row, the wrapper of the content and the detail. |
| `data-row-part="detail"` | A second line under the content, in smaller tertiary type clipped with an ellipsis, such as the consequence of a status or a command to run. The row grows to two lines: the icon stays beside the first, and the trailing part and the menu center on the row. |
| `data-row-part="trailing"` | A value or control after the body. |
| `data-row-part="menu"` | Row actions, such as a More button, in a 16px column whose center sits 14px from the row's end. A plain `button` there gets a 24px target and a tertiary glyph that darkens on hover without a fill, so it needs no tooltip of its own. They show on row hover, on focus inside the row, and while one has its menu open, and always without hover. |

Leave out a part the row does not have: a `<button>` body or a menu part is what makes the row highlight. A menu part that renders nothing, such as a shared menu button whose target has no menu entries, counts as absent: it takes no room and the row does not highlight for it. Each rule for a part has the specificity of one class, so a row's own class adjusts it.

A section whose list can grow long folds it. It shows the first five rows of the list, or of each group the list has, and then a fold control as the last row, which shows the rest or folds them again. A list folds only when that holds back two rows or more, since the control takes a row itself, and it orders its rows so that the ones it holds back are the least current. The plugin offers the control as the `conversation.section.fold` Component Factory: `renderFactorySlot('conversation.section.fold', { expanded, label, name, onToggle })` renders a row marked `data-session-panel-row="fold"` whose body is the button, in the 12px tertiary type of the section counts, with a 14px chevron in the icon column that points down while rows are held back and up once they all show. `label` is the visible text for the current state, such as “Show 14 more” or “Show less”, and `name` is the accessible name, which starts with `label` and names what the list holds. The section keeps the fold state and decides which rows show; a store declared on its registration keeps the choice while another page is open.

A row whose single line clips its name or leaves out its owner, state, or measures shows them in a hover card. The plugin offers the card's content as the `conversation.section.details` Component Factory: wrap the row in a `HoverCard` and pass `renderFactorySlot('conversation.section.details', { title, lines, status, facts })` as its `content`. Every prop is optional data. `title` is the row's full name, which wraps; leave it out when the name can run long, such as a command, and the row's own view shows it in full. `lines` are secondary lines such as the owner, each stopping after six lines. `status` is a `StateDot` state with its label. `facts` are measures on one line, at most one of each `kind`: `tokens` after a database icon and `duration` after a clock, each with its `label`. The details use the card's dark surface in both themes.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

Each page is a `conversation.view` registration of [`dsh-client-ui-conversation`](../ui-conversation/README.md), the same list that carries Chat and Trajectory, so it is selected by the Session header's tab row and rendered one page at a time inside the resident scrollport. `conversation.view` registrations declare their child slots on the registration itself, and each of these declares one section list, so the page owns that roster and `dsh-client-ui-conversation` needs no knowledge of it. Selecting the tab is the whole gesture: no state is stored beyond the Session's View selection, which `dsh-client-ui-conversation` persists per Session.

The project configuration dialog is a `shell.overlay` registration whose `inject` face exposes a request store and the `conversation.config.section` roster. The plugin contributes `session-panel.edit-project` to the `workspace` context menu at `order: 250`, so it sits after Show in folder (`200`) and before Delete project (`300`); choosing it writes `{ workspaceId }` to the request store. The overlay renders a `Modal` titled Edit project only while a request is present, draws the section cards through the same component and stylesheet as the pages, and clears the request on close. The root-scoped section list is declared by the overlay registration itself.

A page or the dialog projects its own section list's live registrations (`entriesOfSlot`, so a higher-priority registration with the same `id` replaces a shipped section) into `{ id, label }` rows, recomputed only when that ledger's version or the locale revision changes. It renders each section through `renderSlot(..., { only: id })` inside its own card; a CSS `:has()` rule hides a card whose body outlet stayed empty, including a shared section whose row outlet stayed empty. The pages and the dialog share one card component and one stylesheet, so a section keeps its markup across them.

| File | Role |
|---|---|
| [`src/client/index.ts`](src/client/index.ts) | Dictionaries, the two page registrations, the project configuration dialog and Edit project command, the Environment section, and the project row |
| [`src/client/slots.ts`](src/client/slots.ts) | Slot declarations and component props |
| [`src/client/sections.ts`](src/client/sections.ts) | Section roster projection for one section list |
| [`src/client/SectionPages.tsx`](src/client/SectionPages.tsx) | One card per section, with its title, trailing actions, and body; the project configuration dialog |
| [`src/client/SectionPages.module.css`](src/client/SectionPages.module.css) | The page, the card, and the rules for marked rows |
| [`src/client/ProjectRow.tsx`](src/client/ProjectRow.tsx) | The working folder row |
| [`src/client/PanelFold.tsx`](src/client/PanelFold.tsx) | The fold control of a folded list, offered as a Component Factory |
| [`src/client/PanelDetails.tsx`](src/client/PanelDetails.tsx) | The details in a row's hover card, offered as a Component Factory |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Web Client Slots](../../../docs/subsystems/slots.md) — list, keyed, and owner-prop semantics the sections rely on.
- [`dsh-client-ui-conversation`](../ui-conversation/README.md) — the View tab row, the View selection, and the `conversation.view.indicator` marks.
- [`dsh-client-ui-primitives`](../ui-primitives/README.md#component-catalog) — `Button`, `Tooltip`, the icons, and the composition guards.

-----

<a id="model-experience"></a>
## Model Experience

None, as this package renders facts the Client already holds for a human and touches no prompt, message, schema, stream, or tool result.

#### KV Cache effect

None; the package never assembles or sends provider requests.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits define current package constraints, not a task backlog.

- **No execution environment row** — the Client has no per-Session fact for the local machine, an SSH host, or the sandbox mode, so the Environment section names only the working folder.
- **No section customization** — every live section shows; hiding or reordering sections from a page is not offered.
- **A page's tab is unconditional** — the page is registered by this package rather than by the plugin that fills it, so a deployment that mounts no section for one of them offers a tab and its empty placeholder rather than no tab at all.
- **Marks appear on the tab row only** — a View the width budget folds into the More menu shows no marks there, since that menu is another package's list.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
