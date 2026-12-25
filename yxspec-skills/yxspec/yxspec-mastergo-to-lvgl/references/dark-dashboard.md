# Dark Dashboard

Use for dashboards, vehicle-style screens, battery and energy pages, sensor monitoring, and dense device status panels.

## Visual Direction

- Mood: modern, technical, high contrast, focused.
- Background: dark navy, blue-black, graphite, or near-black.
- Surfaces: slightly lighter cards or panels with clear separation from the page background.
- Accent: choose one primary accent based on content:
  - Battery, health, success, normal operation: green or cyan.
  - Speed, data, network, performance: blue or cyan.
  - Warning or attention: amber or orange.
  - Critical alarm: red, used sparingly.

## Layout Variants

- `hero_metric`: one dominant central value with small secondary status cards around it.
- `card_grid`: two to four cards for status groups with consistent spacing and alignment.
- `split_dashboard`: main visualization on one side, controls or detail list on the other.
- `gauge_focus`: arc, scale, chart, or large numeric value as the visual center.
- `status_strip`: compact row of key states along the top or bottom for dense screens.

Choose the variant from the page content, not from habit. For one primary reading, prefer `hero_metric` or `gauge_focus`. For several equal readings, prefer `card_grid` or `split_dashboard`.

## LVGL-Friendly Styling

- Prefer solid backgrounds and cards over gradients.
- Use rounded `obj` containers for cards when supported by the runtime spec.
- Keep text light on dark surfaces and reserve the strongest accent for the most important value or action.
- Coordinate child component backgrounds so no unintended white template blocks remain.
- Use charts, bars, scales, sliders, switches, and labels as semantic widgets instead of imitating them with loose labels.

## Avoid

- Too many competing accent colors.
- Dense text blocks with small fonts.
- White default components on a dark page.
- Reusing the same 2x2 card grid when the content suggests a more focused dashboard.
