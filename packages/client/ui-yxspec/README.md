---
description: "The YXSpec process surfaces for the browser: an Environment page section listing the ASPICE stages with each stage's artifact landing state, project configuration dialog sections for the project's inputs, repository directories, and build servers, and the onboarding wizard that withholds a blank Conversation until the project, its repositories, a specification, and a build server are settled."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-yxspec

English | [中文](README.zh.md)

## Summary

Use `dsh-client-ui-yxspec` to put the process in front of the operator: an Environment page section listing every declared ASPICE stage — its step count, ❄ markers, and whether its inputs have landed — and three sections of the project configuration dialog stating what the project is made of: its input documents, the directories it spans, and the build servers it declared, with each one's last test concluded. An onboarding wizard keeps a blank Conversation closed until the project, its roots, a specification, and a server are settled.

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

Mount it where the browser should show the process; the project configuration sections and the wizard install.

### Which project the pages read

The surfaces state a project's own facts, not the conversation's. The process section resolves the project the Conversation belongs to — the Session's own project row, else the nearest ancestor Session a project lists, else the project whose root contains the Session's working directory — so a root conversation and every child of it read the same stages. The project configuration dialog's sections receive the `workspaceId` of the project row that opened the dialog, so its repositories, inputs, and build servers belong to exactly the project the operator chose. The Subagents page is the Session's own, because delegated work belongs to the Session that delegated it.

The repositories section writes through the Workspace Controller — `addRoot` and `removeRoot`, with the directory picker for the choice — so its rows are the project's own `roots` rather than a draft, and the first of them is the session working directory. A project that spans no directory yet still shows the section, with the add control and the line that says so: adding the first directory is what that section is for.

### When to choose it

Choose it for any Web deployment whose operator follows the gated flow, because the wizard is what tells the operator what the host expects before a prompt can be typed — discovering the missing inputs from a failed tool call inverts the process. A deployment whose flow is driven entirely from the command line needs neither surface. The two registrations are independent of each other only in principle: this package always installs both, because the gate is what makes the section's process model meaningful.

### Minimal configuration

```yaml
- name: '@deepseek-ai/dsh-client-ui-yxspec'
```

| Field | Default | Meaning |
|---|---|---|
| (none) | — | The package declares no `Config` fields |

The package declares no `Config`: which project it gates and which namespaces it reads are resolved from the client context at render time, not from a composition row.

### The five onboarding prerequisites

The process section resolves its project the same way the wizard does — from the workspace and session catalogues, by the session the operator is looking at — because the page's owner share carries no project and threading one through every other section's props would be a cost this package imposes on its neighbours. The project configuration dialog's sections read the `workspaceId` its owner passes, so the dialog chooses the project once and every section edits the same one. The build-server section is a second read against the `yxspecRemote` namespace, so a deployment without that plugin still shows the process, and one whose process service is missing still shows what the project declared; a connection test is offered per server, because a status that only the wizard could refresh would go stale exactly when a session is the surface asking.

The wizard walks a closed list in order — `project`, `repositories`, `specification`, `server`, `ready` — and the order is forced by the data, because the specification candidates are files inside the project's own roots and there is nothing to enumerate before the roots are declared. Completion is recorded per project in browser storage rather than globally, so a second project in the same browser is not gated on the first one's answers.

The first two steps divide the work by what the host can answer at each point. Step one is where the project *comes into existence*: the operator supplies a name and nothing else, and the wizard creates a project over no directory — a state the host models, not a partial one. Step two then attaches repositories to that project one at a time, each pick a durable `addRoot` command against the project rather than an entry in a draft that a later create would carry. Appending is what makes the first directory primary: a root added to a rootless project lands at index 0 and is the session working directory without any promotion step, and `addRoot` never promotes, so adding a second repository cannot shift the working directory under the operator.

A picked directory that another project already holds is not appended: the host refuses a second project led by one tree, and the step answers with the project that has it — naming it, with the control that opens it — because a colleague pointing at a tree that already carries a flow has to land on that flow rather than make a second one over the same sources. Opening it withdraws the walk's request at the same time, so the next blank home does not reopen a walk over a project that exists.

