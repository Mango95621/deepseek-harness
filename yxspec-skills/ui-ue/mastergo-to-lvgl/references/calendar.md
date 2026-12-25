# calendar

Source: `lvgl/src/components/definitions/allComponents/advance/LvCalendarComponent.ts`

## Purpose

LVGL Calendar component for date selection

## Required Component Type

```json
{
  "type": "calendar"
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

`calendar` uses properties for current/displayed dates and `extraData` for highlighted dates and header mode. `children` must stay empty.

- `highlighted_dates[]`: dates to highlight.
- `highlighted_dates[].year`: full year.
- `highlighted_dates[].month`: month number, 1-12.
- `highlighted_dates[].day`: day number, 1-31.
- `header_type`: `"arrow"`, `"dropdown"`, or `"none"`.
- `header_years_list`: year options for dropdown headers.

Do not use child labels or buttons to imitate calendar days or the calendar header. Use the calendar properties and `extraData.highlighted_dates`.

Example:

```json
{
  "children": [],
  "extraData": {
    "highlighted_dates": [
      { "year": 2026, "month": 5, "day": 29 }
    ],
    "header_type": "arrow",
    "header_years_list": ""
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
| `height` | `Common/Number` | `int` | `layout` | `210` |
| `today_year` | `Common/Number` | `int` | `general` | `2024` |
| `today_month` | `Common/Number` | `int` | `general` | `1` |
| `today_day` | `Common/Number` | `int` | `general` | `1` |
| `showed_year` | `Common/Number` | `int` | `general` | `2024` |
| `showed_month` | `Common/Number` | `int` | `general` | `1` |
| `flags` | `LVGL/FLAGS` | `string` | `behavior` | `["SCROLL_CHAIN_HOR", "SCROLL_ELASTIC", "CLICKABLE", "SCROLL_CHAIN", "SNAPPABLE", "CLICK_FOCUSABLE", "SCROLL_CHAIN_VER", "PRESS_LOCK", "SCROLL_WITH_ARROW", "SCROLLABLE", "GESTURE_BUBBLE", "SCROLL_MOMENTUM"]` |
| `state` | `LVGL/STATE` | `string` | `behavior` | `[]` |

## Style Parts And States

| Part Id | Part Name | States | Required |
| --- | --- | --- | --- |
| `main` | `MAIN` | `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4` | Yes |
| `main_header` | `HEADER` | `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4` | No |
| `main_buttonmatrix` | `MAIN_BUTTONMATRIX` | `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4` | No |
| `items_buttonmatrix` | `ITEMS_BUTTONMATRIX` | `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4` | No |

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
| `shadow_width` | `Common/Number` | `int` | `shadow` | `0` |
| `shadow_color` | `LVGL/Color` | `color` | `shadow` | `"#000000ff"` |

### Part `main_header` (`HEADER`)

Style names below can only appear inside `style.parts` where `id == "main_header"`. Do not put any style name into the component `properties` array.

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

### Part `main_buttonmatrix` (`MAIN_BUTTONMATRIX`)

Style names below can only appear inside `style.parts` where `id == "main_buttonmatrix"`. Do not put any style name into the component `properties` array.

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
| `shadow_width` | `Common/Number` | `int` | `shadow` | `0` |
| `shadow_color` | `LVGL/Color` | `color` | `shadow` | `"#000000ff"` |

### Part `items_buttonmatrix` (`ITEMS_BUTTONMATRIX`)

Style names below can only appear inside `style.parts` where `id == "items_buttonmatrix"`. Do not put any style name into the component `properties` array.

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
| `shadow_width` | `Common/Number` | `int` | `shadow` | `0` |
| `shadow_color` | `LVGL/Color` | `color` | `shadow` | `"#000000ff"` |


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
