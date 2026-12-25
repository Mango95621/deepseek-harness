# MCP Tools

Use this file when you need exact tool names and parameters.

Every tool call listed below must also include `aiWorkspacePath`, the absolute path of the `.ai-workspace` folder currently opened in Cursor, Codex, TRAE, or TRAE CN. If the Designer rejects the call with `AI_WORKSPACE_PATH_REQUIRED` or `AI_WORKSPACE_MISMATCH`, stop and tell the user to relaunch the AI tool from `AI设计`.

These are registered MCP tools, not terminal commands. Do not run `mcp-invoke`, `trae-sandbox`, or a tool name such as `get_project_summary` in the shell. If the MCP tools are not available in the AI tool UI, stop and tell the user to reload or relaunch Cursor/Codex/TRAE/TRAE CN from `AI设计`.

## Public Tool Surface

Cursor only exposes the coarse-grained MCP entry points below:

- `get_editor_state`
- `batch_get`
- `batch_update`
- `update_component`
- `add_component_tree`
- `get_current_page_screenshot`
- `create_image_asset`

Other read/write operations such as `get_page_tree`, `get_component`, event operations, `add_component`, `update_component_property`, `update_component_style`, and page actions are internal operation types. Use them through `batch_get.requests[].type` or `batch_update.operations[].type`, not as standalone public tool calls.

AI change transactions are automatic. The first write opens a transaction, following writes keep accumulating into the same pending change set, and the Designer keeps showing save/discard controls until the user accepts or reverts the accumulated AI changes. Do not call task boundary tools.

## Editor State Tool

- `get_editor_state(pageId?, includeComponentTypes?, includeSpecs?, componentTypes?, includeAssets?)` - coarse-grained snapshot for the current or target page. Prefer this as the first read for a design task. It returns project summary, page tree, selected component, component type summaries, optional full specs, optional assets, and current MCP constraints.

Defaults keep the response compact: `includeComponentTypes` is true, `includeSpecs` and `includeAssets` are false. When you need full specs, pass `includeSpecs: true` with a focused `componentTypes` list (max 12). If `componentTypes` is omitted, the Designer infers specs from the page's existing component types plus common base types.

## Batch Tools

Prefer `get_editor_state` for the first read. Use `batch_get` for precise follow-up reads in the current task phase. This does not mean one `batch_get` or one `batch_update` per conversation: split batches by page, UI region, component family, dependency chain, or verification step.

Strict write limit for multiple pages: a `batch_update` must not contain operations that create, populate, style, or update more than one page. If a task spans multiple pages, make one `batch_update` for the first page, then another `batch_update` for the next page, and continue page by page. Do not send all pages' data in one batch.

Runtime limits: a `batch_update` is no longer bounded by operation count. The practical bounds are payload size (up to 256KB) and a server-side execution time budget (about 45s). Operation count keeps only a high safety guard (300). Use coarse-grained operations to do more per call: `update_component` sets many properties/styles/extraData on one component at once, and `add_component_tree` creates a parent plus nested children in one operation. If the Designer returns `timedOut`/`BATCH_PARTIAL_TIMEOUT`, the executed changes are already kept — start a new `batch_update` from the returned `pendingFrom` index. If it returns `BATCH_UPDATE_PAYLOAD_TOO_LARGE` or `BATCH_UPDATE_MULTI_PAGE_FORBIDDEN`, split the work by page or area and retry.

- `batch_get(requests)` - run multiple related read operations in order. Request `type` supports `get_editor_state`, `get_project_summary`, `list_pages`, `get_page_tree`, `get_component`, `get_current_page_screenshot`, `list_component_types`, `get_component_type_spec`, `list_assets`, `get_i18n_config`, `list_i18n_texts`, `list_event_types`, `list_event_action_types`, `list_events`, `list_animations`, and `get_animation`. `get_component_type_spec` supports up to 12 specs per call and total response is capped below Cursor's 512KB MCP response limit. Keep each call focused; call it again when later work needs a different page, region, component set, spec set, or event target.
- `batch_update(operations, mode?)` - run grouped write operations in order. Operation `type` supports `update_component`, `add_component_tree`, `switch_page`, page tools, component tools, i18n tools, event tools, `upsert_timeline_animation`, and `delete_timeline_animation` listed below. Prefer `update_component` and `add_component_tree` to keep operation count low. Default `mode` is `stop_on_error`; use `continue_on_error` or `continue` only when operations are independent. For multi-page work, each call may target only one page, except project-level i18n resource/font operations such as `apply_i18n_font_scheme`.

