---
description: "The YXSpec capability seam: the ASPICE stage model, dual-track (MCU/MPU) domain map, and spec identity that the host-enforced process gates read."
kind: "package-reference"
---

# @deepseek-ai/dsh-yxspec

English | [中文](README.zh.md)

## Summary

Use `dsh-yxspec` as the one place a YXSpec flow is declared: the ASPICE 4.0 stages, the steps inside each, the artifacts a step must have before it runs, the frozen ❄ points that need a human, and which document satisfies each information item — declared in the project file or recorded through the host. It also owns spec identity and the MCU/MPU dual-track map. The gate, freeze, step-driver, and ledger packages all inject `ctx.yxspec`, and the browser panel reads the same model. The service enforces nothing by itself: it answers queries.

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

Mount the service and declare your stage model; the enforcement packages read it.

### When to choose it

Choose it for every deployment that runs a gated YXSpec flow, because it is the seam the enforcement packages inject — without it they stay pending and no rule is enforced. Its default stage model is the ASPICE 4.0 chain the shipped `yxspec-*` skills implement — ACQ.4 intake, the SYS.1–SYS.3 system processes, SWE.1–SWE.5, then SYS.5 system verification — so a project that follows that layout needs no `stages` config at all. A deployment running a different process replaces the list wholesale; a workspace carrying a `yxspec.json` seeds identity from the project's own file rather than restating it in the composition.

### Minimal configuration

```yaml
- name: '@deepseek-ai/dsh-yxspec'
  config:
    workspaceRoot: .
    projectConfigPath: yxspec.json
```

| Field | Default | Meaning |
|---|---|---|
| `workspaceRoot` | cwd | The workspace root the flow operates in; a relative path resolves against cwd |
| `identity` | from `yxspec.json` | The spec identity to report; an explicit value wins over the file |
| `trackMapPath` | `swe-track-map.json` | Workspace-relative dual-track map; a missing file yields an empty domain list rather than a failure |
| `projectConfigPath` | see below | The project's own `yxspec.json`, whose identity fields seed `identity` |
| `stages` | `DEFAULT_STAGES` | The declared stage model; replacing it is how a deployment runs its own process |

When `projectConfigPath` is omitted the service looks under `workspaceRoot` for `yxspec.json` (project root) and then `project/config/yxspec.json` (the older layout), taking the first that exists. The root file wins, so migrating is adding a file rather than removing one, and a deployment that only ever wrote the nested path keeps working.

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-yxspec) is the exhaustive source for every accepted field.

### Where a project keeps its documents

A project declares how its artifacts come to exist in the `mode` key of its own `yxspec.json`: `greenfield` (the default) means they are this system's output, `brownfield` means the project arrives holding documents. Under either, an adoption binds an information item to a document the project already has, and the service points that item's artifact at the bound path, so the ledger, the gate, and the step driver read the document the project holds without any of them knowing what an adoption is. Adoption says the document is present, never that it conforms.

A project that performs its process for more than one input document declares them in `inputs` — `[{ "id": "…", "title": "…", "document": "…", "tree": "…" }]`. An input's instance is a tree of its own, so it carries its own declaration and its own products: adding one runs the whole chain for it without touching what an earlier one landed, and each is reported with the progress of its own stages, frozen confirmations, and missing products. The host creates one with `addInput` — the skeleton, a declaration seeded from the project's own settings, and the document copied in beside them, which is what makes an instance self-contained — and `removeInput` drops the statement alone, leaving the tree and every product in it as evidence. `ctx.remote.yxspec.inputs(workspaceId)` is the roster the operator reads, and an input whose tree carries no declaration yet reports as not started rather than failing the list. The project's own flow is an input of that roster too, recorded under the id `.` rather than declared, and `recordInput` is where every input's name and document are written: the name is the operator's word — the roster shows a flow by it and by nothing else — so the wizard's specification step and the Config page's inputs section both name a flow through `setOwnInput` instead of deriving one from the file.

A project whose files are named its own way says so in `bindings` — `[{ "from": "<declared path>", "to": "<this project's path>" }]` moves where that artifact is read and written, on the inputs and the products alike, for every reader at once. It is how the flow-internal products — the ones no information item covers, and which an adoption therefore cannot address — are read where the project keeps them, patterns included. A binding is a rename and claims nothing about the file: whether the bound path exists stays the ledger's answer. A `from` the stage model does not declare fails at load rather than leaving the flow on the path the project meant to replace.

