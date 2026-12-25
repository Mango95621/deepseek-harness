---
description: "YXSpec common skills: the defect-report, review, bootstrap, and submodule-commit script operations exposed as host tools."
kind: "package-reference"
---

# @deepseek-ai/dsh-yxspec-common-skills

English | [中文](README.zh.md)

## Summary

Use `dsh-yxspec-common-skills` to run the YXSpec common skills' deterministic operations as host tools instead of skill-local Python scripts: defect context aggregation and report generation, SQTP/TC/TR review gates and scoring, project-bootstrap structure and collection checks, and submodule-aware commits. The tools keep the original scripts' inputs, files, messages, and exit-code behavior and return them as JSON. They activate only in a session whose project declares a YXSpec process.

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

Register the plugin beside the domain service and the common-skill tools become available in sessions of a project that declares a YXSpec process.

### When to choose it

Choose it for any deployment that runs the YXSpec common skills, because their step cells call these tools instead of vendoring Python scripts in each skill package. A deployment that never runs those skills has no use for it.

### Minimal configuration

```yaml
- id: yxspec-common-skills
  name: '@deepseek-ai/dsh-yxspec-common-skills'
```

The plugin accepts no configuration fields. It resolves paths relative to the calling agent's working directory.

### Tools

Each tool mirrors one converted script and returns `{ exitCode, output, data }`.

| Tool | Covers |
|---|---|
| `yxspec_apply_enhancement_patches` | Apply defect-report enhancement patches |
| `yxspec_build_def_context` | Build the defect-report context JSON |
| `yxspec_context_build` | Drive the defect-context step entry |
| `yxspec_enhance_patches` | Generate, apply, and verify enhancement patches |
| `yxspec_find_module_candidates` | Locate candidate modules for defect reports |
| `yxspec_generate_defect_reports` | Generate per-defect and summary reports |
| `yxspec_generate_enhancement_patches` | Generate enhancement patch files |
| `yxspec_report_render` | Render the defect-report step outputs |
| `yxspec_verify_defect_enhancement` | Verify enhancement anchors in generated reports |
| `yxspec_gates_sqt_tp` | Run the SQTP mechanical gate checks |
| `yxspec_score_weighted` | Run the weighted SQTP review scoring engine |
| `yxspec_blocks_regex_split` | Split and index TC blocks with idempotency checks |
| `yxspec_render_json2md` | Render TC review JSON results as Markdown |
| `yxspec_sources_map` | Index original document sources for TC review |
| `yxspec_score_engine` | Run the TR manual-review score engine wrapper |
| `yxspec_score_tr_engine` | Run the eight-dimension TR scoring engine |
| `yxspec_target_scan` | Scan target items for TR manual review |
| `yxspec_verdict_counts` | Derive TR verdict counts |
| `yxspec_writeback_inline` | Write TR review results inline |
| `yxspec_bootstrap_check_structure` | Check the bootstrapped document structure |
| `yxspec_bootstrap_collect_check` | Check code-to-SRS worker results |
| `yxspec_bootstrap_collect_check_prd` | Check SWR/SRS-to-PRD worker results |
| `yxspec_bootstrap_render_prompt` | Render a bootstrap worker prompt |
| `yxspec_bootstrap_scan_srs` | Scan SW-SRS inputs for PRD generation |
| `yxspec_submodule_commit` | Group and commit submodule changes by `.gitmodules` |

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The plugin declares `inject = ['tools', 'workingDirectory', 'workspaceRegistry']` and registers one `defineTool` definition per converted CLI script under the same YXSpec project guard as `yxspec-step`. Each tool resolves the calling agent's working directory and delegates to a module under `src/scripts/`.

Shared library modules (`module-map-io.ts`, `commit-helpers.ts`) are converted alongside the CLI scripts and imported by their consumers. The script modules use only Node built-ins.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin identity, injection, and the `apply` entry |
| [`src/tools.ts`](src/tools.ts) | Tool registration and working-directory resolution |
| [`src/scripts/`](src/scripts/) | Converted common-skill scripts and internal libraries |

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

### YXSpec common-skill tool results

#### What the model sees

Each call returns one JSON object `{ exitCode, output, data }`: `exitCode` preserves the original script's process-style code (`0` success), `output` holds the printed lines, and `data` is `null` for these tools.

#### Token effect

Zero direct tokens until a call. Each call adds one JSON result; most tools print a compact summary, while defect context and review reports occupy the size of the generated report.

#### KV Cache effect

Append-only. Every result is an ordinary addition to the Session log and rewrites neither the system prompt nor any earlier message, so provider cache reuse of the conversation so far survives.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Converted script bodies bypass per-file coverage** — the package's registration and execution routing are gated, while script transformations retain focused fixture suites and a coverage exclusion.
- **Old duplicate common skill directories** — the four `common/` mirror copies are removed in the same batch; only canonical `yxspec/yxspec-*` skills remain for those review flows.
- **Bootstrap tools keep their skill prefix** — the project-bootstrap checks register with a `yxspec_bootstrap_` prefix to avoid collisions with same-named tools from other skill packages.
- **External Python and git remain external** — submodule commits still drive the host git CLI; static analysis and other tools may invoke external checkers as the scripts did.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
