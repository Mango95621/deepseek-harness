# menu

Source: `lvgl/src/components/definitions/allComponents/navigation/LvMenuComponent.ts`

## Purpose

LVGL Menu component for navigation

## Required Component Type

```json
{
  "type": "menu"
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

`menu` is data-driven. Its pages, sections, menu items, default page, selected item, and page switching are defined in `extraData`, not by placing many child `label` or `obj` components inside the menu.

Required structure for real menu navigation:

- `rootPageId`: id of the root menu page.
- `selectedPageId`: page currently shown in the designer; usually the same as `rootPageId` when first created.
- `selectedItemId`: root menu item selected in the designer preview.
- `initialItemId`: root menu item selected when generated code starts.
- `pages[]`: menu pages.
- `pages[].sections[]`: visual groups inside a page.
- `pages[].sections[].items[]`: menu rows. Use `targetPageId` to jump to another page.

Item fields:

- `id`: stable item id.
- `text`: visible item label.
- `icon`: when `icon_type` is `"symbol"`, must be a built-in LVGL symbol short name from `allowedLvglSymbols` (see `lvgl-symbols.md`). When `icon_type` is `"text"`, use plain text instead.
- `icon_type`: `"symbol"` or `"text"`.
- `kind`: `"submenu"` for items that open another menu page, or `"content"` for items that select/open a content page.
- `targetPageId`: id of the page loaded when the item is clicked.
- `contentText`: optional text for simple content pages.

Use `children` only for content that must appear inside the page opened by a root menu item; assign those children with `child.layout.menuItemId` matching the root `items[].id`. For menu-only structures with no custom page content, keep `children: []` and put menu structure in `extraData.pages`.

Do not create child `label`, `button`, or `obj` components to imitate menu rows or submenu pages. A request for a sidebar menu, settings menu, multi-page navigation, or "click a menu item to switch content" must use `extraData.pages[].sections[].items[].targetPageId`.

## Menu Page Content

When the user asks to put different widgets on different menu pages, do not add those widgets as top-level page components. They must be children of the `menu` component and must carry `layout.menuItemId`.

Required mapping:

- Set the menu component `wid` to `{pageName}_{menuName}` when it has routed children. Example on page `page_2`: `"name": "Menu_1"` and `"wid": "page_2_Menu_1"`.
- Use that same menu `wid` for `target.parentWid` and child `layout.parent`.
- Create one root menu item per selectable page in `extraData.pages[0].sections[].items[]`.
- Each root item must have a stable `id` and a `targetPageId`.
- Create one target page in `extraData.pages[]` for each item target.
- Set `selectedItemId` and `initialItemId` to the item that should be selected by default.
- Add target-page content as child components of the menu.
- For each child content component, set `layout.parent` to the menu `wid`.
- For each child content component, set `layout.menuItemId` to the root item id whose target page should contain that child.
- If adding the child through MCP after the menu exists, set `parentId` to the menu `wid` and pass `menuItemId`.

## Menu Content Coordinates

Children assigned with `layout.menuItemId` are positioned inside the selected menu item's detail/content area. Their coordinates are local to that detail area, not the outer page and not the full menu rectangle.

For sidebar menus, do not add the sidebar or menu-list width to child `x` values. A detail control should usually start near `x: 10..15` inside the detail area, not at `x: 100` or another value that reserves sidebar space again. When placing wide content, compute width against the detail area's local width after the chosen margin.

Never put all target-page content directly on the outer page. If a menu has Settings, Music, and Home pages, a QR code for Settings, a button for Music, and a label for Home must be three menu children with three different `layout.menuItemId` values.

Never use a menu `wid` like `page_2_menu` when the menu `name` is `Menu_1`; C generation will create menu page fields from the final id `page_2_Menu_1`, while routed child parent ids would point at `page_2_menu_page_1`.

Example content routing for a menu whose `wid` is `page_2_Menu_1`:

```json
{
  "wid": "page_2_Menu_1",
  "name": "Menu_1",
  "extraData": {
    "rootPageId": "menu_page_root",
    "selectedPageId": "menu_page_root",
    "selectedItemId": "menu_item_home",
    "initialItemId": "menu_item_home",
    "pages": [
      {
        "id": "menu_page_root",
        "title": "Menu",
        "sections": [
          {
            "id": "menu_section_main",
            "title": "Main",
            "items": [
              { "id": "menu_item_home", "text": "Home", "icon": "HOME", "icon_type": "symbol", "kind": "content", "targetPageId": "menu_page_home" },
              { "id": "menu_item_settings", "text": "Settings", "icon": "SETTINGS", "icon_type": "symbol", "kind": "content", "targetPageId": "menu_page_settings" },
              { "id": "menu_item_music", "text": "Music", "icon": "AUDIO", "icon_type": "symbol", "kind": "content", "targetPageId": "menu_page_music" }
            ]
          }
        ]
      },
      { "id": "menu_page_home", "title": "Home", "sections": [] },
      { "id": "menu_page_settings", "title": "Settings", "sections": [] },
      { "id": "menu_page_music", "title": "Music", "sections": [] }
    ]
  },
  "children": [
    {
      "wid": "home_text",
      "type": "label",
      "layout": {
        "parent": "page_2_Menu_1",
        "menuItemId": "menu_item_home"
      }
    },
    {
      "wid": "settings_qrcode",
      "type": "qrcode",
      "layout": {
        "parent": "page_2_Menu_1",
        "menuItemId": "menu_item_settings"
      }
    },
    {
      "wid": "music_button",
      "type": "button",
      "layout": {
        "parent": "page_2_Menu_1",
        "menuItemId": "menu_item_music"
      }
    }
  ]
}
```

The child component objects above are abbreviated to show routing only. Real children must still follow their own `component-specs/{type}/{type}.md`.

Example:

```json
{
  "children": [],
  "extraData": {
    "rootPageId": "menu_page_root",
    "selectedPageId": "menu_page_root",
    "selectedItemId": "menu_item_settings",
    "initialItemId": "menu_item_settings",
    "pages": [
      {
        "id": "menu_page_root",
        "title": "Menu",
        "sections": [
          {
            "id": "menu_section_main",
            "title": "Main",
            "items": [
              {
                "id": "menu_item_settings",
                "text": "Settings",
                "icon": "SETTINGS",
                "icon_type": "symbol",
                "kind": "submenu",
                "targetPageId": "menu_page_settings"
              },
              {
                "id": "menu_item_about",
                "text": "About",
                "icon": "HOME",
                "icon_type": "symbol",
                "kind": "content",
                "targetPageId": "menu_page_about"
              }
            ]
          }
        ]
      },
      {
        "id": "menu_page_settings",
        "title": "Settings",
        "sections": [
          {
            "id": "menu_section_settings",
            "title": "Options",
            "items": [
              {
                "id": "menu_item_display",
                "text": "Display",
                "icon": "EYE_OPEN",
                "icon_type": "symbol",
                "kind": "content",
                "targetPageId": "menu_page_display"
              }
            ]
          }
        ]
      },
      {
        "id": "menu_page_about",
        "title": "About",
        "contentText": "Version 1.0",
        "sections": []
      },
      {
        "id": "menu_page_display",
        "title": "Display",
        "contentText": "Brightness and theme settings",
        "sections": []
      }
    ]
  }
}
```

## Properties

Component properties go into the top-level `properties` array. Style names below NEVER appear here.

| Name | Type | Value Type | Category | Default |
| --- | --- | --- | --- | --- |
| `x` | `Common/Number` | `int` | `layout` | `0` |
| `y` | `Common/Number` | `int` | `layout` | `0` |
| `width` | `Common/Number` | `int` | `layout` | `400` |
| `height` | `Common/Number` | `int` | `layout` | `200` |
| `flags` | `LVGL/FLAGS` | `string` | `behavior` | `["SCROLL_CHAIN_HOR", "SCROLL_ELASTIC", "CLICKABLE", "SCROLL_CHAIN", "SNAPPABLE", "CLICK_FOCUSABLE", "SCROLL_CHAIN_VER", "PRESS_LOCK", "SCROLL_WITH_ARROW", "SCROLLABLE", "GESTURE_BUBBLE", "SCROLL_MOMENTUM"]` |
| `state` | `LVGL/STATE` | `string` | `behavior` | `[]` |

## Style Parts And States

| Part Id | Part Name | States | Required |
| --- | --- | --- | --- |
| `main` | `MAIN` | `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4` | Yes |
| `main_sidebar` | `SIDEBAR` | `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4` | No |
| `main_item` | `ITEM` | `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4` | No |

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
| `pad_all` | `Common/Number` | `int` | `padding` | `0` |
| `shadow_width` | `Common/Number` | `int` | `shadow` | `0` |
| `shadow_color` | `LVGL/Color` | `color` | `shadow` | `"#000000ff"` |

### Part `main_sidebar` (`SIDEBAR`)

Style names below can only appear inside `style.parts` where `id == "main_sidebar"`. Do not put any style name into the component `properties` array.

States: `default`, `checked`, `focused`, `focus_key`, `edited`, `hovered`, `pressed`, `scrolled`, `disabled`, `user_1`, `user_2`, `user_3`, `user_4`

| Style Name | Type | Value Type | Category | Default |
| --- | --- | --- | --- | --- |
| `bg_color` | `LVGL/Color` | `color` | `background` | `"#ffffffff"` |
| `bg_opa` | `Common/Number` | `int` | `background` | `255` |
| `bg_grad_dir` | `Common/Enum` | `string` | `background` | `"NONE"` |
| `bg_grad_color` | `LVGL/Color` | `color` | `background` | `"#ffffffff"` |
| `bg_img_src` | `LVGL/ImageSrc` | `asset` | `background` | `""` |
| `pad_all` | `Common/Number` | `int` | `padding` | `0` |

### Part `main_item` (`ITEM`)

Style names below can only appear inside `style.parts` where `id == "main_item"`. Do not put any style name into the component `properties` array.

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
| `pad_all` | `Common/Number` | `int` | `padding` | `0` |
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
