# Layout Guidelines

Use this file for layout, hierarchy, moving, reordering, and parent-child decisions.

## Identify Targets

Use `batch_get([{ "type": "get_page_tree", "pageId": pageId }])` to find component `wid`, current parent, sibling order, and visible hierarchy. If other reads are needed in the same step, include them in the same `batch_get` call.

Use existing page ids and component wids from MCP query results. If there are multiple possible targets, ask the user to clarify.

## Adding Components

Use `add_component(componentType, name, pageId?, parentId?, x?, y?)`.

Always pass a meaningful `name` that describes the component role. Read `component-naming.md` for format and uniqueness rules.

If the new component is part of a visible group, card, panel, button body, `tabview` page, `tileview` tile, or `menu` page, pass the container `wid` as `parentId` in the original `add_component` call. Coordinates are then relative to that parent. Omit `parentId` only when the component is intentionally a direct child of the page.

For routed/internal containers, child coordinates are local to the routed content area that the Designer creates. Do not add the container's tab bar, sidebar, menu list, title bar, or page-level offset a second time. Start routed children from the inner content margin, then verify the bottom and right edges still fit in that local area.

After adding, use `batch_get([{ "type": "get_page_tree", "pageId": pageId }])` to find the new component wid if the tool response does not already provide it. Then refine text, values, or styles with the appropriate update tools.

If the `get_page_tree` result shows a newly added component at page root while it visually belongs under a container, fix the tree immediately with `reparent_component(componentWid, pageId, parentId)`.

## Fit And Overflow Rules

Design for first-pass readability. Do not rely on a follow-up prompt to fix clipped text, cramped containers, or overlapping components.

When adding or resizing visible components:

- Keep every child rectangle inside its parent rectangle unless the user explicitly asks for an intentional overflow effect.
- Leave at least 8 px inner padding between a child and its parent edge. Use 12 px or more for `obj` cards, panels, and dense groups.
- Leave at least 6 px between neighboring components. Use 10 px or more around text-heavy controls.
- Do not place labels, buttons, or icons directly at `x: 0`, `y: 0`, or against the right/bottom edge of an `obj` unless the parent has enough padding and the visual intent is clear.
- Avoid overlapping component rectangles. If overlap is intentional, keep text-bearing components on top and fully readable.

## Scroll And Overflow Policy

Default to no scrolling and no visible scrollbars. A scrollbar that appears only because children exceed the parent bounds is a layout bug, not an acceptable final design.

Before writing visible layout, decide whether each container is scrollable:

- Non-scrollable by default: page root, cards, panels, headers, footers, dashboards, hero metric areas, buttons, badges, status strips, chart cards, and ordinary layout groups.
- Scrollable only when the UI purpose requires it: long custom lists, tables with more rows than fit, long forms, logs, message feeds, file/device lists, or intentionally scrollable routed content.
- If a region is not intended to scroll, resize/reposition/restructure children so they fit. Do not keep accidental overflow and hide it behind a scrollbar.
- If a region is intended to scroll, make the scrollable viewport obvious and bounded. Its children may exceed the viewport only in the intended scroll direction.
- Show a visible scrollbar only when it helps the user understand that more content exists. For small decorative cards or simple lists where scrolling is still required but the bar hurts the design, hide or make the scrollbar transparent only if the component spec supports the needed scrollbar styles.

When a component spec exposes `flags`, do not leave `SCROLLABLE` enabled on non-scrollable layout containers unless it is required by that component's behavior. When the spec exposes a `scrollbar` part or `scrollbar_mode`, use runtime-supported properties/styles to hide unintended scrollbars or style intentional ones. Never invent unsupported scroll properties.

## Text Fit Rules

Before finalizing labels, button captions, checkboxes, dropdowns, list rows, table cells, tab headers, menu items, and other text-bearing controls, estimate whether the full text can fit in the allocated rectangle.

Text must be designed to fit before the first screenshot. Do not create narrow text-bearing components and rely on screenshot validation or a follow-up prompt to discover wrapping, clipping, or ellipsis-like truncation.

Use these conservative checks when exact rendered text metrics are unavailable:

- Estimate single-line Latin text width as `text.length * fontSize * 0.6`. Use `fontSize * 1.0` per CJK character.
- For mixed Latin/CJK text, sum the two estimates by character type. Treat spaces and punctuation as at least `fontSize * 0.35`.
- Estimate line height as `fontSize * 1.25`.
- Add horizontal safety space after the estimate: at least 8 px for labels, 16 px for buttons and cards, and 20 px for list/table-like rows with icons, values, or actions.
- Reserve 4 px vertical breathing room for labels and at least 8 px total vertical padding for buttons and container text. For dense rows, reserve at least 6 px above and below the text baseline area.
- If a component should be single-line, allocate enough width for the estimated text plus safety space. Do not accept accidental wrapping for titles, button captions, status values, tab labels, menu rows, or short list row labels.
- For wrapping text, component height must fit the estimated number of lines. Increase height or reduce text length when it does not.
- If wrapping is enabled or likely, verify every line has enough height and the final line remains visible. Do not accept text that appears to continue below the component, behind another control, or outside a parent container.
- Do not reduce `font_size` below 12 just to force dense text to fit. Prefer widening the component, increasing height, shortening the copy, or restructuring the layout.
- For important text, prefer one clear line. Use abbreviations only when the meaning remains obvious.
- When the available width is uncertain, choose a wider component, a shorter label, or a different layout before writing the component.

For buttons, prefer the built-in `text` property instead of adding a child `label`. Size the button so the caption fits with horizontal padding on both sides.

