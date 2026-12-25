# Events Guidelines

Use this file before adding, updating, removing, or explaining component/page events.

## Source Of Truth

Do not edit `events` arrays directly in `.bkprj` data. Read and write events only through MCP operations.

Runtime MCP results are authoritative:

- Use `batch_get([{ "type": "list_event_types", "targetType": "component" }])` for component event types.
- Use `batch_get([{ "type": "list_event_types", "targetType": "page" }])` for page event types.
- Use `batch_get([{ "type": "list_event_action_types" }])` for action types currently supported by MCP.
- Use `batch_get([{ "type": "list_events", "targetId": targetId, "pageId": pageId }])` before updating or removing existing events.
- `get_page_tree` and `get_editor_state` include event summaries and `eventAudit`. Use `eventAudit.missingEventComponents` to find interactive components that currently have no event binding.

The reference lists below are guidance only. If MCP returns a different list, follow MCP.

## Event Model

An event binding has four required ideas:

- `targetId`: component wid, page wid, or page name that owns the event.
- `eventType`: LVGL event that triggers the action, such as `LV_EVENT_CLICKED`.
- `actionType`: action to perform when the event fires.
- `actionParams`: parameters for the chosen action type.

Stored events may also include `id`, `enabled`, `description`, `createdAt`, and `updatedAt`.

## Common Component Event Types

Prefer these common events when they match the user's intent:

- `LV_EVENT_CLICKED`: normal button/touch activation after release.
- `LV_EVENT_PRESSED`: immediate touch-down behavior.
- `LV_EVENT_RELEASED`: release behavior.
- `LV_EVENT_LONG_PRESSED`: long press.
- `LV_EVENT_VALUE_CHANGED`: slider, switch, dropdown, roller, textarea, calendar, or other value changes.
- `LV_EVENT_CHECKED`: component becomes checked.
- `LV_EVENT_UNCHECKED`: component becomes unchecked.
- `LV_EVENT_GESTURE_LEFT`: left swipe.
- `LV_EVENT_GESTURE_RIGHT`: right swipe.
- `LV_EVENT_GESTURE_TOP`: upward swipe.
- `LV_EVENT_GESTURE_BOTTOM`: downward swipe.
- `LV_EVENT_FOCUSED`: component gets focus.
- `LV_EVENT_DEFOCUSED`: component loses focus.

Do not use style states such as `pressed`, `focused`, or `disabled` as event types. Event types use LVGL names such as `LV_EVENT_CLICKED`.

## Common Page Event Types

Use page events for page lifecycle behavior:

- `LV_EVENT_SCREEN_LOAD_START`: page starts loading.
- `LV_EVENT_SCREEN_LOADED`: page has loaded.
- `LV_EVENT_SCREEN_UNLOAD_START`: page starts unloading.
- `LV_EVENT_SCREEN_UNLOADED`: page has unloaded.

## MCP-Supported Action Types

Only use action types returned by `list_event_action_types`. Current MCP-supported actions are:

- `navigate_page`: jump to a target page.
- `modify_property`: modify one or more component properties.
- `modify_style`: modify one or more component style properties.
- `trigger_animation`: play a project timeline animation on a target component.
- `switch_language`: switch to a configured project i18n language.

Do not use `call_function` or `custom_code` through MCP unless `list_event_action_types` returns them. They may exist in the Designer internals, but unsupported MCP actions are rejected.

Read `animations-guidelines.md` before using `trigger_animation`.

## Action Params

### `navigate_page`

Required:

- `targetPageId`: target page wid or name.

Optional:

- `animated`: boolean.
- `animationType`: one of `none`, `over_left`, `over_right`, `over_top`, `over_bottom`, `move_left`, `move_right`, `move_top`, `move_bottom`, `fade_in`, `fade_out`, `out_left`, `out_right`, `out_top`, `out_bottom`.
- `duration`: non-negative number in milliseconds.
- `delay`: non-negative number in milliseconds.
- `autoDel`: boolean.
- `isClean`: boolean.

### `modify_property`

Use this to change component properties. Validate property names and values with `get_component` or `get_component_type_spec` first.

Shape:

```json
{
  "components": [
    {
      "targetComponentId": "status_label",
      "properties": [
        { "propertyId": "text", "propertyValue": "Ready" }
      ]
    }
  ]
}
```

### `modify_style`

Use this to change component styles. Validate `partId`, `stateId`, style names, and value shapes with `get_component_type_spec` first.

Shape:

```json
{
  "components": [
    {
      "targetComponentId": "status_panel",
      "partId": "main",
      "stateId": "default",
      "styles": [
        { "stylePropertyId": "bg_color", "stylePropertyValue": "#2ecc71ff" }
      ]
    }
  ]
}
```

### `trigger_animation`