A project created over no directory has no path for the host's idempotent `create` to match on, so it cannot be found by path afterwards. The wizard therefore records the id step one received in its own persisted slot (`yxspec-onboarding-target`) and resolves it ahead of the session and workspace catalogues — otherwise the walk would drop the step that created the project between the create and the next catalogue frame, and a reload would silently create a second one. A target that is no longer registered falls through to the catalogue rule rather than gating a project that is gone.

Step three offers two ways out, because a specification is routinely delivered after the project is set up: a document chosen from the candidates, or `specificationDeferred` recorded by the step's "Skip for now" control. Both answer the step — the gate opens either way — and the trail reopens it, so a document chosen later replaces the deferral (and vice versa, since a record claiming both would claim a specification nobody picked). A chosen document is also what names the project's own flow: the step carries a name field above the list and writes it to the host with the document in one call, so the flow that existed before any added input is listed under the operator's own word — the document's file name stands in when the field is left blank — and the step commits behind that write rather than ahead of it, because a refused naming has to be answered on the step that asked for it.

Step three also lets the operator widen the search. A specification tree often lives beside the repositories rather than inside one — a shared document folder, a delivered package, a process-input archive — and nothing in the project's layout names it, so the host's own walk cannot reach it. The step's "Add a search directory" control picks one, and the additions are recorded on the project's progress record as `searchPaths`, written as each edit is made rather than with the eventual document choice: an operator who adds a directory and reloads before picking a document keeps the path. Every listing call then carries them to the host as an argument, so the client holds the answer and the host stays read-only.

Step four is where the project's build server is declared, and that is the wizard's only write besides the project's own roots. The form collects what the declaration record holds — the server id, the label it is listed under, the user name, the machine to reach, whether to record the source revision, and the recipes a run may choose from — and the OpenSSH destination is composed from the last two rather than typed: it is one string with a syntax, and what the operator actually knows is who they log in as and which machine they mean — and the compile directory is *chosen* rather than typed: the operator connects, the step lists what is on the machine starting at the login directory — several levels per connection, so a click is answered from what it already holds instead of costing a round trip — and the path they end on is what gets declared. A server-side path typed from a developer machine is the field people get wrong — the share they browse their tree through and the path that machine sees are different strings — and the connection that proves the destination works is the same one that can show what is there — each recipe optionally naming the directory its own products land in, because a whole build and a module build of one tree write to different places — and submits it through the same `ctx.yxspecRemote.declare` the `remote_server_declare` tool calls, so a declaration made in the wizard and one made by an agent are one record written one way. The step reads its list back from the host after each write instead of appending what was just typed, so a re-declaration under an existing id replaces its row rather than showing the server twice. Forward is one control: leaving with nothing declared and leaving with a server declared are the same act, and the label follows the state instead of two buttons inviting the operator to look for a difference that is not there. Each row reports what the last connection test concluded as a dot — grey before the first test, green once the server answers, red after a failure — with the platform it observed or the host's own words for a failure behind the dot, shown outright in the failing case because which directory is missing is what the operator acts on; the row carries its own test control, and a declaration is tested once as soon as it lands, so "added, does it connect?" is answered without a second gesture. The status is read back from the host rather than held in the component, so a reload or a second browser shows the same answer. The form belongs to the declaration rather than to the step, so the project configuration dialog's card opens the same one to edit a server the project already holds.

### What the section draws

