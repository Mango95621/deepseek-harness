# YXSpec process gates

English | [中文](yxspec.zh.md)

YXSpec is the gated R&D flow a project walks to satisfy ASPICE software-process requirements. The [domain service](../../packages/yxspec/yxspec/README.md) owns the stage model, the dual-track map, and the spec identity; the enforcement plugins in this group gate on it. This page documents the vocabulary those packages exchange: the services, the artifact ledger, and the two events.

The stages, their steps, and each step's required inputs are deployment configuration. The default model is the ASPICE 4.0 chain the shipped skills implement — ACQ.4 intake through SYS.5 system verification — and `Config.stages` replaces it wholesale; a workspace's `yxspec.json` seeds the reported identity, so the page describes the shapes rather than one project's stage table. Mounting the domain service alone enforces nothing: every rule lives in a consumer that injects `ctx.yxspec`.

Four rules are enforced, each by one package. The [artifact ledger](../../packages/yxspec/yxspec-artifact/README.md) answers "has this path landed?" from the filesystem, so completion is read from disk and never from a claim. The [step driver](../../packages/yxspec/yxspec-step/README.md) advances the flow one step at a time and refuses to move past a step whose declared artifacts have not landed. The [stage gate](../../packages/yxspec/yxspec-gate/README.md) denies any tool call that would rewrite a frozen artifact or that runs while the active step's inputs are missing. The [freeze point](../../packages/yxspec/yxspec-freeze/README.md) routes a ❄ step's calls through `ctx.approval` and fails closed when no answerer grants them.

The [architecture gate](../../packages/yxspec/yxspec-arch-gate/README.md) is the one rule here that comes from the project rather than from the standard. A deployment declares a profile per architecture it governs — the layer names, their order, and their directories — and the gate denies a source write whose dependency would make a lower layer depend on a higher one, naming the profile, both layers, and the reference, with the operator able to allow that one edge through `ctx.approval`. The stage model says nothing about layers, and a deployment that declares no profile gates nothing.

Two seams carry data outward. The [blind dispatcher](../../packages/yxspec/yxspec-dispatch/README.md) renders a worker prompt, lands it, hashes it, and returns only a handle, so a controller cannot leak the body into its own context. The [remote build service](../../packages/yxspec/yxspec-remote/README.md) declares build servers and runs compile recipes over the platform's own OpenSSH client. Both are consumed by the [process panel](../../packages/client/ui-yxspec/README.md), which renders stage state and the adoption surface in the browser and gates a blank Conversation behind the onboarding wizard.

The domain service also owns the bindings that say which document satisfies each of the standard's information items. A project declares one in its own `yxspec.json`, or an operator records one through the host — binding a document the workspace holds, or collecting one from a URL at the path the flow declares for the item. A record is held in the `yxspec_adoption` domain rather than written back to a hand-maintained file, and an adopted item's artifact is looked up at the document instead of at the path the flow would have generated. The declaration means the document is there, never that it conforms: the [stage gate](../../packages/yxspec/yxspec-gate/README.md) holds a generated document to the standard's rules and passes over an adopted one, and an adopted document that departs from them is reported — with `metadataRequestOf` and `migrateMetadata` as the offer that report ends in, writing the metadata the standard requires beside the document rather than rewriting it.

<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxyxspec--yxspecservice"></a>

### `ctx.yxspec` — `YxspecService`

The YXSpec domain service. Read-mostly: consumers gate on it, it does not gate on them.

