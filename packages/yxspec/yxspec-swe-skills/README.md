---
description: "YXSpec SWE skills: the analysis, architecture, coding, and verification script operations exposed as host tools."
kind: "package-reference"
---

# @deepseek-ai/dsh-yxspec-swe-skills

English | [中文](README.zh.md)

## Summary

Use `dsh-yxspec-swe-skills` to run the YXSpec SWE skills' deterministic operations as host tools instead of skill-local Python scripts: PRD and software-requirement analysis, SW-ARCH and SW-IF architecture validation, coding-plan and coding execution state, unit and integration verification, and MBD development gates. The tools keep the original scripts' inputs, files, messages, and exit-code behavior and return them as JSON. They activate only in a session whose project declares a YXSpec process.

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

Register the plugin beside the domain service and the SWE-skill tools become available in sessions of a project that declares a YXSpec process.

### When to choose it

Choose it for any deployment that runs the YXSpec SWE analysis, architecture, coding, verification, or MBD development skills, because their step cells call these tools instead of vendoring Python scripts in each skill package. A deployment that never runs those skills has no use for it.

### Minimal configuration

```yaml
- id: yxspec-swe-skills
  name: '@deepseek-ai/dsh-yxspec-swe-skills'
```

The plugin accepts no configuration fields. It resolves paths relative to the calling agent's working directory.

### Tools

Each tool mirrors one converted CLI script or merged script family and returns `{ exitCode, output, data }`.