A project also declares the toolchain it works in, in the `caliber` key — `c` for the template the shipped model was written from. An artifact carries a caliber when it belongs to one template's layout, and a project's model drops the artifacts of every other caliber: the step no longer gates on `project/source/app_src/app/app_main.c` and no longer owes `project/tests/reports/coverage/*.info`, so a project that will never hold a C tree is not stopped by a step that wanted one. A project that declares no caliber keeps every artifact, which is what a model naming no calibers does as well; and an artifact the project adopted stays whatever its caliber, because a document the project holds is the answer the caliber question was asking for.

An adoption comes from one of two places, and the service merges them. The project's own file declares one under `adopted` — `[{ "item": "软件需求规格书", "path": "project/legacy/…" }]` — so the statement travels with the tree it describes. An operator records the other through the host: `recordAdoption(item, path)` binds a document the workspace already holds, and `collectAdoption(item, url)` retrieves one from a URL and lands it at the path the flow declares for the item. A record is held in the `yxspec_adoption` domain rather than written back to the file, which is hand-maintained — a read-modify-write would reorder its keys and a failed write would leave it half-written. A record outranks a declaration of the same item, because recording is the later act; `forgetAdoption(item)` withdraws the record and leaves the declaration, which is the project's to edit.

An adopted document is also where the standard's report half lands, and `metadataRequestOf(item)` is what that report becomes when an operator takes up the offer: the fields the information item itself determines — its name, its process, its category code — and the fields only the project can state, which the form asks for. `migrateMetadata(item, values)` writes the result beside the document as its sidecar, and refuses rather than writing one that would still depart from the standard. The document's own bytes are never touched: what migrates is the metadata that says what the document is.

### The two halves of the 4.0 vocabulary

`ASPICE_PROCESS_CATALOG` names the processes a stage may realize; `ASPICE_INFORMATION_ITEMS` names the work products the standard requires of them — the VDA category code each carries (`17-00` requirements, `04-06` architectural design, `08-50` verification specifications, `13-50` verification results), its document class, and whether the standard makes it required. `informationItemsOf(process)` and `informationItemsByCode(process, code)` read it; a code alone does not identify an item, because several processes own an item of the same category.

### Per-agent step ownership

`ctx.yxspec.activeStep(agent)` reads the step one agent is on, and the [step driver](../yxspec-step/README.md) is the only writer. Ownership is per-agent rather than global because a fan-out workflow's workers must not gate on each other's progress: two workers on different steps each enforce their own input contract. A gate hook with no active step enforces no step gate at all. The writer names the stage as well as the step, because the model declares the same step id in several stages and an id alone would gate on whichever stage a scan reached first.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The service extends Cordis `Service` under the `yxspec` key and holds three pieces of state: the resolved stage model, the resolved identity, and a per-agent active-step map. `Config.stages` is validated by a structural schema whose `aspice` field accepts only the codes [`ASPICE_PROCESS_CATALOG`](src/types.ts) defines, so a stage missing its artifact contract or naming a process the standard does not define is rejected when the composition loads; the default list is used when the array is empty, so an accidental `stages: []` behaves like an absent key rather than silently declaring no process.

`snapshot()` reads the dual-track map from `trackMapPath` on every call and treats an unreadable file as an empty domain list, so a workspace that has not yet run SWE.1 still resolves its stage model. Identity fields resolve in precedence order: an explicit `Config.identity` value, then the project's `yxspec.json`, then the defaults. `status()` is the one method that takes a landing predicate rather than reading the filesystem itself — that inversion is what keeps this package free of an I/O dependency on the ledger, and it lets a deployment compute landing from something other than a stat.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | The service, its configuration, and the default ASPICE 4.0 stage model |
| [`src/spec.ts`](src/spec.ts) | The `yxspec_adoption` domain declaration the recorded adoptions are held in |
| [`src/conformance.ts`](src/conformance.ts) | The standard rules a host can check: document metadata, requirement entries, test cases |
| [`src/types.ts`](src/types.ts) | The ASPICE 4.0 process catalog, and the stage, step, identity, domain, and status vocabulary consumers read |
| [`src/write-args.ts`](src/write-args.ts) | The write family's tool names and argument keys, read the one way the group's gates read a pending call |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [YXSpec subsystem](../../../docs/subsystems/yxspec.md) — every gate's contract and the `yxspec/*` events.
- [Artifact ledger](../yxspec-artifact/README.md) — the landing predicate `status()` is driven with.
- [Step driver](../yxspec-step/README.md) — the only writer of per-agent active steps.
- [Stage gate](../yxspec-gate/README.md) — the hook that turns this model into interception.
- [Process panel](../../client/ui-yxspec/README.md) — the browser view of this model.
- [Adding a package](../../../docs/cookbook/adding-a-package.md) — the seam/provider/consumer topology this package follows.

