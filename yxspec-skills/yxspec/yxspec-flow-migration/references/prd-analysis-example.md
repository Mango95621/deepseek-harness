# Worked example: `prd-analysis` command to controller skill

> Refreshed to the as-migrated target shape (2026-09-09). **示例随实迁形态更新，事实以 target 包为准** — where this example and the live `yxspec-prd-analysis` package diverge, the package wins.

This is an embedded example of the migration pattern. It is not a dependency on the original project and it is not a rule for unrelated flows. Use it to see the expected level of explicitness, then replace every PRD-specific fact with facts from the flow being migrated.

## 1. Source and target

```text
Old entry:     yxspec/.claude/commands/yxspec/prd-analysis.md
Old roles:     yxspec/.claude/agents/yxspec-prd-*.md
Old pipeline:  yxspec/.claude/skills/prd-generation-pipeline/
New target:    yxspec/.agents/skills/yxspec-prd-analysis/
```

The old command and old roles remain available as the behavior baseline. The new target is a user-only controller skill; its private prompts are not discoverable roles.

## 2. Target package

```text
yxspec/.agents/skills/yxspec-prd-analysis/
├── SKILL.md
├── agents/openai.yaml
├── contracts/slices/
│   ├── dispatch-protocol.md
│   └── worker-doc-base.md
├── prompts/
│   ├── yxspec-prd-plan.md
│   ├── yxspec-prd-extract-worker.md
│   ├── yxspec-prd-merge-worker.md
│   ├── yxspec-prd-merge-finalizer.md
│   ├── yxspec-prd-generate-worker.md
│   └── yxspec-prd-review.md
├── references/
│   └── dispatch-appendix.md
├── rules/prd/
│   ├── EQ-rules.yaml
│   ├── GQ-rules.yaml
│   ├── MQ-rules.yaml
│   ├── RQ-rules.yaml
│   └── ambiguity-dictionary.yaml
├── scripts/
│   ├── prd_config.py
│   ├── prd_coverage.py
│   ├── prd_lease.py
│   ├── prd_parser.py
│   ├── prd_retry.py
│   ├── prd_signoff.py
│   ├── prd_state.py
│   ├── prd_verify.py
│   ├── prd_watchdog.py
│   ├── render_prompt.py
│   └── resolve_workspace.py
└── templates/
    ├── escalation-report.md.tpl
    └── prd.md.tpl
```

Seven subdirectories, each with one job:

- `contracts/slices/` — the LD-015 generation-time rule slices inlined into this controller and its prompts; dispatch registers them via `rules_inline` (slice_id + sha256) for provenance only. The runtime has no awareness of the slice library.
- `references/` — `dispatch-appendix.md`, the fixed rule block copied verbatim and appended to every worker dispatch (no anchors, no attempt/timestamp dependency, so any re-dispatch is byte-identical).
- `rules/prd/` and `templates/` — worker-read resources, remapped to package-absolute paths by the controller's anchor table before dispatch.
- `scripts/` — the flow-local script closure: 11 files, being the ported flow-local scripts plus the two migrator-authored carrier assets `resolve_workspace.py` and `render_prompt.py`.
- `prompts/`, `agents/`, `SKILL.md` — the six controller-private role prompts, host policy, and the controller itself.

The six old role files become six controller-private prompt templates. Remove only their leading YAML discovery frontmatter; keep each remaining body exactly, including its original headings and return vocabulary. Controller payload carries new runtime context without rewriting the role text.

## 3. Preserved controller behavior

The target controller preserves these observed properties:

| Concern | Target contract |
|---|---|
| Invocation | explicit user-only invocation |
| Phases | Plan → Extract → Merge → Generate → Review |
| Worker context | fresh generic subagent per role/segment/block |
| Dispatch channel | rendered role prompt delivered as spawn-file by default (`prompt_file` + `prompt_sha256`, blind dispatch, LD-027); inline `prompt_text` only when the rendered artifact is ≲4KB and concurrency=1; controller decides mechanically and never asks the user |
| Prompt loading | load only the current private prompt; the worker verifies `prompt_sha256` as its first action, and that file is then the sole role source |
| Rule inlining | controller and prompts carry the inlined LD-015 rule slices; dispatch registers `rules_inline` (slice_id + sha256); runtime reads no slice library or audit directory |
| Concurrency | bounded pool from project configuration |
| State | controller owns workflow state and phase status |
| Gates | source-observed capability preflight (if present; none observed in this flow); phase gates persist JSON |
| Retries | bounded fresh retries with fix context |
| Stop | gate failure, missing artifact, timeout, or user cancel stops new work |
| Commit | only after final sign-off and explicit authorization |
| Runtime status | static port does not imply entry or portability verification |

## 4. Script migration

Trace consumer flows before placing the script closure. In this example the closure is the 11 files listed in §2 — the ported flow-local scripts plus the two migrator-authored carrier assets (`resolve_workspace.py`, `render_prompt.py`) — and they remain under the target `scripts/` directory because PRD analysis is their only verified consumer. A script moves to the repository shared root only after a second live flow with the same behavior contract is proven. The initial canonical copy is hash-identical; later changes are limited to path binding, dispatch, envelope wiring, and harness-neutral metadata, with a reason and new hash.

The legacy pipeline remains available as a user-only fallback/baseline and is removed from the target controller's normal route. A script that supplies a gate, sidecar, or deterministic artifact is part of the controller contract even when no worker calls it directly.

## 5. State and evidence

The controller records resolved roots, constraints hash, prompt/script hashes, phase attempts, gate decisions, artifact paths, and user decisions. Static evidence is enough to establish the target package shape, not enough to claim same-model A/B or Claude Code/Codex portability.

Create the migration audit records outside the target runtime package:

```text
yxspec/.agents/migration-records/yxspec-prd-analysis/
├── component-map.md
├── flow-contract.json
├── prompt-manifest.json
├── scripts-manifest.json
├── resources-manifest.json
├── static-validation.md
└── migration-ledger.md
```

The controller remains runnable when this audit directory is absent.

## 6. What this example does not authorize

- It does not authorize copying PRD-specific phases into another flow.
- It does not authorize deleting the old command or agents.
- It does not authorize extracting a shared core before a second real consumer exists.
- It does not authorize changing business semantics while changing harness representation.
- It does not authorize marking `ENTRY_PORTED` or `FLOW_PORTABLE` verified without their runtime evidence.
