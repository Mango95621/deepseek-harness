# Beken LVGL UI Designer 工程操作规范（源 §9 随包快照）

> 本节正文与同 cell `references/beken-lvgl-ui-designer/` 的全部内容，源自 Beken LVGL UI Designer 安装包内的
> `resources/ai-skill/beken-lvgl-ui-designer/`（MIT License, Copyright (c) 2026 Beken Corp），许可证原文见
> `references/beken-lvgl-ui-designer/LICENSE`。
>
> **路径基准**：本节内凡以裸文件名引用的文档（如 `mcp-tools.md`、`layout-guidelines.md`），路径基准均为
> 本 cell 的 `references/beken-lvgl-ui-designer/`；`component-specs/{type}/{type}.md`、`style/*.md` 同理。
>
> **定位**：本命令 §0–§8 的等价内容解决「MasterGo 切图 → Designer 还原」与「UIUE 文档验证」；本节解决
> 「**直接操作 Designer 工程**」本身——检视页面、增删组件、调布局、改属性与样式、管理事件与动画、多语言、
> 按控件规格核对用法。两者共用同一组 7 个公开 MCP 工具与同一套 MCP 配置。
>
> **上游关系**：上游包按 import-assets 步 `references/mcp-setup.md` §3 独立安装以接收 Designer 版本更新；
> 本节是其 `SKILL.md` 正文的随包快照，两者不一致时**以上游原件为准**（`resize-image.py` 尤其）。

## 9. Beken LVGL UI Designer 工程操作规范（内联自上游技能包）

> **归属**：本节正文与 `references/beken-lvgl-ui-designer/` 的全部内容，源自 Beken LVGL UI Designer 安装包内的 `resources/ai-skill/beken-lvgl-ui-designer/`（MIT License, Copyright (c) 2026 Beken Corp），许可证原文见 `references/beken-lvgl-ui-designer/LICENSE`。
>
> **路径基准**：本节内凡以裸文件名引用的文档（如 `mcp-tools.md`、`layout-guidelines.md`），路径基准均为 **`references/beken-lvgl-ui-designer/`**（相对本 skill 目录）；`component-specs/{type}/{type}.md`、`style/*.md` 同理。
>
> **定位**：§0–§8 解决「MasterGo 切图 → Designer 还原」与「UIUE 文档验证」；本节解决「**直接操作 Designer 工程**」本身——检视页面、增删组件、调布局、改属性与样式、管理事件与动画、多语言、按控件规格核对用法。两者共用同一组 7 个公开 MCP 工具与同一套 MCP 配置（§2.2-A/B/C）。
>
> **上游关系**：上游包仍按 §2.3 独立安装以接收 Designer 版本更新；本节是其 `SKILL.md` 正文的随包快照，两者不一致时**以上游原件为准**（`resize-image.py` 尤其）。

### 9.1 Core Rule

The Designer is the source of truth. Inspect and modify the current project only through MCP tools.

MCP tools are not shell commands. Never run `mcp-invoke`, `trae-sandbox`, or tool names such as `get_project_summary` in the terminal. If the registered MCP tools are unavailable, stop and tell the user to reload or relaunch Cursor/Codex/TRAE/TRAE CN from `AI设计`.

Do not directly edit `.bkprj` files. Do not invent component types, property names, style names, parts, states, LVGL symbol names, or unsupported fields. Runtime specs are authoritative; web/CSS assumptions such as placeholder style parts, padding on every input, or arbitrary focus/input parts are often wrong in this Designer.

If the user does not specify a page, treat every read and write operation as targeting the Designer's current page.

### 9.2 Default Workflow

Every MCP tool call must include `aiWorkspacePath` with the absolute path of the `.ai-workspace` folder currently opened in Cursor, Codex, TRAE, or TRAE CN.

If any MCP call returns `NO_PROJECT_OPEN`, `NOT_IN_WORKSPACE`, `AI_WORKSPACE_PATH_REQUIRED`, or `AI_WORKSPACE_MISMATCH`, stop immediately and tell the user to open the project in LVGL UI Designer, enter the workspace, and relaunch the AI tool from `AI设计`.