```ts cordis-catalog
/**
 * Whether the project adopted one information item, so its document is one the project
 * already held rather than one this system generates.
 * @param item - the information item's name.
 * @returns true when an adoption binds the item.
 */
isAdopted(item: string): boolean

/**
 * The adoption binding one information item, if any.
 *
 * The binding is in effect: a record the host holds wins over the project file's
 * declaration of the same item, because recording is the later act.
 * @param item - the information item's name.
 * @returns the binding, or `undefined` when the item is one this system generates.
 */
adoptionOf(item: string): YxspecAdoption | undefined

/**
 * Record an adoption: bind one information item to a document the workspace already holds,
 * so the ledger, the gate, and the step driver read the document the project keeps instead
 * of the path this flow would have generated.
 *
 * The record is durable before this resolves, and the stage model is rebound only once the
 * write landed, so a rejected write leaves every consumer reading exactly what it read
 * before.
 *
 * An item the standard does not define is refused rather than stored — the project would be
 * claiming a conformance obligation against nothing — and so is a path that is not a
 * document in this workspace, because an adoption naming one the flow cannot read buys the
 * step nothing.
 * @param item - the information item's name, as the standard gives it.
 * @param path - the document's path: workspace-relative, or absolute inside the workspace;
 *   stored relative.
 * @returns the recorded adoption.
 * @throws Error when the item is unknown, the path is not a document in this workspace, or
 *   the deployment mounts no domain storage.
 */
async recordAdoption(item: string, path: string): Promise<YxspecAdoption>

/**
 * Collect one information item's document from a URL, and record the adoption.
 *
 * The retrieval belongs to the host rather than to a model-driven tool call: the operator
 * names a URL, the host fetches it, and the document lands at the path this flow declares
 * for the item, so the ledger, the gate, and the step driver read it exactly as they read
 * one the flow generated. What is stored is the text the URL served — collected and read,
 * never executed, and never interpreted as anything but a document. The report says the item
 * is adopted, not that it conforms; a page that is not the document the item names is the
 * operator's to check.
 *
 * A path that already holds a document is refused rather than overwritten: collecting over
 * a document the flow generated would destroy it, and an operator who already has a document
 * at that path records a local adoption instead. The document is staged beside its target
 * and renamed into place, so a failed write leaves no half document for the gate to read as
 * landed and a retry starts from a free path.
 *
 * A non-2xx response, a body the provider truncated, and an empty one are all refused: each
 * would otherwise land as a document the gate reads as present.
 * @param item - the information item's name, as the standard gives it.
 * @param url - the URL to collect the document from.
 * @returns the recorded adoption.
 * @throws Error when the item is unknown or unplaced, its path already holds a document, the
 *   deployment mounts no web service, the fetch failed or answered with no usable document,
 *   or the deployment mounts no domain storage.
 */
async collectAdoption(item: string, url: string): Promise<YxspecAdoption>

/**
 * What bringing one adopted document's metadata to the standard needs.
 *
 * A document the project adopted is reported against the standard rather than blocked on it,
 * and the answer the standard gives for one that departs is to migrate it: fill what the
 * information item itself determines, and ask the project for what only it can state. This
 * reads the sidecar the document carries and answers with both halves, so the operator
 * answers one form and the host writes one file.
 *
 * The document's own bytes are never touched: its metadata is a sidecar beside it, which is
 * what this migrates.
 * @param item - the information item whose document to migrate.
 * @returns the derived fields and the fields the operator has to state.
 * @throws Error when the item is not adopted, its document is not a document path, or the
 *   sidecar cannot be read as JSON.
 */
async metadataRequestOf(item: string): Promise<YxspecMetadataRequest>

/**
 * Write the metadata an adopted document needs to meet the standard.
 *
 * Everything the request derived is written whatever the operator answered, and only the
 * fields the request named are taken from the answers: a document's other statements — its
 * references, its version — are the project's, and a migration that rewrote them would be
 * editing text nobody asked it to edit.
 *
 * The result is checked before it is written. A migration that would leave the document
 * short of the standard is refused with the fields still missing rather than written as a
 * half-conforming sidecar.
 * @param item - the information item whose document to migrate.
 * @param values - what the operator stated for the fields the request named.
 * @returns the metadata that was written.
 * @throws Error when the request cannot be built, an answer is missing, or the result still
 *   departs from the standard.
 */
async migrateMetadata(item: string, values: Readonly<Record<string, string>>): Promise<Record<string, unknown>>

/**
 * Drop the adoption recorded for one item.
 *
 * Only what the host recorded is removed. A declaration in the project's own file is not
 * affected: that statement belongs to the project, and the operator who wants it gone edits
 * the file.
 * @param item - the information item's name.
 * @returns true when a record was there to remove.
 * @throws Error when the deployment mounts no domain storage.
 */
async forgetAdoption(item: string): Promise<boolean>

/**
 * Every declared stage, in business order — requirement intake through system
 * verification.
 * @returns the stage model; never empty.
 */
stages(): readonly YxspecStage[]

/**
 * Resolve one stage by id.
 * @param id - the stage id.
 * @returns the stage, or `undefined` when the deployment declares no such stage.
 */
stage(id: string): YxspecStage | undefined

/**
 * Resolve one step across the whole model. Enumerated so a caller holding only a step id
 * (as a gate hook does) can find its stage and frozen-ness.
 *
 * Step ids repeat across stages — `report`, `verify`, and `brief-gen` each appear in more
 * than one — so this answers with the first stage that declares one and is only
 * unambiguous for a step id a deployment keeps unique. Resolving one the model can place
 * exactly is {@link stageStep}.
 * @param stepId - the step id to scan for.
 * @returns the step and its owning stage, or `undefined`.
 */
step(stepId: string): { stage: YxspecStage; step: YxspecStep } | undefined

/**
 * Resolve one step inside the stage that declares it.
 * @param stageId - the stage to search.
 * @param stepId - the step id within that stage.
 * @returns the step and its stage, or `undefined` when either id is unknown.
 */
stageStep(stageId: string, stepId: string): { stage: YxspecStage; step: YxspecStep } | undefined

/**
 * Whether a step is a frozen ❄ point requiring main-session human confirmation.
 * @param stageId - the stage that declares the step.
 * @param stepId - the step id within that stage.
 * @returns true when the step is frozen; false when unknown or not frozen.
 */
isFrozenStep(stageId: string, stepId: string): boolean

/**
 * The step a given agent is currently on, as set by the step driver. The gate hook reads
 * this to decide which step's input contract to enforce; with no active step, no step
 * gate applies.
 *
 * Ownership is per-agent so a fan-out workflow's workers do not gate on each other's
 * progress.
 * @param agent - the agent whose active step to read.
 * @returns the active step and its stage, or `undefined` when the agent has none.
 */
activeStep(agent: object): { stage: YxspecStage; step: YxspecStep } | undefined

/**
 * Set the step an agent is working on. The step driver calls this when it hands out a
 * step; the gate hook reads it.
 *
 * The stage is a parameter because a step id alone does not identify a step: the model
 * declares the same ids in several stages, and an owner that resolved by id would report
 * — and gate on — whichever stage the scan reached first.
 * @param agent - the agent taking the step.
 * @param stageId - the stage that declares the step.
 * @param stepId - the step id within that stage.
 * @returns true when the stage and step resolved in the stage model.
 */
setActiveStep(agent: object, stageId: string, stepId: string): boolean

/**
 * Clear the step an agent is working on, so no step gate applies to its calls.
 * @param agent - the agent whose active step to clear.
 */
clearActiveStep(agent: object): void

/**
 * The whole declarative model plus the read track map, for a UI or a step driver that
 * wants one call.
 * @returns an immutable snapshot.
 */
async snapshot(): Promise<YxspecSnapshot>

/**
 * The input documents this project runs a process for.
 *
 * The file's declarations come first and a record of the same id replaces one: recording is
 * the later act, exactly as a recorded adoption outranks a declared one.
 * @returns the declared and recorded inputs, one entry per id.
 */
inputs(): readonly YxspecInput[]

/**
 * Record one input document an operator added through the host.
 *
 * What is stored is the statement, never the instance: the tree, its declaration, and its
 * products are the operator's files, and the host only remembers that this project runs an
 * input there. Recording an id the project's file also declares replaces that declaration for
 * every reader, which is how an operator retitles or relocates an input without editing a
 * hand-maintained file.
 * @param input - the input to record.
 * @returns the recorded input.
 * @throws Error when an entry is incomplete or the deployment mounts no domain storage.
 */
async recordInput(input: YxspecInput): Promise<YxspecInput>

/**
 * Drop one recorded input.
 *
 * Only what the host recorded is removed, and only the statement: the instance's tree and
 * every product in it are left exactly as they are, because an input that was run is evidence
 * and forgetting it here is not a reason to destroy it. A declaration in the project's own
 * file is not affected either — that statement belongs to the project.
 * @param id - the input's identity within this project.
 * @returns true when a record was there to remove.
 * @throws Error when the deployment mounts no domain storage.
 */
async forgetInput(id: string): Promise<boolean>

/**
 * The functional-domain → track map, read from the workspace's track-map file. Results are
 * cached for the process lifetime; the map is deployment configuration, not live state.
 * @returns the domain assignments; empty when the file is absent or malformed.
 */
async domains(): Promise<readonly YxspecDomainTarget[]>

/**
 * Assign a functional domain to its track.
 * @param domain - the domain key.
 * @returns the assigned track, defaulting to `both` when unmapped.
 */
async trackOf(domain: string): Promise<YxspecTrack>

/**
 * Progress of one stage, derived from the artifacts on disk rather than from any agent
 * self-report.
 *
 * A step is complete once the artifacts it produces have landed. A step producing none —
 * a review, a pure gate, an aggregation reported in the conversation — writes nothing
 * anyone can observe, so it is complete exactly when the step after it is; a terminal
 * such step is complete on arrival. That is what keeps a stage from reading complete
 * before its work is done: the reading comes from artifacts, not from a step merely
 * declaring no inputs.
 *
 * This is the seam `yxspec-step` and `yxspec-artifact` cooperate on; the domain service
 * exposes the hook so a UI can read the same answer without duplicating the rule.
 * @param stageId - the stage id.
 * @param landed - predicate answering whether a workspace-relative path has landed.
 * @returns the stage's status.
 */
async status(stageId: string, landed: (path: string) => Promise<boolean>): Promise<YxspecStageStatus>

/**
 * Whether one step is complete.
 *
 * A step that declares outputs is complete when they have all landed. A step that
 * declares none is complete when the step after it is, which is the only reading the
 * ledger can support for a step that writes nothing.
 * @param stage - the stage that declares the step.
 * @param at - the step's index within the stage.
 * @param landed - the path predicate.
 * @returns whether the step is complete.
 */
async stepComplete( stage: YxspecStage, at: number, landed: (path: string) => Promise<boolean>, ): Promise<boolean>

/**
 * Whether every artifact one step produces has landed.
 * @param step - the step whose products to test.
 * @param landed - the path predicate.
 * @returns true when all products are present (or the step declares none).
 */
async producedLanded(step: YxspecStep, landed: (path: string) => Promise<boolean>): Promise<boolean>

/**
 * Whether every artifact a step consumes has landed.
 * @param step - the step whose inputs to test.
 * @param landed - the path predicate.
 * @returns true when all inputs are present (or the step declares none).
 */
async inputsLanded(step: YxspecStep, landed: (path: string) => Promise<boolean>): Promise<boolean>
```

