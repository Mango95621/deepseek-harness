# scale

Source: `lvgl/src/components/definitions/allComponents/advance/LvScaleComponent.ts`

## Purpose

LVGL Meter component for displaying measurement values with tick marks, labels, needles, and colored sections. Use `scale` first for dashboards, speedometers, gauge dials, and other instrument panels because it provides built-in ticks.

## Visual Background Rule

Follow the general `Component Background Coordination` rule in `style-guidelines.md`. `scale` defaults to a transparent `main` background via `bg_color` alpha `00` (for example `#ffffff00`). In this Designer, runtime opacity is taken from the color's last two hex digits; setting only `bg_opa` is not enough. Keep it transparent, or set an opaque `bg_color` matched to the parent only when a solid dial backing is intentional. Do not leave an opaque white panel behind the gauge on colored pages.

After changing size, range, ticks, needles, or sections, also coordinate tick/arc/needle/section colors and label contrast with the page palette so the gauge does not look like an unstyled default widget.

## Required Component Type

```json
{
  "type": "scale"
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

## ExtraData

`scale` uses properties for the gauge scale itself and `extraData` for needles and colored sections. `children` must stay empty.

For dashboard, speed, meter, and instrument-panel designs, prefer `scale` over `arc`. Use `arc` only for plain circular progress or value selection that does not need tick marks.

- `needles[]`: gauge indicators.
- `needles[].needle_type`: `"line"` or `"image"`.
- `needles[].needle_width`, `needle_color`, `needle_length`, `needle_rounded`: line needle style.
- `needles[].img_path`, `img_width`, `img_height`: image needle asset and size when `needle_type` is `"image"`.
- `needles[].pivot_x`, `pivot_y`: needle pivot.
- `needles[].value`: value pointed to by the needle.
- `sections[]`: colored scale ranges.
- `sections[].text_color`, `line_color`, `line_width`, `arc_color`, `arc_width`: section style.
- `sections[].start_value`, `end_value`: range covered by the section.

Do not build gauges from separate `line`, `arc`, `label`, or image components. Use one `scale` component and fill `extraData.needles` and `extraData.sections`.

Example:

```json
{
  "children": [],
  "extraData": {
    "needles": [
      {
        "needle_type": "line",
        "needle_width": 3,
        "needle_color": "#0933feff",
        "needle_length": 65,
        "needle_rounded": true,
        "pivot_x": 0,
        "pivot_y": 0,
        "value": 20
      }
    ],
    "sections": [
      {
        "text_color": "#ffff00ff",
        "line_color": "#08cffbff",
        "line_width": 2,
        "arc_color": "#03ffb0ff",
        "arc_width": 2,
        "start_value": 0,
        "end_value": 20
      }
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
| `width` | `Common/Number` | `int` | `layout` | `200` |
| `height` | `Common/Number` | `int` | `layout` | `200` |
| `tick_cnt` | `Common/Number` | `int` | `general` | `41` |
| `major_tick_nth` | `Common/Number` | `int` | `general` | `8` |
| `rotation` | `Common/Number` | `int` | `general` | `14` |
| `angle_range` | `Common/Number` | `int` | `general` | `260` |
| `range` | `Common/Range` | `range` | `general` | `{"min":0,"max":100}` |
| `label_enable` | `Common/Boolean` | `bool` | `general` | `true` |
| `mode` | `Common/Enum` | `string` | `general` | `"ROUND_INNER"` |
| `flags` | `LVGL/FLAGS` | `string` | `behavior` | `["SCROLL_CHAIN_HOR", "SCROLL_ELASTIC", "CLICKABLE", "SCROLL_CHAIN", "SNAPPABLE", "CLICK_FOCUSABLE", "SCROLL_CHAIN_VER", "PRESS_LOCK", "SCROLL_WITH_ARROW", "GESTURE_BUBBLE", "SCROLL_MOMENTUM"]` |
| `state` | `LVGL/STATE` | `string` | `behavior` | `[]` |

## Style Parts And States

| Part Id | Part Name | States | Required |
| --- | --- | --- | --- |
| `main` | `MAIN` | `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4` | Yes |
| `items` | `ITEMS` | `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4` | No |
| `indicator` | `INDICATOR` | `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4` | No |

## Style Properties Per Part

Each part below lists the ONLY style names allowed inside `style.parts[].states[].styles[]` for that part. Do not mix styles between parts.

State ids use the lowercase LVGL state ids listed for the part, such as `default`, `pressed`, `checked`, `focused`, and `disabled`. AI may target any listed state with `updateComponentStyle`; the application creates and enables the needed state/style data from the template when applying the change.

### Part `main` (`MAIN`)

Style names below can only appear inside `style.parts` where `id == "main"`. Do not put any style name into the component `properties` array.

States: `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4`

| Style Name | Type | Value Type | Category | Default |
| --- | --- | --- | --- | --- |
| `bg_color` | `LVGL/Color` | `color` | `background` | `"#ffffff00"` |
| `bg_opa` | `Common/Number` | `int` | `background` | `0` |
| `bg_grad_dir` | `Common/Enum` | `string` | `background` | `"NONE"` |
| `bg_grad_color` | `LVGL/Color` | `color` | `background` | `"#ffffffff"` |
| `bg_img_src` | `LVGL/ImageSrc` | `asset` | `background` | `""` |
| `text_color` | `LVGL/Color` | `color` | `font` | `"#000000ff"` |
| `text_opa` | `Common/Number` | `int` | `font` | `255` |
| `text_font` | `LVGL/Font` | `string` | `font` | `"inherit"` |
| `radius` | `Common/Number` | `int` | `scale` | `0` |
| `arc_width` | `Common/Number` | `int` | `scale` | `2` |
| `arc_color` | `LVGL/Color` | `color` | `scale` | `"#ff0000ff"` |
| `arc_rounded` | `Common/Boolean` | `bool` | `scale` | `false` |
| `arc_opa` | `Common/Number` | `int` | `scale` | `255` |

### Part `items` (`ITEMS`)

Style names below can only appear inside `style.parts` where `id == "items"`. Do not put any style name into the component `properties` array.

States: `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4`

| Style Name | Type | Value Type | Category | Default |
| --- | --- | --- | --- | --- |
| `len` | `Common/Number` | `int` | `tick` | `10` |
| `line_width` | `Common/Number` | `int` | `tick` | `2` |
| `line_color` | `LVGL/Color` | `color` | `tick` | `"#ff0000ff"` |
| `line_rounded` | `Common/Boolean` | `bool` | `tick` | `false` |
| `disable` | `Common/Boolean` | `bool` | `tick` | `false` |
| `line_opa` | `Common/Number` | `int` | `tick` | `255` |

### Part `indicator` (`INDICATOR`)

Style names below can only appear inside `style.parts` where `id == "indicator"`. Do not put any style name into the component `properties` array.

States: `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4`

| Style Name | Type | Value Type | Category | Default |
| --- | --- | --- | --- | --- |
| `len` | `Common/Number` | `int` | `tick` | `20` |
| `line_width` | `Common/Number` | `int` | `tick` | `4` |
| `line_color` | `LVGL/Color` | `color` | `tick` | `"#00ffffff"` |
| `line_rounded` | `Common/Boolean` | `bool` | `tick` | `false` |
| `disable` | `Common/Boolean` | `bool` | `tick` | `false` |
| `line_opa` | `Common/Number` | `int` | `tick` | `255` |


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
