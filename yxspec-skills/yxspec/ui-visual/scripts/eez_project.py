#!/usr/bin/env python3
"""ui-visual EEZ 生成器 v13:mgdoc + 素材库 → .eez-project(LVGL 9.0)。

基于真实样例(myapp.eez-project)格式金标准,合并全部已验证修复:
  ① 字段类型原生(int/bool,字符串类型会导致渲染层静默失败)
  ② 全工程 objID/style.objID/localStyles.objID 强制唯一(重复导致渲染对象图错乱)
  ③ 无 identifier 残留(同页重复 → Duplicate identifier)
  ④ 无 expression 型 hiddenFlag 等残留(变量缺失 → Build error)
  ⑤ TEXT 元素 → LVGLLabelWidget(白字,text 来自导出数据;深色底上可读)
  ⑥ 纯结构容器(无图无字)不生成控件(Panel 模板样式会画成黑块)
  ⑦ 素材走 dedupe 后的 assets/ 唯一库 + element_map 映射
每域一个 Page 前缀;每页顶部 HOME 回主页按钮。

用法: python3 eez_project.py --mgdoc D/mgdoc.json --asset-map D/asset-map.json --out D/eez
"""
import argparse, base64, copy, datetime, json, os, re, sys, uuid
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from nav_builder import build_bindings  # noqa: E402

SAMPLE = os.path.expanduser("~/.eez-sample/myapp.eez-project")
TPLS = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                   "widget-templates.json"), encoding="utf-8"))
ACTION_TPL = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                         "lvgl-action-template.json"), encoding="utf-8"))
CN_FONT_TTF = os.environ.get(
    "CN_FONT",
    os.path.join(os.path.dirname(os.path.abspath(__file__)),
                 "SourceHanSansCN-Medium.otf"))
FONT_SIZES = [28]   # 先单档保证可加载;多档字号待容量优化后启用


def nearest_size(fs):
    fs = int(fs or 24)
    return min(FONT_SIZES, key=lambda s: abs(s - fs))


def build_cn_fonts():
    """深拷样例字体对象做基底(官方血统字段),替换 name/嵌入文件/尺寸。"""
    sample_font_path = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                                    "sample-font.json")
    if not os.path.exists(CN_FONT_TTF) or not os.path.exists(sample_font_path):
        return []
    b64 = base64.b64encode(open(CN_FONT_TTF, "rb").read()).decode()
    out = []
    for s in FONT_SIZES:
        f = copy.deepcopy(json.load(open(sample_font_path, encoding="utf-8")))
        f["objID"] = uid()
        f["name"] = f"sourcehan_{s}"
        f["embeddedFontFile"] = b64
        f["height"] = s
        f["ascent"] = round(s * 0.86)
        f["descent"] = s - round(s * 0.86)
        f["lvglBinFile"] = ""       # 丢弃样例的预转换二进制(数字字体),由 EEZ 重建
        out.append(f)
    return out
DOM_EN = {"主页": "home", "收音机": "radio", "空调": "hvac", "蓝牙电话": "btphone",
          "视频": "video", "设置": "settings", "音乐": "music", "图片": "gallery"}


def now():
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def uid():
    return str(uuid.uuid4())


def sanitize(name, n=40):
    return re.sub(r"[^A-Za-z0-9_]", "_", name)[:n] or "x"


