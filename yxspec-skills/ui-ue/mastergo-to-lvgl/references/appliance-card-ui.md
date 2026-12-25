# Appliance Card UI

Use for home appliances, coffee machines, kitchen devices, smart home controls, product selection, recipes, modes, and friendly consumer-device flows.

## Visual Direction

- Mood: friendly, tactile, warm, easy to understand.
- Background: warm dark, cream, soft gray, or muted color surfaces depending on the product.
- Surfaces: rounded cards, large touch targets, clear product or mode groups.
- Accent: warm amber, orange, teal, or product-themed color. Use green for ready/complete states and red/orange for problems.

## Layout Variants

- `product_grid`: cards for drink/product/mode selection.
- `mode_carousel`: a few large options with one highlighted selection.
- `making_progress`: one central progress/status area with secondary details below.
- `home_control`: large primary action plus smaller mode and status controls.
- `service_status`: friendly status summary with maintenance or refill indicators.

Choose a layout that makes the next user action obvious. Product and mode pages should feel more visual and less data-dense than industrial or dashboard pages.

## LVGL-Friendly Styling

- Use cards and buttons with comfortable spacing and rounded corners.
- Make the selected item visually obvious with accent fill, border, or text color.
- Use short labels because embedded fonts and small screens have limited space.
- Prefer semantic widgets such as `button`, simple built-in `list`, `slider`, `bar`, `image`, and `label` when they match the content. For custom product or settings rows, use `obj` row cards inside a scrollable `obj` viewport.
- If images are available, use them as supporting icons or product previews, not as the only source of meaning.

## Avoid

- Cold industrial palettes for consumer appliance pages unless requested.
- Tiny option labels or dense status tables.
- Too many equal-weight buttons; create a clear primary action.
- Copying the same card grid when the content calls for a progress or selected-mode focus.