Every figure the section shows is a card on the View's own background. The stages are drawn as a flow: one heading per stage group in the model's declaration order, the group's stages side by side under it, each pointing at the next, and a row that cannot hold them all continues at the next row's start. A stage card carries the process it realizes, how many steps it declares, its ❄ count, the documents still missing, and a bar with the count of steps it has completed; an item card carries its information item, the document it is bound to, where that adoption came from, what the document departs from the standard on, and the controls that bind it. The position of a stage is read from the host, which answers from the filesystem: a step the Session finishes moves the card at the next read, and the read happens when the Session's own update stamp changes, so the flow follows the work rather than the age of the page. The host looks for a declared path under each tree a project may keep it in — the registered root, and the documentation tree under `YX_Docs` beside it — because a project whose process lives under `YX_Docs` writes exactly the relative path its model declares. `status` counts completed steps through the domain service's own completion rule — and a stage nobody asked about draws no bar rather than a bar at zero, which would claim it is untouched instead of unread. A stage that still owes artifacts is marked `Current` when it is the first unfinished one, and its count is the way in: a dialog lists every missing artifact under the step that declares it, and a step's Generate button writes a request for that step into the Session's composer, after asking whether to start — the request is never sent for the operator, so they read and edit it first.

### Binding an information item's document

The section's items block is the adoption surface: one row per information item the model places, with the path its artifact is bound to and whether that document is on disk. Where a project holds the document already, the row offers two ways to say so — **Bind a local document**, which lists the documents the host enumerates for the project and binds the one picked in a single click, and **Collect from a URL**, which has the host retrieve it into the item's path — and a recorded adoption carries a withdrawal. Both are opened on the row they belong to and closed by that same control, which reads as a cancellation while one is open. The card takes the row's whole width for the duration, because a document path is longer than a cell in a row of cards, and the documents it lists are bounded and scrolled rather than allowed to push the dialog open to whatever the host found. A declaration written by hand in the project's `yxspec.json` gets no control at all, because that statement belongs to the file the operator edits.

Every write goes through the host's own operation and answers with the refreshed report, so the row renders what the host just read rather than an optimistic guess, and a refusal — a path outside the workspace, a document that is not there, a URL that answered with no document — is reported in place with the host's own words, leaving every row as it was. An adopted document is also where the standard's report half lands: what its metadata departs from is listed under the row, and the flow continues, because a maintained document that predates the standard is a migration rather than a defect.

### Choosing the project's inputs

The project configuration dialog's inputs section lists what a project runs its process for: the project's own flow — the input a delivery arrives with, which no operator declares and none drops — and then the documents an operator added, each with the progress reached in its own tree. Adding one creates that tree, records the input, and registers the tree as a project, so a Session can be opened in it; removing one is offered only while its flow has landed nothing, because an input that has run is evidence rather than a row to clear away.

The document behind an input is chosen from what the project holds and never typed: the add control opens the host's own candidates, and the project's own flow is named over the same list, with the row showing which one it stands on. The editor says what the choice is for and marks every candidate with the ring a pick carries, so the list reads as documents to choose between rather than as a report of what the project holds. The name the operator types and the document they pick are one write, because a flow is recognised by the former and performed against the latter. A path typed from memory addresses a file the project may not hold, so the section offers nothing the host did not find, and a project holding no candidate says so where the choice would be. The candidates appear only where a choice is being made — the add control, and the form that edits the project's own flow — never beside the roster itself.

### Correcting a build server's declaration

The project configuration dialog's build-server section draws one card per declaration: the label it is listed under and the destination it connects to, the tree it compiles, each recipe with the directory its own products land in, the state the last connection test concluded, and the controls that test it again or edit it. A recipe that left its products directory to the default says so rather than showing a path the declaration does not hold, because the default is the host's rule and is resolved per run.

Editing opens the same form the wizard's step four fills in, on what the host reported — the record is replaced rather than patched, so every field travels back, labels and recipe command templates included. The card takes the row's whole width for the duration, and the compile tree is chosen on the machine that holds it exactly as the wizard chooses it. A submit re-declares the record through the write the tool and the wizard perform, the list is read back rather than assumed, and a refused write is reported in place with the host's own words while the form stays open on the field that has to be corrected.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The package is a two-half plugin: `src/index.ts` is an empty `apply` that keeps it on the host loader roster, and the browser half ships through `exports["./client"]`, discovered from the package's `dsh.client` declaration. The client entry declares `inject` for the Remote carrier plus the two namespace keys as services in their own right — `remote.yxspec` and `remote.yxspecRemote` are installed by the Gateway as separate `remote.<namespace>` services, and Cordis only lets a plugin read a service it named. The comment in source records why naming them matters: omitting one does not fail loudly at load, because the read throws `cannot get property without inject`, which inside the surface's own loader collapses into the same unavailable branch as a genuinely unmounted host.

