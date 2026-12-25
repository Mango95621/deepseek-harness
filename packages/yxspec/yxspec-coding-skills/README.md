---
description: "YXSpec coding skills: the fix-loop, release, static-verify, and UT pipeline script operations exposed as host tools."
kind: "package-reference"
---

# @deepseek-ai/dsh-yxspec-coding-skills

English | [中文](README.zh.md)

## Summary

Use `dsh-yxspec-coding-skills` to run the YXSpec coding skills' deterministic operations as host tools instead of skill-local Python scripts: the fix-loop context builder and loop driver, the release and SDK version/state operations, the MISRA static-verification pipeline, and the unit-test pipeline checks and report generators. The tools keep the original scripts' inputs, files, messages, and exit-code behavior and return them as JSON. They activate only in a session whose project declares a YXSpec process.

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

Register the plugin beside the domain service and the coding-skill tools become available in sessions of a project that declares a YXSpec process.

### When to choose it

Choose it for any deployment that runs the YXSpec coding skills, because their step cells call these tools instead of vendoring Python scripts in each skill package. A deployment that never runs those skills has no use for it.

### Minimal configuration

```yaml
- id: yxspec-coding-skills
  name: '@deepseek-ai/dsh-yxspec-coding-skills'
```

The plugin accepts no configuration fields. It resolves paths relative to the calling agent's working directory.

### Tools

Each tool mirrors one converted script and returns `{ exitCode, output, data }`.

| Tool | Covers |
|---|---|
| `yxspec_fix_loop` | Drive the coding fix loop actions |
| `yxspec_build_fix_context` | Build a typed fix context from one failure record |
| `yxspec_version_state` | Read and update the release version-state ledger |
| `yxspec_version_bump_macro` | Run the release bump gate checks |
| `yxspec_release_pack` | Pack the release report and artifacts |
| `yxspec_version_promote_macro` | Promote the app version macro through stage gates |
| `yxspec_version_macro_sync` | Back-port the BSP version into the main-repo macros |
| `yxspec_tag_bsp` | Gate, tag, and push the BSP version |
| `yxspec_state_writeback` | Write the SDK release state back to the ledger |
| `yxspec_misra` | Run the offline MISRA C 2012 checker |
| `yxspec_issue_parser` | Parse analysis XML into the fix plan |
| `yxspec_runner` | Drive the static-verify scan runner |
| `yxspec_translator` | Translate the HTML report to Chinese |
| `yxspec_brief_check` | Check unit-test briefs against templates and queues |
| `yxspec_collect_check` | Collect and check module test results |
| `yxspec_dep_scan` | Scan dependencies and public APIs for UT briefs |
| `yxspec_gate_check` | Check the UT pipeline gate items |
| `yxspec_render_prompt` | Render issue prompts from templates and maps |
| `yxspec_report_check` | Check the UT report family and coverage artifacts |
| `yxspec_scenario_check` | Check scenario documents against the matrix |
| `yxspec_scope_scan` | Scan scope and write the task queue |
| `yxspec_ut_report` | Generate per-module and summary UT reports |

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The plugin declares `inject = ['tools', 'workingDirectory', 'workspaceRegistry']` and registers one `defineTool` definition per converted CLI script under the same YXSpec project guard as `yxspec-step`. Each tool resolves the calling agent's working directory and delegates to a module under `src/scripts/`.

Shared library modules (`cppcheckdata.ts`, `misra-9.ts`, `subprocess-helper.ts`) are converted alongside the CLI scripts and imported by their consumers. The script modules use only Node built-ins; XML, CSV, and file transformations are implemented locally.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin identity, injection, and the `apply` entry |
| [`src/tools.ts`](src/tools.ts) | Tool registration and working-directory resolution |
| [`src/scripts/`](src/scripts/) | Converted coding-skill scripts and internal libraries |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [YXSpec subsystem](../../../docs/subsystems/yxspec.md) — the stage model these skills belong to.
- [Skill runtime](../yxspec-skill-runtime/README.md) — the shared step-protocol tools these skills use.
- [Tools subsystem](../../../docs/subsystems/tools.md) — the registration and execution pipeline these tools travel through.

-----

<a id="model-experience"></a>
## Model Experience

### YXSpec coding-skill tool results

#### What the model sees

Each call returns one JSON object `{ exitCode, output, data }`: `exitCode` preserves the original script's process-style code (`0` success), `output` holds the printed lines, and `data` is `null` for these tools.

#### Token effect

Zero direct tokens until a call. Each call adds one JSON result; most tools print a compact summary, while static-verification reports and fix plans occupy the size of the generated report.

#### KV Cache effect

Append-only. Every result is an ordinary addition to the Session log and rewrites neither the system prompt nor any earlier message, so provider cache reuse of the conversation so far survives.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **External toolchains stay external** — static verification still requires cppcheck and its addons; the tools only host the converted orchestration and analysis scripts.
- **Converted script bodies bypass per-file coverage** — the package's registration and execution routing are gated, while script transformations retain focused fixture suites and a coverage exclusion.
- **Old duplicate coding skill directories** — the `coding/swe-*` mirror copies are removed in the same phase; only canonical `yxspec/yxspec-*` skills remain for those four flows.
- **XML and CSV parsing are local implementations** — the converted static-verification tools cover the cppcheck report structures the scripts consume rather than a general XML or CSV library.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
