# Agent Note: An architecture standard is deployment data, and only its direction is mechanical

Status: implemented

English | [中文](2026-12-18-an-architecture-standard-is-deployment-data.zh.md)

## Problem

The flow this group enforces reaches the process — which step may run, what must already have landed, what may not be rewritten — and never reaches the code. A project's architecture standard is prose, and the direction rule inside it is what an agent is asked to honour while writing.

Every deployment this flow serves states its layers in its own words. A车机 application matrix documents a five-layer module stack — business apps, the service centre, the shared library, the SDK, the compileOnly framework jars — in its framework design page, and its build scripts name those layers as Gradle projects. A coprocessor firmware tree states `app → dal → hal → sdk` with the bottom tier nested inside the third, and its coding-rules reference adds which tiers are frozen outright and which only under review. The ASPICE design phase states the same kind of rule once more, as a module-layer table applied to the module dependency graph.

That design-phase check is real and mechanical, and it is also a filter rather than an interception. A dependency that would run upward is dropped from the cross-module contract at mapping time, recorded as an unmapped finding, and the mapping continues; the policy is deliberately zero-blocking. It is unavailable exactly where the code is written, and in the project the gate was written for the mapping artifacts had not been produced at all, so a rule reading them would have been dormant.

A reverse dependency is meanwhile the cheapest violation to produce and the most expensive to find late: a header from the upper layer is included by a file in the lower one, the build succeeds, and the violation surfaces when someone reads the include graph — which is after the code exists, which is the deadline this group exists to move.

## Decision

A new plugin, `@deepseek-ai/dsh-yxspec-arch-gate`, holds a project's layer rule over the writes that create dependencies, on the same `tools/pre-execute` waterfall the stage gate listens on.

### The standard ships, and the tree decides which one

A profile is a standard, not a machine's configuration. It carries the workspace-relative **markers** that identify the project it governs — paths the project holds, never a path on a disk — and the layers inside it, each with a name, a rank, and the workspace-relative directories it owns. A smaller rank is an upper layer, so the entry point and the business modules carry the smallest rank and the libraries they build on carry larger ones, and a dependency onto a strictly smaller rank is a reverse dependency.

Nothing in a standard is absolute, so nothing in it has to exist anywhere but the project. The gate resolves it per call: `locate` walks up from the Session's recorded directory and stops at the nearest ancestor holding a profile's markers, so a Session working deep inside its project is still governed, and the same table holds for a clone on another machine, a second checkout, and the copy a platform tree vendors. The walk is not cached, so a project that appears mid-Session is governed as soon as it exists.

Three standards ship with the package, distilled from the codebases they govern and checked against their trees — except the firmware one, whose tree was not on the machine it was written on, so it is stated from the project's coding rules alone and the marker for it is the tree's own three directories. The application matrix's five-layer stack is its framework design §2.2, but its app layer is the set of modules that actually declare `yaxon.android.application` — 15 where the document tabulates 13, `YX_FactoryApp` and `YX_FotaApp` being the difference, and `YX_PreInstall_App` being no application at all. The firmware stack is the same document's §1 — `app → features → common → al/api → al/c → osdrv`, with the two caller lists and the read-only SDK its own sentences state. The MCU stack is `source/app → source/dal → source/hal → source/hal/aclib`, one direction only: it is the project's MCU architecture rather than one tree's layout, registered by the architecture itself in `docs/structure.md` §1 and stated here once for every tree that carries it — the coprocessor application tree and its boot tree are two, each recognized at its own root. The vendored copy of the application matrix inside the platform tree carries no `YX_SDK` directory, which is why that layer is declared and never matches there: a directory a checkout does not hold is judged like any other and simply matches no file, so a standard is not narrowed to the checkouts that happen to hold every directory it names.

A deployment of another architecture declares its own profiles, replacing these; a tree holding no standard's markers is judged by nothing. Both are the same statement about reach: the tables answer for the projects they were read out of and for no others, and the markers are what keeps one project's table from reaching another.

### Direction is the rule every standard states, and two state more

