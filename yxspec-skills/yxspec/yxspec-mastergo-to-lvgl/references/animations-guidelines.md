# Animations Guidelines

Use this file before creating, updating, deleting, or triggering timeline animations.

## Source Of Truth

Do not edit `timelineAnimations` directly in `.bkprj` data. Read and write timeline animations only through MCP operations.

Runtime MCP results are authoritative:

- Use `batch_get([{ "type": "list_animations" }])` to list project timeline animations.
- Use `batch_get([{ "type": "get_animation", "animationId": "..." }])` before updating an existing animation.
- Use `batch_update` with `upsert_timeline_animation` or `delete_timeline_animation`.
- Use `list_event_action_types` to confirm `trigger_animation` is supported before binding events.

## Choose The Right Animation Mechanism

| User intent | Use |
| --- | --- |
| Page transition when navigating | `navigate_page` with `animated: true` and `animationType` |
| Frame/image sequence icon | `animimg` component with `extraData.images` |
| Component property tween (move, fade, resize, color) | Timeline animation + `trigger_animation` event |

Do not simulate tweens with `modify_property` or `modify_style` events. Those apply instant changes, not animated transitions.

## Timeline Animation Model

A timeline animation contains:

- `name`: unique project-wide identifier-style name (`letters/numbers/underscore`, start with letter or underscore)
- `testComponentId`: optional preview component wid used in the Designer timeline editor
- `transition`: default tween settings (`path`, `delay`, `repeatCount`, `repeatDelay`, `reverseDuration`, `reverseDelay`, `relative`, `earlyApply`)
- `keyframes[]`: each keyframe has `timeMs`, optional `easing`, and `properties[]`

Each keyframe property uses:

- `propertyName`: must be in `supportedProperties` returned by `list_animations`
- `value`: number, or color string such as `#RRGGBB` / `#RRGGBBAA` for color properties

At runtime, `trigger_animation` plays the animation on `targetComponentId`. The preview test component and trigger target may differ.

## Supported Property Names

Use only properties returned by `list_animations.supportedProperties`. Current supported names include:

- Layout: `x`, `y`, `width`, `height`
- Visual: `bg_color`, `opa`, `border_width`, `radius`, `border_color`
- Padding: `pad_top`, `pad_bottom`, `pad_left`, `pad_right`, `pad_row`, `pad_column`
- Shadow: `shadow_color`, `shadow_width`, `shadow_spread`, `shadow_offset_x`, `shadow_offset_y`

## Common Patterns

### Fade in on page load

1. Set the target component initial `opa` style to `0` with `update_component`.
2. Create a timeline animation with one keyframe at `timeMs: 500`, property `opa: 255`, easing `ease_out`.
3. Add a page event `LV_EVENT_SCREEN_LOADED` with `trigger_animation`.

### Slide in

Use keyframes on `x` or `y` from an offset value to the final layout position.

### Color transition

Use two keyframes on `bg_color` with valid hex colors.

## MCP Write Operations

### Upsert whole animation (preferred)

```json
{
  "type": "upsert_timeline_animation",
  "name": "header_fade_in",
  "description": "Fade header in on load",
  "testComponentId": "header_panel",
  "transition": {
    "path": "ease_out",
    "delay": 0,
    "repeatCount": 1
  },
  "keyframes": [
    {
      "timeMs": 500,
      "easing": "ease_out",
      "properties": [
        { "propertyName": "opa", "value": 255 }
      ]
    }
  ]
}
```

- Omit `animationId` to create a new animation.
- Provide `animationId` to update an existing animation by id.
- If `animationId` is omitted and `name` already exists, the existing animation is replaced.

### Delete animation

```json
{
  "type": "delete_timeline_animation",
  "animationId": "header_fade_in"
}
```

`animationId` may be an animation id or name.

## Trigger Animation Event

Read `events-guidelines.md` first. After creating the animation, bind it with `add_event`:

```json
{
  "type": "add_event",
  "targetId": "home",
  "pageId": "home",
  "eventType": "LV_EVENT_SCREEN_LOADED",
  "actionType": "trigger_animation",
  "actionParams": {
    "animationId": "header_fade_in",
    "targetComponentId": "header_panel",
    "repeatCount": 1,
    "reverse": false
  },
  "description": "Play header fade-in when page loads"
}
```

For component events, `targetComponentId` may be omitted when the animated component is the event owner.

`repeatCount: 0` means infinite repeat at runtime.

## Workflow

1. Read the target page/components with `get_editor_state` or focused `batch_get`.
2. Inspect `get_editor_state.animationAudit` when changing existing project animations or trigger bindings.
3. Call `list_animations` before creating a new animation with a custom name.
3. Set any required initial component state (for example `opa: 0`) before defining the animation.
4. Use `upsert_timeline_animation` to create or replace the animation.
5. Use `add_event` / `update_event` with `trigger_animation`.
6. Re-read `list_animations` and `list_events` to verify writes.
7. Tell the user to preview the animation in the Designer timeline tab or runtime preview. MCP cannot verify motion from a static screenshot.

## Safety Rules

- Read before writing. Never invent animation property names, easing names, or ids.
- Every animation must contain at least one keyframe with at least one supported property.
- Do not claim an animation was created unless follow-up `list_animations` or `get_animation` confirms it.
- Do not claim a trigger event was added unless follow-up `list_events` confirms it.
- Timeline animation operations are project-level and do not count toward the one-page-per-batch page write limit, but still keep batches focused.

## Fine-Grained Keyframe Operations

Prefer `upsert_timeline_animation` for whole-animation create/replace. Use the operations below when you only need to patch one keyframe or animation metadata.

- `add_keyframe(animationId, timeMs, properties?, easing?)`
- `update_keyframe(animationId, keyframeId, timeMs?, properties?, easing?)`
- `remove_keyframe(animationId, keyframeId)`
- `update_timeline_animation_meta(animationId, name?, description?, testComponentId?, transition?)`

## Editor State Audit

`get_editor_state` returns:

- `animations.count` / `animations.summaries`
- `animationAudit.animationsWithoutKeyframes`
- `animationAudit.animationsWithoutProperties`
- `animationAudit.eventsReferencingMissingAnimation`

Inspect these before finishing animation-related work.

## Still Unsupported

- MCP animation playback preview
- Legacy `animations[]` property-tween model — use `timelineAnimations` only