| Group | Tools |
|---|---|
| Core shared helpers | `yxspec_swe_coding_batch` `yxspec_swe_coding_review` `yxspec_swe_gate_check` `yxspec_swe_implicit_coverage` `yxspec_swe_pipeline_state` `yxspec_swe_plan_io` `yxspec_swe_probe_interfaces` `yxspec_swe_probe_module_state` `yxspec_swe_protocol_extractor` `yxspec_swe_resolve_workspace` `yxspec_swe_scan_arch` `yxspec_swe_scan_changes` `yxspec_swe_shared_file_groups` `yxspec_swe_srs_lookup` `yxspec_swe_submodule_commit` `yxspec_swe_track_env` `yxspec_swe_transition` `yxspec_swe_yxspec_naming` |
| Analysis | `yxspec_swe_brief_domain_brief` `yxspec_swe_config_from_prd` `yxspec_swe_config_inject_implicit` `yxspec_swe_config_inject_ue` `yxspec_swe_config_split_tracks` `yxspec_swe_cross_track_gate` `yxspec_swe_dispatch_domain_parallel` `yxspec_swe_display_api_closure` `yxspec_swe_gen_signal_binding` `yxspec_swe_index_doc_anchor` `yxspec_swe_index_prd_parse` `yxspec_swe_merge_swr_merge` `yxspec_swe_shard_from_config` `yxspec_swe_uiue_fact_extract` `yxspec_swe_uiue_link_brief` `yxspec_swe_uiue_link_merge` `yxspec_swe_verify_swr_audit` |
| Architecture | `yxspec_swe_arch_brief_build` `yxspec_swe_arch_clq_gate` `yxspec_swe_arch_consistency_gate` `yxspec_swe_arch_freeze_stamp` `yxspec_swe_arch_impl_writeback` `yxspec_swe_arch_track_cfg` `yxspec_swe_contract_cross_module` `yxspec_swe_cr_stub_refill` `yxspec_swe_docgen_generate` `yxspec_swe_freeze_user_confirm` `yxspec_swe_gen_sw_arch` `yxspec_swe_if_contract_assert` `yxspec_swe_judge_needs_review` `yxspec_swe_mapping_shard_build` `yxspec_swe_mapping_shard_merge` `yxspec_swe_mapping_shard_parallel` |
| Architecture interface | `yxspec_swe_gen_if_mod_template` `yxspec_swe_if_index_aggregate` `yxspec_swe_if_index_check` `yxspec_swe_if_zone_assert` `yxspec_swe_ifmod_delta_parallel` `yxspec_swe_index_types_aggregate` `yxspec_swe_plan_shard_merge` `yxspec_swe_plan_shard_parallel` `yxspec_swe_registry_five_source` `yxspec_swe_uiue_api_extract` `yxspec_swe_uiue_mount_audit` `yxspec_swe_uiue_srs_align` |
| Coding planning | | `yxspec_swe_assemble_plan` `yxspec_swe_auto_resolve` `yxspec_swe_blocking_split` `yxspec_swe_check_irreversible` `yxspec_swe_check_params_schema` `yxspec_swe_collect_check` `yxspec_swe_dispatch_sliding_window` `yxspec_swe_init_index` `yxspec_swe_parse_confirmed_modules` `yxspec_swe_resolution_dialog` `yxspec_swe_resolution_group` `yxspec_swe_resolve_zero_block` `yxspec_swe_slice_registry_slice` |
| Coding execution | `yxspec_swe_build_check` `yxspec_swe_build_failure_records` `yxspec_swe_build_mcu_check` `yxspec_swe_build_size_report` `yxspec_swe_calc_max_tasks` `yxspec_swe_check_types` `yxspec_swe_check_undeclared_symbols` `yxspec_swe_freeze_interface_freeze` `yxspec_swe_freeze_interfaces` `yxspec_swe_inject_infra_slice` `yxspec_swe_remote_diag` `yxspec_swe_uiue_port` `yxspec_swe_validate_result` `yxspec_swe_wsl_toolchain_sync` |
| Coding verification | `yxspec_swe_verify_sequence` |
| PC verification | `yxspec_swe_build_pc_build_check` `yxspec_swe_check_imei_idle` `yxspec_swe_gate_coding_verify` `yxspec_swe_mqtt_classify` `yxspec_swe_pc_env_manager` `yxspec_swe_restore_close_out` `yxspec_swe_vp_plan_spawn` |
| Integration verification | `yxspec_swe_integration_brief_io` `yxspec_swe_integration_check` `yxspec_swe_integration_plan` `yxspec_swe_integration_scan` |
| Unit verification | `yxspec_swe_lcov_gate` `yxspec_swe_scope_scan` |
| MBD development | `yxspec_swe_check_build_coverage` `yxspec_swe_check_mbd_ready` `yxspec_swe_check_mbd_scope` `yxspec_swe_check_port_bridge` `yxspec_swe_gen_chart_table` `yxspec_swe_gen_chart_units` `yxspec_swe_gen_layout_units` `yxspec_swe_gen_rte_contract` `yxspec_swe_gen_rte_stub` `yxspec_swe_init_workspace` `yxspec_swe_matlab_lock` `yxspec_swe_mbd_arch` `yxspec_swe_mbd_gate` `yxspec_swe_mbd_slices` `yxspec_swe_plan_from_arch_gen_layout_units` `yxspec_swe_plan_from_arch_init_workspace` `yxspec_swe_plan_from_arch_slx_layout` `yxspec_swe_plan_from_arch_verify_lock` `yxspec_swe_slx_layout` `yxspec_swe_verify_lock` `yxspec_swe_verify_pc_mbd` |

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
- [Coding skill tools](../yxspec-coding-skills/README.md) — the existing fix-loop, release, and static-verify tools some flows reuse.
- [Tools subsystem](../../../docs/subsystems/tools.md) — the registration and execution pipeline these tools travel through.

-----

<a id="model-experience"></a>
## Model Experience

### YXSpec SWE-skill tool results

#### What the model sees

Each call returns one JSON object `{ exitCode, output, data }`: `exitCode` preserves the original script's process-style code (`0` success), `output` holds the printed lines, and `data` carries structured JSON when the script produces one.

#### Token effect

Zero direct tokens until a call. Each call adds one JSON result; most tools print compact summaries, while analysis, architecture, and audit reports occupy the size of the generated report.

#### KV Cache effect

Append-only. Every result is an ordinary addition to the Session log and rewrites neither the system prompt nor any earlier message, so provider cache reuse of the conversation so far survives.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Converted script bodies bypass per-file coverage** — the package's registration and execution routing are gated, while script and core bodies retain a coverage exclusion.
- **Python subprocess wrappers are retired** — converted modules run in-process, so the old `*_subprocess.py` entry points have no host-tool counterpart.
- **External toolchains remain external** — build, flash, simulator, and MCP operations still require the local toolchains the original scripts invoked.
- **Some Python duplicate helpers were removed** — shared helpers and duplicate script copies were replaced by the shared core modules under `src/core/`.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