`batch_update` supports references inside one batch. Set `ref` on an operation that returns `componentWid` or `pageId` (including the root of an `add_component_tree`), then use `componentRef`, `parentRef`, or `pageRef` in later operations.

Suggested batch size: keep most batches to the next logical step, usually one page area or one component group. Split the batch before expensive reads such as large `get_page_tree` results, many `get_component` requests, many `get_component_type_spec` requests, or before/after visual screenshot validation. Always split writes at page boundaries; a batch that writes two pages is invalid. The Designer coalesces a `batch_update` into one redraw, so making a larger batch does not reduce redraw work beyond that single batch.

## Read Operation Types

Use these through `batch_get(requests)`, except `get_current_page_screenshot` which is exposed as a standalone public tool for visual verification.

- `get_project_summary`
- `list_pages`
- `get_page_tree(pageId)`
- `get_component(componentWid, pageId?)`
- `get_current_page_screenshot()`
- `list_component_types`
- `get_component_type_spec(componentType)`
- `list_assets`
- `get_i18n_config`
- `list_i18n_texts(keyword?, languageCode?, offset?, limit?)`
- `list_event_types(targetType?)` — `targetType` is `component` or `page`; defaults to `component`
- `list_event_action_types()`
- `list_events(targetId, pageId?)`
- `list_animations()`
- `get_animation(animationId)`
- `create_image_asset(name, imagePath, targetWidth, targetHeight, targetComponentWid?, purpose?)` is a standalone public write tool for importing generated PNG assets.

## Page Operation Types

Read `page-naming.md` before custom page names.

Use these through `batch_update(operations)`.

- `switch_page(pageId)`
- `add_page(name?)` — optional `name` must be unique project-wide, letters/numbers/underscore only, start with letter or underscore, max 50 characters; omit to auto-generate `page_N`
- `delete_page(pageId)`
- `rename_page(pageId, name)` — same naming rules as `add_page`
- `duplicate_page(pageId, insertAfter?)`
- `set_start_page(pageId)`
- `update_page_style(pageId?, part?, state?, property, value)`

## Component Operation Types

Coarse-grained (public tools and `batch_update` operation types; preferred for multi-change edits, one redraw):

- `update_component(componentWid, pageId?, properties?, styles?, extraData?, extraDataPatches?)` — set many changes on one component at once. `properties` is `{ name: value }`; `styles` is `[{ part?, state?, property, value }]`; `extraData` replaces extraData; `extraDataPatches` is `[{ path, value }]`. Provide at least one of them. Equivalent to several `update_component_property` / `update_component_style` / `update_component_extra_data` calls but with one redraw.
- `add_component_tree(tree, pageId?, parentId?)` — create a component and its descendants in one call. `tree` is a node `{ componentType, name, x?, y?, ref?, properties?, styles?, extraData?, extraDataPatches?, children? }`; each child uses the same shape and is attached under its parent automatically. A node `ref` can be referenced by a later node's `parentRef` (within `batch_update`).

Safety behavior: coarse-grained component tools validate every property/style/extraData update before writing. Unsupported schema fields (`INVALID_COMPONENT_PROPERTY`, `INVALID_STYLE_PART`, `INVALID_STYLE_STATE`, `INVALID_STYLE_PROPERTY`) are skipped and returned as `UNSUPPORTED_SCHEMA_FIELD_SKIPPED` warnings; they are not written to the project. Value-shape errors, extraData validation errors, missing components, invalid refs, invalid children, and other structural errors still stop the operation to protect project data.

Fine-grained internal operation types (use through `batch_update`, not as standalone public tools):

- `add_component(componentType, name, pageId?, parentId?, x?, y?, tabIndex?, tileId?, menuItemId?)` — `name` must be unique within the page, letters/numbers/underscore only, start with letter or underscore, max 50 characters
- `delete_component(componentWid, pageId?)`
- `update_component_property(componentWid, pageId?, property, value)`
- `update_component_style(componentWid, pageId?, part?, state?, property, value)`
- `update_component_extra_data(componentWid, pageId?, extraData?, path?, value?)`
- `move_component(componentWid, pageId?, parentId?, newIndex?)`
- `reparent_component(componentWid, pageId?, parentId?, newIndex?)`

