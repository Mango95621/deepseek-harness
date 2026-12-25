# tabview

Source: `lvgl/src/components/definitions/allComponents/navigation/LvTabViewComponent.ts`

## Purpose

LVGL TabView component for displaying tabbed content

## Required Component Type

```json
{
  "type": "tabview"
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

`tabview` is data-driven for tab headers and active tab state.

- `tabs[]`: tab header definitions.
- `tabs[].name`: visible tab text.
- `tabs[].name_i18nEnabled`: optional i18n flag.
- `tabs[].is_name_static`: optional static-text flag.
- `selectedTabIndex`: tab shown in the designer.
- `initialTabIndex`: tab selected when generated code starts; falls back to `selectedTabIndex` if omitted.

Use `extraData.tabs` to create tabs. Do not create `label` components to imitate a tab bar. Child components are page content only; assign each child to a tab with `child.layout.tabIndex` where `0` means the first tab. When adding a child through MCP after the `tabview` exists, set `parentId` to the `tabview` `wid` and pass `tabIndex`.

Never add tab page content as top-level components on the outer page. If different tabs need different widgets, those widgets must be children of the `tabview` with different `layout.tabIndex` values.

If the `tabview` has child content routed by `layout.tabIndex`, set the `tabview` `wid` to `{pageName}_{tabviewName}`. Example on page `page_2`: `"name": "Tabview_1"` and `"wid": "page_2_Tabview_1"`. Do not use a shorter id such as `page_2_tabview`, because generated C tab page object names are based on the final component id.

## Tab Content Coordinates

Children assigned with `layout.tabIndex` are positioned inside the selected tab content area, not on the outer page and not on the tabview's full rectangle. Do not add the tab bar height or top header offset to child `y` values.

For a top tab bar, the first row of tab content should usually start near `x: 8..12` and `y: 8..12` inside the tab page. Do not start children at `y: tab_bar_size`, `y: 34`, or any other value that reserves tab header space again; that double offset pushes the bottom of the tab content out of view. When placing tall content, compute height against the available tab content area after the chosen local margin.

Example:

```json
{
  "wid": "page_2_Tabview_1",
  "name": "Tabview_1",
  "extraData": {
    "tabs": [
      { "name": "General", "name_i18nEnabled": false, "is_name_static": false },
      { "name": "Network", "name_i18nEnabled": false, "is_name_static": false },
      { "name": "About", "name_i18nEnabled": false, "is_name_static": false }
    ],
    "selectedTabIndex": 0,
    "initialTabIndex": 0
  },
  "children": [
    {
      "layout": {
        "parent": "page_2_Tabview_1",
        "tabIndex": 1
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
| `tab_bar_size` | `Common/Number` | `int` | `general` | `50` |
| `tab_bar_position` | `Common/Enum` | `string` | `general` | `"TOP"` |
| `flags` | `LVGL/FLAGS` | `string` | `behavior` | `["SCROLL_CHAIN_HOR", "SCROLL_ELASTIC", "CLICKABLE", "SCROLL_CHAIN", "SNAPPABLE", "CLICK_FOCUSABLE", "SCROLL_CHAIN_VER", "PRESS_LOCK", "SCROLL_WITH_ARROW", "SCROLLABLE", "GESTURE_BUBBLE", "SCROLL_MOMENTUM"]` |
| `state` | `LVGL/STATE` | `string` | `behavior` | `[]` |

## Style Parts And States

| Part Id | Part Name | States | Required |
| --- | --- | --- | --- |
| `main` | `MAIN` | `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4` | Yes |
| `main_tabbar` | `TABBAR` | `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4` | No |
| `main_tabbaritem` | `TABBAR ITEM` | `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4` | No |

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
| `text_color` | `LVGL/Color` | `color` | `font` | `"#000000ff"` |
| `text_opa` | `Common/Number` | `int` | `font` | `255` |
| `text_font` | `LVGL/Font` | `string` | `font` | `"inherit"` |
| `border_width` | `Common/Number` | `int` | `border` | `0` |
| `border_color` | `LVGL/Color` | `color` | `border` | `"#ffffffff"` |
| `radius` | `Common/Number` | `int` | `border` | `0` |
| `shadow_width` | `Common/Number` | `int` | `shadow` | `0` |
| `shadow_color` | `LVGL/Color` | `color` | `shadow` | `"#000000ff"` |

### Part `main_tabbar` (`TABBAR`)

Style names below can only appear inside `style.parts` where `id == "main_tabbar"`. Do not put any style name into the component `properties` array.

States: `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4`

| Style Name | Type | Value Type | Category | Default |
| --- | --- | --- | --- | --- |
| `bg_color` | `LVGL/Color` | `color` | `background` | `"#ffffffff"` |
| `bg_opa` | `Common/Number` | `int` | `background` | `255` |
| `bg_grad_dir` | `Common/Enum` | `string` | `background` | `"NONE"` |
| `bg_grad_color` | `LVGL/Color` | `color` | `background` | `"#ffffffff"` |
| `bg_img_src` | `LVGL/ImageSrc` | `asset` | `background` | `""` |
| `text_color` | `LVGL/Color` | `color` | `font` | `"#000000ff"` |
| `text_opa` | `Common/Number` | `int` | `font` | `255` |
| `text_font` | `LVGL/Font` | `string` | `font` | `"inherit"` |
| `border_width` | `Common/Number` | `int` | `border` | `0` |
| `border_color` | `LVGL/Color` | `color` | `border` | `"#ffffffff"` |
| `radius` | `Common/Number` | `int` | `border` | `0` |

### Part `main_tabbaritem` (`TABBAR ITEM`)

Style names below can only appear inside `style.parts` where `id == "main_tabbaritem"`. Do not put any style name into the component `properties` array.

States: `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4`

| Style Name | Type | Value Type | Category | Default |
| --- | --- | --- | --- | --- |
| `bg_color` | `LVGL/Color` | `color` | `background` | `"#ffffffff"` |
| `bg_opa` | `Common/Number` | `int` | `background` | `255` |
| `bg_grad_dir` | `Common/Enum` | `string` | `background` | `"NONE"` |
| `bg_grad_color` | `LVGL/Color` | `color` | `background` | `"#ffffffff"` |
| `bg_img_src` | `LVGL/ImageSrc` | `asset` | `background` | `""` |
| `text_color` | `LVGL/Color` | `color` | `font` | `"#000000ff"` |
| `text_opa` | `Common/Number` | `int` | `font` | `255` |
| `text_font` | `LVGL/Font` | `string` | `font` | `"inherit"` |
| `border_width` | `Common/Number` | `int` | `border` | `0` |
| `border_color` | `LVGL/Color` | `color` | `border` | `"#ffffffff"` |
| `radius` | `Common/Number` | `int` | `border` | `0` |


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
