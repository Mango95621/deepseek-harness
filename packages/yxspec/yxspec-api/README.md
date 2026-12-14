---
description: "Host Remote owner publishing the YXSpec stage model, each stage's artifact landing status, and one project's declared build servers to the desktop client."
kind: "package-reference"
---

# @deepseek-ai/dsh-yxspec-api

English | [中文](README.zh.md)

## Summary

Use `dsh-yxspec-api` to show the YXSpec process in the desktop client: it publishes the stage model, each stage's artifact landing status, the document behind every information item, and one project's build servers over the `yxspec` and `yxspecRemote` Remote namespaces, and accepts a build-server declaration and an adoption. The controllers own no rules: every value comes from `ctx.yxspec` and `ctx.yxspecArtifacts`, the seams the gates enforce against, and a write goes through the service operation that owns it. Advancing a step stays a tool call through the gate. A missing seam surfaces as a typed error or an empty list.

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

Load the package where the browser should see the process, and let the Web client read the two namespaces it publishes.

### When to choose it

Choose it for any deployment whose Web bundle mounts the [process panel](../../client/ui-yxspec/README.md). The panel calls `status`, `documents`, `declaredArtifacts`, `declaredArtifactsOf`, and `informationItems` on the `yxspec` namespace, records an adoption with `adopt`, retrieves one with `collect`, and withdraws one with `unadopt`; the inputs section reads the roster with `inputs`, reads one input's own process with `inputStatus`, adds one with `addInput`, drops one with `removeInput`, and names the project's own flow with `setOwnInput`, which is the write the wizard's specification step makes as it chooses that flow's document; every one of those takes the project it is about as its first argument, and a call naming none reads the deployment’s own configured root; the onboarding wizard and the Config page's build-server card call `servers`, `declareServer`, `probeServer`, and `browseServer` on the `yxspecRemote` namespace — the card edits a declaration the project already holds, so the recipes it re-declares carry their command templates back to the host. Without this package neither namespace exists and both surfaces render their unavailable state. A headless deployment that never shows the process needs no Remote owner.

### Minimal configuration

```yaml
- name: '@deepseek-ai/dsh-yxspec-api'
```

| Field | Default | Meaning |
|---|---|---|
| (none) | — | The package declares no `Config` fields |

This package declares no `Config`: the two seams it projects are read per call through `ctx.get`, so mounting it costs nothing beyond the controllers themselves.

### Reading the project a call names

One deployment serves many projects, so a call names the project it asks about: the controller resolves that workspace’s first registered root, finds the tree the project keeps its process in (the root itself, or the documentation tree beside it; see `PROJECT_TREE_ROOTS`), and answers from services mounted on that tree — built on first use and kept for the life of the controller. A call naming no project keeps the deployment’s own services, which is what a single-project deployment wants and what the onboarding wizard uses before any project exists. An id no declared project carries is refused as `yxspec/project-unknown` rather than answered from the wrong tree.

### Projecting a missing seam

Neither controller declares an `inject` for the seam it reads, deliberately. Declaring one would hold the whole plugin pending, so `ctx.yxspecController` would be absent, the client's `yxspec` namespace would never appear, and the panel would vanish with no diagnostic instead of reporting what is missing. Reading through `ctx.get` instead turns both cases into visible state: `status` and `declaredArtifacts` throw `yxspec/service-unavailable` or `yxspec/ledger-unavailable`, `servers` returns an empty list because `ctx.yxspecRemote` is optional by design, and `declareServer` throws `yxspecRemote/service-unavailable` — a read that finds nothing may say so, but a write that landed nowhere must not look like one that landed. The same rule covers a refused recording: `adopt`, `collect`, and `unadopt` re-raise the domain service's own reason as `yxspec/record-refused`, so an operator who picked a document the flow cannot read, or named a URL that answered with no document, is told which.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`YxspecController` extends `TypertRemoteService` under the `yxspec` namespace and mounts `YxspecRemoteController` as a child plugin from its own constructor, because `src/index.ts` is the Loader entry the deployment names and each namespace is a separate Remote owner. Stage status is computed by flattening what every step of one stage produces and asking the ledger which are missing; the ledger re-stats on every query, so `landed` reflects the filesystem now rather than a cached set. The same call counts the steps a stage has completed, walking them through the domain service's own completion rule, so a client can draw a position rather than infer one from the artifact list. The projected views carry `hasGateScript` rather than the script path, because the browser only needs to distinguish "this step has a deterministic check" from "it does not".

