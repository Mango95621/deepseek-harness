# Agent Note: Artifact source, adoption, and the ASPICE 4.0 gate

Status: proposed

English | [中文](2026-11-30-aspice-artifact-source-and-adoption.zh.md)

## Problem

YXSpec's gate derives progress from the artifact paths a step declares in `requiredInputs`, and a step declaring none counts as satisfied. Two consequences were measured against the shipped stage model.

First, the driver hands out a step the gate then refuses: on a workspace holding only `project/inputs/raw`, `yxspec_next` for `init` reports `currentStep=scan-manifest` and hands out `bucket-plan`, whose declared input `project/inputs/manifest.json` only `scan-manifest` produces. Because `yxspec-gate` denies *every* tool call while the active step's inputs are missing, that agent can neither run the step nor write the artifact that would unblock it. The stage deadlocks at its first step.

Second, a stage whose terminal step declares no inputs reads complete before any work happens. `swe-coding-plan` declares `[]` for both its first and last step, so no artifact can ever make it incomplete.

Underneath both is a missing distinction. Nothing makes a step's *outputs* observable, so completion can only be inferred from the next step's inputs — and a terminal step has none. Nothing separates an artifact this system produced from one a pre-existing project already carried, so the only enforcement available is "the file exists", which is simultaneously too weak for a greenfield project (a hand-made file passes) and too blunt for a brownfield one (a maintained document is either accepted unexamined or forced to be regenerated).

## Proposal

### The project declares its mode

`yxspec.json` carries `mode`, either `greenfield` or `brownfield`, defaulting to `greenfield`. A greenfield project's artifacts are this system's output. A brownfield project arrives with documents that may already satisfy the standard, may be missing entirely, and may not conform.

### The standard's information items become the unit of contract

A catalog of ASPICE 4.0 information items — code, owning process, document class, title — carrying the standard's own classification (`17-00` requirements, `04-06` design, `08-50` verification specification, `13-50` verification results, `15-51` analysis, `13-52` evidence). A step declares which items it **produces** and which it **consumes**, in place of today's bare path list. `produces` is what makes completion observable, including at a terminal step.

### A binding carries source

An information item is bound to a workspace path, and the binding records how it got there:

| Source | Meaning |
|---|---|
| `generated` | This system wrote the artifact |
| `adopted` | An operator supplied it — chosen from local disk, or fetched from a URL the system collects |
| unbound | Nothing satisfies the item |

### The gate enforces bindings

An in-scope required item that is unbound blocks, as does a `generated` item that has not landed. Enforcement therefore no longer depends on a step declaring a path, which is what closes the premature-completion hole: `swe-coding-plan` is complete only when the items its terminal step produces are bound.

### Adoption is the brownfield path

Where an item is unbound, the operator points the flow at a local document, or gives a URL the system fetches and collects at the item's path. Adoption satisfies the gate without generating anything, because an existing project has the document and must not have it rewritten.

### Conformance is checked, and blocks only what the system produced

Each information item carries a deterministic conformance check, following the standard's own self-check-script convention. A `generated` item that fails conformance blocks the advance: the artifact is this system's output, so bringing it to standard is work the flow owes. An `adopted` item that fails conformance reports the findings and offers to update the document to a conforming artifact; declining is allowed and the flow continues, because a maintained document that predates the standard is a migration, not a defect.

### What each package owns

| Package | Change |
|---|---|
| `yxspec` | The information-item catalog, the mode, bindings, and the per-item conformance check |
| `yxspec-artifact` | Landing answers with source, not only existence |
| `yxspec-gate` | Blocks on unbound required items and non-conforming generated items; reports non-conforming adopted items |
| `yxspec-step` | Renders each step's produced and consumed items |
| `client/ui-yxspec` | The adoption surface (local pick, URL) and the non-blocking update prompt |

## What has landed, and what has not

Landed, in this repository: the information-item catalog; `consumes`/`produces` on every step with completion read from `produces`; the ledger counting a directory and matching `*`; a project's `mode` and `adopted` bindings, applied by rebinding an adopted item's artifact to the document the project holds; the standard's document rules as checks in `@deepseek-ai/dsh-yxspec/conformance`; and the gate holding a generated document to them while passing over an adopted one and one with no sidecar.