Use this to play a timeline animation defined in the project. Create the animation first with `upsert_timeline_animation`. See `animations-guidelines.md`.

Required:

- `animationId`: timeline animation id or name (stored as id after write).
- `targetComponentId`: component wid that runs the animation at runtime. For component events, this may be omitted when the animated component is the event owner.

Optional:

- `repeatCount`: non-negative number. `0` means infinite repeat. Default `1`.
- `reverse`: boolean. Default `false`.

Shape:

```json
{
  "animationId": "header_fade_in",
  "targetComponentId": "header_panel",
  "repeatCount": 1,
  "reverse": false
}
```

### `switch_language`

Use this for a language button, dropdown, or menu item that switches the runtime UI language. Before writing this event, read and follow `i18n-guidelines.md`; it defines the required `get_i18n_config` checks, language/font confirmation rules, selector UI, language-name label script rules, and verification steps.

Unless the user specifies another entry point, put the language switch control on the main/start page.

For more than two switchable languages, `i18n-guidelines.md` prefers one primary language control that reveals per-language options. Each option should bind its own `switch_language` event unless MCP explicitly supports conditional branching.

Visible language names must follow the current UI language script (English UI shows `Chinese` / `English`, Chinese UI shows `中文` / `英文`, and so on). Do not put native-script labels such as `中文` into `en_*` translations while the control uses the English font scheme.

Required:

- `targetLanguage`: configured LVGL language code such as `zh_CN` or `en_US`.

Optional:

- `refreshPage`: boolean. Default `false`.

Shape:

```json
{
  "targetLanguage": "zh_CN",
  "refreshPage": false
}
```

## Workflow

1. Read the current page and target component/page with `get_editor_state` or focused `batch_get`.
2. Call `list_event_types` for the target kind (`component` or `page`).
3. Call `list_event_action_types`.
4. If changing existing events, call `list_events` first and use the returned `eventId`.
5. Use `batch_update` with `add_event`, `update_event`, or `remove_event`.
6. Re-read `list_events` for every target changed in step 5. Do not claim an event was added, updated, or removed unless the follow-up `list_events` result proves it.
7. Re-read `get_page_tree` or `get_editor_state` and inspect `eventAudit.missingEventComponents` before finishing.

## Event Coverage Review

When the user asks to create or redesign an interactive UI, do not only add visual controls. Check whether visible controls imply behavior:

- Buttons and image buttons usually need `LV_EVENT_CLICKED` unless they are decorative, disabled, or explicitly placeholder-only.
- Switches, sliders, dropdowns, rollers, spinboxes, textareas, calendars, and button matrices usually need `LV_EVENT_VALUE_CHANGED` or another matching value/change event when the user's request implies behavior.
- Navigation controls, back buttons, next buttons, submit buttons, save buttons, cancel buttons, menu entries, and tab/tile actions should be reviewed for navigation or state-change events.

Use `eventAudit.missingEventComponents` as a checklist. For each missing interactive component:

1. If the user's request clearly implies an action, add the event.
2. If the purpose is ambiguous, either ask the user or state the assumption.
3. If the component is purely visual, disabled, or placeholder-only, leave it without an event and mention that it was intentionally left unbound.

Before the final response for event-related work, the AI must be able to answer:

- Which event targets were changed?
- Which `eventId` values were created/updated/removed?
- Which interactive components still have no event, and why?

## Batch Operation Examples

Add a button click event that navigates to a settings page:

```json
{
  "type": "add_event",
  "targetId": "settings_btn",
  "pageId": "home",
  "eventType": "LV_EVENT_CLICKED",
  "actionType": "navigate_page",
  "actionParams": {
    "targetPageId": "settings",
    "animated": true,
    "animationType": "move_left",
    "duration": 300
  },
  "description": "Open settings page"
}
```

Update an existing event:

```json
{
  "type": "update_event",
  "targetId": "settings_btn",
  "pageId": "home",
  "eventId": "event_123",
  "enabled": false
}
```

Remove an event:

```json
{
  "type": "remove_event",
  "targetId": "settings_btn",
  "pageId": "home",
  "eventId": "event_123"
}
```

## Safety Rules

- Read before writing. Never invent target ids, page ids, event types, action types, properties, style parts, states, or style properties.
- Use `LV_EVENT_CLICKED` for ordinary button activation unless the user asks for press-down, release, long-press, gesture, or value-change behavior.
- Use `LV_EVENT_VALUE_CHANGED` for sliders, switches, dropdowns, rollers, text input, calendar changes, and other value changes.
- For `modify_property` and `modify_style`, validate target component schema before writing the event.
- After every event write, verify with `list_events`. If verification fails, fix the event or report that the event was not added.
- Screenshot inspection is not enough for events. Always combine visual review with `list_events` and `eventAudit`.
- Visible event behavior still requires preview or runtime testing by the user.