Public MCP tools are intentionally compact: `get_editor_state`, `batch_get`, `batch_update`, `update_component`, `add_component_tree`, `get_current_page_screenshot`, and `create_image_asset`. Other read/write actions are internal operation types; call them through `batch_get` or `batch_update`, not as standalone tools. Do not call AI task boundary tools; the Designer automatically starts an AI change transaction on the first write and keeps showing save/discard controls until the user accepts or reverts the accumulated changes.

Batch rule: use `batch_get` and `batch_update` for related operations, not for the entire conversation. A task may and often should use multiple small batches. Group reads/writes by page, logical UI area, component family, or dependency chain. Do not pack unrelated or very large reads/writes into one batch just to reduce tool calls; oversized batches can time out and make errors hard to isolate. Single read/update tools are only for truly one-off reads or troubleshooting.

`batch_update` is bounded by payload size (up to 256KB) and a server-side execution time budget (about 45s), not by operation count (which keeps only a high safety guard). Do more per call with coarse-grained operations: use `update_component` to apply many properties/styles/extraData to one component at once, and `add_component_tree` to create a container plus its nested children in one operation. If a batch returns `timedOut`/`BATCH_PARTIAL_TIMEOUT`, the executed changes are kept — continue from the returned `pendingFrom` in a new batch. The Designer coalesces each `batch_update` into one redraw.

Strict multi-page batch limit: when a task touches multiple pages, every `batch_update` call must write at most one page's data. Never create, populate, style, or otherwise update multiple pages in a single `batch_update`. For multi-page creation or redesign, split the work into multiple `batch_update` calls: create or update page A, verify as needed, then create or update page B in a separate batch, and continue one page at a time. A batch may include `switch_page`, `add_page`, `update_page_style`, and component operations only for that one target page; do not send all page data through one batch.

1. Use `get_editor_state` for initial context. Ask for `includeSpecs: true` only when you already know a small set of relevant component types, or provide `componentTypes` explicitly. Use `batch_get` for precise follow-up reads as the task moves to another page, region, component, asset list, or spec set.
2. Include `list_pages` in `batch_get` only when the user specifies a page or the target page is ambiguous.
3. Include `get_page_tree` in `batch_get` for the target page before modifying it.
4. Include `get_component` in `batch_get` before changing existing components.
5. Before adding or designing components, read `component-selection.md` and include `list_component_types` in `batch_get` so the chosen type matches the user's UI intent.
6. Include `get_component_type_spec` in `batch_get` before adding a component or using unfamiliar properties/styles.
7. Before adding, updating, or removing component/page events, read `events-guidelines.md`, include `list_event_types`, `list_event_action_types`, and when changing existing bindings `list_events` in `batch_get`, then use event operation types through `batch_update`. After every event write, re-read `list_events` for the changed target and verify the event exists or was removed before claiming success.
8. Before creating, updating, or deleting timeline animations or binding `trigger_animation`, read `animations-guidelines.md`, include `list_animations` in `batch_get`, use `upsert_timeline_animation` / `delete_timeline_animation` through `batch_update`, then verify with `list_animations` and `list_events`. Static screenshots cannot verify motion; tell the user to preview in the Designer timeline or runtime.
9. Before any multilingual or language-switching work, read `i18n-guidelines.md` and call `get_i18n_config` before writing. This applies when the user mentions i18n, translation, language switch, locale, bilingual/multilingual UI, non-English UI text, language codes, named languages (Chinese, English, Japanese, Korean, Thai, Arabic, Russian, Vietnamese, etc.), font coverage, missing glyphs, tofu boxes, garbled text, localized screenshots, or when you plan to use i18n operations or `switch_language` events. AI may automatically choose fonts only for Chinese (`zh_*`) and English (`en_*`); every other language must use a font explicitly selected by the user from current font resources, or that language must be cancelled. Do not create UI, translations, font schemes, or `switch_language` events for those languages before user font selection.
10. For new pages, full-page redesigns, beautification, or substantial region designs, read `style/README.md` before writing visible layout or colors. If the user did not specify a visual style, choose a style preset that supports the page purpose while creating a distinct visual result, then read that preset file. Treat presets as visual direction and layout families, not fixed templates.
11. Prefer `batch_update` for grouped page/component edits. Split updates by logical UI area, page, dependency chain, or visual verification step; do not force the entire conversation into one update call. If multiple pages are involved, one `batch_update` must update only one page; use separate batches for each page.
12. After visible layout, text, or color changes, run the fit, overflow, background coordination, text readability, and visual completion checks in `layout-guidelines.md`, `style-guidelines.md`, and `visual-quality-gate.md`. Fix clear issues proactively.
13. Before ending the response, call `get_current_page_screenshot()` on the current page. Inspect every visible region with the visual checks in `layout-guidelines.md` and the product-level acceptance checks in `visual-quality-gate.md`. Also inspect `get_page_tree`/`get_editor_state` `eventAudit.missingEventComponents` when the task created or changed interactive controls; add clearly implied events or state why a control is intentionally unbound. When the task created or changed timeline animations or `trigger_animation` bindings, also inspect `get_editor_state.animationAudit` and fix empty animations or missing animation references before finishing. Fix any issue with MCP writes, then call `get_current_page_screenshot()` again until the page passes or you reach the best achievable result. Skip the screenshot step only when the task made no visible layout, text, or style changes.
14. Re-read the affected page or components with `batch_get` when more than one read is needed, then summarize what changed. The Designer will keep the accumulated AI changes available for the user to save or discard.

