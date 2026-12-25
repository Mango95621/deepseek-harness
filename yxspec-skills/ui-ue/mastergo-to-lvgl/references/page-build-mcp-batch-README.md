# Visual Style Presets

Use this directory when the user asks to create, redesign, beautify, or substantially restyle a page or UI region.

## Core Principle

Style presets are not fixed templates. Use them as visual direction, palette ranges, spacing rules, and layout families. Adapt the final composition to the user's content, screen size, component availability, and current page structure. Do not repeat the same card layout for every request.

## When To Choose A Preset

If the user explicitly specifies a visual style, follow the user's style and use the closest preset only as support.

If the user does not specify a visual style, choose one preset before designing. Do not use a fixed scenario-to-style mapping. The same product category can be designed with different visual directions depending on the desired mood, screen density, information priority, and need for variety.

Consider all available presets as candidates:

- `dark-dashboard.md`
- `light-control-panel.md`
- `appliance-card-ui.md`
- `industrial-hmi.md`
- `minimal-status.md`
- `blue-tech.md`
- `tech-futuristic.md`
- `business-professional.md`

Choose a preset that supports the primary page goal while also creating a distinct visual result:

- Monitoring pages should emphasize readability, status color, and fast scanning.
- Control pages should emphasize clear actions, safe spacing, and obvious affordances.
- Product or appliance pages should emphasize warmth, cards, and a friendly hierarchy.
- Industrial pages should emphasize robustness, contrast, and alarm visibility.
- Repeated requests for the same category should intentionally vary color palette, composition, visual focus, and layout variant instead of choosing the same preset every time.

## Selection Workflow

1. Read the current page size, page tree, and available component types through MCP.
2. Infer the page purpose, mood, information priority, and desired density from the user's words, existing page name, and current component content.
3. Pick one primary preset and one optional secondary influence only when useful. If the same kind of screen was recently generated, choose a noticeably different direction unless the user asked to keep the previous style.
4. Choose a layout variant from the selected preset based on content density and screen aspect ratio.
5. Apply colors, typography scale, spacing, and component hierarchy from the preset while respecting runtime component specs.
6. Verify with `get_current_page_screenshot()` and fix readability, contrast, alignment, clipping, and unintended default backgrounds.

## Anti-Sameness Rules

- Do not always use the same top-title plus card-grid composition.
- Vary layout by content: one hero metric, split dashboard, radial/gauge focus, list-first, control-first, or compact status strip.
- Vary accent color semantically: green for healthy/energy, cyan or blue for data/network, orange for warning, red only for critical states, warm amber for appliance/product flows.
- For repeated prompts in the same domain, deliberately rotate at least two of these: background tone, accent color, layout variant, information hierarchy, card shape, and visual center.
- Keep a consistent design system inside one page, but do not force unrelated pages to look identical.
- Avoid decorative complexity that LVGL cannot render reliably; prefer strong spacing, contrast, hierarchy, and clean component styling.
