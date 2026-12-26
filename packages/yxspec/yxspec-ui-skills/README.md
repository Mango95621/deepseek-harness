---
description: "YXSpec UI toolchain skills: the MasterGo-to-LVGL and UI autotune script operations exposed as host tools."
kind: "package-reference"
---

# @deepseek-ai/dsh-yxspec-ui-skills

English | [中文](README.zh.md)

## Summary

Use `dsh-yxspec-ui-skills` to run the YXSpec UI toolchain skills' deterministic operations as host tools instead of skill-local Python scripts: MasterGo cutout staging, UIUE v4 document rebuilds, element and document audits, gates, LVGL Designer asset/page operations, resource mapping and handoff generation, and the UI autotune position pipeline. The tools keep the original scripts' inputs, files, messages, and exit-code behavior and return them as JSON. They activate only in a session whose project declares a YXSpec process.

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

Register the plugin beside the domain service and the UI-toolchain tools become available in sessions of a project that declares a YXSpec process.

### When to choose it

Choose it for any deployment that runs the YXSpec MasterGo-to-LVGL or UI autotune skills, because their step cells call these tools instead of vendoring Python scripts in each skill package. A deployment that never runs those skills has no use for it.

### Minimal configuration

```yaml
- id: yxspec-ui-skills
  name: '@deepseek-ai/dsh-yxspec-ui-skills'
```

The plugin accepts no configuration fields. It resolves paths relative to the calling agent's working directory.

### Tools

Each tool mirrors one converted CLI script and returns `{ exitCode, output, data }`.

| Tool | Covers |
|---|---|
| `yxspec_mastergo_asset_import_mcp` | Import LVGL Designer assets through the MCP bridge |
| `yxspec_mastergo_asset_dedup_cluster` | Cluster duplicate assets with per-cluster references |
| `yxspec_mastergo_asset_dedup_cross` | Detect cross-size duplicate asset candidates |
| `yxspec_mastergo_asset_dedup_plan` | Generate per-page asset path rewrite plans |
| `yxspec_mastergo_asset_dedup_scan` | Scan the asset library for in-library duplicates |
| `yxspec_mastergo_asset_dedup_usage` | List page usages for clustered duplicate assets |
| `yxspec_mastergo_asset_index_regen` | Rebuild the asset library index and degenerate census |
| `yxspec_mastergo_bulk_v4` | Bulk rebuild UIUE v4 documents from page images |
| `yxspec_mastergo_coverage_gap_audit` | Audit un-covered content gaps on page screenshots |
| `yxspec_mastergo_dedup_library_chain` | Run the chained asset library dedup workflow |
| `yxspec_mastergo_docgate_hard_gates` | Run the UI/UE document hard gates |
| `yxspec_mastergo_docgen_manifest_io` | Read and write generated document manifests |
| `yxspec_mastergo_docverify_uiue` | Verify documents against the UIUE artifact tree |
| `yxspec_mastergo_element_audit_five_checks` | Run the five-check element audit |
| `yxspec_mastergo_element_geometry_audit` | Audit element geometry against the manifest |
| `yxspec_mastergo_element_offset_audit` | Audit element position offsets in screenshots |
| `yxspec_mastergo_gen_mapping_table` | Generate the resource mapping table |
| `yxspec_mastergo_gen_transition_index` | Generate the UE transition index and reconciliation |
| `yxspec_mastergo_gen_ui_lvgl_handoff` | Generate the ui-lvgl handoff documents |
| `yxspec_mastergo_gen_ui_md` | Generate per-page UI Markdown from the page directory |
| `yxspec_mastergo_ink_diff` | Diff rendered ink against the expected image |
| `yxspec_mastergo_mapping_table_gen` | Drive mapping-table generation and handoff commands |
| `yxspec_mastergo_mcp_import_record` | Record and check MCP asset import operations |
| `yxspec_mastergo_page_build_mcp_batch` | Drive batched MCP page-build operations |
| `yxspec_mastergo_page_build_record` | Record and check MCP page-build operations |
| `yxspec_mastergo_rebuild_v4` | Drive v4 tree, screen, bulk, and unpremultiply rebuild commands |
| `yxspec_mastergo_redundancy_audit` | Audit redundant elements in page manifests |
| `yxspec_mastergo_render_diff_composite` | Render diff composite reports for verification |
| `yxspec_mastergo_screen_dedup` | Classify duplicate or degenerate screens |
| `yxspec_mastergo_stage_mastergo_assets` | Stage cutout-package PNGs into the 1x asset set |
| `yxspec_mastergo_staging_mastergo` | Drive staging and import-list operations for a cutout package |
| `yxspec_mastergo_state_visibility_audit` | Audit screen state-visibility manifests |
| `yxspec_mastergo_uiue_gate` | Run the single-page UIUE gate |
| `yxspec_mastergo_uiue_gate_scan` | Run the library-wide UIUE gate scan |
| `yxspec_mastergo_uiue_verify` | Verify UIUE document assembly and health checks |
| `yxspec_mastergo_verify_render` | Verify rendered screenshots against staged assets |
| `yxspec_autotune_closed_loop` | Drive the UI autotune closed loop |
| `yxspec_autotune_specgen_multi_channel` | Drive multi-channel autotune spec generation |
| `yxspec_autotune_ui_pos_detect` | Detect UI positions from screenshots or dumps |
| `yxspec_autotune_ui_pos_diff` | Diff detected positions against the spec |
| `yxspec_autotune_ui_pos_fix` | Apply position fixes from deviations |
| `yxspec_autotune_ui_pos_spec` | Generate or validate the UI position spec |

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The plugin declares `inject = ['tools', 'workingDirectory', 'workspaceRegistry']` and registers one `defineTool` definition per converted CLI script under the same YXSpec project guard as `yxspec-step`. Each tool resolves the calling agent's working directory and delegates to a module under `src/scripts/`.