Source: [`packages/yxspec/yxspec/src/index.ts`](../../packages/yxspec/yxspec/src/index.ts)

<a id="ctxyxspecartifacts--yxspecartifactledger"></a>

### `ctx.yxspecArtifacts` — `YxspecArtifactLedger`

The artifact ledger. Answers existence queries against the workspace root the YXSpec service resolved, so every consumer shares one path base.

```ts cordis-catalog
/**
 * Whether a project-relative path has landed. Re-reads on every call; a path that
 * vanished since an earlier call reads as absent.
 *
 * A path with no `*` is one entry, and counts whether it is a file or a directory: a
 * cell that emits a tree declares the tree. A path containing `*` matches any entry the
 * pattern fits, which is how a step that writes one file per module declares its
 * product — see {@link PATTERN_ENTRY_BUDGET} for the bound on that search.
 *
 * The path is looked for under every tree the project may keep it in — see
 * {@link PROJECT_TREE_ROOTS} — because a stage declares its artifacts against the tree
 * the process works in, and a project that keeps that tree under `YX_Docs` writes the
 * same relative path the project root would otherwise hold. A session that produced an
 * artifact there and a card that still reports it missing is the failure this avoids.
 *
 * What counts as landed is {@link landedAt}'s question: a file that holds bytes, or a
 * tree that exists. A file written empty is reported as missing however recently it was
 * created, so no caller can satisfy the flow with a placeholder.
 * @param rel - the project-relative path (POSIX separators).
 * @returns true when the path counts as landed under one of the project's trees, or when some entry matches the pattern the same way.
 */
async landed(rel: string): Promise<boolean>

/**
 * Which of the given paths have landed, in one pass.
 * @param rels - workspace-relative paths.
 * @returns the subset that exists on disk, in input order.
 */
async landedOf(rels: readonly string[]): Promise<readonly string[]>

/**
 * Which of the given paths are still missing.
 * @param rels - workspace-relative paths.
 * @returns the subset absent from disk, in input order.
 */
async missingOf(rels: readonly string[]): Promise<readonly string[]>

/**
 * Record an observed write. Called by the plugin's own `fs` observation hook; public so a
 * deployment can feed the ledger from an out-of-band watcher.
 * @param rel - the workspace-relative path written.
 * @returns the recorded observation, or `undefined` when the path is outside the workspace.
 */
async observe(rel: string): Promise<ArtifactWrite | undefined>

/**
 * Whether any stage step declares this path as a required input.
 * @param rel - the workspace-relative path.
 * @returns true when some step gates on it.
 */
isDeclared(rel: string): boolean
```