## I18n Operation Types

Use i18n operations when the user asks for non-English text, multi-language resource keys, translations, or language switching. Read `i18n-guidelines.md` first and follow it for language/font eligibility, non-Chinese/non-English font confirmation, language switch UI, and multilingual verification. Do not simulate language switching by changing many labels with `modify_property`; bind text fields to i18n keys and add real `switch_language` events.

Read operation types through `batch_get(requests)`:

- `get_i18n_config()` — returns `enableI18n`, `defaultLanguage`, configured `languages`, `texts`, `fontSchemes`, Designer `supportedLanguages`, current `availableFonts`, default fonts, `autoFontLanguages`, `languagesRequiringFontSelection`, and `recommendedLanguageFontBindings`.
- `list_i18n_texts(keyword?, languageCode?, offset?, limit?)` — paged search for keys/translations. `languageCode`, if provided, must already be configured.

Write operation types through `batch_update(operations)`:

- `add_i18n_language(languageCode, fontName?, setAsDefault?, enableI18n?)` — adds or confirms a language and initializes existing keys with empty translations. `enableI18n` defaults to true. See `i18n-guidelines.md` for when `fontName` is required and how to handle `LANGUAGE_FONT_SELECTION_REQUIRED` / `languagesRequiringFontSelection`.
- `upsert_i18n_text(key, translations, overwrite?, allowIncomplete?)` — creates or updates an i18n key. `translations` is `{ "zh_CN": "文本", "en_US": "Text" }`; every language code must already exist and pass the font confirmation rules in `i18n-guidelines.md`. For AI design, leave `allowIncomplete` false so MCP rejects keys missing translations for any configured language. Existing non-empty translations are preserved unless `overwrite` is true.
- `set_default_language(languageCode)` — sets the default language; the language must already exist.
- `bind_component_i18n_text(componentWid, pageId?, fieldType, key, property?, extraDataPath?)` — binds a component field to an existing i18n key. For normal properties use `fieldType: "property"` and `property: "text"`. For extraData entries use `fieldType: "extraData"` and `extraDataPath`, for example `items[0].text`; MCP sets the matching `*_i18nEnabled` flag when possible.
- `apply_i18n_font_scheme(scope?, pageId?, schemeId?, includeExtraData?)` — applies an i18n font scheme to text-capable components. `scope` is `current_page`, `page`, or `project`/`all_pages`; default is current page unless `pageId` is provided. `schemeId` defaults to `inherit`, which writes `scheme:inherit` and uses each language's default font binding. For multi-page multilingual UI, use `scope: "project"` or call it once per page so Chinese and other languages render with the correct font on every page.

Language validation rule: before `upsert_i18n_text` or `switch_language`, call `get_i18n_config` and follow `i18n-guidelines.md`.

AI multi-language workflow:

Follow `i18n-guidelines.md`. It is the source of truth for first reads, language support, font confirmation, translations, font schemes, language switch UI (including language-name labels that follow the current UI language script), events, and verification.

## Event Operation Types

Read `events-guidelines.md` before adding, updating, or removing events. Do not edit `events` arrays directly.

Use these read operation types through `batch_get(requests)`:

- `list_event_types(targetType?)` — returns event types for `component` or `page`.
- `list_event_action_types()` — returns MCP-supported action types and parameter schemas.
- `list_events(targetId, pageId?)` — lists events attached to a component or page. `targetId` may be a component wid, page wid, or page name.

Use these write operation types through `batch_update(operations)`:

- `add_event(targetId, pageId?, eventType, actionType, actionParams, description?, enabled?)`
- `update_event(targetId, eventId, pageId?, eventType?, actionType?, actionParams?, description?, enabled?)`
- `remove_event(targetId, eventId, pageId?)`

MCP currently supports only these event action types:

- `navigate_page`
- `modify_property`
- `modify_style`
- `trigger_animation`
- `switch_language`

Do not use `call_function` or `custom_code` unless `list_event_action_types` returns them.

For `switch_language`, `actionParams` must be `{ "targetLanguage": "zh_CN", "refreshPage": false }`. The target language must already exist in `get_i18n_config().languages`; MCP rejects missing languages with `LANGUAGE_NOT_CONFIGURED`.