`readDocumentListing` is a bounded enumeration of the directories this process keeps a specification in — `project`, `YX_Docs/project`, and `YX_Docs/projects`, relative to each registered root — plus whatever directories the operator added from the step, capped by depth and count. A candidate is an office document (`.doc`, `.docx`, `.xls`, `.xlsx`, `.ppt`, `.pptx`, `.pdf`) and never markdown: the specification of a gated run is a delivered document, and the markdown in these trees is working prose that would bury it. An unknown project, an absent directory, and an unmounted registry all yield an empty listing with the directories it searched, because "no specification yet" is a state the wizard renders — beside the control that defers the choice — rather than a failure. The search report travels in the same response as the candidates so both describe one filesystem state.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | The `yxspec` namespace owner: its reads, the three adoption writes, and the inputs roster with its naming write |
| [`src/remote.ts`](src/remote.ts) | The `yxspecRemote` namespace owner: its build-server projection and the wizard's declaration write |
| [`src/documents.ts`](src/documents.ts) | The bounded candidate-document enumeration for the onboarding wizard |
| [`src/types.ts`](src/types.ts) | The projected view and listing types the client consumes |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [YXSpec subsystem](../../../docs/subsystems/yxspec.md) — the services this owner projects and the `yxspec/*` events.
- [Domain service](../yxspec/README.md) — the stage model every projected value comes from.
- [Artifact ledger](../yxspec-artifact/README.md) — the seam answering whether a declared path has landed.
- [Remote build service](../yxspec-remote/README.md) — the seam behind the build-server projection.
- [Process panel](../../client/ui-yxspec/README.md) — the browser surface that reads both namespaces.
- [Typert protocol](../../typert/protocol/README.md) — the Remote declaration and error-detail vocabulary this owner merges into.

-----

<a id="model-experience"></a>
## Model Experience

None, as the owner serves the browser client over Remote namespaces and registers no tool, prompt section, or Session event.

#### KV Cache effect

Nothing here enters a model request, so provider cache reuse is unaffected.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **The panel cannot advance a step** — moving the flow forward stays a tool call through the gate. A deployment wanting a UI button has no supported path, and adding one would create the second unguarded route this design exists to prevent. The writes these surfaces carry are a declaration, a probe's recorded outcome, and an adoption, and none is a process step: each goes through the service operation that already owns it, which validates the tool path and the client alike, and a probe moves only the `lastProbe*` fields of a row it was given.
- **A missing seam is visible, not fatal** — `status` and `declaredArtifacts` raise their typed errors, `servers` returns an empty list, and `declareServer` raises `yxspecRemote/service-unavailable`, so a partially deployed host shows an unavailable notice or an empty picker rather than failing to load.
- **Stage status is computed per call** — `status` re-stats every declared input of each requested stage and walks its steps to count the completed ones, so a stage with many steps costs one filesystem stat per declared path per call. Omit `landedStages` only when the caller renders every stage.
- **The document listing is bounded** — candidate enumeration has a depth and entry ceiling, and the response reports whether truncation occurred instead of silently shortening the list. A document more than three levels below a walked directory is not reached, and the walked directories are fixed, so a specification kept anywhere else in the tree — or deeper than that — is offered only after the operator adds the directory that holds it from the step.
- **Declared artifact paths are not validated** — `declaredArtifacts` returns whatever the stage model names, including paths a step's gate would never accept.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
