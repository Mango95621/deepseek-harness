---
description: "The YXSpec artifact ledger: the on-disk completion criterion that decides whether a flow step finished, replacing the agent's self-report."
kind: "package-reference"
---

# @deepseek-ai/dsh-yxspec-artifact

English | [中文](README.zh.md)

## Summary

Use `dsh-yxspec-artifact` as the one place the flow asks whether a step's work actually happened: it answers existence queries for the workspace-relative paths a stage model declares, counting a file that holds bytes and a directory that exists as landed, matching a `*` against the entries a cell emits one of per shard, and re-reading the filesystem each time. Because the answer comes from disk, not the agent's word, a step whose outputs never landed cannot advance, and deleting a file out of band sends its step back to failing that gate. It optionally emits an observation event per write.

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

Mount the ledger beside the domain service and let the gates ask it what landed.

### When to choose it

Choose it whenever the flow is gated, because it is the only component that decides completion from real state — the [step driver](../yxspec-step/README.md), the [stage gate](../yxspec-gate/README.md), and the [Remote owner](../yxspec-api/README.md) all consume it. A deployment that only wants the stage model rendered without any gate has no use for it. The ledger holds no accumulated state to warm, so mounting it costs nothing at startup.

### Minimal configuration

```yaml
- name: '@deepseek-ai/dsh-yxspec-artifact'
  config:
    emitIntervalMs: 0
```

| Field | Default | Meaning |
|---|---|---|
| `emitIntervalMs` | `0` | Emission interval for the `yxspec/artifact-write` event; zero disables emission while queries keep working |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-yxspec-artifact) is the exhaustive source for every accepted field.

### Asking what landed

`landed(rel)` answers for one path, `landedOf(rels)` and `missingOf(rels)` answer for a batch in input order. Both batch methods call the single-path check per entry rather than issuing one filesystem walk, because the paths a stage declares are not necessarily under a common directory and a partial answer would be worse than a slower one. A path with no `*` is one entry: a file counts when it holds bytes, and a directory counts when it exists, because a cell declares a directory to work inside it over the steps that follow. A path containing `*` descends its literal segments without listing and matches the rest against directory entries the same way, bounded by an entry budget so a pattern fitting nothing cannot read the whole tree to learn that.

`isDeclared(rel)` reports whether any stage step names the path as a required input, which is what lets a deployment distinguish an artifact the flow cares about from an ordinary file write. `observe(rel)` records one write and is public so an out-of-band watcher can feed the ledger; the plugin's own hook calls it for writes the harness performs.

### Reading the project a call belongs to

`YxspecProjects` (the `yxspecProjects` service) answers which project a caller works in, as the domain service and the ledger that read that project, and `agentProject(ctx, workingDirectory)` is the helper the flow's other plugins call for it. A deployment serves many projects while mounting one domain service and one ledger, so a plugin holding an agent — a gate, a freeze check, a step driver — must resolve the agent's project before it can enforce anything: without that, it enforces the deployment's process against another project's paths.

| Method | Resolves |
|---|---|
| `forWorkspace(workspaceId)` | The declared project with that Workspace id, from the workspace registry |
| `forDirectory(workingDirectory)` | The declared project whose roots contain that directory, or `undefined` when its project declares no process |
| `deployment()` | The pair the deployment itself mounted, at the root its configuration named |

A project is resolved the same way the wizard and the tool guards resolve it: to the tree carrying its `yxspec.json`, the registered root or the documentation tree beside it. The pair for that tree is mounted on first use under isolated `yxspec` / `yxspecArtifacts` scopes, carries the deployment's stage model, and is kept for the life of the service, so two calls about one project share one ledger. `agentProject` falls back to the deployment's pair for a directory whose project declares no process and for a hook driven with no agent at all, which is what a single-project deployment has always run against.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`YxspecArtifactLedger` extends Cordis `Service` under the `yxspecArtifacts` key and resolves its root from `ctx.yxspec.root`, so every path it answers for is relative to the same base the gates relativize against. `landed` performs one `stat` inside a `try` and returns `false` for any failure, so "absent" and "unreadable" both read as not landed: the gate wants to know whether the artifact is there to be read. A file it finds is then judged by its size, so an empty file reads as not landed too — the placeholder a `touch` leaves behind is not the artifact a step declared.

`YxspecProjects` mounts each project's pair by instantiating the domain service and the ledger on a context isolated by both service names, rather than by constructing them itself: the pair then behaves exactly as the deployment-mounted one does, and the names stay unambiguous inside the isolated scope. The context isolation is what lets one process hold several instances of a service whose key is a singleton in the deployment's own scope.

The class deliberately keeps no set of observed writes. An accumulated set would answer from history and report a deleted file as present, so `landed` re-stats on every call and `observe` exists only for the optional event and for the byte count it returns. `emitIntervalMs` is a positive-integer setting because the event is a diagnostic tap rather than a correctness mechanism; the ledger behaves identically at zero.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | The ledger service, its existence queries, the optional observation event, and the per-project resolver |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [YXSpec subsystem](../../../docs/subsystems/yxspec.md) — the ledger's vocabulary and the `yxspec/*` events.
- [Domain service](../yxspec/README.md) — the stage model whose declared inputs the ledger answers for.
- [Step driver](../yxspec-step/README.md) — the consumer that refuses to advance on a missing output.
- [Stage gate](../yxspec-gate/README.md) — the hook that denies a call while a step's inputs are absent.
- [Filesystem subsystem](../../../docs/subsystems/filesystem.md) — the harness seam whose writes the observation hook follows.

-----

<a id="model-experience"></a>
## Model Experience

None, as the ledger answers existence queries for its consumers and emits a log-only observation event that no model request reads.

#### KV Cache effect

Nothing here enters a model request, so provider cache reuse is unaffected.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **A file's size is the whole criterion for a file** — the ledger reads bytes, not meaning: a file that holds any content at all counts, however stale or wrong. A directory is judged by existence alone, so a tree created empty counts as landed.
- **A batch check costs one stat per path** — `landedOf` and `missingOf` call the single-path check per entry, so a stage declaring many inputs pays that many stats on every call, and the Remote `status` route repeats it for each requested stage.
- **The observation hook sees only harness writes** — `yxspec/artifact-write` fires for writes the harness performs, so a file created by an out-of-band process is visible to `landed` but never produces an event. Feeding the event from a watcher requires calling `observe` directly.
- **Missing directories are indistinguishable from missing files** — a root that does not exist makes every path under it read as absent, so a misconfigured `workspaceRoot` looks exactly like a project that has produced nothing.
- **The event is opt-in and unbatched** — with `emitIntervalMs` positive the ledger emits one event per observed write and does not coalesce them, so a bulk write produces a burst.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
