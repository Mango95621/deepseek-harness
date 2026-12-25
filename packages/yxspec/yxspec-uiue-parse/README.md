---
description: "UIUE parse tools: the deterministic MasterGo enumeration, export, and UI/UE artifact operations of the UIUE parse skill, exposed as host tools."
kind: "package-reference"
---

# @deepseek-ai/dsh-yxspec-uiue-parse

English | [中文](README.zh.md)

## Summary

Use `dsh-yxspec-uiue-parse` to run the UIUE parse skill's deterministic operations as host tools instead of Python and Node scripts: MasterGo tree enumeration, export, and topology probes over the Chrome DevTools Protocol, plus the index, naming, audit, clarification write-back, and completion-card operations over `project/inputs/parsed_ui_ue` and `project/runtime/uiue-parse`. Every tool keeps the original script's arguments, output files, messages, and exit-code semantics and returns them as JSON. The tools activate only in a session whose project declares a YXSpec process.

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

Register the plugin beside the domain service and the tools become available in sessions of a project that declares a YXSpec process.

### When to choose it

Choose it for any deployment that runs the UIUE parse skill, because the skill's step cells call these tools rather than checking out the original scripts. The tools read and write the same workspace files the scripts did — MasterGo enumeration and export over a local Chrome debugging port, and the UI/UE corpus, index, clarification, and completion state under the project tree — so a run leaves the same artifacts on disk. A deployment that never runs the UIUE parse skill has no use for it.

### Minimal configuration

```yaml
- id: yxspec-uiue-parse
  name: '@deepseek-ai/dsh-yxspec-uiue-parse'
```

The plugin accepts no configuration fields. It resolves paths relative to the calling agent's working directory, the same way the scripts resolved them against the working directory they were run from.

### Tools

Each tool mirrors one script from the UIUE parse skill and returns `{ exitCode, output, data }`: the exit code the script would have returned, the lines the script printed, and the structured JSON payload where one exists.

| Tool | Covers |
|---|---|
| `uiue_enum_prefix_tree` | Enumerate the MasterGo container tree into `prefix_tree.json` over CDP |
| `uiue_naming` | Derive delivery names and the node-count baseline, and write the three glue files |
| `uiue_corpus_rebuild` | Rebuild the UI/UE corpus and skeleton tree from the export root behind the overwrite guard |
| `uiue_export_api` | Export every screen's elements, slices, and hero image over CDP |
| `uiue_reconcile` | Reconcile export counts against the tree baseline and run the completeness gates |
| `uiue_topo_qa` | Run the read-only topology probe and derive the move list |
| `uiue_topo_fix` | Apply the topology move list over CDP, dry-run unless `apply` is set |
| `uiue_domain_doc` | Write the domain-level `_大仓说明.md` documents |
| `uiue_index_rebuild` | Rebuild `总览.md` and the README counts from the corpus on disk |
| `uiue_rename_apply` | Apply the delivery-name migration plan |
| `uiue_verify_live` | Capture the live-truth snapshot from MasterGo over CDP |
| `uiue_fix_coords` | Write the answered coordinates back into the corpus |
| `uiue_fix_residue` | Rebuild residue and fix screen-level leftovers |
| `uiue_doc_normalize` | Normalize the generated UI/UE documents |
| `uiue_doc_sync` | Check six-way consistency and write the write-back report |
| `uiue_verify_ui` | Reconcile the corpus against the enumerated tree |
| `uiue_final_audit` | Audit the corpus against the live-truth snapshot |
| `uiue_complete` | Check the completion gates and write `.uiue_state.json` |
| `uiue_state_card` | Run the verification and write the completion state card |
| `uiue_nn_name` | Lower-level naming operation behind `uiue_naming` |
| `uiue_rebuild_ui` | Lower-level corpus rebuild behind `uiue_corpus_rebuild` |
| `uiue_check_complete` | Check exported element completeness |
| `uiue_recheck` | Recheck out-of-bounds elements and missing slices |
| `uiue_topo_check` | Read-only topology probe behind `uiue_topo_qa` |
| `uiue_cdp_browser` | Check or drive the MasterGo browser over CDP |
| `uiue_credential_pat_link` | Acquire credentials from a MasterGo file link and PAT |
| `uiue_font_note_backfill` | Backfill font notes into the corpus |
| `uiue_gatecheck_toolchain` | Run the UIUE parse toolchain gate checks |
| `uiue_export_variants` | Export variant frames over CDP |
| `uiue_purge_hidden` | Purge hidden items from the parsed corpus |
| `uiue_migrate_zh_dirs` | Migrate Chinese board directory names |
| `uiue_note_join` | Join screen annotations into delivery metadata |
| `uiue_parsed_supplement` | Apply parsed-corpus supplements |
| `uiue_supplement_reverse_check` | Check supplement coverage against reverse design |
| `uiue_supplement_apply` | Apply supplement updates to the corpus |
| `uiue_ue_coverage_report` | Generate the UE coverage report |
| `uiue_ue_slim_migrate` | Migrate UE documents to the slim structure |
| `uiue_ue_variant_asset_coverage` | Report variant asset coverage for UE documents |
| `uiue_ue_wave_accept` | Accept a UE wave migration |
| `uiue_vnext_build` | Build the vNext UE skeleton |
| `uiue_variants_link` | Link variant assets into the corpus |

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The plugin declares `inject = ['tools', 'workingDirectory', 'workspaceRegistry']` and registers each converted script as a `defineTool` definition under the `uiue_*` names above. Every registration carries the same activation guard as `yxspec-step`: `sessionDeclaresYxspecProcess` reads the project's `yxspec.json`, so a session in a project that declares no YXSpec process never sees these schemas.