Source: [`packages/yxspec/yxspec-artifact/src/index.ts`](../../packages/yxspec/yxspec-artifact/src/index.ts)

<a id="ctxyxspeccontroller--yxspeccontroller"></a>

### `ctx.yxspecController` — `YxspecController`

Host service backing the generated `ctx.remote.yxspec` namespace. The client renders process state; it does not advance it. Advancing a step is a tool call, which travels through the gate — the same path an agent takes. Recording an adoption is the one write here, and it is not a step: it says which document satisfies an item, and the gate then holds the flow to that document.

```ts cordis-catalog
/**
 * The declared identity, stage model, and dual-track map in one call, plus each named
 * stage's landing status.
 * @param workspaceId - the declared project to read; omitted reads the deployment's own root.
 * @param landedStages - stage ids to compute status for; omitted means every stage.
 * @returns the projected process state.
 * @throws RemoteError when the project is not declared or the services are not mounted.
 */
@Remote async status(workspaceId: string | undefined, landedStages?: string[]): Promise<YxspecStatusValue>

/**
 * The stage detail of one input's own tree.
 *
 * The list an operator picks from answers "which input, and how far along"; this answers the
 * second question in full, reading the input's tree through the same per-project seam the
 * roster uses rather than through a workspace registration, so an instance the operator has
 * just created reads correctly before anything else knows about it.
 * @param request - the project, the input's identity, and which stages to compute landing for.
 * @returns that input's process state, in the shape the page already renders.
 * @throws RemoteError when the project is unknown, the input is not declared, or its tree does not mount.
 */
@Remote async inputStatus(request: YxspecInputStatusRequest): Promise<YxspecStatusValue>

/**
 * Candidate specification documents for one project, for the onboarding wizard's first
 * step, together with the directories the host enumerated to find them. A bounded
 * enumeration of the project's declared input and design directories; an unknown project,
 * an absent directory, or an unmounted registry all yield an empty listing rather than an
 * error, because "this project has no inputs yet" is a state the wizard renders and not a
 * failure.
 *
 * The search report travels with the candidates rather than in a second call: a client that
 * asked twice could be answered by two different filesystem states, and the report is
 * exactly what makes the empty case legible.
 *
 * `extraDirectories` is how the operator widens the search beyond the project's own layout.
 * It is a parameter rather than host state, and this controller stays read-only: where the
 * operator looks is a property of one operator's search, not of the project, and storing it
 * here would make an unvalidated write path into durable state to answer a question the
 * caller already holds. The client persists its own additions per project and passes them
 * back on each call; the host validates and walks them exactly as it walks the project's own
 * directories.
 * @param workspaceId - the project whose candidate documents to list.
 * @param extraDirectories - absolute directories to search in addition to the project's own;
 *   omitted or empty means the project's layout decides the search.
 * @returns the candidates, the absolute directories searched, and whether the ceiling
 *   truncated the listing.
 */
@Remote async documents( workspaceId: string, extraDirectories?: string[], ): Promise<YxspecDocumentListing>

/**
 * The input documents one project runs its process for, each with the progress its own tree
 * has reached.
 *
 * A project performs its process against what it was given, and a delivery holds several of
 * those, so the list is the project's roster of running processes rather than one flow: every
 * entry reads its own tree through the same per-project seam the tool guards use, which is
 * what makes one input's products, frozen confirmations, and progress independent of another's.
 * An input whose tree carries no declaration yet is reported as not started instead of
 * failing the list.
 * @param workspaceId - the declared project to read; omitted reads the deployment's own root.
 * @returns one view per declared input, in declaration order.
 * @throws RemoteError when the project is not declared or its own services are not mounted.
 */
@Remote async inputs(workspaceId?: string): Promise<YxspecInputView[]>

/**
 * Add one input document to a project, creating the tree its process will run in.
 *
 * The instance is a tree, so creating one is creating files: the skeleton a process writes
 * into, a declaration seeded from the project's own (the same caliber, bindings, and
 * adoptions, and no inputs of its own), and the document copied in beside them, which is why
 * an instance is self-contained rather than pointing back at a file the operator may later
 * move. Nothing about the project's existing instance changes, so an input added later runs
 * the whole chain without touching what an earlier one landed.
 *
 * Making the tree a project of its own — the workspace registration a Session is opened in —
 * is the client's step, exactly as it is for the project the onboarding wizard creates.
 * @param request - the project, the input's identity, and the document it is read from.
 * @returns the project's inputs, including the new one, in the order `inputs` reports them.
 * @throws RemoteError when the project is unknown, the document is not there, or the id is unusable.
 */
@Remote async addInput(request: YxspecAddInputRequest): Promise<YxspecInputView[]>

/**
 * Name the project's own flow and the document it runs against.
 *
 * The project's own tree is its first input, and it is the one nobody declares: the process a
 * delivery arrives with. Its name is the operator's — a flow is recognised by what it is run
 * against, and deriving one from a file name is a guess the operator should not have to correct.
 * Recorded like any other input, with the project's own tree as its instance.
 * @param request - the project, the name the operator typed, and the document it runs against.
 * @returns the project's inputs, with the own entry among them.
 * @throws RemoteError when the project is unknown or its services are not mounted.
 */
@Remote async setOwnInput(request: YxspecSetOwnInputRequest): Promise<YxspecInputView[]>

/**
 * Drop one input from a project.
 *
 * Only the statement goes: the instance's tree, its declaration, and every product in it stay
 * where they are, because an input that was run is evidence and unlisting it is not a reason
 * to destroy it.
 * @param request - the project and the input's identity.
 * @returns the project's remaining inputs.
 * @throws RemoteError when the project is unknown.
 */
@Remote async removeInput(request: YxspecRemoveInputRequest): Promise<YxspecInputView[]>

/**
 * Every workspace-relative path the domain model declares, so a client can render the
 * artifact tree without hardcoding the layout.
 * @param workspaceId - the declared project to read; omitted reads the deployment's own root.
 * @returns the declared artifact paths, de-duplicated and sorted.
 * @throws RemoteError when the project is not declared or the domain service is not mounted.
 */
@Remote async declaredArtifacts(workspaceId?: string): Promise<string[]>

/**
 * The declared artifact paths belonging to one stage. A client rendering a stage detail
 * view calls this instead of filtering {@link declaredArtifacts}.
 * @param workspaceId - the declared project to read; omitted reads the deployment's own root.
 * @param stageId - the stage whose declared artifacts to return.
 * @returns the stage's declared artifact paths, de-duplicated and sorted; empty when the
 *   stage id is unknown.
 * @throws RemoteError when the project is not declared or the domain service is not mounted.
 */
@Remote async declaredArtifactsOf(workspaceId: string | undefined, stageId: string): Promise<string[]>

/**
 * Every information item this project's model covers, with the document behind it.
 *
 * This is what a client cannot derive for itself: the standard's rules live in the host,
 * and reading a document's sidecar is a filesystem walk the browser has no path to. The
 * report is the whole of what an operator needs to decide whether to bring a document to
 * standard, which is the answer the standard gives for one a project already held —
 * report and offer, rather than block.
 * @param workspaceId - the project to read; omitted reads the deployment's own root.
 * @returns one entry per item the model places, in stage order.
 * @throws RemoteError when the project is not declared, or the domain service or its ledger is not mounted.
 */
@Remote async informationItems(workspaceId?: string): Promise<YxspecItemView[]>

/**
 * Record an adoption: bind one information item to a document the project already holds,
 * so the gate and the step driver read the document the project keeps instead of the path
 * this flow would have generated.
 *
 * This is the namespace's one write, and it is not a step: adoption is what a project that
 * arrives holding its documents does instead of regenerating one it maintains, and the
 * operator — not the model — is who knows which document satisfies the item. The recording
 * itself belongs to the domain service, which validates the item and the document and holds
 * the record durably; this method is a front door onto that one operation, exactly as
 * `declareServer` is for a build-server declaration.
 * @param workspaceId - the project the adoption belongs to; omitted reads the deployment's own root.
 * @param item - the information item's name, as the standard gives it.
 * @param path - the document's workspace-relative path.
 * @returns the refreshed item report, so a client renders the new binding without a second
 *   round trip that could read a different filesystem state.
 * @throws RemoteError when the domain service is not mounted, or it refused the recording.
 */
@Remote async adopt(workspaceId: string | undefined, item: string, path: string): Promise<YxspecItemView[]>

/**
 * Collect an item's document from a URL and record the adoption.
 *
 * The retrieval happens on the host, not in the browser and not as a model tool call: the
 * operator names a URL, the host fetches it, and the document lands at the path this flow
 * declares for the item. Nothing is stored until a complete document is in place, so a URL
 * that answers with an error page, a truncated body, or nothing at all leaves the flow
 * exactly as it was.
 * @param workspaceId - the project the collection belongs to; omitted reads the deployment's own root.
 * @param item - the information item's name, as the standard gives it.
 * @param url - the URL to collect the document from.
 * @returns the refreshed item report.
 * @throws RemoteError when the domain service is not mounted, or it refused the collection.
 */
@Remote async collect(workspaceId: string | undefined, item: string, url: string): Promise<YxspecItemView[]>

/**
 * What bringing one adopted document's metadata to the standard needs.
 *
 * The standard's answer for an adopted document that departs from it is to report and offer,
 * and this is the offer's first half: the fields the information item determines, which the
 * host will write, and the fields only the project can state, which the form asks for.
 * @param workspaceId - the project the item belongs to; omitted reads the deployment's own root.
 * @param item - the information item whose document to bring to standard.
 * @returns the request the client renders as a form.
 * @throws RemoteError when the domain service is not mounted, or it refused the request.
 */
@Remote async metadataRequest(workspaceId: string | undefined, item: string): Promise<YxspecMetadataRequestView>

/**
 * Write the metadata an adopted document needs to meet the standard.
 *
 * A migration that would leave the document short of the standard is refused with the fields
 * still missing, so a half-conforming sidecar is never written; the refused answer carries the
 * domain service's own words for the form to show.
 * @param workspaceId - the project the document belongs to; omitted reads the deployment's own root.
 * @param item - the information item whose document to migrate.
 * @param values - what the operator stated for the fields the request named.
 * @returns the refreshed item report.
 * @throws RemoteError when the domain service is not mounted, or it refused the migration.
 */
@Remote async conformMetadata(workspaceId: string | undefined, item: string, values: Record<string, string>): Promise<YxspecItemView[]>

/**
 * Withdraw the adoption recorded for one item.
 *
 * Only what the host recorded is withdrawn. A declaration in the project's own file stays:
 * that statement belongs to the project, and the operator who wants it gone edits the file.
 * @param workspaceId - the project the withdrawal belongs to; omitted reads the deployment's own root.
 * @param item - the information item's name.
 * @returns the refreshed item report.
 * @throws RemoteError when the domain service is not mounted, or it refused the withdrawal.
 */
@Remote async unadopt(workspaceId: string | undefined, item: string): Promise<YxspecItemView[]>
```

