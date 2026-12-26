/**
 * Wire types for the `yxspec` and `yxspecRemote` Remote namespaces.
 *
 * These mirror the domain types but are plain JSON: a Remote boundary crosses into the
 * browser, so nothing here is a class, a readonly brand, or a path object.
 * @module @deepseek-ai/dsh-yxspec-api/types
 */

/**
 * The probe outcome, re-exported rather than re-declared.
 *
 * It already is plain JSON, and the browser reads it — so the choice is between one shape and two
 * that must be kept in step. Re-exporting also keeps a client from depending on the seam package
 * itself just to name what a probe returned.
 */
export type {
  YxspecRemoteBrowse,
  YxspecRemoteBrowseRequest,
  YxspecRemoteProbe,
} from '@deepseek-ai/dsh-yxspec-remote'

/**
 * How an adopted item's document got there, as a client reads it.
 *
 * A declaration lives in the project's own file and is the operator's to edit there; a
 * recorded adoption is withdrawn from the surface that made it.
 */
export type YxspecAdoptionSource = 'declared' | 'local' | 'url'

/** One step, as the client renders it. */
export interface YxspecStepView {
  /** Step id, unique across the model by convention. */
  id: string
  /** The step cell filename inside the owning skill. */
  cell: string
  /** Human-readable step title. */
  title: string
  /** Whether the step is a ❄ point requiring human sign-off. */
  frozen: boolean
  /** Workspace-relative paths the step requires before it may run. */
  consumes: string[]
  /** Workspace-relative paths the step produces; what its completion is read from. */
  produces: string[]
  /** Whether the deployment declared a deterministic gate script for this step. */
  hasGateScript: boolean
}

/** One way a document departs from the standard, as a client shows it. */
export interface YxspecFindingView {
  /** The field or rule that failed. */
  rule: string
  /** What the document holds and what the standard requires instead. */
  detail: string
}

/**
 * One information item a project's model covers, and the document behind it.
 *
 * An item the model never places is absent rather than reported as unbound: the model says
 * which of the standard's work products this flow touches, and a client can only act on
 * the ones it does.
 */
export interface YxspecItemView {
  /** The item's name, as the standard gives it. */
  item: string
  /** The ASPICE process that owns the item. */
  process: string
  /** The workspace-relative path the item is bound to. */
  path: string
  /** How the binding came to exist; absent when this flow generates the document. */
  adoption?: YxspecAdoptionSource
  /** Whether the document is on disk now. */
  landed: boolean
  /**
   * What the document's metadata departs from the standard on.
   *
   * Empty both for a conforming document and for one the flow has written no sidecar for,
   * because the two are the same thing to a caller: nothing to report. Read
   * {@link YxspecItemView.landed} to tell "conforms" from "not checked".
   */
  findings: YxspecFindingView[]
}

/**
 * One field an adopted document's metadata has to state and does not, as the form asks for it.
 *
 * The name is the standard's own field name and the detail is the finding that named it, so the
 * operator reads what the document holds against what the standard requires and answers in one
 * place.
 */
export interface YxspecMetadataFieldView {
  /** The standard's field name. */
  name: string
  /** What the document holds and what the standard requires instead. */
  detail: string
  /** What the document states now, when it states anything. */
  value?: string
  /** The closed set the standard allows, for a field that has one. */
  choices?: readonly string[]
}

/**
 * What bringing one adopted document's metadata to standard needs.
 *
 * Both halves travel together because the operator answers one form: the fields the information
 * item itself determines, which the host writes, and the fields only the project can state, which
 * are what the form asks for.
 */
export interface YxspecMetadataRequestView {
  /** The information item whose document is being brought to standard. */
  item: string
  /** Workspace-relative path of the adopted document. */
  path: string
  /** Workspace-relative path of the sidecar the migration writes. */
  sidecar: string
  /** Fields the item determines; the host writes these whatever the operator answers. */
  derived: readonly { readonly name: string; readonly value: string }[]
  /** Fields the document does not satisfy and the operator has to state. */
  fields: readonly YxspecMetadataFieldView[]
}

/**
 * One input document a project runs its process for, with the progress its own tree reached.
 *
 * The list the operator reads: which documents this project performs its process against,
 * where each one's flow stands, and what it still owes. A tree that is not there yet — an
 * input declared but never created — reports zero stages rather than failing the whole list,
 * because "not started" is a state the list renders.
 */