The report an operator reads has landed too: `ctx.remote.yxspec.informationItems()` answers with one entry per item the model places — its name, process, bound path, where the adoption came from when there is one, whether the document is on disk, and what its metadata departs from the standard on. That is the half of the rule the gate cannot carry, because a gate denies or lets through and the standard's answer for an adopted document is to report and offer.

Recording a local adoption has landed too: `ctx.yxspec.recordAdoption(item, path)` validates the item against the catalog and the document against the workspace, writes the record durably, and only then rebinds the model — and `forgetAdoption(item)` withdraws it. So has the URL collection: `collectAdoption(item, url)` retrieves the document through `ctx.web` and lands it at the path the flow declares for the item, refusing a non-2xx response, a truncated body, an empty one, and a path that already holds a document. The `yxspec` Remote namespace carries all three as `adopt`/`collect`/`unadopt` and reports each item's adoption source.

The client surface has landed as the panel's items block: one row per placed item, the document behind it, both entry paths, a withdrawal for a recorded adoption, and the conformance report an adopted document carries.

The offer that report ends in has landed with it: `metadataRequestOf(item)` answers with the fields the information item determines and the fields only the project can state, `migrateMetadata(item, values)` writes them beside the document as its sidecar and refuses a result that would still depart from the standard, and the panel's row opens that form. What migrates is the metadata; the document's own bytes are the project's. Nothing is outstanding from this proposal.

**An adoption recorded through the host is held in host storage, not written back to `yxspec.json`.** The project file is hand-maintained — nineteen top-level keys carrying decision records — so a read-modify-write would reorder its keys and reformat it, and a failed write would leave it half-written. The file's own `adopted` key stays as the declaration an operator writes by hand, and the service merges that with what the host recorded; the format it is written in is the storage domain's, following the build-server declarations in `yxspec-remote`. A record outranks a declaration of the same item because recording is the later act, and the row is keyed by workspace root as well as item, so one host's records are not another workspace's.

The gate's treatment of a document with no sidecar is a decision this work made rather than one the standard states: denying for a sidecar a flow never declared would refuse every step of a project that has not taken up the metadata convention, so the check is opt-in per document.

## Alternatives considered

**Give steps an explicit `produces` list and stop there.** This closes the deadlock and the premature-completion hole, but leaves the brownfield case with no answer but "regenerate", which is the outcome that makes a gated flow unusable on a project already in maintenance.

**Make `yxspec_next` refuse a step whose inputs are missing, and report them.** This converts the deadlock into a readable refusal at the cost of leaving the terminal-step weakness in place, because refusal is still computed from consumed paths.

**Accept any pre-existing file as satisfying the contract.** Cheapest for brownfield projects and abandons enforcement exactly where the standard matters most: an assessed project's documents are what the assessment reads.

**Require every artifact to be regenerated.** Removes the source question by fiat, and destroys maintained documents. It is also unrecoverable — the flow has no way to tell a rewritten document from an original.

## Acceptance criteria

1. On a greenfield project, `yxspec_next` never hands out a step whose consumed items are unbound, and no stage reads complete while an item it produces is unbound.
2. On a brownfield project, binding an existing document — locally or by URL — opens the gate with nothing generated.
3. A non-conforming adopted document reports its findings and offers an update; declining leaves the flow running.
4. A non-conforming generated document blocks until it conforms.
5. `swe-coding-plan` no longer reads complete before its work is done.

## Risks

- **Conformance checks are authored per information item and will land incrementally.** Until an item has a check, its conformance is unenforced; the catalog must say which items are covered rather than implying full coverage.
- **URL collection brings network content into a local flow.** A fetched document is untrusted input: it is collected and analyzed, never executed, and the fetch belongs to the host rather than to a model-driven tool call.
- **Adoption can satisfy the gate with a document that merely exists**, when the operator declines a conformance update. That is the trade the brownfield case requires; forcing conformance there is the alternative already rejected.
- **The mode is a project-level declaration that changes enforcement strength.** A greenfield project mislabeled brownfield gets the weaker path, so the mode must be as visible as the identity it sits beside.
