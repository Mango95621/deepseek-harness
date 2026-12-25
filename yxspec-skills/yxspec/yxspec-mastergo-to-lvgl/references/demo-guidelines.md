# Demo Guidelines

Use this file when generating a multi-page UI, a full project, or a broad redesign that needs complete-project references.

## Role Of Demo Projects

`demo/*.bkprj` files are high-level design references. Use them to understand page flow, page naming, component hierarchy, layout grouping, visual composition, asset usage, and navigation patterns.

Do not directly edit demo `.bkprj` files. Do not copy internal ids, timestamps, absolute paths, generated event ids, or project-specific asset paths into the current project.

## Available Demos

- `demo/ScooterDashbord.bkprj`: 480x272 scooter dashboard project. Prefer it for landscape dashboards, vehicle-style status screens, dense icon/value layouts, settings pages, charge/status pages, and blue/dark visual systems.
- `demo/coffe_machine_480_480.bkprj`: 480x480 coffee machine project. Prefer it for square or rounded-screen appliances, product selection flows, settings/status/service pages, card-like menus, making/progress screens, and dark UI with warm accent colors.

## Recommended Workflow

1. Inspect the current Designer project through MCP first, using `batch_get` when more than one read is needed.
2. For full-project or multi-page generation, skim the relevant demo for page decomposition, hierarchy, visual rhythm, and page transitions.
3. Create or modify the current project only through MCP write tools.
4. Before adding components or using unfamiliar fields, include `get_component_type_spec` in `batch_get`.
5. Use `component-specs/{type}/{type}.md` only when the runtime spec needs additional explanation.

## Authority Boundaries

Demo projects are not schema authorities. Do not derive component types, property names, style names, parts, states, `extraData` shapes, event parameters, enum values, or default values from demo `.bkprj` snapshots.

The authoritative order is:

1. Current Designer state from MCP read tools.
2. Runtime component specs from `batch_get` requests of type `get_component_type_spec`.
3. Supplemental documentation in `component-specs`.
4. Demo projects for design patterns only.