def make_widget(wtype, x, y, wd, hd, image=None, text=None, objname=""):
    w = copy.deepcopy(TPLS.get(wtype, TPLS["LVGLPanelWidget"]))
    w["objID"] = uid()
    w["left"] = int(x); w["top"] = int(y)
    w["width"] = int(wd or (120 if wtype == "LVGLLabelWidget" else 40))
    w["height"] = int(hd or (24 if wtype == "LVGLLabelWidget" else 40))
    w["leftUnit"] = "px"; w["topUnit"] = "px"; w["widthUnit"] = "px"; w["heightUnit"] = "px"
    w["style"] = {"objID": uid(), "useStyle": "default",
                  "conditionalStyles": [], "childStyles": []}
    w["localStyles"] = {"objID": uid()}
    w.pop("identifier", None)
    w.pop("hiddenFlag", None); w.pop("hiddenFlagType", None)
    if image is not None:
        w["image"] = image
    if text is not None:
        w["text"] = str(text); w["textType"] = "literal"
        w["localStyles"]["definition"] = {
            "MAIN": {"DEFAULT": {"text_color": "#FFFFFF", "text_align": "CENTER"}}}
    if objname:
        w["objName"] = objname
    return w


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mgdoc", required=True)
    ap.add_argument("--asset-map", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    mgdir = os.path.dirname(os.path.abspath(args.mgdoc))
    mgdoc = json.load(open(args.mgdoc, encoding="utf-8"))
    amap = json.load(open(args.asset_map, encoding="utf-8"))
    sample = os.environ.get("EEZ_SAMPLE", SAMPLE)
    if not os.path.exists(sample):
        raise SystemExit(f"缺少样例基底 {sample}")

    os.makedirs(args.out, exist_ok=True)
    asset_file = {a["key"]: os.path.join(mgdir, a["file"]) for a in amap["assets"]}
    element_map = amap.get("element_map", {})

    # 可读 EEZ 页名:域名_屏id(稳定且不冲突);screen_id → 页名
    DOM_EN = {"主页": "home", "收音机": "radio", "空调": "hvac", "蓝牙电话": "btphone",
              "视频": "video", "设置": "settings", "音乐": "music", "图片": "gallery"}
    eez_page_of, page_specs_meta = {}, []
    for scr in mgdoc["screens"]:
        dom = DOM_EN.get(scr.get("domain", ""), sanitize(scr.get("domain", "dom"), 10))
        eez_page_of[scr["id"]] = f"{dom}_{sanitize(scr['name'], 30)}_{sanitize(scr['id'], 10)}"

    # 元素级导航绑定(UE 注释 + 命名语义)
    bindings = build_bindings(mgdoc, None, eez_page_of)

    groups = {}
    for scr in mgdoc["screens"]:
        dom = DOM_EN.get(scr.get("domain", ""), sanitize(scr.get("domain", "dom"), 10))
        groups.setdefault(dom, []).append(scr)

    bitmaps, bm_keys = [], set()
    top_actions = []
    pages = []
    n_bind = 0
    for scr in mgdoc["screens"]:
        cw = int(scr["canvas"]["width"] or 1024)
        ch = int(scr["canvas"]["height"] or 600)
        page_name = eez_page_of[scr["id"]]
        screen = copy.deepcopy(TPLS["LVGLScreenWidget"])
        screen["objID"] = uid(); screen["width"] = cw; screen["height"] = ch
        children = []
        for el in sorted(scr["elements"], key=lambda e: e.get("z", 0)):
            x, y, ew, eh = el["rect"]
            nm = sanitize(el["name"], 40)
            keys = element_map.get(f"{scr['id']}|{el['eid']}", [])
            if keys and keys[0] in bm_keys:
                pass
            for k in keys:
                if k not in bm_keys and k in asset_file:
                    path = asset_file[k]
                    if os.path.exists(path):
                        bm_keys.add(k)
                        bitmaps.append({"objID": uid(), "name": k,
                                        "image": "data:image/png;base64," +
                                                 base64.b64encode(open(path, "rb").read()).decode(),
                                        "bpp": 32, "alwaysBuild": False,
                                        "lvglBinaryOutputFormat": 3, "lvglDither": False})
                if k in bm_keys:
                    w = make_widget("LVGLImageWidget", x, y, ew, eh, image=k, objname=nm)
                    # 元素级点击导航
                    for b in bindings.get(scr["id"], []):
                        if b["eid"] == el["eid"]:
                            comp = copy.deepcopy(ACTION_TPL)
                            comp["objID"] = uid()
                            if b.get("back"):
                                comp["actions"] = [{"action": "CHANGE_SCREEN",
                                                    "showPreviousScreen": True,
                                                    "screenType": "literal",
                                                    "fadeMode": "NONE", "fadeModeType": "literal",
                                                    "speed": 0, "speedType": "literal",
                                                    "delay": 0, "delayType": "literal"}]
                            else:
                                comp["actions"] = [{"action": "CHANGE_SCREEN",
                                                    "showPreviousScreen": False,
                                                    "screen": b["targetPage"],
                                                    "screenType": "literal",
                                                    "fadeMode": "NONE", "fadeModeType": "literal",
                                                    "speed": 0, "speedType": "literal",
                                                    "delay": 0, "delayType": "literal"}]
                            top_actions.append(comp)
                            w["eventHandlers"] = [{"objID": uid(), "eventName": "CLICKED",
                                                   "handlerType": "action",
                                                   "action": comp["objID"], "userData": 0}]
                            n_bind += 1
                    children.append(w)
                    break
            else:
                if el.get("text"):
                    fnt = el.get("font") or {}
                    sz = nearest_size(fnt.get("fontSize"))
                    lbl = make_widget("LVGLLabelWidget", x, y, ew or 120, eh or (sz + 8),
                                      text=el["text"], objname=nm)
                    color = (fnt.get("color") or "#FFFFFF")
                    if isinstance(color, dict):
                        color = "#FFFFFF"
                    lbl["localStyles"] = {"objID": uid(), "definition": {"MAIN": {"DEFAULT": {
                        "text_color": color, "text_align": "CENTER",
                        "text_font": f"sourcehan_{sz}"}}}}
                    children.append(lbl)
                # 无图无字结构容器:跳过(防黑块)
        screen["children"] = children
        pages.append({"objID": uid(), "name": page_name, "left": 0, "top": 0,
                      "width": cw, "height": ch, "components": [screen],
                      "connectionLines": [], "localVariables": [], "userProperties": [],
                      "createAtStart": True, "deleteOnScreenUnload": False})

    base = json.load(open(sample, encoding="utf-8"))
    base["settings"]["general"]["displayWidth"] = 1024
    base["settings"]["general"]["displayHeight"] = 600
    base["settings"]["general"]["description"] = f"FINAL {len(pages)} pages, {n_bind} nav bindings ({now()})"
    base["bitmaps"] = bitmaps
    base["fonts"] = build_cn_fonts()
    base["userPages"] = pages
    base["actions"] = top_actions
    base["variables"]["globalVariables"] = []   # NATIVE 变量无实现会导致 Build error

    out = os.path.join(args.out, "ui-project.eez-project")
    json.dump(base, open(out, "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print(f"最终版: {out}")
    print(f"  页 {len(pages)} / 位图 {len(bitmaps)} / 导航绑定 {n_bind} / 顶层动作 {len(top_actions)}")




if __name__ == "__main__":
    main()
