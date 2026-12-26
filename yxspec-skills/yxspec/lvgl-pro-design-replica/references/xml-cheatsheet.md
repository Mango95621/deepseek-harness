# LVGL Pro XML 速查（LVGL 9.5 / LVGL Pro 2.x）

只列复现 + 局部切换 + 主题切换时实际用到、验证过的写法。不确定的语法先用 `lvgl` MCP 查文档。

## 目录

1. 工程结构
2. globals.xml
3. 屏幕和组件骨架
4. 绑定（binding）
5. 组件 props
6. 事件
7. 样式和属性的注意点
8. 生成代码的命名
9. 名字和校验
10. 编辑器操作

## 1. 工程结构

```
ui/
  project.xml          分辨率、LVGL 版本、主题
  globals.xml          consts / subjects / images / fonts / styles（全局）
  screens/*.xml        <screen>     → 生成 <name>_create(void)
  components/*.xml     <component>  → 生成 <name>_create(lv_obj_t * parent, 各 prop...)
  images/, fonts/      资源（1 倍图）
  images_2x_backup/    设计 @2x 原图（自己维护的约定）
  *_gen.c/h, ui_gen.*, file_list_gen.cmake   编辑器生成，勿手改
  ui.c / ui.h          用户代码，编辑器不覆盖
```

## 2. globals.xml

```xml
<globals>
    <consts>
        <color name="drive_bg" value="0x181818" help="Page background" />   <!-- 引用写 "#drive_bg"，生成宏 DRIVE_BG -->
    </consts>
    <subjects>
        <int name="menu_sel" value="0" />                  <!-- 生成 lv_subject_t menu_sel; C 里 lv_subject_set_int(&menu_sel, 3) -->
        <string name="bt_call_name" value="郑能量" />       <!-- C 里 lv_subject_copy_string / lv_subject_snprintf -->
        <!-- float 需要 LV_USE_FLOAT -->
    </subjects>
    <images>
        <data name="qt_avatar" src_path="images/qt_avatar.png" color_format="argb8888" />
    </images>
    <fonts>
        <tiny_ttf name="ui_cn_20" src_path="fonts/simhei.ttf" size="20" as_file="false" />
    </fonts>
    <styles>
        <style name="bt_name_txt" text_color="#bt_text" text_font="ui_cn_20" />
    </styles>
</globals>
```

## 3. 屏幕和组件骨架

```xml
<!-- screens/main_menu.xml -->
<screen>
    <view width="800" height="480" style_bg_color="#drive_bg" style_bg_opa="100%"
          style_pad_all="0" style_border_width="0" style_radius="0" scrollable="false">
        <lv_image x="268" y="98" src="qt_bg_decoration" />
        <lv_label x="92" y="156" width="120" height="30" text="行车信息">
            <style name="title_txt" />            <!-- 套用样式 -->
        </lv_label>
        <menu_bar x="50" y="104" />               <!-- 组件实例 -->
    </view>
</screen>

<!-- components/menu_bar.xml -->
<component>
    <view extends="lv_obj" x="0" y="0" width="200" height="30"
          style_bg_opa="0%" style_border_width="0" style_pad_all="0" scrollable="false">
        ...
    </view>
</component>
```

透明容器（用来分组、做 AND 条件）：`<lv_obj x y width height style_bg_opa="0%" style_border_width="0" style_pad_all="0" scrollable="false">`

## 4. 绑定（binding）

写成控件或组件实例的**子元素**：

```xml
<drive_info_sub2 x="30" y="18">
    <bind_flag_if_not_eq subject="menu_page" flag="hidden" ref_value="2" />   <!-- menu_page != 2 时隐藏 -->
</drive_info_sub2>
```

- `bind_flag_if_eq` / `not_eq` / `gt` / `ge` / `lt` / `le`，属性 `subject`、`flag`（常用 `hidden`）、`ref_value`
- `bind_state_if_*`：属性 `state`（`checked`、`disabled`……）
- `<bind_style name="bt_missed_txt" subject="call_type" ref_value="2" />`：subject 等于 ref_value 时加上这个样式，不等时去掉。
  - 优先级：内联 `style_xxx` > 后加的样式 > 先加的样式（主题样式最先加）。
  - 所以 `bind_style` 能盖过 `<style name>` 加的样式，但**盖不过同一属性的内联 `style_xxx`**。要被切换的属性，默认值一定写进全局 `<style>`（`yxspec_ui_design_refcheck` 会检查）。
  - 生成代码：`lv_obj_add_style(obj, &base, 0); lv_obj_bind_style(obj, &eco, 0, &drive_mode, 1);`
