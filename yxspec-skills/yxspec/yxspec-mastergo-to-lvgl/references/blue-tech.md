# Blue Tech

Use for IoT devices, gateways, connectivity pages, network status, data monitoring, communication dashboards, and technical overview screens.

## Visual Direction

- Mood: precise, connected, modern, cool.
- Background: deep blue, blue-black, pale blue-gray, or clean white depending on screen context.
- Surfaces: layered panels, network/status cards, compact metric groups.
- Accent: cyan, electric blue, teal, or green for online/healthy states. Use amber/red only for warnings and faults.

## Layout Variants

- `connection_overview`: central connection state with surrounding signal, latency, and device counts.
- `metric_cards`: data-oriented cards for throughput, devices, packets, battery, or uptime.
- `network_list`: list or table of nodes, channels, or connections.
- `status_plus_controls`: status summary with network actions such as scan, pair, reset, or apply.
- `chart_focus`: chart or bar display as the main data visualization.

Choose a variant that makes connectivity state obvious first, then details and actions.

## LVGL-Friendly Styling

- Use clear online/offline status colors.
- Pair numbers with units and concise labels.
- Use `bar`, `linechart`, `table`, simple built-in `list`, `switch`, and `button` components when they match the data. For custom device rows, connection cards, or rows with right-side status/actions, use an `obj`-based scrollable list.
- Keep background coordination consistent across charts, lists, and tables.
- Avoid overloading the page with decorative network metaphors that are hard to implement in LVGL.

## Avoid

- Blue text on dark blue backgrounds with poor contrast.
- Too many tiny metrics without hierarchy.
- Red for normal disconnected states unless it is truly critical.
- Making control pages look like passive dashboards when the user needs actions.
