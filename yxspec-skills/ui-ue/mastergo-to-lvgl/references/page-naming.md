# Page Naming

Use this file before calling `add_page` with a custom name or `rename_page`.

## Rules

- Describe the page purpose. Prefer `settings`, `home`, `charge_status` over `Page2` or `New Page`.
- Allowed characters: letters, numbers, underscore (`a-z`, `A-Z`, `0-9`, `_`).
- Must start with a letter or underscore. Cannot start with a number.
- Maximum length: 50 characters.
- Must be unique within the project. Names are case-insensitive for uniqueness (`Home` conflicts with `home`).
- The page `wid` is set from the lowercase name at creation time and does not change on rename.
- Omit `name` in `add_page` to auto-generate `page_1`, `page_2`, etc.

## Good Examples

| Purpose | Good name |
| --- | --- |
| Main dashboard | `home` |
| Settings screen | `settings` |
| Charging status | `charge_status` |
| Wi-Fi setup | `wifi_setup` |

## Bad Examples

| Bad name | Why |
| --- | --- |
| `Settings Page` | Spaces are not allowed |
| `1_home` | Starts with a number |
| `home-page` | Hyphens are not allowed |
| `this_page_name_is_far_too_long_for_the_designer_001` | Exceeds 50 characters |

## Before Adding or Renaming

1. Use `batch_get([{ "type": "list_pages" }])` to see existing page names and avoid duplicates.
2. Pick a short, purpose-based name before calling `add_page` or `rename_page`.
3. If MCP returns `INVALID_PAGE_NAME`, `DUPLICATE_PAGE_NAME`, or `DUPLICATE_PAGE_WID`, choose a different name and retry.

## Call Patterns

```text
batch_get([{ "type": "list_pages" }])
batch_update([{ "type": "add_page", "name": "settings" }])
```

```text
batch_get([{ "type": "list_pages" }])
batch_update([{ "type": "rename_page", "pageId": "page_2", "name": "settings" }])
```

The returned `pageId` is the page `wid` (lowercase name at creation time). Use that id for later page operations.