An edge onto the same layer and an edge that skips a layer are both allowed, and no standard here adds anything about them: both the firmware and the coprocessor documents permit calls within a layer, and a skipped layer is a question each project would have to answer for itself. The application matrix's same-layer case is the one that shows the question is real — its business apps are independent APKs that talk over IPC, so a same-layer rule there would be a prohibition while a firmware tree's modules coexist in one image — and it is deferred rather than guessed at, because enforcing a rule none of these projects wrote would refuse work their standards permit.

Two of the standards state rules of their own on top of the direction, because their documents do. One is about **who may reach a layer**: a layer may name the callers it accepts, which is what an exclusive reference is — the firmware's SDK is reached by its adaptation layer and nothing else, the firmware's adaptation layer is not reached by the business modules, and the coprocessor's SDK is where chip headers stop appearing above the interface layer. A layer the list leaves out is refused even though the direction allows it, and a layer added later stays refused until the standard says otherwise. A layer always reaches itself, because both documents say in the same breath that modules of one layer may call each other.

The other is about **where a write may land at all**, which no reference can decide: a layer may name the tier its directories are held at. The coprocessor's engineering record holds its board and interface layers at a reviewed tier and the SDK beneath them closed, and the firmware's SDK is the directory its tree lists as read-only. Either tier stops the write on the operator. The two are not distinguished by whether the write is granted — the approval seam is the gate's only human channel, so both reach it — but by what the denial says the change needs: a closed tier is replaced as a whole, a reviewed one goes through the project's process. A project needing its closed tier to be impossible to override would need stricter handling here rather than a stricter word.

### A dependency is read by file kind

A written file's layer is the deepest declared directory under the project root the standard was recognized at. A Gradle build script names its dependencies as project paths — `project(":A:B")` in the string form and `projects.a.b` in the type-safe accessor form — and a reference is resolved by its leading path segments, folded for case and separators so that `projects.yxsdk.yxCoreSDK.core` names the `YX_SDK` directory. A C or C++ source names headers by `#include`, and a header is resolved by its file name, because an include directive carries a file name rather than the include path a build resolves it through. Any other file kind carries no dependency this gate can read, which is what lets a README inside a layer pass.

The written path is read from the top of the call and from each entry of a batch writer's array, and the new text from the keys the write family carries it under. A patch-form writer whose payload is a diff is read only for the chunks its own keys hold, which is the same key-name dependence every hook that reads a call's arguments before its body runs has.

### Only the layers above are looked up

A dependency the standard allows is never resolved. The gate asks which layers rank above the written file's own, and resolves each reference against those alone, because only they can make the edge a reverse one. A write into the uppermost layer therefore costs no filesystem work at all, and the common case of a low layer depending on a high one is answered without reading anything.

A Gradle reference resolves against the profile's declared directories, which is pure string comparison. A header resolves by walking the upper layers' directories for a file of that name, which is the one read this gate performs on the tree. The walk is breadth-first from each declared directory and stops at the first name it finds, so a header the uppermost layer owns is answered without reading the rest of that layer; a declared directory that is absent from disk holds no header, which the walk answers rather than fails on.

`indexEntryBudget` bounds each walk. Crossing it reports the dependency as unresolved rather than as absent, and an unresolved dependency is denied like a proven one, because a header the walk never reached is not proof that the edge is legal. Denying a lookup that could not finish is the direction a gate should fail in; `indexEntryBudget` is the field that removes the question for a deployment whose upper layers are large.

### The denial ends in the operator's answer

The reason names the profile, the rule, and every edge the call would write — the written file and its layer, the layer the reference reaches, the reference itself, and the directory the header was found in. Every violating edge is reported in one denial, because an agent that reads one at a time pays a request per round.

The call then stops on `ctx.approval`, and a grant covers the written file and the reference the operator read, so the agent completes that work without being asked again for the same edge while a later distinct edge asks again. A deployment that composes no approval service denies the call and keeps the rest of the check, as one where nobody answers does — the posture the [blocked-step note](2026-12-10-a-blocked-step-stops-on-the-operator.md) settled for the stage gate, taken here for the same reason.

