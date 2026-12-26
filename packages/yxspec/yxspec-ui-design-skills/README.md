---
description: "YXSpec UI design skills: LVGL design replica, UI LVGL, visual workbench, and UI asset family script operations exposed as host tools."
kind: "package-reference"
---

# @deepseek-ai/dsh-yxspec-ui-design-skills

English | [中文](README.zh.md)

## Summary

Use `dsh-yxspec-ui-design-skills` to run the YXSpec UI design skills' deterministic operations as host tools instead of skill-local Python scripts: LVGL design replica image comparison and slicing, UI binding and gate checks, visual workbench HTML/EEZ/board generation, and UI asset family and dedupe analysis. The tools keep the original scripts' inputs, files, messages, and exit-code behavior and return them as JSON. They activate only in a session whose project declares a YXSpec process.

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

Register the plugin beside the domain service and the ui-design-skill tools become available in sessions of a project that declares a YXSpec process.

### When to choose it

Choose it for any deployment that runs the YXSpec LVGL design replica, UI LVGL, visual workbench, or UI asset family skills, because their step cells call these tools instead of vendoring Python scripts in each skill package. A deployment that never runs those skills has no use for it.

### Minimal configuration

```yaml
- id: yxspec-ui-design-skills
  name: '@deepseek-ai/dsh-yxspec-ui-design-skills'
```

The plugin accepts no configuration fields. It resolves paths relative to the calling agent's working directory.

### Tools

Each tool mirrors one converted CLI script or merged script family and returns `{ exitCode, output, data }`.

| Group | Tools |
|---|---|
| LVGL design replica | `yxspec_ui_design_approx_ingest` `yxspec_ui_design_contact_sheet` `yxspec_ui_design_diffregions` `yxspec_ui_design_downscale_2x` `yxspec_ui_design_find_image` `yxspec_ui_design_ink_boxes` `yxspec_ui_design_label_fit` `yxspec_ui_design_normalize_slices` `yxspec_ui_design_postfix_semantic_names` `yxspec_ui_design_refcheck` |
| UI LVGL | `yxspec_ui_design_binding_registry_anchor` `yxspec_ui_design_freshness_stale_report` `yxspec_ui_design_gatecheck_nine_gates` `yxspec_ui_design_match_evidence` `yxspec_ui_design_probe_designer_caps` `yxspec_ui_design_triggers_extract` |
| Visual workbench | `yxspec_ui_design_board` `yxspec_ui_design_eez_project` `yxspec_ui_design_simulator` |
| UI asset dedupe | `yxspec_ui_design_dedupe` |
| UI family | `yxspec_ui_design_family` |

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

### YXSpec ui-design-skill tool results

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