## Timeline Animation Operation Types

Read `animations-guidelines.md` before creating, updating, or deleting timeline animations.

Use these read operation types through `batch_get(requests)`:

- `list_animations()` — returns project timeline animation summaries plus supported property/path names.
- `get_animation(animationId)` — returns one full timeline animation. `animationId` may be an animation id or name.

Use these write operation types through `batch_update(operations)`:

- `upsert_timeline_animation(name, keyframes, animationId?, description?, testComponentId?, transition?)` — create or replace a whole timeline animation in one call. Omit `animationId` to create; provide `animationId` to update by id; if `animationId` is omitted and `name` already exists, the existing animation is replaced.
- `delete_timeline_animation(animationId)` — delete by animation id or name.
- `add_keyframe(animationId, timeMs, properties?, easing?)` — append one keyframe.
- `update_keyframe(animationId, keyframeId, timeMs?, properties?, easing?)` — patch one keyframe. Provide at least one of `timeMs`, `properties`, or `easing`.
- `remove_keyframe(animationId, keyframeId)` — delete one keyframe.
- `update_timeline_animation_meta(animationId, name?, description?, testComponentId?, transition?)` — update animation metadata without replacing all keyframes.

Timeline animation writes are project-level and do not count toward the one-page-per-batch page write limit.

`get_editor_state` also returns `animations` summaries and `animationAudit` for project-wide animation checks.

Example: fade in a panel on page load:

```text
batch_get([{ "type": "list_animations" }])
batch_update([
  {
    "type": "update_component",
    "componentWid": "header_panel",
    "styles": [{ "part": "main", "state": "default", "property": "opa", "value": 0 }]
  },
  {
    "type": "upsert_timeline_animation",
    "name": "header_fade_in",
    "testComponentId": "header_panel",
    "transition": { "path": "ease_out", "repeatCount": 1 },
    "keyframes": [
      {
        "timeMs": 500,
        "easing": "ease_out",
        "properties": [{ "propertyName": "opa", "value": 255 }]
      }
    ]
  },
  {
    "type": "add_event",
    "targetId": "home",
    "pageId": "home",
    "eventType": "LV_EVENT_SCREEN_LOADED",
    "actionType": "trigger_animation",
    "actionParams": {
      "animationId": "header_fade_in",
      "targetComponentId": "header_panel",
      "repeatCount": 1,
      "reverse": false
    }
  }
])
batch_get([
  { "type": "list_animations" },
  { "type": "list_events", "targetId": "home", "pageId": "home" }
])
```

Example: click a button to navigate to another page:

```text
batch_get([
  { "type": "list_event_types", "targetType": "component" },
  { "type": "list_event_action_types" },
  { "type": "list_events", "targetId": "settings_btn", "pageId": "home" }
])
batch_update([
  {
    "type": "add_event",
    "targetId": "settings_btn",
    "pageId": "home",
    "eventType": "LV_EVENT_CLICKED",
    "actionType": "navigate_page",
    "actionParams": {
      "targetPageId": "settings",
      "animated": true,
      "animationType": "move_left",
      "duration": 300
    },
    "description": "Open settings page"
  }
])
batch_get([{ "type": "list_events", "targetId": "settings_btn", "pageId": "home" }])
```

## Common Call Patterns

Initial inspection with focused batch_get:

```text
batch_get([
  { "type": "get_project_summary" },
  { "type": "get_page_tree", "pageId": pageId },
  { "type": "list_component_types" },
  { "type": "get_component_type_spec", "componentType": "button" }
])
```

Grouped updates with focused batch_update:

```text
batch_update([
  { "type": "update_component_property", "componentWid": titleWid, "pageId": pageId, "property": "text", "value": "Settings" },
  { "type": "update_component_style", "componentWid": titleWid, "pageId": pageId, "part": "main", "state": "default", "property": "text_color", "value": "#ffffffff" }
])
```

Add and refine a component in one batch:

```text
batch_update([
  { "type": "add_component", "ref": "submit", "componentType": "button", "name": "submit_btn", "pageId": pageId, "parentId": parentWid, "x": 20, "y": 120 },
  { "type": "update_component_property", "componentRef": "submit", "pageId": pageId, "property": "text", "value": "Submit" },
  { "type": "update_component_style", "componentRef": "submit", "pageId": pageId, "part": "main", "state": "default", "property": "bg_color", "value": "#2196f3ff" }
])
```