### The standard reaches the agent as guidance, not only as a refusal

The gate refuses writes that run against a standard; it cannot tell an agent how to work inside one. What a module contains, how a capability crosses a process, and where a new file belongs are facts only the project's own documents hold, so they were read out of those documents and carried beside the tables — the application matrix's process topology, module layout, capability channels, and landing rules among them — and the review documents and the packaged skill render from that one text rather than from two.

The packaged Agent skill is opt-in (`Config.agentSkill`). Registering a bundled skill adds its name to every Session's catalog, which spends context in Sessions that are in none of those projects, and it rewrites the recorded skill catalogs the keyless snapshots pin — a change this repository cannot re-record without a key. A package therefore ships the standard and lets the deployment that governs those projects ask for the guidance. The other half of the same decision is the project's own skill directory: a checkout of the application matrix carries a `yx-os-app-arch` skill for the project-specific detail, including which documents own which fact and that the tree wins where a document disagrees with it.

Reading the application matrix's documents for that skill found the documents and the tree disagreeing in three places — an SDK submodule the document's table omits, a business-SDK table that matches the tree only in part, and a module-layout template the reference module no longer follows — which is why the skill states the tree as the authority and names each departure.

## Alternatives considered

- **Read the design phase's own layer data** — the module catalog's `layer` field and the code inventory's directories, under the ASPICE `LAYER_ORDER`. Rejected: the artifacts did not exist in the project the rule was written for, so the gate would have been dormant until the design stage ran; the design table is also per track, while the shipped stage model declares flat extracted paths; and the design phase records an unknown layer as a non-blocking default, which is not a substrate to intercept on.
- **A `gateScript` on the coding steps** — the seam the stage gate already routes on an exit code. Rejected: an exit code alone leaves the agent and the operator with `gate: <script> rc=1` and no file, layer, or edge, and the per-edge grant this rule needs has no place to hang.
- **Deny outright, with no route out** — rejected: one false positive — a header name that two layers hold, or a layer the design phase never recorded — would hold a working session with no way forward, which is the deadlock the sibling note exists to prevent.
- **Report and continue, keeping the design phase's zero-blocking policy** — rejected: a rule that writes a finding and lets the write land is the prose this plugin exists to replace, and the finding is read by whoever looks for it rather than by the agent making the change.
- **Keep the standard as deployment configuration, keyed by where the project sits on this machine** — rejected: a standard that names `D:/…` or `Z:/…` is not a standard but one machine's setup, so the second checkout, the clone on another machine, and the copy a platform tree vendors are all ungoverned — which is exactly the state the projects are in most of the time. Reaching the tree instead costs one upward walk of `stat` calls per write and makes the table portable, and the file it is written in is the same one either way.

## Consequences

The standard reaches the moment the dependency is created, and the denial is recomputed from the call itself rather than from a report, so it cannot be bypassed by a different tool, a direct header write, or a batch edit. The operator keeps authority over the edges they were shown, one grant per edge, and an unattended flow keeps the rule.

The two standards are in force wherever their markers stand, with no configuration: a deployment of these projects carries them by mounting the plugin, and one of another architecture is untouched until it declares its own. The markers are therefore the whole of the safety property — a narrow marker set is what keeps one project's table from reaching a project that is not it — and a table was read out of the code rather than out of the document wherever the two disagreed.

A project whose layers no standard names is gated by nothing, and that is a silent state rather than a reported one: the reach was bought by dropping the load-time readings of the disk, so a table that does not match its tree matches nothing and says nothing.

The bounded walk is the cost a large upper layer imposes — a directory read on every include-bearing write — and a walk that crosses its budget denies. The profile's directories decide how much is read, so a profile that declares a whole repository as an upper layer pays for it.

Two gaps are deliberate and named in the package's own limitations: same-layer and skipping edges are not judged, and `Android.bp` dependency lists are not read — so within a platform tree, the application matrix vendored into it is governed by the application standard while the platform's own sources are left to review.
