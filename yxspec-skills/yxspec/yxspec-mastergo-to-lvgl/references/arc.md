# arc

Source: `lvgl/src/components/definitions/allComponents/visualization/LvArcComponent.ts`

## Purpose

LVGL Arc component for plain circular progress or value selection without tick marks.

Do not use `arc` as the primary component for dashboards, speedometers, gauge dials, or instrument panels that need tick marks or labels. Use `scale` first for those designs because `scale` provides built-in ticks, labels, needles, and colored sections.

## Visual Background Rule

Follow the general `Component Background Coordination` rule in `style-guidelines.md`. `arc` defaults to a transparent `main` background via `bg_color` alpha `00` (for example `#f6f6f600`). In this Designer, runtime opacity is taken from the color's last two hex digits; setting only `bg_opa` is not enough. Keep it transparent, or set an opaque `bg_color` (alpha `ff`) matched to the parent only when a solid backing is intentional. Do not leave an opaque white/light panel behind the arc on colored pages.

After changing the arc value, range, size, or colors, also check `main/default/arc_color`, `indicator/default/arc_color`, and `knob/default/bg_color` so the track, progress arc, and knob remain readable and color-coordinated against the parent background.

## Required Component Type

```json
{
  "type": "arc"
}
```

## Category

`visualization`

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

## Properties

Component properties go into the top-level `properties` array. Style names below NEVER appear here.

| Name | Type | Value Type | Category | Default |
| --- | --- | --- | --- | --- |
| `x` | `Common/Number` | `int` | `layout` | `0` |
| `y` | `Common/Number` | `int` | `layout` | `0` |
| `width` | `Common/Number` | `int` | `layout` | `100` |
| `height` | `Common/Number` | `int` | `layout` | `100` |
| `range` | `Common/Range` | `range` | `general` | `{"min":0,"max":100}` |
| `value` | `Common/Number` | `int` | `general` | `25` |
| `bg_start_angle` | `Common/Number` | `int` | `general` | `135` |
| `bg_end_angle` | `Common/Number` | `int` | `general` | `45` |
| `rotation` | `Common/Number` | `int` | `general` | `0` |
| `change_rate` | `Common/Number` | `int` | `general` | `720` |
| `mode` | `Common/Enum` | `string` | `general` | `"NORMAL"` |
| `flags` | `LVGL/FLAGS` | `string` | `behavior` | `["SCROLL_ELASTIC", "CLICKABLE", "SNAPPABLE", "CLICK_FOCUSABLE", "PRESS_LOCK", "SCROLL_WITH_ARROW", "GESTURE_BUBBLE", "SCROLL_MOMENTUM"]` |
| `state` | `LVGL/STATE` | `string` | `behavior` | `[]` |

## Style Parts And States

| Part Id | Part Name | States | Required |
| --- | --- | --- | --- |
| `main` | `MAIN` | `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4` | Yes |
| `indicator` | `INDICATOR` | `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4` | No |
| `knob` | `KNOB` | `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4` | No |

## Style Properties Per Part

Each part below lists the ONLY style names allowed inside `style.parts[].states[].styles[]` for that part. Do not mix styles between parts.

State ids use the lowercase LVGL state ids listed for the part, such as `default`, `pressed`, `checked`, `focused`, and `disabled`. AI may target any listed state with `updateComponentStyle`; the application creates and enables the needed state/style data from the template when applying the change.

### Part `main` (`MAIN`)

Style names below can only appear inside `style.parts` where `id == "main"`. Do not put any style name into the component `properties` array.

States: `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4`

| Style Name | Type | Value Type | Category | Default |
| --- | --- | --- | --- | --- |
| `bg_color` | `LVGL/Color` | `color` | `background` | `"#f6f6f600"` |
| `bg_opa` | `Common/Number` | `int` | `background` | `0` |
| `bg_grad_dir` | `Common/Enum` | `string` | `background` | `"NONE"` |
| `bg_grad_color` | `LVGL/Color` | `color` | `background` | `"#ffffffff"` |
| `bg_img_src` | `LVGL/ImageSrc` | `asset` | `background` | `""` |
| `border_width` | `Common/Number` | `int` | `border` | `0` |
| `border_color` | `LVGL/Color` | `color` | `border` | `"#ffffffff"` |
| `radius` | `Common/Number` | `int` | `border` | `0` |
| `pad_all` | `Common/Number` | `int` | `padding` | `0` |
| `shadow_width` | `Common/Number` | `int` | `shadow` | `0` |
| `shadow_color` | `LVGL/Color` | `color` | `shadow` | `"#000000ff"` |
| `arc_width` | `Common/Number` | `int` | `arc` | `12` |
| `arc_color` | `LVGL/Color` | `color` | `arc` | `"#e6e6e6ff"` |
| `arc_opa` | `Common/Number` | `int` | `arc` | `255` |
| `arc_rounded` | `Common/Boolean` | `bool` | `arc` | `true` |
| `arc_image_src` | `LVGL/ImageSrc` | `string` | `arc` | `""` |

### Part `indicator` (`INDICATOR`)

Style names below can only appear inside `style.parts` where `id == "indicator"`. Do not put any style name into the component `properties` array.

States: `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4`

| Style Name | Type | Value Type | Category | Default |
| --- | --- | --- | --- | --- |
| `arc_width` | `Common/Number` | `int` | `arc` | `12` |
| `arc_color` | `LVGL/Color` | `color` | `arc` | `"#2195f6ff"` |
| `arc_opa` | `Common/Number` | `int` | `arc` | `255` |
| `arc_rounded` | `Common/Boolean` | `bool` | `arc` | `true` |
| `arc_image_src` | `LVGL/ImageSrc` | `string` | `arc` | `""` |

### Part `knob` (`KNOB`)

Style names below can only appear inside `style.parts` where `id == "knob"`. Do not put any style name into the component `properties` array.

States: `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4`

| Style Name | Type | Value Type | Category | Default |
| --- | --- | --- | --- | --- |
| `bg_color` | `LVGL/Color` | `color` | `background` | `"#ffffffff"` |
| `bg_opa` | `Common/Number` | `int` | `background` | `255` |
| `bg_grad_dir` | `Common/Enum` | `string` | `background` | `"NONE"` |
| `bg_grad_color` | `LVGL/Color` | `color` | `background` | `"#ffffffff"` |
| `bg_img_src` | `LVGL/ImageSrc` | `asset` | `background` | `""` |
| `pad_all` | `Common/Number` | `int` | `padding` | `5` |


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
