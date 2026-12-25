"""Check an LVGL Pro project for the mistakes that the editor reports without details.

LVGL Pro only says "Build failed: Validation error(s) in files: globals.xml" (or
screens\\x.xml). Run this before asking the user to export (Ctrl+B):

    python refcheck.py E:\\proj\\ui

ERRORS (the editor refuses to build):
  - XML that does not parse (e.g. "--" inside an XML comment)
  - a subject / style / color const / image / component that is used but not defined
  - the same name used by two kinds of resources in globals.xml, e.g. a color const
    and a style both called "mode_eco_sel" (editor: "Name ... is already used by
    another resource"), or a global name equal to a component / screen file name
  - an image or font file listed in globals.xml that does not exist
WARNINGS (it builds, but renders wrong):
  - an inline style_<prop> on a widget that also has <bind_style> of a style setting the
    same <prop>: local (inline) properties always win, the bound style never shows
  - an lv_label whose height is below its font's line height (text is clipped) or whose
    width is below its static text's width (text wraps to a second line)
  - children inside an object with an inline border: in LVGL 9 their x/y start inside the
    border (x/y + border width), so they land off by the border width
  - x / y on a child of a flex container (style_layout="flex"): the layout ignores them
Exit code 1 when there are errors.
"""
import glob
import os
import re
import sys
import xml.dom.minidom
import xml.etree.ElementTree as ET

sys.dont_write_bytecode = True   # importing label_fit must not leave __pycache__ in the skill folder
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

BUILTIN = {"view", "lv_obj", "lv_label", "lv_image", "lv_bar", "lv_button", "lv_slider",
           "lv_arc", "lv_switch", "lv_checkbox", "lv_spinner", "lv_line", "lv_spangroup",
           "lv_span", "lv_dropdown", "lv_roller", "lv_textarea", "lv_table", "lv_chart",
           "lv_scale", "lv_led", "lv_list", "lv_tabview", "lv_menu", "lv_keyboard",
           "lv_buttonmatrix", "lv_calendar", "lv_canvas", "lv_msgbox", "lv_win", "lv_imagebutton",
           "style", "styles", "screen", "component", "api", "prop", "param", "consts", "subjects",
           "enumdefs", "enumdef", "enum", "timeline", "animation", "gradients"}
NO_WRAP_MODES = {"dots", "clip", "scroll", "scroll_circular"}

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

ui = sys.argv[1] if len(sys.argv) > 1 else "ui"
errors, warnings = [], []


def rel(p):
    return os.path.relpath(p, ui)


def parse(path):
    try:
        xml.dom.minidom.parse(path)   # stricter than ElementTree about comments
        return ET.parse(path).getroot()
    except Exception as ex:
        errors.append(f"{rel(path)}: XML does not parse ({ex}). An XML comment must not contain '--'.")
        return None


g = parse(os.path.join(ui, "globals.xml"))
if g is None:
    print("\n".join("ERROR " + e for e in errors))
    sys.exit(1)


def section(name):
    node = g.find(name)
    return list(node) if node is not None else []


consts = {e.get("name") for e in section("consts")}
subjects = {e.get("name") for e in section("subjects")}
images = {e.get("name"): e.get("src_path") for e in section("images")}
fonts = {e.get("name"): (e.get("src_path"), e.get("size")) for e in section("fonts")}
styles = {e.get("name"): {k: v for k, v in e.attrib.items() if k not in ("name", "help")}
          for e in section("styles")}
comp_files = glob.glob(os.path.join(ui, "components", "**", "*.xml"), recursive=True)
LEGAL_NAME = re.compile(r"^[A-Za-z][A-Za-z0-9_]*$")
screen_files = glob.glob(os.path.join(ui, "screens", "*.xml"))
comps = {os.path.basename(f)[:-4] for f in comp_files}
screens = {os.path.basename(f)[:-4] for f in screen_files}

# ---- the same name for two kinds of resources ----
kinds = {}
for kind, names in (("color/const", consts), ("subject", subjects), ("image", set(images)),
                    ("font", set(fonts)), ("style", set(styles)), ("component", comps), ("screen", screens)):
    for n in names:
        kinds.setdefault(n, []).append(kind)
for n, ks in sorted(kinds.items()):
    if n and len(ks) > 1:
        errors.append(f"globals.xml: name '{n}' is used by {' and '.join(ks)}: rename one of them")

# ---- files listed in globals.xml ----
for n, p in images.items():
    if p and not os.path.exists(os.path.join(ui, p)):
        errors.append(f"globals.xml: image '{n}' file {p} does not exist")
for n, (p, _) in fonts.items():
    if p and not os.path.exists(os.path.join(ui, p)):
        errors.append(f"globals.xml: font '{n}' file {p} does not exist")