Each tool resolves its working directory from `ctx.workingDirectory.get(agent.session)` and passes it to the converted module as `ScriptContext.cwd`, together with the call's abort signal. The modules import only Node built-ins, keep the scripts' input validation, file outputs, message text, and exit-code mapping, and return the three-field result object.

The operations that talk to MasterGo share one Chrome DevTools Protocol connection helper that lists targets on the debugging port, picks the `/file/` page, opens its WebSocket, and evaluates the page-side probe source; the page-side probes stay plain JavaScript strings so they remain self-contained when injected.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin identity, injection, and the `apply` entry |
| [`src/tools.ts`](src/tools.ts) | Tool registration, the YXSpec project guard, and working-directory resolution |
| [`src/scripts/types.ts`](src/scripts/types.ts) | The `ScriptContext` and `ScriptResult` contracts shared by the converted modules |
| [`src/scripts/cdp.ts`](src/scripts/cdp.ts) | CDP target discovery, WebSocket evaluation, and response helpers |
| [`src/scripts/`](src/scripts/) | One module per converted UIUE parse operation |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [YXSpec subsystem](../../../docs/subsystems/yxspec.md) — the stage model these tools' skill belongs to.
- [Step driver](../yxspec-step/README.md) — the tools that advance a gated flow and every other guarded YXSpec tool.
- [Tools subsystem](../../../docs/subsystems/tools.md) — the registration and execution pipeline these tools travel through.
- [UIUE parse skill](../../../yxspec-skills/yxspec/yxspec-uiue-parse/SKILL.md) — the skill cells that invoke these tools.

-----

<a id="model-experience"></a>
## Model Experience

### UIUE parse tool results

#### What the model sees

Each call returns one JSON object `{ exitCode, output, data }`: `exitCode` is the original script's process-style exit code (`0` success), `output` holds the lines the script printed joined by newlines, and `data` carries the structured payload when the script produced one and `null` otherwise. Successful calls with large JSON reports return that report in `data`; the same payload is also the content the original script wrote to disk where it wrote a file.

#### Token effect

Zero direct tokens until a call. Each call then adds one JSON result whose size is bounded by the report the operation produces; a full export run's summary is small while a corpus audit can return a large report. Nothing here is prepended to a request.

#### KV Cache effect

Append-only. Every result is an ordinary addition to the Session log and rewrites neither the system prompt nor any earlier message, so provider cache reuse of the conversation so far survives. Repeated calls add new blocks rather than modifying earlier ones.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Tool surface is not reduced per step** — all registered tools carry the same project guard, so a session in a YXSpec project sees every UIUE parse tool rather than only the step's subset.
- **Bash wrappers for recording remain scripts** — the ledger, snapshot, and fault-capture steps still run the skill's own scripts; only the deterministic UIUE parse operations are host tools.
- **CDP tools need a reachable debug port** — enumeration, export, live-truth capture, and topology operations require the local Chrome instance with the MasterGo `/file/` page; without it they return the script's non-zero exit code and message.
- **Results are returned once** — progress lines printed during a long export arrive together with the final result rather than streaming.
- **Working directory comes from the session** — a tool call outside an agent session falls back to the host process working directory, so relative paths then resolve against the deployment's launch directory.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
