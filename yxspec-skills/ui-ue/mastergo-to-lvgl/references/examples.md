# Examples

Use this file only when an end-to-end MCP call sequence is useful.

## Change Label Text

```text
batch_get([
  { "type": "get_project_summary" },
  { "type": "list_pages" },
  { "type": "get_page_tree", "pageId": "page_1" },
  { "type": "get_component", "componentWid": "label_1", "pageId": "page_1" }
])
batch_update([
  { "type": "update_component_property", "componentWid": "label_1", "pageId": "page_1", "property": "text", "value": "Hello" }
])
batch_get([{ "type": "get_component", "componentWid": "label_1", "pageId": "page_1" }])
```

## Change Button Pressed Color

```text
batch_get([
  { "type": "get_component", "componentWid": "button_1", "pageId": "page_1" },
  { "type": "get_component_type_spec", "componentType": "button" }
])
batch_update([
  { "type": "update_component_style", "componentWid": "button_1", "pageId": "page_1", "part": "main", "state": "pressed", "property": "bg_color", "value": "#1565c0ff" }
])
batch_get([{ "type": "get_component", "componentWid": "button_1", "pageId": "page_1" }])
```

## Add A Simple Button

```text
batch_get([
  { "type": "get_page_tree", "pageId": "page_1" },
  { "type": "get_component_type_spec", "componentType": "button" }
])
batch_update([
  { "type": "add_component", "ref": "submit", "componentType": "button", "name": "submit_btn", "pageId": "page_1", "x": 120, "y": 80 },
  { "type": "update_component_property", "componentRef": "submit", "pageId": "page_1", "property": "text", "value": "Submit" },
  { "type": "update_component_style", "componentRef": "submit", "pageId": "page_1", "part": "main", "state": "default", "property": "bg_color", "value": "#2196f3ff" }
])
batch_get([{ "type": "get_page_tree", "pageId": "page_1" }])
```

Replace ids such as `page_1`, `label_1`, and `new_button_wid` with ids returned by MCP query results.

## Add Semantic Content Inside A Container

```text
batch_get([
  { "type": "get_page_tree", "pageId": "page_1" },
  { "type": "get_component_type_spec", "componentType": "obj" },
  { "type": "list_component_types" },
  { "type": "get_component_type_spec", "componentType": "digitalclock" }
])
batch_update([
  { "type": "add_component", "ref": "card", "componentType": "obj", "name": "main_card", "pageId": "page_1", "x": 24, "y": 24 },
  { "type": "add_component", "ref": "clock", "componentType": "digitalclock", "name": "time_clock", "pageId": "page_1", "parentRef": "card", "x": 12, "y": 12 },
  { "type": "update_component_property", "componentRef": "clock", "pageId": "page_1", "property": "initial_time", "value": "09:30:00" }
])
batch_get([{ "type": "get_page_tree", "pageId": "page_1" }])
```

The clock belongs to the card, so `parentId` is the card `wid` and the clock coordinates are relative to the card. Use `label` here only if the requested content is plain static text with no dedicated component.

## Full Project Demo References

Use `demo-guidelines.md` before consulting full-project demo files.

- `demo/ScooterDashbord.bkprj`: landscape 480x272 scooter dashboard. Use it as a reference for multi-page dashboard structure, dense status displays, icon/value grouping, settings and charge pages, and blue/dark visual composition.
- `demo/coffe_machine_480_480.bkprj`: square 480x480 coffee machine UI. Use it as a reference for appliance product flows, home/settings/status/service/customize/making page decomposition, card-like choices, rounded-screen composition, and dark UI with warm accents.

These demos are design references only. Use MCP runtime specs and `component-specs` for component properties, styles, parts, states, event parameters, and supported fields.
