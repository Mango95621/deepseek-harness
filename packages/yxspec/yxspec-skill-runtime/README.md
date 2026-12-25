---
description: "YXSpec skill runtime: shared step-ledger, snapshot, fault-capture, and step-dispensing operations exposed as host tools."
kind: "package-reference"
---

# @deepseek-ai/dsh-yxspec-skill-runtime

English | [中文](README.zh.md)

## Summary

Use `dsh-yxspec-skill-runtime` to run the YXSpec skills' shared step-protocol operations as host tools instead of per-skill Python copies: step-metrics recording, project config bootstrap, command report generation, git snapshots, fault capture and reporting, and step dispensing. The tools keep the original scripts' inputs, files, messages, and exit-code behavior and return them as JSON. They activate only in a session whose project declares a YXSpec process. The package also ships the shared TypeScript helper modules that converted skill scripts import.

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

Register the plugin beside the domain service and the shared protocol tools become available in sessions of a project that declares a YXSpec process.

### When to choose it

Choose it for any deployment that runs the YXSpec skills, because their step cells call these tools instead of vendoring six copies of the protocol scripts in every skill package. A deployment that never runs YXSpec skills has no use for it.

### Minimal configuration

```yaml
- id: yxspec-skill-runtime
  name: '@deepseek-ai/dsh-yxspec-skill-runtime'
```

The plugin accepts no configuration fields. It resolves paths relative to the calling agent's working directory.

### Tools

Each tool mirrors one protocol script and returns `{ exitCode, output, data }`.

| Tool | Covers |
|---|---|
| `yxspec_ledger_step` | Append one structured step-metrics record to the run ledger |
| `yxspec_ledger_command` | Create `project/config/yxspec.json` once before a command starts |
| `yxspec_ledger_report` | Aggregate trace and metrics JSONL into `run-report.md` |
| `yxspec_snapshot_checkpoint` | Commit step outputs, tag the run, and append the snapshot row |
| `yxspec_fault_record` | Record one step failure into the run fault ledger |
| `yxspec_fault_report` | Aggregate faults into `bug-report.md` |
| `yxspec_skill_inject` | Dispense the current or next skill step body from its cursor |

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The plugin declares `inject = ['tools', 'workingDirectory', 'workspaceRegistry']` and registers one `defineTool` definition per protocol operation under the same YXSpec project guard as `yxspec-step`. Each tool resolves the calling agent's working directory and delegates to a module under `src/protocol/`.

Run state lives under `project/traceability/<stage>/runs/<RUN-ID>/`, with the current run taken as the lexicographically latest `RUN-*` directory. The step dispenser resolves the skill package from the workspace, renders its step bodies, maintains the cursor and metadata files, and repairs the workspace mount links for skill asset directories. Shared helpers under `src/helpers/` provide atomic writes, frozen exit codes, module-id checks, sidecar file locks, and timed subprocess execution for converted skill scripts.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin identity, injection, and the `apply` entry |
| [`src/tools.ts`](src/tools.ts) | Tool registration and working-directory resolution |
| [`src/protocol/`](src/protocol/) | Shared step-protocol operations and the 43-skill flow table |
| [`src/helpers/`](src/helpers/) | Shared TypeScript helper library for converted skill scripts |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [YXSpec subsystem](../../../docs/subsystems/yxspec.md) — the stage model these skills belong to.
- [Step driver](../yxspec-step/README.md) — the tools that advance a gated flow.
- [UIUE parse tools](../yxspec-uiue-parse/README.md) — one skill's converted operation package.
- [Tools subsystem](../../../docs/subsystems/tools.md) — the registration and execution pipeline these tools travel through.

-----

<a id="model-experience"></a>
## Model Experience

### YXSpec skill-runtime tool results

#### What the model sees

Each call returns one JSON object `{ exitCode, output, data }`: `exitCode` preserves the original script's process-style code (`0` success), `output` holds the printed lines, and `data` is `null` for these tools. The step dispenser returns the selected step body in `output`.

#### Token effect

Zero direct tokens until a call. Each call adds one JSON result; step bodies are as large as the selected step document, and ledger or report calls return short acknowledgements.

#### KV Cache effect

Append-only. Every result is an ordinary addition to the Session log and rewrites neither the system prompt nor any earlier message, so provider cache reuse of the conversation so far survives.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Business skill scripts remain Python** — this package converts only the shared step protocol and ships the helper library; business scripts are migrated in later phases.
- **Mount links use platform symlinks** — on Windows the step dispenser creates directory junctions; failures are reported as warnings and do not block step dispensing.
- **Fault pack copies need an explicit root** — the optional `skillRoot` parameter restores the pack-side fault copy; without it faults land only in the trace ledger.
- **Inject flow table is static** — the 43 skill flows mirror the generated `inject.py` constants and must be regenerated when a skill's step topology changes.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
