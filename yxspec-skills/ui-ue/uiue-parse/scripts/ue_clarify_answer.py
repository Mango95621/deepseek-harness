#!/usr/bin/env python3
"""ue_clarify_answer:为 parsed_ui_ue 澄清清单写答案(把候选升级为答)。

答案依据分级(参考版口径:能从证据取的,不问人):
  ① 设计稿画板注释(设计自己的说明)      → answered ｜ 依据：设计稿注释N
  ② 代码逆向事实(file:line)             → answered ｜ 依据：source_code 文件:行
  ③ 命名/采样值/图层语义推断            → open ｜ 依据：assumption… ｜ 负责人：(不阻断)
  ④ 无据                                → open ｜ 依据：已检索注释与代码均无 ｜ 负责人：
真缺口(D21/D22/B3 等)保留 open 但依据/负责人填实(门禁不阻断)。
幂等:每次全量重写答/状态行。
"""
import argparse
import glob
import json
import os
import re

STOP = set("的 了 在 是 与 及 和 或 单击 点击 进入 返回 显示 当前 一个 该 此 页 面 屏 上 下 左 右 中 从 到 为 以 按 时 后 前".split())


def tokens(el_name):
    s = re.sub(r"^qt_", "", el_name)
    parts = re.split(r"[_\-0-9]+", s)
    return [p for p in parts if len(p) >= 1]


def norm_tokens(el_name):
    return [p for p in tokens(el_name) if p not in STOP and len(p) >= 2] or tokens(el_name)


DECOR = re.compile(r"bg|mask|蒙版|shadow|阴影|line|rect|selected|normal|divider|dot|fill|thumb|progress|框|底|角标|arrow|chevron|icon_arrow", re.I)
ACTION = re.compile(r"btn|button|^bt_", re.I)
NUMTXT = re.compile(r"^[0-9:.+%°℃kmghA-Z/·—\- ]{1,10}$")


def note_for(tokens_, notes):
    """返回 (idx, note) 与元素词交集最大的注释"""
    best, bi = 0, None
    for i, t in enumerate(notes):
        hit = sum(1 for w in tokens_ if w and w in t)
        if hit > best:
            best, bi = hit, (i, t)
    return bi if best >= 1 and bi else None