Source: [`packages/yxspec/yxspec-api/src/index.ts`](../../packages/yxspec/yxspec-api/src/index.ts)

<a id="ctxyxspecdispatch--yxspecdispatcher"></a>

### `ctx.yxspecDispatch` — `YxspecDispatcher`

The blind dispatcher. Exposes rendering and spawning; deliberately exposes no way to read a rendered prompt back.

```ts cordis-catalog
/**
 * Render one worker role prompt from its template and land it under the spawn directory.
 *
 * Templates use `{{name}}` anchors; every anchor present in the template must have a value
 * in `parameters`, and every value must be used. A leftover anchor fails the render rather
 * than dispatching a prompt with an unresolved placeholder — the same all-or-nothing rule
 * the original renderer enforced.
 *
 * @param workingDirectory - the directory the caller works in, which decides the project
 *   whose tree the prompt lands in; omitted reads the deployment's own root.
 * @param role - the worker role (kebab-case), naming the `prompts/<role>.md` template.
 * @param workerId - per-worker unique id; two concurrent same-role dispatches must differ.
 * @param parameters - the authoritative run parameters filling the anchors.
 * @returns a handle carrying the file path and hash, never the body.
 */
async render( workingDirectory: string | undefined, role: string, workerId: string, parameters: Readonly<Record<string, string>>, ): Promise<DispatchHandle>

/**
 * The diagnostic a controller receives instead of a prompt body: counts, never content.
 * @param handle - the handle to describe.
 * @returns a one-line diagnostic.
 */
describe(handle: DispatchHandle): string

/**
 * Build the spawn prompt for a worker. The prompt carries the file path and hash and
 * instructs the worker to verify the hash before acting; it never embeds the body.
 * @param request - the dispatch request.
 * @returns the spawn prompt string.
 */
buildSpawnPrompt(request: DispatchRequest): string
```

