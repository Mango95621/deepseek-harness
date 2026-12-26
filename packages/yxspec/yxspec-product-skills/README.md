---
description: "YXSpec product skills: PRD analysis, clarification, initialization, review, change, and product migration script operations exposed as host tools."
kind: "package-reference"
---

# @deepseek-ai/dsh-yxspec-product-skills

English | [中文](README.zh.md)

## Summary

Use `dsh-yxspec-product-skills` to run the YXSpec product skills' deterministic operations as host tools instead of skill-local Python scripts: PRD parsing and coverage checks, clarification ingestion and rendering, project initialization, review verdicts and plan linting, system analysis and architecture gates, change impact and index rebuilds, feedback registers, and product migration. The tools keep the original scripts' inputs, files, messages, and exit-code behavior and return them as JSON. They activate only in a session whose project declares a YXSpec process.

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

Register the plugin beside the domain service and the product-skill tools become available in sessions of a project that declares a YXSpec process.

### When to choose it

Choose it for any deployment that runs the YXSpec product analysis, initialization, clarification, review, change, or migration skills, because their step cells call these tools instead of vendoring Python scripts in each skill package. A deployment that never runs those skills has no use for it.

### Minimal configuration

```yaml
- id: yxspec-product-skills
  name: '@deepseek-ai/dsh-yxspec-product-skills'
```

The plugin accepts no configuration fields. It resolves paths relative to the calling agent's working directory.

### Tools

Each tool mirrors one converted CLI script or merged script family and returns `{ exitCode, output, data }`.

| Group | Tools |
|---|---|
| Core shared helpers | `yxspec_product_scan_changes` |
| PRD analysis | `yxspec_product_config_completeness` `yxspec_product_pipeline` `yxspec_product_pre_extract_gap_scan` `yxspec_product_recall_check` |
| Initialization | `yxspec_product_audio_index` `yxspec_product_bucket_volume_greedy` `yxspec_product_dispatch_sliding_window` `yxspec_product_init_copy_native` `yxspec_product_init_manifest_scan` `yxspec_product_init_summary_gen` `yxspec_product_merge_amb` |
| Scan-manifest initialization | `yxspec_product_init_scan_manifest_copy_native` `yxspec_product_init_scan_manifest_manifest_scan` `yxspec_product_init_scan_manifest_summary_gen` |
| Clarification | `yxspec_product_apply_back` `yxspec_product_export_decisions` `yxspec_product_gen_rules` `yxspec_product_import_batch` `yxspec_product_ingest_clq` `yxspec_product_log_gen` `yxspec_product_template_gen` |
| System clarification | `yxspec_product_answer_collect` `yxspec_product_binding_consolidate` `yxspec_product_matrix_three_phase` `yxspec_product_render_prompt` `yxspec_product_rules_parity_check` `yxspec_product_writeback_prd_index` |
| System analysis | `yxspec_product_batching_domain_greedy` `yxspec_product_quality_cross_phase` `yxspec_product_sys_analysis_impact_stub_refill` |
| System architecture | `yxspec_product_arch_worker_single_worker` `yxspec_product_brief_consolidated` `yxspec_product_quality_gate_four_state` `yxspec_product_sys_arch_impact_stub_refill` |
| Review | `yxspec_product_plan_lint` `yxspec_product_stage_router_matrix` `yxspec_product_verdict_auto` |
| Change management | `yxspec_product_crdoc_assemble` `yxspec_product_diff_rule_based` `yxspec_product_index_rebuild` `yxspec_product_infer_cascade` `yxspec_product_stub_per_stage` |
| Feedback | `yxspec_product_create_uf_register` `yxspec_product_feedback_ops` `yxspec_product_fix_dispatch_scoped_subagent` `yxspec_product_verify_close_scoped_subagent` |
| Upstream feedback | `yxspec_product_candidate_build` `yxspec_product_cause_classify` |
| Flow migration | `yxspec_product_hash_baseline` `yxspec_product_validate_migration_package` |
| Flow-migration assets | `yxspec_product_prd_config` `yxspec_product_prd_coverage` `yxspec_product_prd_lease` `yxspec_product_prd_retry` `yxspec_product_prd_signoff` `yxspec_product_prd_state` `yxspec_product_prd_watchdog` `yxspec_product_ut_report` |
| Product migration | `yxspec_product_yxspec_to_product` |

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

### YXSpec product-skill tool results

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