### 9.3 Load References Only When Needed

> 下列路径均相对 `references/beken-lvgl-ui-designer/`。

- Page/component read-write flow: read `mcp-workflow.md`.
- Tool parameters and call examples: read `mcp-tools.md`.
- Choosing component types from user intent: read `component-selection.md`.
- Choosing a visual direction when the user does not specify one: read `style/README.md`, then the selected preset in `style/*.md`.
- Properties, styles, colors, fonts, parts and states: read `style-guidelines.md`.
- Multilingual text, translations, i18n keys, language switching, non-English UI text, language-specific fonts, or localized screenshots: read `i18n-guidelines.md`.
- Layout, text fit, overflow, parent-child structure, moving and reparenting: read `layout-guidelines.md`.
- Component/page event bindings and supported action parameters: read `events-guidelines.md`.
- Timeline animations and `trigger_animation`: read `animations-guidelines.md`.
- Product-level visual completion and final screenshot acceptance: read `visual-quality-gate.md`.
- Image and font assets: read `assets-guidelines.md`（命名口径与 §8.21 同源，见 §9.6）。
- LVGL built-in symbols for list/menu/win/msgbox extraData: read `lvgl-symbols.md`.
- Unsupported features and fallback behavior: read `unsupported-features.md`.
- MCP errors and repair strategy: read `troubleshooting.md`.
- End-to-end examples: read `examples.md`.
- Multi-page or full-project generation: read `demo-guidelines.md` before using `demo/*.bkprj` as high-level design references（**注**：随包快照未含 `demo/`，见 §9.6）。
- Component naming rules: read `component-naming.md`.
- Page naming rules: read `page-naming.md`.
- Component-specific details: include `get_component_type_spec` in `batch_get` first; read `component-specs/{type}/{type}.md` only when extra explanation is needed.

### 9.4 Essential Boundaries

