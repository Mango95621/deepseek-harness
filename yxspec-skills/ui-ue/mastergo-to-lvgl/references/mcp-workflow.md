# MCP Workflow

Use this file when planning or executing UI edits through MCP.

## Target Page Rule

If the user does not name or identify a page, operate on the Designer's current page. Do not ask the user to choose a page unless the request is inherently cross-page or ambiguous.

## Read Before Write

Default read rule: start design tasks with `get_editor_state` for the current or target page. It returns the project summary, page tree, selection, component type summary, optional specs/assets, and MCP constraints in one compact response. Use focused `batch_get` calls for follow-up reads as the task moves across pages, UI regions, component families, or verification steps. Do not combine unrelated or very large reads into one oversized batch.

Multi-page write limit: every `batch_update` may update only one page. If the request creates or edits multiple pages, run one `batch_update` per page. Never put page A and page B creation, component creation, page styling, or component styling into the same `batch_update`, even when the tool supports references.

Batch size: `batch_update` is bounded by payload size (up to 256KB) and a server-side execution time budget (about 45s), not by operation count (which keeps only a high safety guard). Do more per call by using coarse-grained operations: `update_component` for many changes on one component, and `add_component_tree` for a parent plus nested children. Still split by page first (one page per batch), then by logical UI area or dependency chain when the next step depends on reading a result. If a batch returns `timedOut`/`BATCH_PARTIAL_TIMEOUT`, continue from the returned `pendingFrom` in a new batch — executed changes are already kept. The Designer redraws once per `batch_update`.

1. Use `get_editor_state()` for the default current-page context.
2. Use `get_editor_state({ pageId })` when the user names or implies a specific page.
3. Use `get_editor_state({ includeSpecs: true, componentTypes: [...] })` when you already know the relevant component types and need exact property/style/extraData schema.
4. Use `batch_get` for precise follow-up reads: `list_pages` to resolve pages, `get_component` for existing components you may change, `get_component_type_spec` for additional types, and `list_assets` before referencing images or fonts.
5. For event work, read `events-guidelines.md`, then include `list_event_types`, `list_event_action_types`, and when changing existing bindings `list_events` in focused `batch_get` calls.

For multi-page or full-project generation, read `demo-guidelines.md` only as offline design context. Always inspect the current Designer project through MCP before deciding what to change.

## Write Sequence

- AI change transactions are automatic. The first MCP write starts an accumulated change transaction; following writes keep adding to it until the user saves or discards the changes in the Designer. Do not call task boundary tools.
- Page creation: read `page-naming.md`, include `list_pages` in `batch_get`, then use `add_page` as a `batch_update` operation type with a valid name (or omit `name` for auto `page_N`), followed by optional `update_page_style` operation. When creating several pages, create and populate each page in its own `batch_update`; do not create all pages in one batch.
- Page navigation: use `switch_page` as a `batch_update` operation type.
- Existing component text/value change: include related `get_component` requests in a focused `batch_get`, then use `update_component` or `update_component_property` as a `batch_update` operation type.
- Existing component visual change: include related `get_component` and needed `get_component_type_spec` requests in a focused `batch_get`, then use `update_component` or `update_component_style` as a `batch_update` operation type.
- New component: read `component-naming.md`, include the needed `get_component_type_spec` requests in a focused `batch_get`, then add and refine components. Prefer `add_component_tree` to create a container plus its children in one operation, and `update_component` to apply all of a component's properties/styles/extraData at once, instead of many separate `add_component` + `update_component_*` operations.
- Reorder or reparent: include `get_page_tree` in `batch_get`, then use `move_component` or `reparent_component` as a `batch_update` operation type.
- Deletion: include `get_page_tree` in `batch_get`, confirm target, then use `delete_component` or `delete_page` as a `batch_update` operation type.
- Events: read the target page/component, verify event and action support with `list_event_types` and `list_event_action_types`, then use `add_event`, `update_event`, or `remove_event` as `batch_update` operation types. Re-read `list_events` after every event write and do not claim success until the returned event list confirms the change. For interactive UI work, inspect `eventAudit.missingEventComponents` from `get_page_tree`/`get_editor_state` before finishing.

## After Writing

1. Re-read changed pages/components or event lists with focused `batch_get` calls.
2. Run the numeric layout checks in `layout-guidelines.md`.
3. Call `get_current_page_screenshot()` and inspect the image with the four visual checks in `layout-guidelines.md`. For tasks involving buttons or other interactive controls, also inspect `eventAudit.missingEventComponents`; add clearly implied events or mention why remaining interactive controls are intentionally unbound. Fix visible issues with MCP writes and screenshot again before finishing.
4. Summarize only the meaningful UI changes and mention anything not supported by the current MCP toolset.
5. Summarize the meaningful changes. The Designer will keep the accumulated AI changes available for the user to save or discard.

## Safety

Prefer small operations. Preserve unrelated pages, components, properties, styles, events, animations, and assets. Cross-page write batches are forbidden; split them before calling MCP.

Do not treat demo `.bkprj` snapshots as the current project state or as component schema. Use them only for design patterns.
