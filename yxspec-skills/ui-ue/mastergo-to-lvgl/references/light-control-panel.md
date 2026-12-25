# Light Control Panel

Use for settings pages, configuration screens, forms, network setup, account-like pages, and everyday device controls.

## Visual Direction

- Mood: clean, calm, readable, practical.
- Background: white, off-white, pale gray, or very light blue-gray.
- Surfaces: white cards on a soft page background, or subtle gray sections on white.
- Accent: blue, teal, or green for primary actions; amber or red only for warnings and destructive actions.

## Layout Variants

- `form_stack`: vertically grouped fields with clear labels and one primary action.
- `section_cards`: several cards for related setting groups.
- `two_column_settings`: labels or categories on one side, controls on the other for wider screens.
- `quick_controls`: large toggles, sliders, and buttons for high-frequency actions.
- `summary_then_actions`: status summary at top, detailed controls below.

For narrow or small screens, prefer `form_stack` or `section_cards`. For landscape screens, consider `two_column_settings` or `summary_then_actions`.

## LVGL-Friendly Styling

- Use strong text contrast; dark text on light surfaces.
- Use subtle borders or light card backgrounds instead of heavy shadows.
- Keep controls large enough for touch: buttons and switches should not feel cramped.
- Align labels and controls consistently.
- Group related controls under concise headings.

## Avoid

- Overusing bright accent backgrounds.
- Low-contrast pale gray text.
- Mixing too many card sizes without a clear hierarchy.
- Making configuration pages look like dense dashboards unless the user asks for monitoring.