Every visible text element must be checked before finishing a design, including unchanged text near edited regions whose background or nearby components changed.

## Post-Change Layout Check

After layout or text edits, re-read the page with `batch_get([{ "type": "get_page_tree", "pageId": pageId }])` and check:

- Child bounds are inside parent bounds with the safety padding above.
- Text-bearing components have enough width and height for their text and font size.
- Wrapped text shows all intended lines without clipping, hidden final lines, or unreadable compression.
- Sibling rectangles do not visually collide or cover each other.
- Dense regions still have readable spacing and hierarchy.
- Non-scrollable regions do not contain content that exceeds their bounds. If a scrollbar would appear there, fix the layout or disable/hide scrolling using supported properties/styles.
- Only intentional scrollable regions keep scroll behavior, and their scrollbars are either clearly styled or intentionally hidden when supported.

If a clear issue is found, fix it before the final response. If the current page is too constrained to guarantee readability, explain the constraint and the best compromise used.

## Mandatory Screenshot Validation

Before ending the response, call `get_current_page_screenshot()` on the current page. Use the returned image as the final visual source of truth. Inspect every region that changed in this task.

Required checks:

1. **Text completeness**: For every label, button caption, checkbox, dropdown, list item, table cell, tab header, menu item, title, and other text-bearing control, confirm the full text is visible. No clipped characters, cut-off lines, hidden overflow, missing wrapped lines, or unreadable truncation unless the user explicitly asked for it.
2. **Text readability and contrast**: Every visible text element must remain easy to read against its actual rendered background. If text color is too close to the page, card, image, or component background, change the text color, background, opacity, or placement before finishing.
3. **No unintended overlap**: Components must not stack on top of each other unless overlap is intentional. Text-bearing controls must stay fully readable and not be covered by siblings or parent edges.
4. **No clipping or truncation**: Components must not extend beyond the page or their parent container in a way that cuts off visible content. Watch for cropped icons, bars, charts, rounded corners, shadows, or partial widgets at page or container edges.
5. **No unintended scrollbars**: Scrollbars should appear only on regions that are intentionally scrollable. If a card, panel, page, chart area, or ordinary group shows a scrollbar because content overflowed, fix the layout or hide/disable scrolling with supported component fields.
6. **Alignment**: Horizontal and vertical alignment must look intentional and consistent. Related controls in the same row should share a clear left, center, or right edge; stacked groups should share a clear top, center, or bottom baseline; spacing between siblings should be even when the layout implies a grid or list.
7. **Background coordination**: No component should show an unintended default white or mismatched background against the page, card, or parent container. Pay special attention to `list`, `table`, `dropdown`, charts, and other multi-part widgets whose row, cell, or list parts still use template defaults.

If any check fails, fix the layout with MCP writes, then call `get_current_page_screenshot()` again. Repeat until the page passes or you reach the best achievable result under the screen size. Mention any remaining compromise in the final summary.

## Moving and Reparenting

Use `move_component` or `reparent_component`.

- Omit `parentId` to reorder inside the current parent.
- Use an empty `parentId` only when moving to page root.
- Use `newIndex` when sibling order matters.

## Containers

Use `obj` for cards, panels, background groups, and layout containers. Put related children under the container when the visual hierarchy needs to move together.

Do not rely on absolute coordinates to imply containment. The component tree is authoritative: related children must appear in the container's `children` array through `parentId` or `reparent_component`.

## Custom Scrollable Lists

When the user asks for a list, first decide whether it is a simple built-in list or a custom scrollable layout. Do not choose the built-in `list` component only because the word "list" appears in the prompt.

Use built-in `list` only for simple uniform rows that fit its fixed `extraData.items` model: text-only rows, symbol plus text rows, or image plus text rows.

Use an `obj`-based custom scrollable list for rows that need custom cell layout, such as:

- title plus secondary text
- left icon or thumbnail plus multiple text fields
- right-aligned value, badge, switch, checkbox, bar, or action button
- card-like rows with custom background, border, radius, spacing, or selected state
- different row heights or row-specific visual emphasis

Recommended structure:

1. Create an outer `obj` viewport with explicit `x`, `y`, `width`, and `height`.
2. Keep it scrollable only when the total row height intentionally exceeds the viewport height. Use runtime-supported `flags`, scrollbar styles, and flex/layout properties from `get_component_type_spec`; do not invent unsupported layout fields.
3. Use vertical flex layout when supported by the component spec. If flex properties are unavailable, position row containers manually with consistent `y` increments.
4. Create one child `obj` per row. Put row labels, icons, switches, buttons, bars, or badges inside that row container.
5. Size each row for its longest visible text before writing. Reserve enough width for right-side values/actions and enough height for secondary text.
6. If all rows should fit without scrolling, increase the viewport height, reduce row count, reduce row height, or change the composition before writing.
7. After writing, re-read the page tree and verify row children are actually parented under the row containers, not accidentally added at page root.

For routed/internal containers:

- `tabview` children use `layout.tabIndex`.
- `tileview` children use `layout.tileId`.
- `menu` children use `layout.menuItemId`.

For these routed children, `x` and `y` are not outer-page coordinates. A `tabview` child `y` should not include the top tab bar height, and a `menu` child `x` should not include the sidebar/menu-list width.

Use the component type spec and existing page tree before editing these structures.

## Full Page Redesign

For full-page requests, first inspect the page tree, then propose a short component hierarchy. Apply changes in small groups and re-read the page tree after structural edits.

For multi-page or full-project requests, read `demo-guidelines.md` and use `demo/*.bkprj` as references for page decomposition, container hierarchy, and navigation flow. Adapt the structure to the current project tree instead of copying demo ids or fields.