- `get_editor_state` is the default first read for design work. `batch_get` and `batch_update` remain the default for related follow-up reads and writes. Use several focused batches when the task spans multiple pages, large component trees, many component specs, or independent UI regions.
- Runtime batch bounds: `batch_update` is limited by payload size (up to 256KB) and an execution time budget (about 45s), with operation count kept only as a high safety guard. Prefer the coarse-grained `update_component` and `add_component_tree` to do more per call. If the tool returns `timedOut`/`BATCH_PARTIAL_TIMEOUT`, continue from `pendingFrom` in a new batch. If it returns `BATCH_UPDATE_PAYLOAD_TOO_LARGE` or `BATCH_UPDATE_MULTI_PAGE_FORBIDDEN`, split the work by page or UI area and retry.
- Multi-page writes are strictly one page per `batch_update`. It is forbidden to update all pages' data through one batch. Creating several pages is allowed only as several batches, with each batch creating/updating one page and its own components/styles.
- Prefer coarse-grained component tools: `update_component(componentWid, properties?, styles?, extraData?, extraDataPatches?)` to change one component in one call, and `add_component_tree(tree, pageId?, parentId?)` to build a container with nested children in one call. They reduce tool calls and trigger a single redraw. Fall back to the fine-grained tools below for one-off changes.
- Component properties use `update_component_property`. For `Common/Range` fields (`primary_x`, `primary_y`, `range`, etc.), pass `{ "min": number, "max": number }` — never comma strings like `"1,6"`. See `mcp-tools.md`.
- Visual styles use `update_component_style`.
- Every style entry must use a `part`, `state`, and `property` present in `get_component_type_spec(componentType).styleParts`. If unsure, read the spec first. Unsupported schema fields may be safely skipped by coarse-grained tools, but do not rely on that as a design strategy.
- Text-bearing components must be sized before writing so the text fits on the first visible result. Use `layout-guidelines.md` text estimation rules; do not rely on the final screenshot or a follow-up prompt to discover clipped, wrapped, or truncated text.
- Any visible Chinese text must use a Chinese-capable font. For direct text styles, set `font_family` to `alibaba_puhuiti` unless the user chose another available Chinese font. Do not leave Chinese labels on `montserrat`, because exported C will show missing glyphs or garbled text.（与 §3 步骤 6 的实测口径有出入，**以 §3 步骤 6 为准**，见 §9.6）
- Keep MCP-written `font_size` values at or below 160px. Do not generate oversized text such as 180px with Chinese fonts; use a smaller font, reduce glyph coverage, or create an image asset for very large title art.
- Button-like controls (`button`, `imagebutton`, `buttonmatrix`) must keep `CLICKABLE` in their `flags` unless the user explicitly asks for a disabled/non-interactive visual. Do not replace the whole `flags` list with layout-only flags that remove click behavior.
- Layout containers must not accidentally scroll. Default to no scrolling and no visible scrollbars; allow scroll behavior only for intentional scrollable regions such as long lists, tables, forms, logs, or feeds. If a screenshot shows a scrollbar on an ordinary card, panel, page, chart area, or group, treat it as a layout bug and fix the overflow or hide/disable scrolling with supported runtime fields.
- Built-in `list` is only for simple uniform rows supported by `extraData.items`. For custom cells, card rows, mixed controls, secondary text, right-side values/actions, switches, badges, or highly styled scrollable lists, use an `obj` scroll container with child row `obj` containers instead.
- `textarea` rule: `placeholder` is a component property, not a style part. `textarea` supports `main` and `scrollbar` style parts; use `main` padding styles such as `pad_left`, `pad_right`, `pad_top`, and `pad_bottom` for text-area inset spacing.
- Page styles use `update_page_style`.
- AI change transactions are automatic: after any successful write, the Designer accumulates changes until the user saves or discards them. Do not call task boundary tools.
- Multi-language UI is supported through i18n MCP operation types. Read and follow `i18n-guidelines.md` before any multilingual text, translation, language-specific font, or language-switching work.
- Visual style presets are decision aids, not rigid templates. When a page or region needs visual design and the user gives no style, select a preset from `style/README.md`, vary the layout according to content and screen size, and avoid repeating the same style, palette, or composition across similar requests.
- A visible UI design is not complete only because it is technically valid. Before finishing, the final screenshot must pass `visual-quality-gate.md`; if it looks like raw default widgets, lacks hierarchy, has inconsistent styling, or feels unfinished, continue improving it.
- New pages use `add_page`; pass a meaningful `name` that describes the page purpose (e.g. `home`, `settings`, `charge_status`), or omit `name` to auto-generate `page_1`, `page_2`, etc. Page names must be unique in the project, use only letters/numbers/underscore, start with a letter or underscore, and be at most 50 characters. Read `page-naming.md` before custom page names. `rename_page` follows the same rules.
- New components use `add_component`; always pass a meaningful `name` that describes the component role (e.g. `title_label`, `submit_btn`, `header_panel`). Names must be unique on the page, use only letters/numbers/underscore, start with a letter or underscore, and be at most 50 characters. Choose semantic components from `component-selection.md`, use `label` only for plain static text, pass `parentId` when the component belongs inside a container, and omit it only for true page-root components. Then refine them with property/style tools.
- Moving or reparenting uses `move_component` or `reparent_component`.
- Event bindings use `add_event`, `update_event`, and `remove_event` through `batch_update`; event discovery uses `list_event_types`, `list_event_action_types`, and `list_events` through `batch_get`. Do not edit `events` arrays directly. Only use action types returned by `list_event_action_types`. Do not claim events were added unless follow-up `list_events` confirms them.
- Multi-language resources use `get_i18n_config` / `list_i18n_texts` through `batch_get` and `add_i18n_language` / `upsert_i18n_text` / `set_default_language` / `bind_component_i18n_text` / `apply_i18n_font_scheme` through `batch_update`. Follow `i18n-guidelines.md` for language/font eligibility, non-Chinese/non-English font confirmation, language switch UI, language-name labels that follow the current UI language script, and multilingual verification.
- Timeline animations use `upsert_timeline_animation` and `delete_timeline_animation` through `batch_update`; animation discovery uses `list_animations` and `get_animation` through `batch_get`. Do not edit `timelineAnimations` directly. Do not claim animations were created unless follow-up `list_animations` or `get_animation` confirms them.
- Asset references must come from `list_assets`（命名口径见 §8.21 与 §9.6）。
- AI-generated PNG assets must be passed through the Python script located in this skill directory: `references/beken-lvgl-ui-designer/scripts/resize-image.py` with the target control size or user-specified size before `create_image_asset`. Do not look for `resize-image.py` in the project root, current working directory, or workspace `scripts` directory. Only resize images yourself when this Skill script cannot run.
- LVGL symbol fields (`list` `img_symbol`, `menu` `icon`, `win` `icon`, `msgbox` `symbol`) must use names from `allowedLvglSymbols` in `get_component_type_spec` or `lvgl-symbols.md`. Never invent symbols such as `USER`.
- Demo projects may guide page flow, layout hierarchy, visual composition, and asset usage, but not component properties, style names, parts, states, event parameters, or internal ids.
- If the current MCP toolset does not support a request, say so clearly and ask for an alternative.