The process section registers on `conversation.environment.section` and loads once on mount. It deliberately owns no subscription: a stale read is corrected by the next mount, because a live subscription would add host-to-client traffic for a table that changes only when an agent advances a step. The items block reads the same way, and each of its writes re-renders from the report the host answered with rather than from an optimistic edit — which is also what makes a refusal a no-op the operator can retry. The repositories, inputs, and build-server sections register on `conversation.config.section`, which the project configuration dialog renders for the project row the operator chose, and read their lists the same way: a test is a write on the declaration, so the cards re-read what the host recorded instead of holding an answer of their own. The wizard registers on `conversation.hero.frame` at `order: -100`, making it the outermost layer, and while the project is not onboarded it replaces the frame's children rather than wrapping them — those children are the scroll body holding the composer seat, so declining to render them is the gate, with no disabled input box and no second code path that could disagree.

Progress persists through `createSnapshotStore` keyed by project inside one record, and the whole record is rewritten on save because the stored shape is read-only and the identifier is only resolved at the call site. Naming the project is one injected call rather than a create followed by a save: the project's id does not exist until the create answers and the record is keyed by that id, so doing it in the component would mean writing under an identifier its own render never saw. The seam receives the project the host answered with, writes both the target slot and the step's record under it, and renames the project instead of creating a second one when step one is reached again from a recorded walk. Step two's list is read straight off the resolved project row rather than kept as a draft, so a root edited from any other project surface is visible here too.

The specification step keeps its own additions in local state mirrored from the recorded answers, and re-runs its read whenever they change — the list is a dependency of the read, so adding a directory to it re-runs the call rather than requiring a second control that re-fetches. A pick that is cancelled or that names a directory already on the list changes nothing and re-runs nothing, and a refused picker renders its message without disturbing the search. The additions are held by the client rather than the host because they are a property of one operator's search rather than of the project: they gate nothing, no other surface reads them, and storing them host-side would add a second write path into durable state to answer a question the caller already holds.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | The host half: an empty `apply` that keeps the plugin on the loader roster |
| [`src/client/index.ts`](src/client/index.ts) | The browser half: the section and wizard registrations, their injections, and the defensive Remote reads |
| [`src/client/YxspecPanel.tsx`](src/client/YxspecPanel.tsx) | The Environment page's process section: its stage rows and the items block it composes |
| [`src/client/RepositoriesSection.tsx`](src/client/RepositoriesSection.tsx) | The project configuration dialog's repositories section: one row per directory, with the controls that add and drop one |
| [`src/client/InputsSection.tsx`](src/client/InputsSection.tsx) | The project configuration dialog's inputs section: one row per input, with the controls that add one, name the project's own flow over a document the project holds, and drop an unrun one |
| [`src/client/ServersSection.tsx`](src/client/ServersSection.tsx) | The project configuration dialog's build-server section: one card per declaration, with what it compiles, its state, its test, and the form that edits it |
| [`src/client/ServerForm.tsx`](src/client/ServerForm.tsx) | The declaration form and the picker that chooses the compile tree on the machine holding it, shared by the wizard's step and the project configuration dialog's card |
| [`src/client/ItemBindings.tsx`](src/client/ItemBindings.tsx) | The adoption surface: one row per information item, its document, and the controls that bind it |
| [`src/client/OnboardingWizard.tsx`](src/client/OnboardingWizard.tsx) | The gate over the hero frame and the five-step wizard |
| [`src/client/onboarding.ts`](src/client/onboarding.ts) | The pure wizard state transitions, the answers shape, and the walk's target record |
| [`src/client/project.ts`](src/client/project.ts) | Resolving the project the wizard gates, preferring the one a recorded walk created |
| [`src/client/ServerStateDot.tsx`](src/client/ServerStateDot.tsx) | One build server's connection state as a dot, with the words behind it |
| [`src/client/slots.ts`](src/client/slots.ts) | The section's registration values and full props |
| [`src/client/locales.ts`](src/client/locales.ts) | The section's and wizard's copy in eight languages |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [YXSpec subsystem](../../../docs/subsystems/yxspec.md) — the process this panel renders and the services behind it.
- [Remote owner](../../yxspec/yxspec-api/README.md) — publishes the `yxspec` and `yxspecRemote` namespaces this package reads.
- [Remote build service](../../yxspec/yxspec-remote/README.md) — the seam behind the wizard's server step.
- [Workspace controller](../../api/workspace-controller/README.md) — the service the wizard creates and adopts projects through.
- [Web client architecture](../../../docs/subsystems/web-client.md) — how browser plugin rows load and register slots.

