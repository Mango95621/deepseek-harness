# Minimal Status

Use for small screens, single-value status pages, confirmation pages, simple ready/error states, and low-information-density interfaces.

## Visual Direction

- Mood: calm, focused, clean, highly readable.
- Background: simple solid light or dark surface.
- Surfaces: minimal cards or no cards when the page has only one central message.
- Accent: one semantic color for the current state, supported by neutral text and surfaces.

## Layout Variants

- `center_status`: one central icon/value/status with one short supporting line.
- `top_value_bottom_action`: main value near the top or center, one clear action at the bottom.
- `state_banner`: large status banner with concise detail below.
- `three_item_summary`: three small indicators around one dominant state.

Use this preset when adding more decoration would reduce clarity.

## LVGL-Friendly Styling

- Use large text for the primary state or value.
- Keep secondary labels short and clearly subordinate.
- Leave generous empty space.
- Use one primary action at most unless the user asks for more controls.
- Check text fit carefully; minimal layouts make clipping very visible.

## Avoid

- Filling empty space with unnecessary cards.
- Multiple accent colors.
- Long descriptions.
- Tiny status labels on very small screens.