Coarse-grained single-component update (preferred over many small ops):

```text
batch_update([
  {
    "type": "update_component",
    "componentWid": titleWid,
    "pageId": pageId,
    "properties": { "text": "Settings", "width": 200 },
    "styles": [
      { "property": "text_color", "value": "#ffffffff" },
      { "part": "main", "state": "default", "property": "bg_color", "value": "#ffffff00" }
    ]
  }
])
```

Coarse-grained nested create (a card with children in one operation):

```text
batch_update([
  {
    "type": "add_component_tree",
    "ref": "card",
    "pageId": pageId,
    "tree": {
      "componentType": "obj",
      "name": "status_card",
      "x": 16, "y": 16,
      "styles": [{ "property": "bg_color", "value": "#1e2630ff" }, { "property": "radius", "value": 12 }],
      "children": [
        { "componentType": "label", "name": "card_title", "x": 12, "y": 10, "properties": { "text": "Status" } },
        { "componentType": "label", "name": "card_value", "x": 12, "y": 40, "properties": { "text": "OK" }, "styles": [{ "property": "text_color", "value": "#4caf50ff" }] }
      ]
    }
  }
])
```

If a `batch_update` returns `timedOut: true`, read `pendingFrom` and continue the remaining operations in a new `batch_update`; the executed changes are already applied.

Component selection guard:

```text
batch_get([
  { "type": "list_component_types" },
  { "type": "get_component_type_spec", "componentType": chosenType }
])
Choose the most specific semantic component. Use label only for plain static text.
Never use label groups to imitate supported widgets such as digitalclock, calendar, table, simple built-in list, buttonmatrix, dropdown, roller, msgbox, menu, tabview, tileview, chart variants, scale, qrcode, barcode, keyboard, textarea, bar, slider, switch, checkbox, image, or animimg.
Do not choose `list` merely because the user says "list". Use `list` only for simple uniform text/symbol/image rows supported by `extraData.items`. For custom cells, card rows, mixed controls, right-side values/actions, or highly styled scrollable lists, use an `obj` scroll container with child row `obj` containers and semantic child widgets.
add_component(chosenType, "meaningful_name", pageId, parentId?, x?, y?)
```

Read `component-naming.md` for naming rules before adding components.

`update_component_property` value shapes:

| Property type | MCP `value` shape | Wrong examples |
| --- | --- | --- |
| `Common/Number` | JSON number | `"30"`, `"1,6"` |
| `Common/Boolean` | JSON boolean | `"true"` |
| `Common/Range` | JSON object `{ "min": number, "max": number }` | `"1,6"`, `"0-100"`, two separate property calls for min/max |
| `Common/String` / `Common/Enum` | JSON string | — |
| `LVGL/Color` | `#RRGGBB` or `#RRGGBBAA` string | — |

Chart axis example:

```text
batch_update([
  { "type": "update_component_property", "componentWid": "page_1_chart", "pageId": "page_1", "property": "primary_x", "value": { "min": 0, "max": 30 } },
  { "type": "update_component_property", "componentWid": "page_1_chart", "pageId": "page_1", "property": "primary_y", "value": { "min": 0, "max": 100 } },
  { "type": "update_component_property", "componentWid": "page_1_chart", "pageId": "page_1", "property": "point_count", "value": 30 }
])
```

`primary_x` / `primary_y` are single Range properties. Do not split them into comma strings or into `div_line_count_x` / `div_line_count_y` unless you intend to change grid line counts.

Data-driven content:

Use `update_component_extra_data` for built-in structures such as table cells, simple list/menu rows, dropdown/roller options, buttonmatrix labels, chart series, calendar highlights, tabview/tileview pages, and msgbox buttons. Do not recreate these structures from standalone `label`, `button`, or `obj` components when the built-in data model fits the requested UI.

Exception: built-in `list` supports fixed row structures only. For custom scrollable rows, do not force the design into `list`; use an `obj`-based scrollable list structure.

Chart series rule: for `linechart`, `barchart`, and `scatterchart`, every numeric point in `extraData.series` must be an **integer** (`int32`). Do not send decimals such as `78.6`. Scale values (for example `786` with a wider Y axis) or round to integers. MCP returns `INVALID_CHART_DATA_INTEGER` for non-integer chart data; decimals can also break Micropython preview and page load.

