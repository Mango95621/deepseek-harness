---
description: "YXSpec SQT skills: test automation, case design, traceability, strategy, scaffolding, defect feedback, and PC verification script operations exposed as host tools."
kind: "package-reference"
---

# @deepseek-ai/dsh-yxspec-sqt-skills

English | [中文](README.zh.md)

## Summary

Use `dsh-yxspec-sqt-skills` to run the YXSpec SQT skills' deterministic operations as host tools instead of skill-local Python scripts: automated test run selection, device profiling, stability and soak collection, test case design gates, TR analysis, strategy audit, script generation, defect feedback checks, scaffolding, and PC runtime verification. The tools keep the original scripts' inputs, files, messages, and exit-code behavior and return them as JSON. They activate only in a session whose project declares a YXSpec process.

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

Register the plugin beside the domain service and the sqt-skill tools become available in sessions of a project that declares a YXSpec process.

### When to choose it

Choose it for any deployment that runs the YXSpec SQT automation, case design, traceability, strategy, defect-feedback, scaffolding, or PC verification skills, because their step cells call these tools instead of vendoring Python scripts in each skill package. A deployment that never runs those skills has no use for it.

### Minimal configuration

```yaml
- id: yxspec-sqt-skills
  name: '@deepseek-ai/dsh-yxspec-sqt-skills'
```

The plugin accepts no configuration fields. It resolves paths relative to the calling agent's working directory.

### Tools

Each tool mirrors one converted CLI script or merged script family and returns `{ exitCode, output, data }`.

| Group | Tools |
|---|---|
| Core shared helpers | `yxspec_sqt_scan_changes` `yxspec_sqt_yxspec_naming` |
| SQT automated test | `yxspec_sqt_cat_log` `yxspec_sqt_commit` `yxspec_sqt_defect_host_skill_check` `yxspec_sqt_diagnose_reset` `yxspec_sqt_flash_device` `yxspec_sqt_ota_flash` `yxspec_sqt_parallel_sliding_window` `yxspec_sqt_profile_yaml_lite_profile` `yxspec_sqt_run_selector_route` `yxspec_sqt_search_log` `yxspec_sqt_soak_resident_collect` `yxspec_sqt_sqt_auto_test_check` `yxspec_sqt_test_stability_check` `yxspec_sqt_verify_fields` `yxspec_sqt_verify_sequence` |
| SQT case design | `yxspec_sqt_arch_ctx_load` `yxspec_sqt_collect_check` `yxspec_sqt_coverage_gate` `yxspec_sqt_dispatch_batch_dispatch` `yxspec_sqt_frame_check` `yxspec_sqt_index_check` `yxspec_sqt_sqt_case_design_cr_stub_refill` `yxspec_sqt_sqt_case_design_gate` `yxspec_sqt_sqt_case_design_guard` |
| SQT TR analysis | `yxspec_sqt_load_gate_load_gate` `yxspec_sqt_quantify_tr_metrics` `yxspec_sqt_rollup` `yxspec_sqt_sqt_tr_analysis_check` `yxspec_sqt_sqt_tr_analysis_cr_stub_refill` `yxspec_sqt_sqt_tr_analysis_gate` `yxspec_sqt_sqt_tr_analysis_guard` |
| SQT strategy | `yxspec_sqt_audit` `yxspec_sqt_sqt_strategy_cr_stub_refill` `yxspec_sqt_sqt_strategy_gate` `yxspec_sqt_sqt_strategy_guard` |
| SQT script generation | `yxspec_sqt_cap_run` `yxspec_sqt_diff_run` `yxspec_sqt_freeze_run` `yxspec_sqt_gen_run` `yxspec_sqt_sqt_script_gen_gate` `yxspec_sqt_tc_run` |
| SQT defect feedback | `yxspec_sqt_checker` `yxspec_sqt_generate_sqt_dr` `yxspec_sqt_sqt_defect_feedback_gate` `yxspec_sqt_sqt_defect_lifecycle` |
| SQT scaffold | `yxspec_sqt_pairing_scaffold` `yxspec_sqt_promote_apply` `yxspec_sqt_readiness_scan` `yxspec_sqt_scope_resolve` |
| PC verification | `yxspec_sqt_check_params_compat` `yxspec_sqt_pc_build_check` `yxspec_sqt_pc_gate_tour` `yxspec_sqt_pc_gate_visualize` `yxspec_sqt_pc_log_search` `yxspec_sqt_pc_migrate_check` `yxspec_sqt_pc_pos_gate` `yxspec_sqt_pc_req_trace` `yxspec_sqt_pc_run` `yxspec_sqt_pc_smoke_run` `yxspec_sqt_pc_snapshot_run` `yxspec_sqt_pc_visual_check` `yxspec_sqt_pc_visual_diff` |

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The plugin declares `inject = ['tools', 'workingDirectory', 'workspaceRegistry']` and registers one `defineTool` definition per converted CLI operation under the same YXSpec project guard as `yxspec-step`. Each tool resolves the calling agent's working directory and delegates to a module under `src/core/` or `src/scripts/`.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin identity, injection, and the `apply` entry |
| [`src/tools.ts`](src/tools.ts) | Tool registration and working-directory resolution |
| [`src/core/`](src/core/) | Shared converted helpers and merged script families |
| [`src/scripts/`](src/scripts/) | Per-skill converted scripts |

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

### YXSpec sqt-skill tool results

#### What the model sees

Each call returns one JSON object `{ exitCode, output, data }`: `exitCode` preserves the original script's process-style code (`0` success), `output` holds the printed lines, and `data` carries structured JSON when the script produces one.

#### Token effect

Zero direct tokens until a call. Each call adds one JSON result; most tools print compact summaries, while analysis, review, and audit reports occupy the size of the generated report.

#### KV Cache effect

Append-only. Every result is an ordinary addition to the Session log and rewrites neither the system prompt nor any earlier message, so provider cache reuse of the conversation so far survives.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Converted script bodies bypass per-file coverage** — the package's registration and execution routing are gated, while script and core bodies retain a coverage exclusion.
- **Python subprocess wrappers are retired** — converted modules run in-process, so obsolete `*_subprocess.py` entry points have no host-tool counterpart.
- **External toolchains remain external** — build, device, simulator, and visual tooling still require the local tools the original scripts invoked.
- **Some Python duplicate helpers were removed** — shared helpers and duplicate script copies were replaced by the shared core modules under `src/core/`.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