-----

<a id="model-experience"></a>
## Model Experience

None, as the domain service answers stage, step, and status queries for its consumers and registers no tool, prompt section, or Session event.

#### KV Cache effect

Nothing here enters a model request, so provider cache reuse is unaffected.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **A declared cell is not checked against the workspace** — the schema validates a step's structure and its stage's process code, but not that `.agents/skills/yxspec-<stage>/steps/<cell>` exists, so a stage model out of step with its skills fails when the step is handed to an agent rather than at load.
- **An artifact path is not expanded** — a declared path is literal apart from `*`, so an artifact whose cell computes its location from the active track, a batch id, or a shard id is declared at the path that resolves when no track is selected, and one the cell never places is declared nowhere.
- **The item mapping is partial** — a flow artifact carries an `item` only where the standard asks for a document the step really produces. The intermediate products a flow passes between its steps belong to no process, and a step whose cell writes a document the catalog does not name declares a path alone. Which of the standard's items a project owes is therefore readable from the model only where the mapping exists.
- **A caliber relaxes paths, not the cells** — dropping another caliber's artifacts leaves the step's cell, its commands, and its gate script untouched, because those are the deployment's or the skill's. A project whose verification is a different toolchain therefore runs those cells unchanged, and one that wants different work supplies its own `stages`; a caliber only stops the flow asking for files the project cannot have.
- **A caliber that matches no artifact drops nothing** — the value is compared with each artifact's tag and is never validated against a catalog, so a misspelled caliber reads as a project that declared none of the ones the model names. The declaration is the project's own, and the model's tags are what it has to agree with.
- **A step that writes nothing is not observable** — a review, a pure gate, or an aggregation reported in the conversation declares no products, so the ledger reads it as complete exactly when the step after it is. Its own execution is never confirmed on disk.
- **The checks are the ones the skills carry** — the shipped model declares a gate script only where a `yxspec-*` skill owns it. The flow's own traceability engine lives in a separate product rather than this repository, so nothing here is declared against a path this checkout cannot carry.
- **The dual-track map is read per snapshot** — `snapshot()` re-reads `trackMapPath` on every call, and an unreadable or malformed file yields an empty domain list rather than a diagnostic, so a typo in the map is indistinguishable from a workspace that has not produced one yet.
- **Active steps live only in memory** — per-agent step ownership is not persisted, so a Host restart forgets where each agent was. The ledger remains the source of truth for what has landed, and a driver re-derives the position from disk on the next call.
- **Identity precedence is not reported** — the resolved identity does not record which source supplied each field, so a composition debugging a surprising spec id must inspect the project file and the config separately.
- **Recording an adoption needs domain storage** — the service opens the `yxspec_adoption` domain when the deployment mounts `storageDomain`, and a deployment that mounts none keeps the project file's declarations alone. Recording there fails loud, but the absence itself is not reported at load: no consumer asks, and the file's `adopted` key still answers.
- **A collection needs a declared path and a readable body** — the retrieved document lands at the path the flow declares for the item, so an item no step places cannot be collected at all, and a deployment that mounts no `web` service cannot collect either. A body the provider cannot decode, one it had to truncate, and a non-2xx response are refused rather than stored, and a path that already holds a document is never overwritten.
- **`step()` is ambiguous for a repeated step id** — the shipped model declares `report`, `verify`, and `brief-gen` in more than one stage, and the model-wide scan answers with the first match rather than raising. Callers holding a stage use `stageStep()`, and per-agent ownership records the stage, so the ambiguity reaches only a caller that passes a bare step id.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