# ---- label metrics helpers ----
try:
    from label_fit import LvFont
except Exception:   # PIL / numpy missing: skip the label checks
    LvFont = None
_font_cache = {}


def lv_font(font_name):
    if LvFont is None or font_name not in fonts:
        return None
    path, size = fonts[font_name]
    if not path or not size or not str(size).isdigit():
        return None
    key = (path, int(size))
    if key not in _font_cache:
        try:
            _font_cache[key] = LvFont(os.path.join(ui, path), int(size))
        except Exception:
            _font_cache[key] = None
    return _font_cache[key]


def style_value(e, prop):
    """Value of a style property on element e: inline style_<prop>, else the last <style> child setting it."""
    v = e.get("style_" + prop)
    if v is not None:
        return v
    for c in e:
        if c.tag == "style" and c.get("name") in styles and prop in styles[c.get("name")]:
            v = styles[c.get("name")][prop]
    return v


def check_file(path):
    root = parse(path)
    if root is None:
        return
    name = rel(path)
    local_styles = {s.get("name") for s in root.iter("style") if s.get("name") and s.get("name") in
                    {x.get("name") for st in root.iter("styles") for x in st}}
    bad = set()
    for e in root.iter():
        tag = e.tag
        if tag.startswith("bind_") or tag.endswith("_event"):
            s = e.get("subject")
            if s and not s.startswith("$") and s not in subjects:
                bad.add(f"subject {s}")
            if tag == "bind_style" and e.get("name") not in styles and e.get("name") not in local_styles:
                bad.add(f"style {e.get('name')}")
            continue
        if tag == "style" and e.get("name") not in styles and e.get("name") not in local_styles:
            bad.add(f"style {e.get('name')}")
        if tag not in BUILTIN and tag not in comps:
            bad.add(f"element {tag}")
        if tag not in BUILTIN and not LEGAL_NAME.match(tag):
            bad.add(f"component name '{tag}' (路径/名只允许字母数字下划线, 字母开头)")
        for k, v in e.attrib.items():
            if k in ("bind_text", "bind_value", "bind_checked") and not v.startswith("$") and v not in subjects:
                bad.add(f"subject {v}")
            if k == "src" and not v.startswith("$") and v not in images:
                bad.add(f"image {v}")
            m = re.fullmatch(r"#(\w+)", v)
            if m and m.group(1) not in consts:
                bad.add(f"const {m.group(1)}")

        # inline property that silently overrides a bound style
        for c in e:
            if c.tag == "bind_style" and c.get("name") in styles:
                for prop in styles[c.get("name")]:
                    if e.get("style_" + prop) is not None:
                        warnings.append(f"{name}: <{tag}> sets style_{prop} inline, so <bind_style name="
                                        f"\"{c.get('name')}\"> can never change {prop}: move it into a <style>")

        widget_children = [c for c in e if not (c.tag.startswith("bind_") or c.tag.endswith("_event")
                                                 or c.tag in ("style", "styles"))]
        bw = e.get("style_border_width")
        if bw and bw.isdigit() and int(bw) > 0 and widget_children:
            warnings.append(f"{name}: <{tag}> has style_border_width=\"{bw}\" and child widgets: their x/y are "
                            f"offset by the border width; put them next to the bordered object instead")
        if e.get("style_layout") == "flex":
            for c in widget_children:
                if c.get("x") is not None or c.get("y") is not None:
                    warnings.append(f"{name}: <{c.tag}> in a flex container has x/y: the flex layout ignores them")

        # label clipped / wrapped
        if tag == "lv_label":
            f = lv_font(style_value(e, "text_font") or "")
            h, w, text = e.get("height"), e.get("width"), e.get("text")
            if f and h and h.isdigit() and int(h) < f.line_height:
                warnings.append(f"{name}: lv_label '{text or e.get('bind_text')}' height {h} < line height "
                                f"{f.line_height} of its font: the text is clipped")
            if f and w and w.isdigit() and text and e.get("long_mode") not in NO_WRAP_MODES:
                ls = style_value(e, "text_letter_space")
                need = f.advance(text, int(ls) if ls and re.fullmatch(r"-?\d+", ls) else 0)
                if int(w) < need:
                    warnings.append(f"{name}: lv_label '{text}' width {w} < text width {need}: it wraps")
    for b in sorted(bad):
        errors.append(f"{name}: {b} is used but not defined")


for f in screen_files + comp_files:
    check_file(f)

for e in errors:
    print("ERROR   " + e)
for w in warnings:
    print("WARNING " + w)
if not errors and not warnings:
    print("ok: no problems found")
sys.exit(1 if errors else 0)
