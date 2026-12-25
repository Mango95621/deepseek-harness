# label

Source: `lvgl/src/components/definitions/allComponents/display/LvLabelComponent.ts`

## Purpose

LVGL Label component for displaying text

Use `label` only for plain static text such as titles, captions, hints, descriptions, and short read-only text that has no dedicated widget.

Do not use `label` to imitate built-in widgets. Use the semantic component for clocks (`digitalclock`), dates (`calendar`), tables (`table`), lists (`list`), option pickers (`dropdown`/`roller`), button grids (`buttonmatrix`), dialogs (`msgbox`), navigation (`menu`/`tabview`/`tileview`), charts, gauges (`scale`), QR/bar codes, keyboards, editable text, progress, toggles, sliders, checkboxes, images, or animations.

## Required Component Type

```json
{
  "type": "label"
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

## Properties

Component properties go into the top-level `properties` array. Style names below NEVER appear here.

| Name | Type | Value Type | Category | Default |
| --- | --- | --- | --- | --- |
| `x` | `Common/Number` | `int` | `layout` | `0` |
| `y` | `Common/Number` | `int` | `layout` | `0` |
| `width` | `Common/Number` | `int` | `layout` | `60` |
| `height` | `Common/Number` | `int` | `layout` | `20` |
| `text` | `Common/String` | `string` | `general` | `"Text"` |
| `is_text_static` | `Common/Boolean` | `bool` | `general` | `false` |
| `flags` | `LVGL/FLAGS` | `string` | `behavior` | `["SCROLL_CHAIN_HOR", "SCROLL_ELASTIC", "SCROLL_CHAIN", "SNAPPABLE", "CLICK_FOCUSABLE", "SCROLL_CHAIN_VER", "PRESS_LOCK", "SCROLL_WITH_ARROW", "SCROLLABLE", "GESTURE_BUBBLE", "SCROLL_MOMENTUM"]` |
| `state` | `LVGL/STATE` | `string` | `behavior` | `[]` |
| `long_mode` | `Common/Enum` | `string` | `general` | `"WRAP"` |

## Sizing And Text Fit (read before adding any label)

A label does NOT auto-grow to fit its text. `width`/`height` are fixed pixel boxes (defaults `width=60`, `height=20`), and `long_mode` defaults to `WRAP`. This combination is the most common label bug:

- With `long_mode = "WRAP"`, any text wider than `width` wraps onto additional lines. But the default `height` (20) only fits ONE line, so the second and later lines are clipped and invisible. The text looks "cut off" or "missing".

Always size a label explicitly when you add it or change its `text`:

1. Estimate the text width in pixels. A safe rough estimate with the default font is `text_width ≈ character_count × (text_font_size × 0.6)` (use the actual `text_font` size; the built-in default is about 14px). Punctuation/spaces count as characters.
2. Decide single-line vs multi-line:
   - Single line (titles, captions, short hints): set `width ≥ text_width + 2×pad_all + a small margin`, and keep `height` ≥ one line height.
   - Intentional multi-line: choose a `width`, compute `lines = ceil(text_width / usable_width)` where `usable_width = width − 2×pad_all`, then set `height ≥ lines × line_height`, with `line_height ≈ text_font_size × 1.3` (round up). Add `pad_all` top+bottom on top of that.
3. Never leave a multi-word/long label at the default `60×20` box. Either widen `width` enough for one line, or raise `height` enough for all wrapped lines.
4. Keep the label inside its parent: `x + width ≤ parent_width` and `y + height ≤ parent_height`. Widening `width` must not push the label off-screen or over a sibling; reposition or shrink the font if space is tight.

`long_mode` alternatives (use only when the design intends it — they do NOT make the full text readable):

- `DOTS`: keeps one line and truncates overflow with `...`. Use for fixed-width slots where truncation is acceptable; the hidden text is still unreadable.
- `SCROLL` / `SCROLL_CIRCULAR`: text scrolls horizontally within `width`. Use for marquee-style single-line areas only.
- `CLIP`: hard-clips overflow with no wrap and no indicator. Almost never the right choice for normal text.

For static text that must be fully visible, prefer `WRAP` with a correctly sized `width`/`height` (or a `width` large enough for a single line). After sizing, confirm with `get_current_page_screenshot()` that every line of the label text is fully visible and not clipped.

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
- Always size labels for their text. Because `long_mode` defaults to `WRAP`, text wider than `width` wraps to extra lines, and the default `height=20` clips every line after the first. Set `width` wide enough for one line, or set `height` tall enough for all wrapped lines (see `Sizing And Text Fit`). Never leave long/multi-word text at the default `60×20` box.