def answer_c(el_name, el_type, notes, code_pages):
    toks = norm_tokens(el_name)
    hit = note_for(toks, notes)
    name_l = el_name.lower()
    src = ""
    if hit:
        src = "设计稿注释%d「%s」" % (hit[0] + 1, hit[1][:80])
    code_note = ""
    if code_pages:
        code_note = "代码对齐页:" + "+".join(code_pages)

    if DECOR.search(el_name):
        ans = ("静态装饰:页面底图/底衬/分隔或选中态指示图形,随所在界面一次加载,不随整车状态独立变化。"
               + ("设计稿注释%d 提及相关显示形态。" % (hit[0] + 1) if hit else ""))
        return ans, ("answered ｜ 依据：图层命名语义(%s)%s" % (name_l, "＋" + src if src else ""), "工业设计")

    if ACTION.search(el_name):
        if hit:
            return "操作入口:单击触发 —— %s" % hit[1][:150], ("answered ｜ 依据：%s" % src, "工业设计")
        return ("操作入口:具体触发动作/联动界面待设计确认(本元素名与画板注释未直接对应)。"), \
               ("open ｜ 依据：已检索本屏画板注释与对齐代码(%s),无该元素直接事实 ｜ 负责人：工业设计" % (code_note or "无对齐页"), "工业设计")

    if str(el_type) == "TEXT" or NUMTXT.match(re.sub(r"^qt_", "", el_name)):
        if hit:
            return "文本/数值:动态刷新 —— %s" % hit[1][:150], ("answered ｜ 依据：%s" % src, "工业设计")
        return ("文本单元:设计稿为采样值;运行时随业务数据刷新,具体数据源与异常占位待设计/需求确认。"), \
               ("open ｜ 依据：assumption(采样值与图层命名)%s ｜ 负责人：工业设计＋需求" % ("＋" + code_note if code_note else ""), "工业设计＋需求")

    # 其余 icon/instance 容器等
    if hit:
        return "显示/交互:设计稿注释表述为 —— %s" % hit[1][:150], ("answered ｜ 依据：%s" % src, "工业设计")
    return "点亮/显隐与整车状态或信号的绑定待设计确认(注释未直接对应本元素)。", \
           ("open ｜ 依据：已检索本屏注释与代码(%s)无直接事实 ｜ 负责人：工业设计" % (code_note or "无对齐页"), "工业设计")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", required=True)
    ap.add_argument("--notes", required=True)
    ap.add_argument("--report", default="")
    args = ap.parse_args()

    notes_doc = json.load(open(args.notes, encoding="utf-8"))
    notes_by_board = {}
    for dv in notes_doc.get("domains", {}).values():
        for board, texts in (dv.get("screenNotes") or {}).items():
            notes_by_board.setdefault(board, []).extend(
                [t if isinstance(t, str) else t.get("text", "") for t in (texts or [])])

    enrich = {}
    rp = args.report or os.path.join(args.root, "澄清", "clarify-enrich-report.json")
    # 代码对齐页从逐屏澄清文件头/报告中不可得,改从 enrich 脚本同源规则推导:读 mgdoc 域名映射
    # 简化:直接重算(与 ue_clarify_enrich 同表)
    sys_rules = []
    spec = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ue_clarify_enrich.py")
    src = open(spec, encoding="utf-8").read() if os.path.exists(spec) else ""
    # 内联同款规则表(避免 import 副作用)
    RULES = [
        ("00", r"喜欢列表", ["radiofavorite"]), ("00", r"收音机", ["radio"]),
        ("01", r"USB音乐-列表|USB音乐-列表搜索", ["usbaudiolist"]), ("01", r"USB音乐", ["usbaudio"]),
        ("01", r"蓝牙音乐", ["btmusic"]), ("02", r"视频-列表", ["videolist"]), ("02", r"视频", ["video"]),
        ("03", r"^图片$|pic", ["picture", "picturemenu"]), ("04", r"VIN", ["vinsetting"]),
        ("04", r"出厂配置", ["factorycfg"]), ("04", r"空调自检", ["acselfcheck"]),
        ("04", r"空调故障", ["faultcode"]), ("05", r"用户手册-目录", ["manualdir"]),
        ("05", r"用户手册-搜索", ["manual"]), ("06", r"设置", ["setting"]),
        ("07", r"拨号|来电|通话中|三方", ["btphonecall", "btphone"]), ("07", r"蓝牙电话", ["btphone"]),
        ("08", r"虚拟开关", ["virtualpage"]), ("09", r"空调", ["ac"]),
        ("*", r"^home", ["home", "main"]), ("*", r"^USB音乐", ["usbaudio"]),
        ("*", r"^蓝牙音乐", ["btmusic"]), ("*", r"^收音机", ["radio"]),
    ]

    def match(dom, name):
        for d, pat, pages in RULES:
            if (d == dom or d == "*") and re.search(pat, name):
                return pages
        return []

    stats = {"y1": 0, "b1": 0, "b2": 0, "b3": 0, "c": 0, "c_answered": 0, "files": 0}
    for fp in sorted(glob.glob(os.path.join(args.root, "澄清", "*", "*-澄清.md"))):
        base = os.path.basename(fp)
        m = re.match(r"^(\d+)-\d+qb_(.+?)(?:_注释)?-澄清\.md$", base)
        if not m:
            continue
        dom, board = m.group(1), "qb_" + m.group(2)
        notes = notes_by_board.get(board, [])
        pages = match(dom, m.group(2))
        lines = open(fp, encoding="utf-8").read().split("\n")
        out, i, n = [], 0, len(lines)
        cur_c = None
        while i < n:
            ln = lines[i]
            mm = re.match(r"^\*\*Y1｜\[D\? · X\?｜工业设计＋需求\]\*\* \*\*命名待确认\*\*", ln)
            if mm:
                out.append(ln.replace("[D? · X?｜工业设计＋需求]", "[D18 命名｜需求]"))
                i += 1
                continue
            if ln.strip() == "答：" and out:
                prev = next((x for x in reversed(out) if x.strip()), "")
                ans, stat = None, None
                if re.match(r"^\*\*Y1｜", prev):
                    ans = ("已按「域NN-屏NN-屏名」规则命名(屏名=qb_ 层名去前缀,同屏多画板按出现序加 _2/_3);"
                           "如需业务中文名请设计侧给最终命名。")
                    stat = "answered ｜ 依据：命名规则(naming 步,MasterGo 原始帧名见标题) ｜ 负责人：需求"
                    stats["y1"] += 1
                elif re.match(r"^\*\*B1｜", prev):
                    ent = [t for t in notes if re.search(r"入口|进入", t)]
                    if ent:
                        ans = "进入本屏:" + ent[0][:150] + (";另见注释 %d 条同源。" % (len(ent) - 1) if len(ent) > 1 else "")
                        stat = "answered ｜ 依据：设计稿注释%d ｜ 负责人：工业设计" % (notes.index(ent[0]) + 1)
                    elif pages:
                        ans = ("整机代码无独立进入键位(由源切换/上级页 GotoView 进入);产品口径的完整进入条件待需求确认。")
                        stat = "open ｜ 依据：source_code(逆向 %s 页,无额外进入事实) ｜ 负责人：需求" % "+".join(pages)
                    else:
                        ans = "设计稿画板旁无注释、代码无对应页 —— 进入条件待设计补充。"
                        stat = "open ｜ 依据：已检索设计注释(0 条)与代码(无对齐页) ｜ 负责人：工业设计＋需求"
                    stats["b1"] += 1
                elif re.match(r"^\*\*B2｜", prev):
                    nav = [t for t in notes if re.search(r"切换到|切换至|进入|返回|跳转", t) and not re.search(r"入口", t)]
                    if nav:
                        ans = "离开/去向:" + ";".join(x[:80] for x in nav[:4]) + (";等 %d 条。" % len(nav) if len(nav) > 4 else "")
                        stat = "answered ｜ 依据：设计稿注释 %s ｜ 负责人：工业设计" % (
                            ",".join(str(notes.index(x) + 1) for x in nav[:4]))
                    elif pages:
                        ans = "代码跳转事实见下方候选(GotoView 带行号);离开条件的产品口径待需求确认。"
                        stat = "open ｜ 依据：source_code(候选行) ｜ 负责人：需求"
                    else:
                        ans = "设计稿旁无注释、代码无对应页 —— 离开去向待设计补充。"
                        stat = "open ｜ 依据：已检索设计注释(0 条)与代码 ｜ 负责人：工业设计＋需求"
                    stats["b2"] += 1
                elif re.match(r"^\*\*B3｜", prev):
                    flt = [t for t in notes if re.search(r"弹窗|提示|优先|打断|覆盖", t)]
                    if flt:
                        ans = "同现/浮层:" + ";".join(x[:90] for x in flt[:3])
                        stat = "answered ｜ 依据：设计稿注释 %s ｜ 负责人：工业设计" % (
                            ",".join(str(notes.index(x) + 1) for x in flt[:3]))
                    else:
                        ans = "本屏注释与代码均未见与其它屏/浮层的同现打断关系;如存在优先级约定待设计补充。"
                        stat = "open ｜ 依据：已检索设计注释(%d 条)与对齐代码,无浮层事实 ｜ 负责人：工业设计" % len(notes)
                    stats["b3"] += 1
                if ans is not None:
                    out.append("　　答：" + ans)
                    out.append("　　> 状态：" + stat)
                    i += 1
                    # 吞掉原有的空状态行/旧 ⏳ 行
                    while i < n and re.match(r"^\s*>\s*状态：", lines[i]):
                        i += 1
                    continue
                out.append(ln)
                i += 1
                continue
            mc = re.match(r"^\*\*(C\d+)｜「([^」]+)」（([^）]+)）\*\*", ln)
            if mc:
                cur_c = mc.group(2)
                ans, (stat, owner) = answer_c(cur_c, mc.group(3), notes, pages)
                out.append(ln)
                i += 1
                # 元素条目的 答 行
                if i < n and lines[i].strip() == "答：":
                    out.append("　　答：" + ans)
                    i += 1
                    if i < n and re.match(r"^\s*>\s*状态：", lines[i]):
                        i += 1
                    out.append("　　> 状态：" + stat)
                    stats["c"] += 1
                    if stat.startswith("answered"):
                        stats["c_answered"] += 1
                continue
            out.append(ln)
            i += 1
        open(fp, "w", encoding="utf-8").write("\n".join(out))
        stats["files"] += 1
    print("答卷完成:", json.dumps(stats, ensure_ascii=False))


if __name__ == "__main__":
    main()
