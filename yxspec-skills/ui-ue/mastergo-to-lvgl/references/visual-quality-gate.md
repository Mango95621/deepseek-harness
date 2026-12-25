# Visual Quality Gate

Use this file before accepting any visible UI design as complete.

A design is not complete just because components were created successfully. The final screenshot must look like a coherent product UI, not a collection of default widgets.

## Minimum Acceptance Criteria

Before finishing, the UI must pass all checks below.

### Visual Hierarchy

- The page has a clear primary focus.
- Primary, secondary, and tertiary information are visually distinguishable.
- Important actions are more prominent than secondary actions.
- The viewer can understand what matters first within a few seconds.

### Composition

- The layout looks intentional and balanced.
- Empty space is used deliberately, not because the page is unfinished.
- Related elements are grouped into clear sections.
- The screen does not look like unrelated widgets placed on a canvas.
- Main content is sized appropriately relative to the available screen area.

### Visual Consistency

- Colors, borders, radius, spacing, and typography feel like one design system.
- Components do not retain default styling that clashes with the selected style.
- Repeated elements use consistent sizing, spacing, and alignment.
- Backgrounds and component surfaces are coordinated across the page.

### Completeness

- The UI includes enough surrounding structure to feel finished.
- Supporting information and actions are placed with clear hierarchy.
- The design has a coherent top/middle/bottom, left/right, or other intentional page structure.
- The result should be acceptable as a product preview screenshot.

### Readability And Usability

- Text is readable at the target screen size.
- Controls are large enough to be understood and used.
- Status, values, and actions are easy to scan.
- Important content does not depend on tiny labels or unclear visual cues.
- For multilingual UI, follow `i18n-guidelines.md`: every configured language renders readable text with the correct font on every affected page; Chinese or other non-Latin text must not appear as tofu boxes, missing glyphs, or fallback garbage.
- For language switch controls, labels must follow the **current UI language script** (English UI: `Chinese` / `English`; Chinese UI: `中文` / `英文`; Japanese UI: `中国語` / `英語` / `日本語`). Do not leave native-script names such as `中文` on an English page that uses a Latin font. Verify the switcher in every configured language screenshot.

### No Unfinished Artifacts

- No unintended default white blocks or mismatched component backgrounds.
- No debug-like rows, raw parameter boxes, or placeholder-looking controls unless explicitly requested.
- No accidental scrollbars.
- No clipped, crowded, misaligned, or floating components.
- No large blank regions that make the UI look incomplete.
- No important widget appears visually isolated without supporting layout context.

### Overlay Widget Blend And Palette (`arc` / `scale` / `spinner`)

When the page contains `arc`, `scale`, or `spinner`, the final screenshot must also pass:

- **Background blend**: no opaque white or light-gray rectangle behind the ring/gauge/loading spinner unless a solid dial plate was intentional. Prefer transparent `main` via `bg_color` alpha `00` (for example `#ffffff00`) or an opaque `bg_color` matched to the parent.
- **Tone coordination**: track/indicator/tick/needle/section colors belong to the same page palette; do not leave default gray/blue/red accents that clash with a dark or themed page.
- **Contrast**: ticks, labels, center values, progress arcs, and needles remain readable on the real rendered background.

## Rejection Rules

Do not accept the design as complete if any of these are true:

- It looks like raw default LVGL widgets placed on a page.
- It lacks a clear visual center or main content area.
- The main widget is too small or visually isolated.
- The layout is technically valid but aesthetically unfinished.
- Colors or backgrounds are visibly inconsistent.
- An `arc`, `scale`, or `spinner` shows an unintended white/light panel or clashing default colors.
- A language-switch label uses the wrong script for the current UI language, or shows tofu boxes / missing glyphs.
- The page would not be acceptable as a product demo screenshot.
- The design only passes technical checks but fails visual polish.

If any rejection rule applies, continue improving the layout, styling, hierarchy, spacing, and component composition before the final response.

## Final Screenshot Review

After calling `get_current_page_screenshot()`, inspect the screenshot against this quality gate in addition to technical layout checks.

If the screenshot reveals low visual completion, do not finish. Apply another focused MCP update, then take another screenshot and review again.

For tasks that add or change language switching, use the multilingual verification flow in `i18n-guidelines.md` in addition to this visual quality gate.
