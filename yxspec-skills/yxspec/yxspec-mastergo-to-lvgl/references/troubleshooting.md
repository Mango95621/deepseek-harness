# Troubleshooting

Use this file when an MCP call fails or the Designer rejects an operation.

MCP tools are not terminal commands. If a shell reports that `mcp-invoke`, `trae-sandbox`, or a tool name such as `get_project_summary` is not recognized, stop immediately. Tell the user the AI tool did not load the registered MCP tools and must be reloaded or relaunched from `AI设计`.

## Repair Loop

1. Read the MCP error message carefully.
2. Re-query affected pages/components with `batch_get`, including `get_page_tree` or `get_component` requests as needed.
3. If the error mentions type, property, style, part, state, or children, include `get_component_type_spec` in the same `batch_get` call when another read is already needed.
4. Retry with one smaller corrected operation.
5. If the target is ambiguous or unsupported, ask the user.

## Common Issues

### Designer or AI Workspace Not Ready

If any MCP call returns `NO_PROJECT_OPEN`, `NOT_IN_WORKSPACE`, `AI_WORKSPACE_PATH_REQUIRED`, or `AI_WORKSPACE_MISMATCH`, stop immediately and do not call more tools.

Every MCP call must include `aiWorkspacePath` with the absolute path of the `.ai-workspace` folder currently opened in Cursor, Codex, TRAE, or TRAE CN. Tell the user to open the target project in LVGL UI Designer, enter the workspace, and launch Cursor, Codex, TRAE, or TRAE CN again from the toolbar `AI设计` entry so the chat runs inside the current project's `.ai-workspace` directory.

### Unknown Page or Component

Call `batch_get` with `list_pages` and `get_page_tree` requests. Use ids returned by MCP, not guessed ids.

### Unknown Component Type

Call `batch_get([{ "type": "list_component_types" }])`. Choose a supported type or ask the user to pick another design.

### Invalid or Duplicate Component Name

Read `component-naming.md`. Names must describe the component role, use only letters/numbers/underscore, start with a letter or underscore, be at most 50 characters, and be unique on the page. Use `batch_get` with `get_page_tree` to inspect existing names before retrying.

### Invalid or Duplicate Page Name

Read `page-naming.md`. Page names must describe the page purpose, use only letters/numbers/underscore, start with a letter or underscore, be at most 50 characters, and be unique in the project. Use `batch_get` with `list_pages` to inspect existing page names before retrying.

### Unknown Property or Style

Use `batch_get([{ "type": "get_component_type_spec", "componentType": componentType }])`. Use exact names from the runtime spec.

### Range Property Format (`primary_x`, `primary_y`, `INVALID_VALUE_TYPE`)

`Common/Range` properties require a JSON object:

```json
{ "min": 0, "max": 100 }
```

Do not pass `"1,6"`, `"0-100"`, or two numbers in one string. Read `mcp-tools.md` for the value-shape table.

If the `get_component_type_spec` result returns `mcpValueShape` / `mcpValueExample` for a property, follow that shape exactly in `update_component_property`.

### Wrong Property vs Style

If the field controls data or behavior, use `update_component_property`.

If the field controls visuals, use `update_component_style`.

### Unsupported Feature

Read `unsupported-features.md` and explain the limitation without trying to fake unsupported behavior.

### Invalid LVGL Symbol (`INVALID_LVGL_SYMBOL`)

`list`, `menu`, `win`, and `msgbox` extraData may reference built-in LVGL symbols only.

If `update_component_extra_data` returns `INVALID_LVGL_SYMBOL`, the symbol name is not supported (for example `USER`). Read `lvgl-symbols.md` or use `batch_get` with `get_component_type_spec` and use a name from `allowedLvglSymbols`.

- `list`: `items[].img_symbol` when `type` is `"symbol"`.
- `menu`: item `icon` when `icon_type` is `"symbol"`.
- `win`: `buttons[].icon`.
- `msgbox`: `header_buttons[].symbol`.
- Pass short names such as `CALL` or `HOME`, not `LV_SYMBOL_CALL` and not invented names.

### Chart Data Must Be Integers (`INVALID_CHART_DATA_INTEGER`)

LVGL chart series store `int32` values. If `update_component_extra_data` returns `INVALID_CHART_DATA_INTEGER`, rewrite chart `extraData.series` with whole numbers only.

- `linechart` / `barchart`: every `series[].data[]` entry must be an integer.
- `scatterchart`: every `series[].data.x[]` and `series[].data.y[]` entry must be an integer.
- Do not send decimals such as `78.6`. Scale (for example `786` with a wider `primary_y` range) or round to integers.
- Re-read the chart component spec before retrying.
