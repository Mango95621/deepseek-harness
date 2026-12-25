# tileview

Source: `lvgl/src/components/definitions/allComponents/navigation/LvTileViewComponent.ts`

## Purpose

LVGL TileView component for displaying tile-based content

## Required Component Type

```json
{
  "type": "tileview"
}
```

## Category

`navigation`

## Allowed Children

`*`

## Required Top-Level Fields

- `wid`
- `type`
- `category`
- `properties`
- `style`
- `children`
- `layout`
- `events`

## Optional Top-Level Fields

- `name`
- `description`
- `extraData`

## ExtraData

`tileview` is data-driven for tile pages, their grid positions, scroll directions, and active tile state.

- `tiles[]`: available tile pages.
- `tiles[].id`: stable tile id used by child `layout.tileId`.
- `tiles[].name`: designer display name.
- `tiles[].col`: tile column.
- `tiles[].row`: tile row.
- `tiles[].dir`: allowed scroll direction: `"NONE"`, `"ALL"`, `"LEFT"`, `"RIGHT"`, `"TOP"`, `"BOTTOM"`, `"HOR"`, or `"VER"`.
- `tiles[].bg_color`: optional tile background color.
- `selectedTileId`: tile shown in the designer.
- `initialTileId`: tile selected when generated code starts.

Use `extraData.tiles` to create swipeable tile pages. Do not create independent `obj` containers to simulate tile pages. Child components are tile content only; assign each child to a tile with `child.layout.tileId` matching `tiles[].id`. When adding a child through MCP after the `tileview` exists, set `parentId` to the `tileview` `wid` and pass `tileId`.

Never add tile page content as top-level components on the outer page. If different tiles need different widgets, those widgets must be children of the `tileview` with different `layout.tileId` values.

If the `tileview` has child content routed by `layout.tileId`, set the `tileview` `wid` to `{pageName}_{tileviewName}`. Example on page `page_2`: `"name": "Tileview_1"` and `"wid": "page_2_Tileview_1"`. Do not use a shorter id such as `page_2_tileview`, because generated C tile page object names are based on the final component id.

Example:

```json
{
  "wid": "page_2_Tileview_1",
  "name": "Tileview_1",
  "extraData": {
    "tiles": [
      { "id": "tile_home", "name": "Home", "col": 0, "row": 0, "dir": "ALL", "bg_color": "#ffffff" },
      { "id": "tile_settings", "name": "Settings", "col": 1, "row": 0, "dir": "ALL", "bg_color": "#f5f5f5" }
    ],
    "selectedTileId": "tile_home",
    "initialTileId": "tile_home"
  },
  "children": [
    {
      "layout": {
        "parent": "page_2_Tileview_1",
        "tileId": "tile_settings"
      }
    }
  ]
}
```

## Properties

Component properties go into the top-level `properties` array. Style names below NEVER appear here.

| Name | Type | Value Type | Category | Default |
| --- | --- | --- | --- | --- |
| `x` | `Common/Number` | `int` | `layout` | `0` |
| `y` | `Common/Number` | `int` | `layout` | `0` |
| `width` | `Common/Number` | `int` | `layout` | `280` |
| `height` | `Common/Number` | `int` | `layout` | `160` |
| `scrollbar_mode` | `Common/Enum` | `string` | `general` | `"OFF"` |
| `flags` | `LVGL/FLAGS` | `string` | `behavior` | `["SCROLL_CHAIN_HOR", "SCROLL_ELASTIC", "CLICKABLE", "SCROLL_CHAIN", "SNAPPABLE", "CLICK_FOCUSABLE", "SCROLL_ONE", "SCROLL_CHAIN_VER", "PRESS_LOCK", "SCROLL_WITH_ARROW", "SCROLLABLE", "GESTURE_BUBBLE", "SCROLL_MOMENTUM"]` |
| `state` | `LVGL/STATE` | `string` | `behavior` | `[]` |

## Style Parts And States

| Part Id | Part Name | States | Required |
| --- | --- | --- | --- |
| `main` | `MAIN` | `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4` | Yes |
| `scrollbar` | `SCROLLBAR` | `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4` | No |

## Style Properties Per Part

Each part below lists the ONLY style names allowed inside `style.parts[].states[].styles[]` for that part. Do not mix styles between parts.

State ids use the lowercase LVGL state ids listed for the part, such as `default`, `pressed`, `checked`, `focused`, and `disabled`. AI may target any listed state with `updateComponentStyle`; the application creates and enables the needed state/style data from the template when applying the change.

### Part `main` (`MAIN`)

Style names below can only appear inside `style.parts` where `id == "main"`. Do not put any style name into the component `properties` array.

States: `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4`

| Style Name | Type | Value Type | Category | Default |
| --- | --- | --- | --- | --- |
| `bg_color` | `LVGL/Color` | `color` | `background` | `"#ffffffff"` |
| `bg_opa` | `Common/Number` | `int` | `background` | `255` |
| `bg_grad_dir` | `Common/Enum` | `string` | `background` | `"NONE"` |
| `bg_grad_color` | `LVGL/Color` | `color` | `background` | `"#ffffffff"` |
| `bg_img_src` | `LVGL/ImageSrc` | `asset` | `background` | `""` |
| `border_width` | `Common/Number` | `int` | `border` | `0` |
| `border_color` | `LVGL/Color` | `color` | `border` | `"#ffffffff"` |
| `radius` | `Common/Number` | `int` | `border` | `0` |
| `shadow_width` | `Common/Number` | `int` | `shadow` | `0` |
| `shadow_color` | `LVGL/Color` | `color` | `shadow` | `"#000000ff"` |

### Part `scrollbar` (`SCROLLBAR`)

Style names below can only appear inside `style.parts` where `id == "scrollbar"`. Do not put any style name into the component `properties` array.

States: `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4`

| Style Name | Type | Value Type | Category | Default |
| --- | --- | --- | --- | --- |
| `bg_color` | `LVGL/Color` | `color` | `background` | `"#ffffffff"` |
| `bg_opa` | `Common/Number` | `int` | `background` | `255` |
| `bg_grad_dir` | `Common/Enum` | `string` | `background` | `"NONE"` |
| `bg_grad_color` | `LVGL/Color` | `color` | `background` | `"#ffffffff"` |
| `bg_img_src` | `LVGL/ImageSrc` | `asset` | `background` | `""` |
| `border_width` | `Common/Number` | `int` | `border` | `0` |
| `border_color` | `LVGL/Color` | `color` | `border` | `"#ffffffff"` |
| `radius` | `Common/Number` | `int` | `border` | `0` |
| `shadow_width` | `Common/Number` | `int` | `shadow` | `0` |
| `shadow_color` | `LVGL/Color` | `color` | `shadow` | `"#000000ff"` |


## Strict Rules

- properties[].type must equal the template type, such as Common/Number or Common/String.
- Never use valueType values such as int/string/bool as properties[].type.
- Component property names listed in `Properties` table go into the top-level `properties` array only.
- Style names listed in `Part ...` sections go into `style.parts[].states[].styles[]` only and must match the part id.
- Any state listed for a part may be targeted by `updateComponentStyle`; use lowercase state ids such as `pressed`, `checked`, `focused`, or `disabled`, not event names.
- Do not put style names (such as bg_color, arc_color, text_color, border_color, radius) into the top-level `properties` array.
- Do not put component property names (such as text, value, range, mode) into `style.parts[].states[].styles[]`.
- main/default style must exist when the spec marks it Required.
- Each style entry must use a style name listed under the same part id; do not borrow a style from another part.
