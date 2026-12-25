# table

Source: `lvgl/src/components/definitions/allComponents/display/LvTableComponent.ts`

## Purpose

LVGL Table component for displaying tabular data

When the page or parent is not white, follow `Component Background Coordination` in `style-guidelines.md` and update all visible parts (`main` and `items`).

## Required Component Type

```json
{
  "type": "table"
}
```

## Category

`display`

## Allowed Children

None

## Required Top-Level Fields

- `wid`
- `type`
- `category`
- `properties`
- `style`
- `children`
- `layout`
- `events`

## Optional Top-Level Fields

- `name`
- `description`
- `extraData`

## ExtraData

`table` content is defined by `extraData`, together with the `row_cnt` and `col_cnt` properties. `children` must stay empty.

- `column_widths[]`: width for each column, in column order.
- `cells[]`: table cell values.
- `cells[].row`: zero-based row index.
- `cells[].col`: zero-based column index.
- `cells[].value`: visible cell text.

Do not build tables from grids of child `label` or `obj` components. Use `row_cnt`, `col_cnt`, `extraData.column_widths`, and `extraData.cells` so the generator creates a real LVGL table.

Example:

```json
{
  "children": [],
  "extraData": {
    "column_widths": [80, 120, 80],
    "cells": [
      { "row": 0, "col": 0, "value": "ID" },
      { "row": 0, "col": 1, "value": "Name" },
      { "row": 0, "col": 2, "value": "Value" },
      { "row": 1, "col": 0, "value": "01" },
      { "row": 1, "col": 1, "value": "Item A" },
      { "row": 1, "col": 2, "value": "100" }
    ]
  }
}
```

## Properties

Component properties go into the top-level `properties` array. Style names below NEVER appear here.

| Name | Type | Value Type | Category | Default |
| --- | --- | --- | --- | --- |
| `x` | `Common/Number` | `int` | `layout` | `0` |
| `y` | `Common/Number` | `int` | `layout` | `0` |
| `width` | `Common/Number` | `int` | `layout` | `300` |
| `height` | `Common/Number` | `int` | `layout` | `135` |
| `row_cnt` | `Common/Number` | `int` | `general` | `3` |
| `col_cnt` | `Common/Number` | `int` | `general` | `3` |
| `flags` | `LVGL/FLAGS` | `string` | `behavior` | `["SCROLL_CHAIN_HOR", "SCROLL_ELASTIC", "CLICKABLE", "SCROLL_CHAIN", "SNAPPABLE", "CLICK_FOCUSABLE", "SCROLL_CHAIN_VER", "PRESS_LOCK", "SCROLL_WITH_ARROW", "SCROLLABLE", "GESTURE_BUBBLE", "SCROLL_MOMENTUM"]` |
| `state` | `LVGL/STATE` | `string` | `behavior` | `[]` |

## Style Parts And States

| Part Id | Part Name | States | Required |
| --- | --- | --- | --- |
| `main` | `MAIN` | `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4` | Yes |
| `items` | `ITEMS` | `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4` | No |

## Style Properties Per Part

Each part below lists the ONLY style names allowed inside `style.parts[].states[].styles[]` for that part. Do not mix styles between parts.

State ids use the lowercase LVGL state ids listed for the part, such as `default`, `pressed`, `checked`, `focused`, and `disabled`. AI may target any listed state with `updateComponentStyle`; the application creates and enables the needed state/style data from the template when applying the change.

### Part `main` (`MAIN`)

Style names below can only appear inside `style.parts` where `id == "main"`. Do not put any style name into the component `properties` array.

States: `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4`

| Style Name | Type | Value Type | Category | Default |
| --- | --- | --- | --- | --- |
| `bg_color` | `LVGL/Color` | `color` | `background` | `"#ffffffff"` |
| `bg_opa` | `Common/Number` | `int` | `background` | `255` |
| `bg_grad_dir` | `Common/Enum` | `string` | `background` | `"NONE"` |
| `bg_grad_color` | `LVGL/Color` | `color` | `background` | `"#ffffffff"` |
| `bg_img_src` | `LVGL/ImageSrc` | `asset` | `background` | `""` |
| `border_width` | `Common/Number` | `int` | `border` | `0` |
| `border_color` | `LVGL/Color` | `color` | `border` | `"#ffffffff"` |
| `radius` | `Common/Number` | `int` | `border` | `0` |
| `pad_all` | `Common/Number` | `int` | `padding` | `0` |
| `shadow_width` | `Common/Number` | `int` | `shadow` | `0` |
| `shadow_color` | `LVGL/Color` | `color` | `shadow` | `"#000000ff"` |

### Part `items` (`ITEMS`)

Style names below can only appear inside `style.parts` where `id == "items"`. Do not put any style name into the component `properties` array.

States: `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4`

| Style Name | Type | Value Type | Category | Default |
| --- | --- | --- | --- | --- |
| `bg_color` | `LVGL/Color` | `color` | `background` | `"#ffffffff"` |
| `bg_opa` | `Common/Number` | `int` | `background` | `255` |
| `bg_grad_dir` | `Common/Enum` | `string` | `background` | `"NONE"` |
| `bg_grad_color` | `LVGL/Color` | `color` | `background` | `"#ffffffff"` |
| `bg_img_src` | `LVGL/ImageSrc` | `asset` | `background` | `""` |
| `text_color` | `LVGL/Color` | `color` | `font` | `"#000000ff"` |
| `text_opa` | `Common/Number` | `int` | `font` | `255` |
| `text_font` | `LVGL/Font` | `string` | `font` | `"inherit"` |
| `border_width` | `Common/Number` | `int` | `border` | `0` |
| `border_color` | `LVGL/Color` | `color` | `border` | `"#ffffffff"` |
| `radius` | `Common/Number` | `int` | `border` | `0` |
| `pad_all` | `Common/Number` | `int` | `padding` | `0` |


## Strict Rules

- properties[].type must equal the template type, such as Common/Number or Common/String.
- Never use valueType values such as int/string/bool as properties[].type.
- Component property names listed in `Properties` table go into the top-level `properties` array only.
- Style names listed in `Part ...` sections go into `style.parts[].states[].styles[]` only and must match the part id.
- Any state listed for a part may be targeted by `updateComponentStyle`; use lowercase state ids such as `pressed`, `checked`, `focused`, or `disabled`, not event names.
- Do not put style names (such as bg_color, arc_color, text_color, border_color, radius) into the top-level `properties` array.
- Do not put component property names (such as text, value, range, mode) into `style.parts[].states[].styles[]`.
- main/default style must exist when the spec marks it Required.
- Each style entry must use a style name listed under the same part id; do not borrow a style from another part.