Source: [`packages/yxspec/yxspec-dispatch/src/index.ts`](../../packages/yxspec/yxspec-dispatch/src/index.ts)

<a id="ctxyxspecprojects--yxspecprojects"></a>

### `ctx.yxspecProjects` — `YxspecProjects`

Which project a Session works in, and the services that read it.

A deployment mounts one domain service and one ledger, at the root its own configuration names — but a deployment serves many projects, and every plugin that reads the process has an agent in hand (a tool call, a gate, a step). So the resolution the wizard, the tool guards, and the Remote owner already share is here as a service: from the Session's working directory to the project that declares it, to the tree that project keeps its process in (§PROJECT_TREE_ROOTS), to a pair of services mounted on that tree.

The pair is built on first use and kept for the life of this service, so two calls about one project share one ledger rather than re-reading the model each time. A Session whose project declares no process resolves to nothing, and a caller with no session at all — a deployment-wide read — gets the deployment's own pair, which is what a single-project deployment has always used.

```ts cordis-catalog
/**
 * The services reading one declared project.
 * @param workspaceId - the declared project's id.
 * @returns its process services.
 * @throws when no declared project carries that id.
 */
async forWorkspace(workspaceId: string): Promise<YxspecProjectServices>

/**
 * The services of one project tree, by the tree's own path.
 *
 * A caller that already holds a tree — an input document's instance, declared beside the
 * project it belongs to — reads it directly rather than being resolved through a registered
 * root first: the tree is the fact, and a registration is a convenience for finding it.
 * @param tree - absolute path of the tree carrying the project's declaration.
 * @returns that tree's process services.
 */
async forTree(tree: string): Promise<YxspecProjectServices>

/**
 * The services reading the project one working directory belongs to.
 * @param workingDirectory - the directory the caller is working in.
 * @returns its process services, or `undefined` when its project declares none.
 */
async forDirectory(workingDirectory: string): Promise<YxspecProjectServices | undefined>

/**
 * The services the deployment itself mounted, at the root its configuration named.
 * @returns the deployment's process services.
 */
deployment(): YxspecProjectServices
```

