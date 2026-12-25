# Component Selection

Use this file when deciding which component type matches the user's UI intent.

## Rule

Choose semantic components. Do not build an interface from labels when a more specific component exists.

`label` is only for plain static text: titles, captions, hints, descriptions, and short read-only text with no dedicated widget. Treat `label` as the fallback, not the default building block.

Never use `label`, or groups of labels/objects, to imitate supported LVGL widgets. If the request contains a clock, date picker, table, simple built-in list, option picker, dialog, menu, chart, gauge, code, keyboard, editable text, progress, toggle, slider, image, or animation, choose the semantic component below first.

Exception: do not choose the built-in `list` component just because the user says "list". The LVGL `list` component supports fixed built-in rows from `extraData.items` and does not allow custom child cell layouts. For custom row cards, multi-column rows, mixed controls, right-side actions, badges, secondary text, thumbnails, per-row switches, or highly styled scrollable lists, build a scrollable vertical layout from `obj` containers and child semantic components instead.

When a component has a built-in text/caption property, use that property instead of adding a separate `label` for the same text. For text on a `button`, set the button's `text` property directly.

Before adding a component, use `batch_get` to include `list_component_types` if needed and `get_component_type_spec` for the chosen type.

For multi-page or full-project generation, use `demo-guidelines.md` and `demo/*.bkprj` to see how real projects combine semantic components. Do not infer supported component fields from demos.

## Common Mapping

- Static text, titles, hints, descriptions: `label`
- Rich text with multiple spans: `spangroup`
- Text input or editable text: `textarea`
- Clickable action: `button`
- Image-only clickable action: `imagebutton`
- Button grid or keypad: `buttonmatrix`
- Boolean option with check mark: `checkbox`
- On/off toggle: `switch`
- Dropdown selection: `dropdown`
- Wheel selection: `roller`
- Numeric step input: `spinbox`
- Numeric slider: `slider`
- Progress indicator: `bar`
- Loading indicator: `spinner`
- Dialog/message box: `msgbox`
- Generic container, card, panel, group, background block: `obj`
- Window-like panel with header: `win`
- Tabs: `tabview`
- Swipeable tile pages: `tileview`
- Navigation menu: `menu`
- Image display: `image`
- Canvas drawing area: `canvas`
- Frame animation image: `animimg`
- Simple built-in list with text/symbol/image rows only: `list`
- Custom scrollable list, custom cell, card row, mixed row controls, or complex row styling: `obj` scroll container with vertical layout and child row `obj` containers
- Table: `table`
- Calendar/date picker: `calendar`
- Keyboard: `keyboard`
- Clock display: `digitalclock`
- Chart visualization: `chart`, `linechart`, `barchart`, or `scatterchart`
- Arc/ring progress or circular value without tick marks: `arc`
- Linear progress or non-interactive level: `bar`
- Gauge, speedometer, dashboard dial, or any circular value display with tick marks/labels: `scale`. Always prefer `scale` over `arc` for dashboards or speed displays because `scale` has ticks.
- LED indicator: `led`
- Line drawing: `line`
- QR code: `qrcode`
- Barcode: `barcode`

## Common Label Substitution Traps

- Time text such as `12:30`, `09:45:10`, `AM/PM`: use `digitalclock`.
- Date blocks, month grids, day cells, selected/highlighted dates: use `calendar`.
- Rows and columns, spreadsheet-like data, comparison grids: use `table`.
- Repeated simple text/symbol/image rows: use `list` or `menu` depending on whether it routes content.
- Repeated custom rows, settings rows with secondary text, switches, values, badges, thumbnails, or row action buttons: use an `obj` scroll container with one child `obj` per row.
- Keypads or button grids: use `buttonmatrix`.
- Option lists: use `dropdown` for collapsed selection, `roller` for wheel selection.
- Modal prompts, alert panels with header/footer actions: use `msgbox`.
- Tabs, swipe pages, side menus: use `tabview`, `tileview`, or `menu`.
- Line/bar/scatter trend graphics: use `linechart`, `barchart`, or `scatterchart`.
- Dashboard dials or speedometers with ticks: use `scale`; ring progress without ticks uses `arc`.
- QR/bar codes, on-screen keyboards, editable text, progress bars, toggles, sliders, checkboxes, images, and animations: use their dedicated components.

## Built-in Data Models

Some components use `extraData` for built-in content. Prefer `update_component_extra_data` instead of simulating those widgets with many standalone children.

Examples:

- `menu`: pages, sections, items, and page routing
- `tabview`: tabs and child `layout.tabIndex`
- `tileview`: tiles and child `layout.tileId`
- `list`, `table`, `dropdown`, `roller`, `buttonmatrix`, charts, calendar, msgbox: documented arrays or built-in structures
- `linechart`, `barchart`, `scatterchart`: `extraData.series` data points must be **integers only** (no decimals); scale or round before `update_component_extra_data`

## Built-in List vs Custom Scrollable List

Use built-in `list` only when every row can be represented by the supported list item model: one text label plus optional LVGL symbol or image, with uniform list styling. Built-in `list` rows cannot contain arbitrary child components.

Use a custom scrollable list structure when visual design matters or rows need custom content:

- Create an outer `obj` as the scroll viewport.
- Make it vertical using the available flex/layout properties from the runtime spec when supported; otherwise place row containers with consistent `y` positions.
- Keep the outer container scrollable when content exceeds its height.
- Create each row as a child `obj` card or panel.
- Put labels, images, switches, buttons, bars, badges, or other semantic child widgets inside each row.
- Estimate every row's text width before writing. Do not wait for screenshot validation to discover wrapped row labels.

If the user asks for a "beautiful list", "card list", "settings list", "device list", "message list", "ranking list", or "scrollable list with custom cells", prefer this custom `obj`-based structure over built-in `list`.