export interface YxspecInputView {
  /** Stable identity of the input within the project. */
  readonly id: string
  /** Display name the operator reads. */
  readonly title: string
  /** Workspace-relative path of the document this input was read from. */
  readonly document: string
  /** Absolute path of the tree this input's process runs in. */
  readonly tree: string
  /**
   * Whether this is the project's own flow — the input a delivery arrives with, which no
   * operator declares and none drops.
   */
  readonly own?: boolean
  /** Whether that tree carries a declaration the host could mount. */
  readonly treeReady: boolean
  /** Declared stages, and how many of them are complete in this tree. */
  readonly stages: number
  readonly completedStages: number
  /** Whether every declared stage is complete. */
  readonly complete: boolean
  /** The first stage this tree has not finished, and the last step it finished there. */
  readonly currentStage?: string
  readonly currentStep?: string
  /** Every declared product this tree still owes, de-duplicated. */
  readonly missing: readonly string[]
}

/** What an operator names when adding one input document to a project. */
export interface YxspecAddInputRequest {
  /** The declared project the input is added to; omitted is the deployment's own root. */
  readonly workspaceId?: string
  /** Stable identity the input will carry; a repeated id replaces that input's record. */
  readonly id: string
  /** Display name the operator reads. */
  readonly title: string
  /** Project-relative path of the document the input is read from. */
  readonly document: string
  /** Where the input's own tree goes, relative to the project's tree; omitted means `specs/<id>`. */
  readonly tree?: string
}

/** What an operator names when naming the project's own flow. */
export interface YxspecSetOwnInputRequest {
  /** The declared project whose own flow is being named; omitted is the deployment's own root. */
  readonly workspaceId?: string
  /** The name the operator typed. */
  readonly title: string
  /** The document that flow runs against, when the operator names one. */
  readonly document?: string
}

/** What an operator names when dropping one input from a project. */
export interface YxspecRemoveInputRequest {
  /** The declared project the input belongs to. */
  readonly workspaceId?: string
  /** The input's identity within that project. */
  readonly id: string
}

/** What a client asks for when it opens one input's process detail. */
export interface YxspecInputStatusRequest {
  /** The declared project the input belongs to; omitted is the deployment's own root. */
  readonly workspaceId?: string
  /** The input's identity within that project. */
  readonly id: string
  /** Stage ids to compute landing for; omitted means every stage. */
  readonly landedStages?: string[]
}

/** One stage, as the client renders it. */
export interface YxspecStageView {
  /** Stage id. */
  id: string
  /** Human-readable stage title. */
  title: string
  /** The ASPICE process this stage realizes. */
  aspice: string
  /** The stage group used for layout. */
  group: string
  /** The stage's steps, in business order. */
  steps: YxspecStepView[]
  /**
   * Whether every declared input across the stage's steps exists on disk. Absent when the
   * caller did not ask for this stage's status.
   */
  landed?: boolean
  /** The declared inputs that are still missing. Present only alongside `landed: false`. */
  missing?: readonly string[]
  /**
   * How many of the stage's steps are complete, counted from its first step. Absent when the
   * caller did not ask for this stage's status.
   *
   * A step is complete when the documents it produces have landed, which is the same reading the
   * step driver refuses to move past; a step that produces nothing is complete when the step after
   * it is. The count stops at the first incomplete step, so it reads as the stage's position rather
   * than as a tally of everything that happens to be on disk.
   */
  completedSteps?: number
}

/** One functional domain and its track assignment. */
export interface YxspecDomainView {
  /** The domain key. */
  domain: string
  /** The assigned track. */
  track: string
  /** Whether the track map carries evidence for this assignment. */
  hasEvidence: boolean
}

/** The declared spec identity, as the client renders it. */
export interface YxspecIdentityView {
  /** The spec id. */
  specId: string
  /** The project name. */
  projectName: string
  /** The customer name. */
  customer: string
  /** The product type. */
  productType: string
}

/** The complete process state the client renders. */
export interface YxspecStatusValue {
  /** The declared spec identity. */
  identity: YxspecIdentityView
  /** Absolute workspace root every path above is relative to. */
  root: string
  /** The stage model, in business order. */
  stages: YxspecStageView[]
  /** The dual-track functional-domain map. */
  domains: YxspecDomainView[]
  /** The declared track names, in declaration order. */
  tracks: string[]
}

/**
 * One declared build server, as the client renders it.
 *
 * The declaration as its surfaces read it, which is also what a re-declaration has to carry
 * back: the wizard writes one from a form, and the project configuration dialog's card edits the declaration a
 * project already holds, so the recipe command templates travel here for the same reason the
 * form's own fields do — they are what the operator is editing.
 */