-----

<a id="model-experience"></a>
## Model Experience

None, as the browser panel and the onboarding gate render host-held process state without registering a tool, a prompt section, or a Session event.

#### KV Cache effect

Nothing here enters a model request, so provider cache reuse is unaffected.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **The panel cannot advance a step** — moving the flow forward stays a tool call through the host gate. A deployment wanting a UI control has no supported path, and adding one would create the second unguarded route this design exists to remove. The panel's writes are adoptions, and an adoption is not a step: it says which document satisfies an item, and the gate then holds the flow to that document.
- **A non-conforming adopted document is reported, not offered a fix** — the row lists what the document's metadata departs from the standard on, and the standard's answer is then to offer bringing it to standard; this surface stops at the report, so an operator who wants the document rewritten does it themselves. The generated case needs no such offer: the gate blocks it until it conforms.
- **A document is picked from the host's own candidates, never browsed for** — the adoption control and the inputs section both offer what the host enumerates for the project: office documents under `project`, `YX_Docs/project`, and `YX_Docs/projects`. A specification or a work product elsewhere in the workspace — a markdown design note, a file in another tree — cannot be named locally, and the URL collection is what remains for one. Widening that search is the wizard's specification step, and its additions live on that walk's record rather than the project's, so these surfaces do not read them.
- **The section loads once and does not refresh** — no subscription or polling backs it, so a step an agent advances while the panel is open shows only after a remount.
- **Onboarding progress is per browser, not per host** — the record lives in browser storage keyed by project, so a different browser or a cleared store asks the operator again.
- **The gate depends on settled project identity** — the wizard resolves the project from the walk's own target record and, failing that, from the standard session and workspace kit at render time. A target whose project has since been deleted is deliberately not honoured, so the walk falls back to the catalogues and, when those cannot name a project either, comes back.
- **A step-one refusal is retried, not rolled back** — a refused create or rename renders its message and leaves the step open with the name the operator typed; there is no partial project to clean up, since the create either answered with an id or did not happen.
- **A deployment missing the namespaces degrades silently** — an unmounted host and a refused call both render as an unavailable notice or an empty list rather than an error, which is intentional but means a healthy host with a misconfigured mount looks the same as an absent one.
- **An added search directory is not validated as a directory** — the picker returns a path and the step records it; the host then walks it and reports it among `searched` even when nothing is there. A path that is not a directory at all, or one that is not absolute, contributes no candidates rather than an error, so the operator's diagnosis is the search report rather than a refusal.
- **The additions are per browser, not per host** — like the rest of the wizard's progress they live in browser storage keyed by project, so a second browser starts from the project's own layout again.
- **`ready` is not a probe** — finishing the server step records that the question was answered, not that the declared server was reachable; the wizard does not probe.
- **The copy ships in eight languages but the flow's own text does not** — the panel and wizard are localized, while the step contracts and denial reasons the model sees remain fixed Chinese prose.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
