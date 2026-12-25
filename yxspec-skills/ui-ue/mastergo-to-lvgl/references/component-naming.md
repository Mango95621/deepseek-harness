# Component Naming

Every `add_component` call must include a meaningful `name` that describes the component's UI role.

## Rules

- Describe purpose, not type index. Prefer `title_label`, `wifi_icon`, `start_btn`, `settings_panel` over `Label_1` or `Button_3`.
- Allowed characters: letters, numbers, underscore (`a-z`, `A-Z`, `0-9`, `_`).
- Must start with a letter or underscore. Cannot start with a number.
- Maximum length: 50 characters.
- Must be unique within the current page (including nested children).
- Use lowercase with underscores for multi-word names when possible.

## Good Examples

| Role | Good name |
| --- | --- |
| Page title text | `title_label` |
| Primary action button | `start_btn` |
| Settings icon | `settings_icon` |
| Header container | `header_panel` |
| Wi-Fi status label | `wifi_status` |
| Speed value display | `speed_value` |

## Bad Examples

| Bad name | Why |
| --- | --- |
| `Label_1` | Auto-generated index, not meaningful |
| `1_title` | Starts with a number |
| `title-label` | Hyphens are not allowed |
| `submit button` | Spaces are not allowed |
| `this_component_name_is_far_too_long_for_designer_001` | Exceeds 50 characters |

## Before Adding

1. Read the page tree with `batch_get([{ "type": "get_page_tree", "pageId": pageId }])` to see existing names and avoid duplicates.
2. Pick a short, role-based name before calling `add_component`.
3. If MCP returns `DUPLICATE_COMPONENT_NAME`, choose a different name and retry.

## Call Pattern

```text
batch_get([{ "type": "get_page_tree", "pageId": pageId }])
batch_update([{ "type": "add_component", "componentType": "label", "name": "title_label", "pageId": pageId, "parentId": parentId, "x": x, "y": y }])
```

The returned `componentWid` is `{pageId}_{name}`; use that wid for later property/style updates.
