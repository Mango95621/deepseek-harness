# linechart

Source: `lvgl/src/components/definitions/allComponents/chart/LvLineChartComponent.ts`

## Purpose

LVGL Line Chart component for displaying time series data

## Required Component Type

```json
{
  "type": "linechart"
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

`linechart` data series are defined by `extraData.series`. `children` must stay empty.

- `series[]`: chart series.
- `series[].color`: series color.
- `series[].axis`: axis id, usually `"PRIMARY_Y"` or `"SECONDARY_Y"`.
- `series[].data[]`: **integer** y-values only (`int32`). Its length should match the `point_count` property.
- `cursors[]`: optional chart cursor data; keep `[]` unless an existing project uses cursors.

**Integer data rule (required):** LVGL chart stores series values as `int32`. Every value in `series[].data[]` must be a whole number (no decimals). Do not write `78.6` or `12.5`. If the user needs decimal semantics (for example weight `78.6 kg`), scale values to integers (for example `786` with `primary_y` `{"min":0,"max":1000}`) or round to integers. Decimal chart data breaks Micropython preview and may prevent the page from loading.

Do not draw a chart with child `line`, `label`, or `obj` components. Use `linechart` with `extraData.series` and chart properties such as `point_count`, `primary_x`, and `primary_y`.

### MCP `update_component_property` value formats

| Property | MCP `value` type | Example |
| --- | --- | --- |
| `point_count`, `div_line_count_x`, `div_line_count_y` | number | `30` |
| `primary_x`, `primary_y`, `secondary_y` | object `{ min, max }` | `{ "min": 0, "max": 100 }` |
| `enable_secondary_y` | boolean | `false` |

Never pass `primary_x` / `primary_y` as comma strings like `"1,6"`. Axis range is one Range object per property, not two numbers in a string and not the same as `div_line_count_x` / `div_line_count_y`.

Example:

```json
{
  "children": [],
  "extraData": {
    "series": [
      { "color": "#f3aa21ff", "axis": "PRIMARY_Y", "data": [30, 40, 50, 90] },
      { "color": "#2196f3ff", "axis": "PRIMARY_Y", "data": [20, 35, 65, 80] }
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
| `point_count` | `Common/Number` | `int` | `general` | `4` |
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


## Strict Rules

- `extraData.series[].data[]` values must be integers. MCP rejects decimals with `INVALID_CHART_DATA_INTEGER`.
- properties[].type must equal the template type, such as Common/Number or Common/String.
- Never use valueType values such as int/string/bool as properties[].type.
- Component property names listed in `Properties` table go into the top-level `properties` array only.
- Style names listed in `Part ...` sections go into `style.parts[].states[].styles[]` only and must match the part id.
- Any state listed for a part may be targeted by `updateComponentStyle`; use lowercase state ids such as `pressed`, `checked`, `focused`, or `disabled`, not event names.
- Do not put style names (such as bg_color, arc_color, text_color, border_color, radius) into the top-level `properties` array.
- Do not put component property names (such as text, value, range, mode) into `style.parts[].states[].styles[]`.
- main/default style must exist when the spec marks it Required.
- Each style entry must use a style name listed under the same part id; do not borrow a style from another part.
