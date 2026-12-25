# Trace and test checklists

Use this reference during discovery and verification. It contains all tables needed when the target project has no existing migration checklist.

## 1. Component inventory

Fill this before editing:

| Kind | Absolute path | Role in old flow | Read/write | Source hash | Status |
|---|---|---|---|---|---|
| command/entrypoint |  |  |  |  |  |
| pipeline skill |  |  |  |  |  |
| agent/role (source only) |  |  |  |  |  |
| script |  | consumer flows + call chains |  |  |  |
| config/template/rule |  |  |  |  |  |
| test/fixture |  |  |  |  |  |
| upstream/final artifact |  |  |  |  |  |

For each source, trace the caller and callee rather than inferring from filenames. Extract scripts' embedded prompt strings and CLI help into the inventory.

For every script, count independent consumer flows rather than direct caller files. Record one of `flow-local|shared`, its canonical path, and the evidence for every consumer. Read [`script-ownership.md`](script-ownership.md) when any script has more than one candidate consumer.

## 2. Behavior ledger

Use one row per live behavior. The status vocabulary is intentionally small:

```text
ported
already-authoritative
removed-harness-metadata
deferred-by-decision
```

| Old location | Observed behavior | Target location | Evidence | Status | Notes/blocker |
|---|---|---|---|---|---|
|  | phase/order/dispatch |  | source hash + line |  |  |
|  | input/output contract |  | command/script/test |  |  |
|  | gate/retry/stop behavior |  | runtime or CLI evidence |  |  |
|  | user confirmation/commit authorization |  | source text |  |  |

The target is not complete while an old live behavior has no row. An unresolved row stays `deferred-by-decision` and remains a blocker.

## 3. Data-flow table

| Step | Inputs | Action/owner | Outputs | Gate/self-check | Failure route |
|---|---|---|---|---|---|
|  |  |  |  |  |  |

Record exact relative paths, path bases, schema names, and exit codes. Mark an input as `unproven` when the source only implies it and no script/test/runtime evidence confirms it.

## 4. Focused test matrix

| Area | Minimum check | Expected evidence |
|---|---|---|
| discovery | target skill parses and is explicit-only | frontmatter + host metadata |
| capability | every command called by controller is listed and executable | capability JSON/CLI output |
| dispatch | generic fresh payload has role, paths, hash, attempt and output contract | captured payload or unit assertion |
| prompts | each private prompt exactly matches its source body after leading YAML frontmatter removal | prompt manifest + body hash/equality |
| script ownership | every source script is classified once from verified consumer flows | ownership manifest + call-chain evidence |
| scripts | canonical script closure exists and matches recorded hashes | per-file SHA-256 manifest + delivery closure |
| resources | every runtime template/rule/sidecar/resolver has one owner and closure | resources-manifest + per-file SHA-256 |
| shared scripts | every recorded consumer uses the same canonical contract and passes focused tests | consumer matrix + canonical hash |
| package paths | real directory, skills-root symlink, single-skill symlink and external package resolve same local resources | isolated fixture result |
| workspace binding | explicit root, unique marker search, zero/multiple candidate behavior | resolver JSON/exit code |
| normal flow | minimal fixture produces required artifacts | schema + artifact checks |
| empty flow | no-input behavior is explicit | gate/result and exit code |
| bad input | malformed/missing input blocks or degrades visibly | stderr/result, never silent pass |
| repeatability | same fixture twice, excluding time fields | normalized hash comparison |
| dirty safety | user-existing artifacts remain unchanged | before/after hash/status |

For worker flows, add assertions for phase ordering, bounded concurrency, retry limit, user gate location, worker count/parameters, and commit timing. For script-only flows, replace those assertions with CLI, input/output, and exit-code checks.

Prompt, script and resource manifests in this matrix are central audit inputs under `<git repository root of TARGET_SKILL_DIR>/.agents/migration-records/<target-skill-name>/` (the submodule that owns the target skill, not an outer parent repo; see `locked-decisions.md` LD-006); the target controller does not read them at runtime. The runtime delivery closure contains exactly the target skill and any verified shared resource roots.

## 5. Verification boundary

Use a synthetic or copied fixture for command execution. The live project directory is only for read-only inspection unless the user explicitly authorizes a run. Unit tests and static scans establish `STATIC_PORTED`; they do not establish `ENTRY_PORTED` or `FLOW_PORTABLE`.