- label 属性 `bind_text="subject"`：int subject 默认按 `%d` 显示，可加 `bind_text-fmt="%d km"`。
- AND 条件：嵌套容器，外层绑一个 subject、内层绑另一个。同一个对象上挂两个控制同一 flag 的绑定**不是** AND，后触发的那个说了算。
- 一个值区间用 gt / lt：例如"0 和 1 都显示"写成 `bind_flag_if_gt ref_value="1"`
- 条件是"满足时加 flag"：`bind_flag_if_lt ref_value="3" flag="hidden"` = 值 < 3 时**隐藏**。要"选中前 3 项时显示"得写 `bind_flag_if_ge ref_value="3"`（遇到过写反，列表整个是空的）。
- 列表的行选中框只在进入菜单后显示、一级菜单状态不显示：把选中框包进一个绑 `bind_flag_if_eq subject="menu_page" ref_value="0"` 的透明容器（设计稿里一级菜单状态通常没有行选中框，先对比确认）。

## 5. 组件 props

```xml
<component>
    <api>
        <prop name="index" type="int" default="0" />
        <prop name="name_text" type="subject" default="bt_log_name_0" />
        <prop name="call_type" type="subject" default="bt_log_type_0" />
    </api>
    <view extends="lv_obj" ...>
        <lv_obj ...>
            <bind_flag_if_not_eq subject="bt_log_sel" flag="hidden" ref_value="$index" />
        </lv_obj>
        <lv_label bind_text="$name_text">
            <bind_style name="bt_missed_txt" subject="$call_type" ref_value="2" />
        </lv_label>
    </view>
</component>

<!-- 使用 -->
<bt_log_row x="0" y="52" index="0" name_text="bt_log_name_0" call_type="bt_log_type_0" />
```

- `$prop` 可以用在普通属性，也可以用在 binding 的 `subject`、`ref_value` 上。
- prop 不要取 `name` 这类控件内置的属性名（会和 `lv_obj` 的 name 冲突），用 `name_text` 之类。
- 生成：`bt_log_row_create(parent, 0, &bt_log_name_0, &bt_log_type_0)`。

## 6. 事件

```xml
<event_cb callback="my_cb" trigger="key" />                  <!-- C 里实现 void my_cb(lv_event_t * e) -->
<subject_set_int_event subject="s" trigger="clicked" value="1" />
<subject_increment_event subject="s" trigger="clicked" step="1" min_value="0" max_value="2" rollover="true" />
<subject_toggle_event subject="s" trigger="clicked" />
<screen_load_event screen="other" trigger="clicked" />      <!-- 目标屏要 permanent="true" -->
```

按键要按键码过滤时（Enter、Esc、方向键分别处理），直接在 C 里给屏幕挂 `LV_EVENT_KEY` 更清楚，见 SKILL.md 第 7 节。

## 7. 样式和属性的注意点

- 竖向渐变：`style_bg_color="#drive_bg" style_bg_grad_color="0x826738" style_bg_grad_dir="ver" style_bg_opa="100%"`。
  - XML 的 schema 里**没有** `bg_main_opa` / `bg_grad_opa`（C API 有），起始色直接用页面底色。
  - `<gradients>` 标签在编辑器预览里不支持。
- 圆角边框：`style_border_color`、`style_border_width="1"`、`style_radius="8"`。
- 进度条：`<lv_bar width="252" height="2" min_value="0" max_value="100" bind_value="music_progress" style_bg_color="#rest" style_bg_opa="100%" style_radius="1" style_bg_color-indicator="#done" style_bg_opa-indicator="100%" style_radius-indicator="1" />`，part 选择器写在属性名后面：`-indicator`、`-knob`。
- 文本格式化：`bind_text="bt_dev_name" bind_text-fmt="蓝牙:%s"`（int subject 用 `%d`）。
- **XML 注释里不能出现 `--`**（两个连字符），否则整个文件解析失败。
- label：`long_mode` 取值 `wrap|dots|scroll|scroll_circular|clip`；`style_text_align="center|right"`。
  - `style_text_letter_space="-2"`：字距，可以为负。
  - label 的 height 小于字体行高会裁字，width 小于文字宽度会换行（默认 wrap）。用 `yxspec_ui_design_label_fit` 算。