LVGL symbol rule: for `list`, `menu`, `win`, and `msgbox`, symbol fields must use built-in short names from `allowedLvglSymbols` returned by `get_component_type_spec` (see `lvgl-symbols.md`). Do not invent names such as `USER`. MCP returns `INVALID_LVGL_SYMBOL`; invalid symbols also break Micropython preview (`lv.SYMBOL.USER` does not exist).

Hierarchy rule:

When a new component visually belongs inside an existing container, card, panel, button, `tabview`, `tileview`, or `menu`, pass that component's `wid` as `parentId`. Omit `parentId` only for true page-root components. After adding, re-read the page with `batch_get([{ "type": "get_page_tree", "pageId": pageId }])`; if the child appears at page root but should belong to a container, immediately fix it with `reparent_component`.

For routed containers, `x` and `y` are local to the routed content area. Do not add tab bars, sidebars, menu-list widths, or outer-page offsets again when placing children in `tabview`, `tileview`, or `menu`.

Change label text:

```text
batch_get([{ "type": "get_component", "componentWid": componentWid, "pageId": pageId }])
batch_update([{ "type": "update_component_property", "componentWid": componentWid, "pageId": pageId, "property": "text", "value": "New text" }])
batch_get([{ "type": "get_component", "componentWid": componentWid, "pageId": pageId }])
```

Change text color:

```text
batch_get([{ "type": "get_component", "componentWid": componentWid, "pageId": pageId }])
batch_update([{ "type": "update_component_style", "componentWid": componentWid, "pageId": pageId, "part": "main", "state": "default", "property": "text_color", "value": "#ffffffff" }])
batch_get([{ "type": "get_component", "componentWid": componentWid, "pageId": pageId }])
```

Add a button:

```text
batch_get([{ "type": "get_component_type_spec", "componentType": "button" }])
batch_update([
  { "type": "add_component", "ref": "submit", "componentType": "button", "name": "submit_btn", "pageId": pageId, "parentId": parentId, "x": x, "y": y },
  { "type": "update_component_property", "componentRef": "submit", "pageId": pageId, "property": "text", "value": "Submit" }
])
batch_get([{ "type": "get_page_tree", "pageId": pageId }])
```

Add content to a routed container:

```text
// tabview child: tabIndex is zero-based.
add_component(chosenSemanticType, "tab_content_btn", pageId, tabviewWid, x, y, tabIndex)

// tileview child: tileId must match extraData.tiles[].id.
add_component("button", "tile_action_btn", pageId, tileviewWid, x, y, undefined, tileId)

// menu child: menuItemId must match a root menu item id.
add_component("qrcode", "menu_qrcode", pageId, menuWid, x, y, undefined, undefined, menuItemId)
```

Create and use a generated PNG image:

```text
batch_get([{ "type": "get_component", "componentWid": componentWid, "pageId": pageId }])
Determine targetWidth and targetHeight from the user request or the target component size.
Run the Skill Python script first: python <this-skill-dir>/scripts/resize-image.py --input-path imagePath --width targetWidth --height targetHeight
Only resize manually if the Skill script cannot run.
create_image_asset("icon_settings", scriptReturnedImagePath, targetWidth, targetHeight, componentWid, "icon")
batch_update([{ "type": "update_component_property", "componentWid": componentWid, "pageId": pageId, "property": "img_path", "value": returnedAssetName }])
batch_get([{ "type": "get_component", "componentWid": componentWid, "pageId": pageId }])
```

Mandatory visual check before ending:

```text
batch_get([{ "type": "get_page_tree", "pageId": pageId }])
get_current_page_screenshot()
Inspect the returned image for:
1. Text completeness — all text-bearing controls show their full copy.
2. No unintended overlap — components do not stack unless intentional.
3. No clipping — nothing is cut off by the page or parent container.
4. No unintended scrollbars — scrollbars appear only on intentionally scrollable regions.
5. Alignment — horizontal and vertical alignment looks consistent and intentional.
6. Product-level visual completion — apply `visual-quality-gate.md`; the UI must not look like raw default widgets, lack hierarchy, have inconsistent styling, or feel unfinished.
If anything fails, fix it with MCP writes and call get_current_page_screenshot() again.
Summarize the meaningful changes. The Designer will let the user save or discard accumulated AI changes.
```
