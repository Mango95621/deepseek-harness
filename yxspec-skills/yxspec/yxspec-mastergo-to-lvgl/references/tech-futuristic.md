# Tech Futuristic

Use for futuristic technology interfaces, smart devices, AI panels, cyber-style dashboards, advanced controls, and high-impact product demos.

## Visual Direction

- Mood: futuristic, sharp, energetic, high-tech.
- Background: deep black, blue-black, dark violet, or dark graphite.
- Surfaces: layered panels, thin borders, HUD-like blocks, glowing accents, and clean geometric grouping.
- Accent: cyan, electric blue, violet, magenta, or neon green. Use one dominant accent and one subtle secondary accent at most.

## Layout Variants

- `hud_centerpiece`: central metric, dial, or status block with surrounding compact indicators.
- `neon_card_grid`: card grid with thin borders and strong accent highlights.
- `split_command`: large visualization on one side, action/status panel on the other.
- `radial_focus`: circular gauge, scale, or arc as the visual anchor.
- `data_console`: dense but aligned metric groups, charts, and status tags.

Choose this preset when the page should feel more futuristic than ordinary `blue-tech`. Keep the effect LVGL-friendly: use solid colors, borders, opacity, and clear geometry instead of unsupported CSS-like glow effects.

## LVGL-Friendly Styling

- Use thin borders and high-contrast accent lines to suggest a futuristic HUD.
- Keep backgrounds dark enough for bright accent text and indicators.
- Use `scale`, `arc`, `bar`, charts, labels, buttons, and `obj` panels as semantic building blocks.
- Make primary status values large and visually dominant.
- Coordinate all component backgrounds so no default white blocks remain.

## Avoid

- Too many neon colors competing with each other.
- Decorative lines that make the UI harder to read.
- Low-contrast blue-on-blue text.
- Pretending unsupported blur, glow, or gradient effects exist when the runtime spec does not support them.
