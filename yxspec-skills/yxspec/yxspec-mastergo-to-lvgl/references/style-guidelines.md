# Style Guidelines

Use this file when changing properties, styles, colors, fonts, parts, or states.

## Properties vs Styles

- Use `update_component_property` for component values such as text, checked state, numeric value, range, mode, selected item, or image source.
- For `Common/Range` properties (`primary_x`, `primary_y`, `range`, `secondary_y`, etc.), pass a JSON object `{ "min": number, "max": number }` as `value`. Never pass comma strings like `"1,6"` or `"0,100"`.
- Use `update_component_style` for visual changes such as background color, text color, border, radius, opacity, padding, font size, and font family.
- Never put style names into property updates.
- Never put property names into style updates.

## Runtime Spec Is Authoritative

Include `get_component_type_spec` in `batch_get` before using unfamiliar property or style names. Use exact names from the runtime spec.

Demo projects may guide visual direction, color relationships, density, and hierarchy. Do not copy or infer property names, style names, parts, states, enum values, or defaults from demo `.bkprj` files.

Never infer style schema from web/CSS conventions. A component supports only the parts, states, and style properties returned by `get_component_type_spec`. If a part or style is absent from the spec, do not send it. Coarse-grained tools may skip unsupported schema fields and return warnings, but skipped fields are not applied.

`textarea` specifics: `placeholder` is a normal component property, not a style part. `textarea` exposes `main` and `scrollbar` parts. Use `main` padding styles such as `pad_left`, `pad_right`, `pad_top`, and `pad_bottom` when the text needs inset spacing.

## Text Language

English UI text is the default when the user does not request another language.

If the user does not specify a language, use English for all new or modified UI text.

If the user requests multilingual text, non-English UI text, language-specific fonts, or language switching, read and follow `i18n-guidelines.md`. Do not simulate language switching by using `modify_property` events to batch-change labels.

## Parts and States

Styles apply to a component part and state.

Common parts include `main`, `indicator`, `knob`, `items`, `ticks`, and `cursor`, but each component supports only a subset. Do not assume a `placeholder` part exists; for `textarea`, placeholder is a property.

Common states include `default`, `pressed`, `checked`, `disabled`, `focused`, and `hovered`. Use lowercase state ids from the spec.

Example:

```text
update_component_style(componentWid, pageId, "main", "pressed", "bg_color", "#1565c0ff")
```

## Colors

Prefer `#RRGGBBAA` so opacity is explicit:

- Red: `#ff0000ff`
- Green: `#00ff00ff`
- Blue: `#0000ffff`
- White: `#ffffffff`
- Black: `#000000ff`

## Component Background Coordination

Most components ship with an opaque white default background (`#ffffffff`) on one or more style parts. Setting only the page background with `update_page_style` does not automatically update child components. After adding or restyling a page, card, panel, or container, proactively align every visible component background with its parent context unless a contrasting card, badge, dialog, or highlighted block is intentional.

For overlay-like widgets `arc`, `scale`, and `spinner`, the default `main` background is transparent through `bg_color` alpha `00` (for example `#ffffff00`). Runtime opacity follows the color's last two hex digits; do not rely on `bg_opa` alone. Prefer keeping that transparency so the ring/gauge blends into the parent; only set a solid opaque `bg_color` (alpha `ff`) when a dial plate or backing panel is intentional. Still restyle track/indicator/tick/needle colors to match the page palette — do not leave only the decorative colors updated while a mismatched panel remains.

Apply this rule to all components that expose background styles, especially multi-part widgets such as `list`, `table`, `dropdown`, `roller`, `tabview`, `menu`, `chart`, `textarea`, and plain `label`/`obj` containers.

Workflow:

1. Decide the page or parent container background first.
2. For each newly added or visibly exposed component, include `get_component_type_spec` requests in `batch_get` and identify every part that has `bg_color` or `bg_opa`.
3. Update all visible parts in the `default` state, not only `main`. Examples:
   - `list`: `main`, and usually `main_button` / `main_item` for row backgrounds
   - `table`: `main` and `items`
   - `dropdown`: `main`, `list`, and `selected` when the opened list is visible
4. Prefer one of these fixes:
   - Set `bg_opa` to `0` when the component should visually blend into the parent.
   - Set `bg_color` to the parent/page/container background when a solid backing is needed.
   - Use a slightly lighter or darker variant only when the component is intentionally a card, row, or panel.
5. After background changes, update related `text_color`, `border_color`, and scrollbar/part colors so content stays readable. Follow `Text Contrast` below.

In the final screenshot, there must be no unintended white or light rectangles on dark or colored pages. If a component looks like a pasted block with the wrong background, fix its part styles before ending the response.

## Text Contrast

When adding or changing any visible text, or when changing a page/card/component background near existing text, proactively check text contrast against the actual rendered background.

- Dark backgrounds need light text; light backgrounds need dark text. Avoid low-contrast pairs such as gray on gray, cyan on pale blue, blue on dark navy, or white on light cards.
- If the background is an image, gradient, translucent panel, or mixed-color chart area, place text on a solid or semi-opaque backing, move it to a calmer area, or choose a stronger text color.
- Disabled or secondary text may be softer, but it must still be readable in the final screenshot.
- For primary labels, titles, values, and button captions, prefer clearly separated luminance rather than subtle tone-on-tone styling.
- After changing text color, background color, opacity, or image placement, verify every visible text element in the screenshot. Fix any text that is technically present but visually hard to read.

## Fonts

Use `font_size` for text size and `font_family` for font family. Both are style properties.

Use font names returned by `list_assets` or `get_i18n_config.availableFonts`; do not invent font family names. For language-specific font selection and non-Chinese/non-English font confirmation, follow `i18n-guidelines.md`.

For visible Chinese text, use a Chinese-capable font. The built-in default is `alibaba_puhuiti`; do not use `montserrat` for Chinese labels, titles, values, or button captions.

For generated UI text, keep body text at 14 px or larger and secondary labels at 12 px or larger. Do not use tiny fonts as the primary fix for clipped text. If text does not fit, first increase the component width or height, shorten the copy, or reorganize the layout.

When setting or changing text styles, re-check the text-bearing component dimensions with the rules in `layout-guidelines.md`.

## Page Style

Use `update_page_style` for page-level visual changes such as screen background.
