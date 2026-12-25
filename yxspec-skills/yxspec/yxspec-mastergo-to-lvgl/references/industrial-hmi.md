# Industrial HMI

Use for factory screens, PLC panels, motor controls, production lines, parameter monitoring, alarms, maintenance, and operator workflows.

## Visual Direction

- Mood: robust, operational, clear, reliable.
- Background: dark graphite, navy-gray, light gray, or neutral industrial tones.
- Surfaces: clearly bounded panels, status rows, parameter blocks, and action zones.
- Accent: green for running/normal, amber for warning, red for alarm/stop, blue for information or selected state.

## Layout Variants

- `alarm_first`: alarm/status area is dominant, controls are secondary.
- `parameter_grid`: organized parameter cards or rows with values and units.
- `process_overview`: high-level machine/process state with key metrics.
- `operator_panel`: grouped controls with strong separation between normal and risky actions.
- `status_table`: compact list or table for multi-channel monitoring.

For safety-oriented pages, emphasize status and safe actions. For parameter pages, emphasize alignment, units, and fast scanning.

## LVGL-Friendly Styling

- Use high contrast and plain geometry.
- Keep labels, values, and units aligned in predictable rows or columns.
- Use color semantically and consistently; do not use red decoratively.
- Separate destructive or stop actions from normal actions.
- Use tables, lists, bars, switches, LEDs, and labels as semantic controls when available.

## Avoid

- Decorative consumer styling that weakens operational clarity.
- Low-contrast gray-on-gray values.
- Ambiguous status colors.
- Small critical controls or crowded alarm text.