Source: [`packages/yxspec/yxspec-artifact/src/index.ts`](../../packages/yxspec/yxspec-artifact/src/index.ts)

<a id="ctxyxspecremote--yxspecremoteservice"></a>

### `ctx.yxspecRemote` — `YxspecRemoteService`

The remote build service. Owns declarations, executes recipes, and records every run.

```ts cordis-catalog
/**
 * Declare (or replace) a build server for one project.
 * @param workspaceId - the owning project.
 * @param server - the declaration; its `id` is the key within the project.
 * @param now - ISO-8601 stamp; defaults to the current instant.
 * @returns the stored record.
 */
async declare( workspaceId: string, server: YxspecRemoteServer, now: string = new Date().toISOString(), ): Promise<RemoteServerRecord>

/**
 * Remove a declaration. Recorded runs stay: they are evidence of work that
 * happened, and deleting the server does not un-happen the build.
 * @param workspaceId - the owning project.
 * @param serverId - the declaration to remove.
 * @returns true when a declaration existed.
 */
async forget(workspaceId: string, serverId: string): Promise<boolean>

/**
 * The servers one project declared, in declaration order.
 * @param workspaceId - the project to list.
 * @returns the stored declarations.
 */
async list(workspaceId: string): Promise<readonly RemoteServerRecord[]>

/**
 * Resolve one declaration.
 * @param workspaceId - the owning project.
 * @param serverId - the server id within that project.
 * @returns the record, or `undefined` when the project declares no such server.
 */
async server(workspaceId: string, serverId: string): Promise<RemoteServerRecord | undefined>

/**
 * Probe a declared server: SSH handshake, platform, and whether the declared
 * directories are there.
 *
 * A probe never throws for an unreachable server — reachability is the value
 * being reported, and a caller rendering a picker needs the negative answer as
 * much as the positive one. It throws only when the project declares no such
 * server, which is a caller mistake rather than a connectivity fact.
 *
 * The project directory is read, never created: a declaration naming a tree
 * that is not there is a misconfiguration to report, and a probe that made an
 * empty directory would turn it into a run that compiles nothing. The output
 * directory is only reported — a build creates it — so its absence is a fact
 * about the machine, not a failure of the probe.
 * @param workspaceId - the owning project.
 * @param serverId - the server to probe.
 * @param signal - cancellation.
 * @returns the probe outcome.
 * @throws when the project declares no such server.
 */
async probe( workspaceId: string, serverId: string, signal?: AbortSignal, ): Promise<YxspecRemoteProbe>

/**
 * List the directories under one path on a server, for the wizard's directory picker.
 *
 * One round trip: `cd` into the requested directory (or the login directory when none was named),
 * print where that landed, and list the directories under it. The shell's own answer is the truth
 * here — home is whatever the login shell says it is, and a path that only resolves inside a
 * profile is still the one the operator means.
 *
 * An empty listing is an answer, not an exception: a directory with no children, a path that is
 * not there, and a client that refused to start are three states a picker renders differently, so
 * each comes back as `error` beside whatever the listing did produce. Nothing is stored and
 * nothing outside the named directory is read.
 * @param request - the destination, the directory to list, and optional client and budget.
 * @param signal - cancellation.
 * @returns the listing, with `error` set when it could not be produced.
 * @throws when the request names a directory that is not absolute, which is a caller mistake.
 */
async browse(request: YxspecRemoteBrowseRequest, signal?: AbortSignal): Promise<YxspecRemoteBrowse>

/**
 * Run one declared recipe in the declared project directory.
 *
 * A failed build is returned, not thrown: a compile error is the answer the
 * caller asked for, and what a failure *means* belongs to the flow's gate, not
 * to the transport. Only a transport-level impossibility (undeclared server or
 * recipe, no SSH client, a product path that could leave the output directory)
 * throws.
 * @param workspaceId - the owning project.
 * @param request - the server, recipe, and optional products to fetch back.
 * @param signal - cancellation.
 * @returns the run outcome, also recorded in the ledger.
 * @throws when the declaration is missing, the recipe is undeclared, or a fetch path is refused.
 */
async run( workspaceId: string, request: YxspecRemoteRunRequest, signal?: AbortSignal, ): Promise<YxspecRemoteRunResult>

/**
 * The recorded runs for one project, newest first.
 * @param workspaceId - the project to read.
 * @param limit - maximum entries to return.
 * @returns the stored run records.
 */
async runsFor(workspaceId: string, limit: number = 20): Promise<readonly RemoteRunRecord[]>

/**
 * The most recent run of one recipe that exited zero. The question a gate asks
 * before letting a later stage start.
 * @param workspaceId - the project to read.
 * @param serverId - the server the run targeted.
 * @param recipe - the recipe id.
 * @returns that run, or `undefined` when the recipe has never passed.
 */
async lastSuccess( workspaceId: string, serverId: string, recipe: string, ): Promise<RemoteRunRecord | undefined>
```

