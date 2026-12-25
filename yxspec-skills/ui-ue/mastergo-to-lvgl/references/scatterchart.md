# scatterchart

Source: `lvgl/src/components/definitions/allComponents/chart/LvScatterChartComponent.ts`

## Purpose

LVGL Scatter Chart component for displaying time series data

## Required Component Type

```json
{
  "type": "scatterchart"
}
```

## Category

`chart`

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

`scatterchart` data series are defined by `extraData.series`. `children` must stay empty.

- `series[]`: chart series.
- `series[].color`: series color.
- `series[].axis`: axis id, usually `"PRIMARY_Y"` or `"SECONDARY_Y"`.
- `series[].data.x[]`: **integer** x-values only (`int32`).
- `series[].data.y[]`: **integer** y-values only (`int32`). The `x` and `y` arrays should have the same length and match the `point_count` property.
- `cursors[]`: optional chart cursor data; keep `[]` unless an existing project uses cursors.

**Integer data rule (required):** every value in `series[].data.x[]` and `series[].data.y[]` must be a whole number (no decimals). Scale or round before writing extraData. Decimal values break preview generation and may prevent the page from loading.

Do not draw scatter points with child labels or objects. Use `scatterchart` with `extraData.series` and chart properties such as `point_count`, `primary_x`, and `primary_y`.

### MCP `update_component_property` value formats

| Property | MCP `value` type | Example |
| --- | --- | --- |
| `point_count`, `div_line_count_x`, `div_line_count_y` | number | `10` |
| `primary_x`, `primary_y`, `secondary_y` | object `{ min, max }` | `{ "min": 0, "max": 200 }` |
| `enable_secondary_y` | boolean | `false` |

Never pass axis range properties as comma strings like `"1,6"`.

Example:

```json
{
  "children": [],
  "extraData": {
    "series": [
      {
        "color": "#ff0101",
        "axis": "PRIMARY_Y",
        "data": {
          "x": [10, 20, 30, 40, 50],
          "y": [10, 50, 66, 75, 54]
        }
      }
    ],
    "cursors": []
  }
}
```

## Properties

Component properties go into the top-level `properties` array. Style names below NEVER appear here.

| Name | Type | Value Type | Category | Default |
| --- | --- | --- | --- | --- |
| `x` | `Common/Number` | `int` | `layout` | `0` |
| `y` | `Common/Number` | `int` | `layout` | `0` |
| `width` | `Common/Number` | `int` | `layout` | `280` |
| `height` | `Common/Number` | `int` | `layout` | `160` |
| `point_count` | `Common/Number` | `int` | `general` | `5` |
| `primary_x` | `Common/Range` | `range` | `general` | `{"min":0,"max":100}` |
| `primary_y` | `Common/Range` | `range` | `general` | `{"min":0,"max":100}` |
| `enable_secondary_y` | `Common/Boolean` | `bool` | `general` | `false` |
| `secondary_y` | `Common/Range` | `range` | `general` | `{"min":0,"max":100}` |
| `div_line_count_x` | `Common/Number` | `int` | `general` | `10` |
| `div_line_count_y` | `Common/Number` | `int` | `general` | `10` |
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
| `line_width` | `Common/Number` | `int` | `line` | `1` |
| `line_color` | `LVGL/Color` | `color` | `line` | `"#e9e9e9ff"` |
| `line_dash_width` | `Common/Number` | `int` | `line` | `4` |
| `line_dash_gap` | `Common/Number` | `int` | `line` | `4` |

### Part `items` (`ITEMS`)

Style names below can only appear inside `style.parts` where `id == "items"`. Do not put any style name into the component `properties` array.

States: `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4`

| Style Name | Type | Value Type | Category | Default |
| --- | --- | --- | --- | --- |
| `line_rounded` | `Common/Boolean` | `bool` | `line` | `true` |
| `line_width` | `Common/Number` | `int` | `line` | `0` |


## Strict Rules

- `extraData.series[].data.x[]` and `extraData.series[].data.y[]` values must be integers. MCP rejects decimals with `INVALID_CHART_DATA_INTEGER`.
- properties[].type must equal the template type, such as Common/Number or Common/String.
- Never use valueType values such as int/string/bool as properties[].type.
- Component property names listed in `Properties` table go into the top-level `properties` array only.
- Style names listed in `Part ...` sections go into `style.parts[].states[].styles[]` only and must match the part id.
- Any state listed for a part may be targeted by `updateComponentStyle`; use lowercase state ids such as `pressed`, `checked`, `focused`, or `disabled`, not event names.
- Do not put style names (such as bg_color, arc_color, text_color, border_color, radius) into the top-level `properties` array.
- Do not put component property names (such as text, value, range, mode) into `style.parts[].states[].styles[]`.
- main/default style must exist when the spec marks it Required.
- Each style entry must use a style name listed under the same part id; do not borrow a style from another part.
