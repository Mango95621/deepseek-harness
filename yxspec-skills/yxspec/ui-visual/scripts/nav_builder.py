#!/usr/bin/env python3
"""nav_builder:UE 注释 + 元素命名语义 → 每屏元素点击导航绑定表。

规则来源(设计稿 UE 注释,逐条核对):
  home键——单击,返回中控首页;      返回键——单击,返回前一页面;
  虚拟开关——单击,弹出虚拟开关设置页;  单击任一应用图标,进入对应应用内首页;
  单击音乐卡片,进入 USB 音乐播放页;   快捷按键,直接进入空调界面; …

输出: bindings = {screen_id: [{"eid", "element", "targetPage", "back"}]}
"""
import re

# 触发元素名正则 → 目标(屏名关键词 / HOME / BACK)
TRIGGER_RULES = [
    (r"icon_status_home|_home_btn$|^home_btn|home键", "HOME"),
    (r"status_ic_return|_return$|LeftNav|返回键|_back$", "BACK"),
    (r"mobinter|手机互联", "手机互联"),
    (r"music_cover|music_btn|btmusic|usbmusic|音乐", "音乐"),
    (r"virtual_switch|虚拟开关", "虚拟开关设置"),
    (r"_ac_|air_condition|hvac|空调", "空调"),
    (r"radio|收音机", "收音机"),
    (r"btphone|蓝牙电话|蓝牙", "蓝牙电话"),
    (r"video|视频", "视频"),
    (r"setting|设置", "设置"),
    (r"gallery|_pic_|图片", "图片"),
]

# 注释文本抽目标(补充规则):「单击…(进入|弹出|切换到)XX页/界面」
def parse_note_target(text):
    m = re.search(r"(?:进入|弹出|切换到|打开)?[「\"']?([\u4e00-\u9fa5A-Za-z0-9+]{2,12})(?:页|界面|弹窗)", text)
    return m.group(1) if m else None


def resolve_target(keyword, pages_by_name):
    """keyword → EEZ 页名。pages_by_name: {屏名: [eez页名]}(同屏名多页取全部中第一)。"""
    kw = keyword.replace("qb_", "")
    best = None
    for name, eez_pages in pages_by_name.items():
        plain = name.replace("qb_", "")
        if kw in plain:
            if best is None or len(plain) < len(best[0]):
                best = (plain, eez_pages[0])
    return best[1] if best else None


def build_bindings(mgdoc, ue_notes, eez_page_of):
    """返回 bindings = {screen_id: [{"eid","element","targetPage","back"}]}。

    eez_page_of: {screen_id: eez页名}(生成器先按 192 屏分配好页名后传入)。
    """
    bindings = {}
    screens = mgdoc["screens"]

    # 主页屏(HOME 目标):名字 qb_home 精确,或域=主页名含 qb_home
    home_candidates = [s for s in screens if s["name"] == "qb_home"]
    home_eez = None
    if home_candidates:
        home_eez = eez_page_of.get(home_candidates[0]["id"])

    # 屏名关键词索引
    pages_by_name = {}
    for s in screens:
        pages_by_name.setdefault(s["name"], []).append(eez_page_of.get(s["id"]))

    def bind(sid, el, target_page, back=False):
        if not target_page and not back:
            return
        if target_page == eez_page_of.get(sid):
            return  # 自己跳自己无意义
        bindings.setdefault(sid, []).append(
            {"eid": el["eid"], "element": el["name"], "targetPage": target_page,
             "back": back})

    for scr in screens:
        sid = scr["id"]
        dom = scr.get("domain", "")
        for el in scr["elements"]:
            name = el["name"]
            bound = False
            for pat, target in TRIGGER_RULES:
                if not re.search(pat, name, re.I):
                    continue
                if target == "HOME":
                    if home_eez:
                        bind(sid, el, home_eez); bound = True
                elif target == "BACK":
                    bind(sid, el, None, back=True); bound = True
                else:
                    tp = resolve_target(target, pages_by_name)
                    if tp:
                        bind(sid, el, tp); bound = True
                if bound:
                    break
            if bound:
                continue
            # 元素级注释配对(pair 字段)的文本抽目标
            for nt in el.get("elementNoteObjs", []):
                kw = parse_note_target(nt.get("note", ""))
                tp = resolve_target(kw, pages_by_name) if kw else None
                if tp:
                    bind(sid, el, tp)
                break
    return bindings
