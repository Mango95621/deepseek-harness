# LVGL Built-in Symbols

Use this file when setting symbol fields in `extraData` for `list`, `menu`, `win`, or `msgbox`.

## Rules

- Pass the **short name only** (for example `CALL`, `HOME`, `LIST`).
- Do **not** prefix with `LV_SYMBOL_`.
- Do **not** invent symbol names (for example `USER` is invalid and breaks preview).
- MCP rejects unsupported symbols with `INVALID_LVGL_SYMBOL`.
- Include `get_component_type_spec` for `list`, `menu`, `win`, or `msgbox` in `batch_get`; the response includes `allowedLvglSymbols`.

## Symbol Fields By Component

| Component | extraData field | When it applies |
| --- | --- | --- |
| `list` | `items[].img_symbol` | `items[].type` is `"symbol"` |
| `menu` | `pages[].sections[].items[].icon` or `sections[].items[].icon` | `icon_type` is `"symbol"` (default) |
| `win` | `buttons[].icon` | always |
| `msgbox` | `header_buttons[].symbol` | always |

## Allowed Symbols

`AUDIO`, `BACKSPACE`, `BARS`, `BATTERY_1`, `BATTERY_2`, `BATTERY_3`, `BATTERY_EMPTY`, `BATTERY_FULL`, `BELL`, `BLUETOOTH`, `BULLET`, `CALL`, `CHARGE`, `CLOSE`, `COPY`, `CUT`, `DIRECTORY`, `DOWN`, `DOWNLOAD`, `DRIVE`, `DUMMY`, `EDIT`, `EJECT`, `ENVELOPE`, `EYE_CLOSE`, `EYE_OPEN`, `FILE`, `GPS`, `HOME`, `IMAGE`, `KEYBOARD`, `LEFT`, `LIST`, `LOOP`, `MINUS`, `MUTE`, `NEW_LINE`, `NEXT`, `OK`, `PAUSE`, `PASTE`, `PLAY`, `PLUS`, `POWER`, `PREV`, `REFRESH`, `RIGHT`, `SAVE`, `SD_CARD`, `SETTINGS`, `SHUFFLE`, `STOP`, `TINT`, `TRASH`, `UP`, `UPLOAD`, `USB`, `VIDEO`, `VOLUME_MAX`, `VOLUME_MID`, `WARNING`, `WIFI`

## Common Choices

- Contacts / people rows: `CALL`, `ENVELOPE`, or `IMAGE` — not `USER`.
- Navigation / home: `HOME`.
- Settings: `SETTINGS`.
- Lists / menus: `LIST`, `BARS`.
- Close buttons: `CLOSE`.
- Add actions: `PLUS`.