- 半透明文字：`text_color="#ffffff" text_opa="153"`（写在 `<style>` 里，或内联 `style_text_opa`）。
- 图片换色：`image_recolor="#色" image_recolor_opa="100%"`。100% 时 LVGL 软件渲染直接替换 RGB、保留 alpha，适合单色切图按主题换色。
- flex 列布局（数量可变的叠放）：
  ```xml
  <lv_obj x="560" y="96" width="208" height="287" style_layout="flex" style_flex_flow="column"
          style_flex_main_place="center" style_flex_cross_place="start" style_pad_row="35"
          style_bg_opa="0%" style_border_width="0" style_pad_all="0" scrollable="false">
      <island_call>   <bind_flag_if_eq subject="call_island" flag="hidden" ref_value="0" /> </island_call>
      <island_music>  <bind_flag_if_not_eq subject="isl_music" flag="hidden" ref_value="1" /> </island_music>
  </lv_obj>
  ```
  - 枚举：`style_layout` none / flex / grid；`style_flex_flow` row / column / row_wrap…；`style_flex_*_place` start / center / end / space_between / space_around / space_evenly。
  - 隐藏的子对象不参与排布；子对象的 x / y 被忽略。
- 布局算完之后再整体平移：`translate_x` / `translate_y`（例：`<style name="island_home_shift" translate_y="-3" />`，用 `bind_style` 按状态加上）。
- **带边框的对象里，子对象的 x / y 从边框内侧算起**（LVGL 9：content 区 = 坐标 + pad + border_width）。圆角框里放字母这类情况，字母不要作为框的子对象，和框并列放在一个透明容器里。
- 值的格式（编辑器校验规则）：
  - opa：`0..255` 或 `0..100%`。
  - 颜色：`0xRRGGBB`、`0xRGB` 或 `#常量`。
  - 整数：`-?\d+`（可带 `px`）。
  - 枚举：必须是列出的取值（例 `bg_grad_dir="ver"`）。
- 不确定某个属性是否支持：用 `lvgl` MCP 查文档；或用 `scripts/bingrep.ps1` 在编辑器安装目录的 `resources\app.asar` 里搜 `<prop name="xxx"`（编辑器路径：`(Get-Process LVGL_Pro_Editor).Path`）。

## 8. 生成代码的命名

- 屏幕：`lv_obj_t * main_menu_create(void)`
- 组件：`lv_obj_t * bt_log_row_create(lv_obj_t * parent, <props 按声明顺序>)`
- subject：`lv_subject_t menu_sel;`，`ui_gen.h` 里有 extern，`ui_init_gen()` 里初始化
- 常量：颜色常量生成大写宏（`drive_bg` → `DRIVE_BG`）
- 全局样式：`lv_style_t title_txt;`（extern）

## 9. 名字和校验

- globals.xml 里的常量、subject、图片、字体、样式，以及组件、屏幕文件名，**名字全局唯一**，不同类型之间也不能重名。
  - 例：常量 `mode_eco_sel` 和样式 `mode_eco_sel` 同时存在，编辑器只报 `Validation error(s) in files: globals.xml`；内部消息是 "Name 'x' is already used by another resource"。
  - 给样式加后缀：`_box`、`_line`、`_img`、`_txt`。
- 编辑器报校验失败不给细节时：
  1. 先跑 `yxspec_ui_design_refcheck { ui: 'ui' }`（查未定义、重名、缺文件、注释里的 `--`）。
  2. 还查不到，就用 `scripts/bingrep.ps1` 在 `resources\app.asar` 里搜属性名（`<prop name="xxx"`）或报错文案，确认写法是否被支持。

## 10. 编辑器操作

- 预览热加载 XML；Ctrl+B 或锤子图标 = 导出 C 并重新编译预览。
- Subjects 面板在**底部面板**：Ctrl+J 或点状态栏最右边的方框图标（Toggle Bottom Panel）→ Subjects 标签；也可以用菜单 View → Subjects，或命令 `Subjects: Open`。
  - 在外面改了 `globals.xml` 后，面板可能显示 "No Subjects Yet"（它只在创建时读一次）。关掉 Subjects 标签再打开，或执行 `Reload Window`。
- 编辑器会格式化 XML（可能改成 tab 缩进），以磁盘上的内容为准。
- 删除或改名的文件如果还开着标签页，关掉时选不保存。