export interface YxspecRemoteServerView {
  /** Short id, unique within the project. */
  serverId: string
  /** Human-readable label. */
  title: string
  /** OpenSSH destination resolved against the host's own `~/.ssh/config`. */
  destination: string
  /** Server-side directory holding the checkout a run builds in. */
  projectDirectory: string
  /** The transport the declaration carries. */
  transport: string
  /** The recipes the server may run, in declaration order. */
  recipes: YxspecRemoteRecipeDraft[]
  /** Whether each run records the server-side source revision. */
  captureRevision?: boolean
  /** Per-run wall clock budget in milliseconds, as declared. */
  timeoutMs: number
  /** Absolute local `ssh` client; absent means the platform default. */
  sshExecutable?: string
  /** ISO-8601 instant the declaration was written. */
  declaredAt: string
  /** ISO-8601 instant of the last probe, successful or not; absent until one runs. */
  lastProbeAt?: string
  /** Why the last probe failed; absent once a probe succeeds. */
  lastProbeError?: string
  /** Remote platform string observed by the last successful probe. */
  lastPlatform?: string
}

/**
 * One recipe as the client submits it.
 *
 * An ordered list on the wire rather than the id-keyed map the record stores, because the form
 * that fills it is a list of rows: an operator adding a second recipe would otherwise have to
 * name a key the map has no place for, and a repeated id would silently overwrite a row still
 * on screen.
 */
export interface YxspecRemoteRecipeDraft {
  /** Recipe id, unique within the declaration. */
  id: string
  /** Server command template; `{cwd}` is the project directory and `{out}` this recipe's output directory. */
  command: string
  /**
   * Absolute server directory this recipe's products land in.
   *
   * Per recipe rather than per server because a whole build and a module build of one tree write
   * to different places; omitted means `<projectDirectory>/out`.
   */
  outputDirectory?: string
}

/**
 * A build-server declaration as the client submits it.
 *
 * Every field the record needs, with the optional ones defaulted by the host rather than by the
 * form: a deployment that changes the default timeout then changes it for the tool path and the
 * wizard at once, instead of for whichever of the two the operator happened to use. No
 * credential field exists here or in the record — the destination is an OpenSSH destination the
 * host's own `~/.ssh/config` resolves.
 */
export interface YxspecRemoteServerDraft {
  /** Short id, unique within the project; a re-declaration under one id replaces it. */
  serverId: string
  /** Human-readable label; defaults to the id. */
  title?: string
  /** OpenSSH destination: a `~/.ssh/config` Host alias or `user@host`. */
  destination: string
  /** Absolute server directory holding the checkout to build; it must already exist. */
  projectDirectory: string
  /** Whether each run records the server-side source revision; omitted means it does not. */
  captureRevision?: boolean
  /** The recipes the server may run; at least one is required. */
  recipes: YxspecRemoteRecipeDraft[]
  /** Per-run wall clock budget in milliseconds; omitted means the host's default. */
  timeoutMs?: number
  /** Absolute local `ssh` client; omitted means the platform default. */
  sshExecutable?: string
}

/** One candidate specification document a deployment may adopt. */
export interface YxspecDocumentView {
  /** Project-relative path, POSIX-separated. */
  path: string
  /** Basename without the extension, as the wizard lists it. */
  title: string
  /** The declared partition the document lives under, when it has one. */
  partition?: string
  /** File size in bytes. */
  size: number
  /**
   * Index of the declared root this document was found under; `0` is the primary root.
   *
   * A project spans several repositories and a relative path alone does not identify a
   * document — the same `specs/spec.md` can exist in two of them. Carrying the index lets the
   * wizard both disambiguate two rows and hand back which root the operator chose.
   */
  rootIndex: number
}

/**
 * A candidate listing together with where the host looked for it.
 *
 * The candidates alone cannot answer the question an empty list provokes. "No specification
 * document found" is the same sentence whether the project genuinely has no inputs yet or the
 * operator pointed the wizard at the wrong directory, and a wizard that shows only the
 * sentence leaves the operator to guess which. Reporting the directories the host actually
 * enumerated turns that guess into a legible answer.
 *
 * `searched` is what was *walked*, not what was declared: a declared location that does not
 * exist is still reported, because "I looked here and it is not there" is exactly the fact
 * that explains an empty list. Paths are absolute so the operator can compare them against a
 * file manager without knowing how the host resolves a project root.
 */
export interface YxspecDocumentListing {
  /** The candidates, the project's declared ones first and each group path-sorted. */
  documents: YxspecDocumentView[]
  /**
   * Absolute directories the host enumerated, de-duplicated, in walk order.
   *
   * Declared locations come first, then the deployment's own convention directories. Not
   * truncated by the candidate ceiling, so the report stays complete exactly when the listing
   * does not.
   */
  searched: string[]
  /**
   * Whether the candidate ceiling cut the listing short.
   *
   * A project whose specification tree holds more documents than the wizard will list still
   * holds them — the operator has to know the list they see is bounded, and that the document
   * they want may be below the fold rather than absent.
   */
  truncated: boolean
}