### 9.5 Suggested First Response

When the user asks for a design change, inspect the next relevant project/page area through MCP first, preferably with `get_editor_state`. Then provide a concise plan and perform the smallest sensible grouped MCP writes, preferably with `batch_update` for related changes. Continue with focused `batch_get` or another `get_editor_state` as the task moves to new areas.

### 9.6 与 §0–§8 的口径对照（合并时的冲突消解）

本节与 §0–§8 在四处有交集，均**不删任一方**，按下列口径裁定：

| # | 交集 | §9（上游）说法 | §0–§8（本 skill）说法 | 裁定 |
| --- | --- | --- | --- | --- |
| 1 | 素材命名 | `assets-guidelines.md`：仅 ASCII、字母/下划线起首、仅 PNG | §8.21「素材名禁中文」 | **同义**，任一处均可；实操按 §8.21 的完整清单执行 |
| 2 | 中文字体 | §9.1/§9.4 要求中文用 `alibaba_puhuiti`；同包 `assets-guidelines.md` 又称只支持内置英文 `montserrat`、不支持自定义字体 | §3 步骤 6 实测：**只有 `montserrat` 安全**，`alibaba_puhuiti` 字符集不全；MCP 不能导入外部 TTF | **以 §3 步骤 6 的本工程实测为准**（本工程为仪表量产场景，字体缺字会直接反映在导出的 C 代码里）。二者冲突已知，非笔误 |
| 3 | `digitalclock` 动态字段 | 未记载 | 记录 `initial_time` / `show_second` / `use_ampm` 是 **property 而非 extraData**（`EXTRA_DATA_NOT_SUPPORTED`） | **保留 §0–§8 的记载**，§9 不重复 |
| 4 | `demo/*.bkprj` 示例工程 | `demo-guidelines.md` 以 `demo/*.bkprj` 作高层设计参考 | — | 随包快照**未含** `demo/`（体积 6.5MB，未入库）。需要时从上游 `~/.claude/skills/beken-lvgl-ui-designer/demo/` 取（§2.3 安装保留则该目录在） |

> 除上表四处外，§9 与 §0–§8 是**互补**关系：§0–§8 管「切图还原 + UIUE 验证」，§9 管「Designer 工程直接操作」，共用工具与配置。
