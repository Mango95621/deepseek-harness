# chart

Source: `lvgl/src/components/definitions/allComponents/advance/LvChartComponent.ts`

## Purpose

LVGL Chart component for displaying data visualization

## Required Component Type

```json
{
  "type": "chart"
}
```

## Category

`advance`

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

## Data Model Guidance

Generic `chart` does not define a data-series `extraData` template. When the user asks for an actual line, bar, or scatter data visualization, prefer `linechart`, `barchart`, or `scatterchart` and fill their `extraData.series`.

When using `linechart`, `barchart`, or `scatterchart`, all series data points must be **integers** (`int32`). LVGL chart does not store decimal series values. Scale decimals (for example multiply by 10) and adjust axis ranges, or round to integers. MCP rejects non-integer chart data.

For chart axis properties (`primary_x`, `primary_y`, etc.), `update_component_property` value must be a JSON object `{ "min": number, "max": number }`, never a comma string.

Do not simulate charts with many child `line`, `label`, or `obj` components unless the user explicitly asks for a manually drawn decorative graphic.

## Properties

Component properties go into the top-level `properties` array. Style names below NEVER appear here.

| Name | Type | Value Type | Category | Default |
| --- | --- | --- | --- | --- |
| `x` | `Common/Number` | `int` | `layout` | `0` |
| `y` | `Common/Number` | `int` | `layout` | `0` |
| `width` | `Common/Number` | `int` | `layout` | `200` |
| `height` | `Common/Number` | `int` | `layout` | `150` |
| `point_count` | `Common/Number` | `int` | `general` | `10` |
| `div_line_count_h` | `Common/Number` | `int` | `general` | `5` |
| `div_line_count_v` | `Common/Number` | `int` | `general` | `5` |
| `range_min` | `Common/Number` | `int` | `general` | `0` |
| `range_max` | `Common/Number` | `int` | `general` | `100` |
| `zoom_x` | `Common/Number` | `int` | `general` | `256` |
| `zoom_y` | `Common/Number` | `int` | `general` | `256` |
| `chart_type` | `Common/Enum` | `string` | `general` | `"LINE"` |
| `flags` | `LVGL/FLAGS` | `string` | `behavior` | `["SCROLL_CHAIN_HOR", "SCROLL_ELASTIC", "CLICKABLE", "SCROLL_CHAIN", "SNAPPABLE", "CLICK_FOCUSABLE", "SCROLL_CHAIN_VER", "PRESS_LOCK", "SCROLL_WITH_ARROW", "SCROLLABLE", "GESTURE_BUBBLE", "SCROLL_MOMENTUM"]` |
| `state` | `LVGL/STATE` | `string` | `behavior` | `[]` |

## Style Parts And States

| Part Id | Part Name | States | Required |
| --- | --- | --- | --- |
| `main` | `MAIN` | `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4` | Yes |
| `series` | `SERIES` | `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4` | No |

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
| `line_width` | `Common/Number` | `int` | `line` | `2` |
| `line_color` | `LVGL/Color` | `color` | `line` | `"#e9e9e9ff"` |
| `line_opa` | `Common/Number` | `int` | `line` | `255` |

### Part `series` (`SERIES`)

Style names below can only appear inside `style.parts` where `id == "series"`. Do not put any style name into the component `properties` array.

States: `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4`

| Style Name | Type | Value Type | Category | Default |
| --- | --- | --- | --- | --- |
| `line_width` | `Common/Number` | `int` | `line` | `4` |
| `line_color` | `LVGL/Color` | `color` | `line` | `"#2196f3ff"` |
| `line_opa` | `Common/Number` | `int` | `line` | `255` |
| `size` | `Common/Number` | `int` | `general` | `4` |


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