Shared library modules (`asset-metrics.ts`, `unpremultiply-crop.ts`, `v4-lib.ts`) are converted alongside the CLI scripts and imported by their consumers. Image operations use the `sharp` dependency and YAML parsing uses `yaml`; no Python process is spawned.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin identity, injection, and the `apply` entry |
| [`src/tools.ts`](src/tools.ts) | Tool registration and working-directory resolution |
| [`src/scripts/`](src/scripts/) | Converted UI-toolchain scripts and internal libraries |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [YXSpec subsystem](../../../docs/subsystems/yxspec.md) — the stage model these skills belong to.
- [Skill runtime](../yxspec-skill-runtime/README.md) — the shared step-protocol tools these skills use.
- [UIUE parse tools](../yxspec-uiue-parse/README.md) — the UIUE parse skill's tool package.
- [Tools subsystem](../../../docs/subsystems/tools.md) — the registration and execution pipeline these tools travel through.

-----

<a id="model-experience"></a>
## Model Experience

### YXSpec UI-toolchain tool results

#### What the model sees

Each call returns one JSON object `{ exitCode, output, data }`: `exitCode` preserves the original script's process-style code (`0` success), `output` holds the printed lines, and `data` is `null` for these tools.

#### Token effect

Zero direct tokens until a call. Each call adds one JSON result; most tools print compact summaries, while audit, gate, and handoff reports occupy the size of the generated report.

#### KV Cache effect

Append-only. Every result is an ordinary addition to the Session log and rewrites neither the system prompt nor any earlier message, so provider cache reuse of the conversation so far survives.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Image math uses sharp rather than Pillow/NumPy** — resampling, compositing, and SSD scores match the scripts' formulas, with small numerical differences possible.
- **Converted script bodies bypass per-file coverage** — the package's registration and execution routing are gated, while script transformations retain focused fixture suites and a coverage exclusion.
- **LVGL Designer and MCP remain external** — asset import and page-build tools still require the Designer installation, bridge port, and MCP endpoint the scripts used.
- **Official resize-image.py is not executed** — cutout staging resizes with sharp to the manifest's 1x dimensions; the legacy reference copy was retired.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