Source: [`packages/yxspec/yxspec-remote/src/index.ts`](../../packages/yxspec/yxspec-remote/src/index.ts)

<a id="ctxyxspecremotecontroller--yxspecremotecontroller"></a>

### `ctx.yxspecRemoteController` — `YxspecRemoteController`

Host service backing the generated `ctx.remote.yxspecRemote` namespace.

Mounted unconditionally by this package, but its data source is not: when `ctx.yxspecRemote` is absent the list is empty rather than an error. A wizard step asking "which build server?" shows its empty state, which is the truth on a deployment that mounts no remote plugin.

```ts cordis-catalog
/**
 * The build servers one project declared, as the client renders them.
 * @param workspaceId - the project whose declarations to list.
 * @returns the declared servers in declaration order; empty when the remote plugin is
 *   not mounted or the project declared none.
 */
@Remote async servers(workspaceId: string): Promise<YxspecRemoteServerView[]>

/**
 * List the directories under one path on a server, so the wizard can offer them.
 *
 * This is the one call on this surface that names a destination instead of a declaration, and it
 * has to be: the operator picks the directory *before* the declaration that would name it exists,
 * which is what turns "type the path from memory" into "connect and choose". Nothing is stored —
 * the answer is a listing, and the declaration written afterwards is where a choice becomes state.
 *
 * A host that cannot answer is an answer: an unreachable machine, a path that is not there, and a
 * directory with no children all come back as a listing whose `error` or emptiness says which.
 * Only a missing build-server service, or a path the service refuses, raises.
 * @param request - the destination to reach and the directory to list.
 * @returns the listing, with `error` set when it could not be produced.
 * @throws RemoteError when no build-server service is mounted, or the service refused the request.
 */
@Remote async browseServer(request: YxspecRemoteBrowseRequest): Promise<YxspecRemoteBrowse>

/**
 * Test one declared server and report what the build host answered.
 *
 * The wizard asks this when the operator wants to know whether the declaration they just wrote
 * reaches anything. The outcome is stored on the declaration by the service, so the row a list
 * renders afterwards describes this attempt without asking again — which is why the answer is
 * returned *and* persisted rather than only returned.
 *
 * An unreachable host is an answer, not a failure: it comes back as `reachable: false` with the
 * client's own words. Only a missing project id, a deployment that mounts no build-server
 * service, or a server this project never declared raises.
 * @param workspaceId - the project that declared the server.
 * @param serverId - the declaration to test.
 * @returns what the probe concluded.
 * @throws RemoteError when no project was named, no build-server service is mounted, or the
 *   project declares no such server.
 */
@Remote async probeServer(workspaceId: string, serverId: string): Promise<YxspecRemoteProbe>

/**
 * Declare or replace one build server from the onboarding wizard.
 *
 * Unlike {@link servers}, an absent seam is a failure rather than an empty answer: listing
 * nothing and declaring nothing look the same to a caller that swallows the difference, and
 * an operator who filled in a form and saw the row simply not appear would have no way to
 * tell a deployment that cannot store declarations from one that refused this one.
 *
 * The refusal path carries the service's own message. Validation belongs to the operation
 * that writes the record — `declare` runs it for this call exactly as it does for the tool —
 * so re-raising its reason as a typed fault is what keeps the wizard's report actionable
 * instead of a generic failure.
 * @param workspaceId - the project the declaration belongs to.
 * @param draft - the declaration the operator submitted.
 * @returns the stored declaration, projected as the list renders it.
 * @throws RemoteError when no project was named, no build-server service is mounted, or the
 *   service refused the declaration.
 */
@Remote async declareServer( workspaceId: string, draft: YxspecRemoteServerDraft, ): Promise<YxspecRemoteServerView>
```

Source: [`packages/yxspec/yxspec-api/src/remote.ts`](../../packages/yxspec/yxspec-api/src/remote.ts)

<a id="yxspec-events"></a>

### `yxspec/*` events

<a id="yxspecartifact-write--emit"></a>

#### `yxspec/artifact-write` — emit

An artifact write was observed in the workspace. Emitted only when `emitIntervalMs` is positive; the ledger answers queries regardless.

```ts cordis-catalog
/**
 * An artifact write was observed in the workspace. Emitted only when
 * `emitIntervalMs` is positive; the ledger answers queries regardless.
 * @param write - the observed write.
 * @mode emit
 */
'yxspec/artifact-write'(write: ArtifactWrite): void
```

Source: [`packages/yxspec/yxspec-artifact/src/index.ts`](../../packages/yxspec/yxspec-artifact/src/index.ts)

<a id="yxspecremote-run--emit"></a>

#### `yxspec/remote-run` — emit

A remote build run settled. Emitted after the ledger write, so a listener reading `runsFor` sees the run it was told about.

```ts cordis-catalog
/**
 * A remote build run settled. Emitted after the ledger write, so a listener
 * reading `runsFor` sees the run it was told about.
 * @param result - the settled run.
 * @param workspaceId - the project the run belongs to.
 * @mode emit
 */
'yxspec/remote-run'(result: YxspecRemoteRunResult, workspaceId: string): void
```

Source: [`packages/yxspec/yxspec-remote/src/index.ts`](../../packages/yxspec/yxspec-remote/src/index.ts)
<!-- END GENERATED cordis-surface -->
