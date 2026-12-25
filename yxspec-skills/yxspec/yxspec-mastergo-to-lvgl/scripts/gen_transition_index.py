#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""gen_transition_index.py —— 从 ue/**/*.md 的 §六「界面跳转」四列表机械重建跳转索引。

产物（默认写回库根，可用 --out-* 改路径）：
  <root>/transition-index.json   schema: uiue-transition-index/v2
  <root>/transition-index.md     §1 总览 / §2 对账(A~E) / §3 逐屏索引

设计约束（务必先读）
--------------------
1. **代码侧不重算**。`code_mode_switch_calls` 是从基线固件（two_wheeler_cluster /
   目标 SoC / RTOS / 仪表试点项目）人工+半自动提取的**快照**，本项目没有可复现的
   基线提取流程。本脚本**原样继承**既有 json 的该字段（--inherit-from，默认读
   <root>/transition-index.json），绝不推断、绝不重建。基线更新时请另行重取该字段，
   再回来跑本脚本。
2. **只读 ue/**/*.md，不改任何 ue/ 文件**。唯一写盘目标是 transition-index.json/.md
   （且 --check 时完全不写盘）。
3. **不猜散文**。去向单元格里只有「行首反引号包裹的标识符」才被认作 target；
   没有反引号标识符 → target 记 `?`，原文整格保留在 to_raw。禁止用正则从散文里
   猜屏号/状态名（上一版索引就是这么错的）。

用法
----
  python3 gen_transition_index.py --check            # 只比对不写盘，有差异退出码 1
  python3 gen_transition_index.py --date 2026-09-10  # 写盘，固定 generated 字段
  python3 gen_transition_index.py --exclude-domain 00
"""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import re
import sys
from collections import Counter, OrderedDict

SCHEMA = "uiue-transition-index/v2"
NOTE = "由 §六 结构化四列表机械生成，无推断成分"

DEFAULT_ROOT = os.environ.get("MG_TRANSITION_ROOT")  # parsed_ui_ue 库根经 env/argv 提供，基线不内置机器路径

# ---------------------------------------------------------------- 词表（格式权威）
# 来源：transition-format-spec.md「去向标识词表」。
HMI_MODES = [
    "BOOT_ANI", "PASSWORD", "MOTION_ALARM", "ENTRY_ANIM", "SELF_CHECK", "NORMAL",
    "D_GEAR", "P_D_TRANSITION", "CHARGE", "BURN_IN", "SHUTDOWN", "CAST",
    "TEST_BG1", "TEST_BG2", "UPGRADE", "TEST_BMP",
]
# MENU_STATES 只用于校验/分类，不参与 A~E 的 state 折叠（菜单机在 NORMAL 内部）。
MENU_STATES = [
    "P_GEAR", "PREVIEW", "DRIVING_INFO", "NAVI", "MUSIC", "PHONE", "PHONE_INCOMING",
    "PHONE_DIALING", "PHONE_IN_CALL", "SETTINGS", "SETTINGS_VEHICLE", "SETTINGS_DRIVE",
    "SETTINGS_CONNECT", "SETTINGS_PHONE", "SETTINGS_WIFI", "SETTINGS_SYSTEM",
    "SETTINGS_CUSTOM_SWITCH", "SETTINGS_BRIGHTNESS", "SETTINGS_VOLUME",
    "SETTINGS_SYSTEM_INFO", "SETTINGS_FAULT_CONTENT", "FACTORY_RESET_DIALOG",
    "CLEAR_PHONE_DIALOG", "INTERNAL_VERSION_DIALOG", "TEST_WORKWEAR",
]

SCREEN_ID_RE = re.compile(r"^\d{2}-\d{2}")          # 屏号形式：`12-03拨号`
IDENT_PREFIXES = ("浮层:", "同屏:", "外部:")
LITERALS = ("out_of_scope", "?")

# §六 标题（`## 六、界面跳转`，容忍 `六.` / `六,` 写法）
SEC6_RE = re.compile(r"^##\s*六\s*[、,.．]?\s*界面跳转\s*$", re.M)
H2_RE = re.compile(r"^##\s", re.M)

# ---------------------------------------------------------------- 屏 → HMI mode
# 来源：state-screen-map.md §2.1 / §3「反向索引：屏 → 状态」。用于把 UE 声明的
# 「屏 → 屏/态」折叠成「态 → 态」以便与代码边对账。未命中的屏视为**无状态屏**
# （浮层 / 配色变体 / 非交付），其边不参与 A~C 折叠。
#
# 规则表按 (屏名正则, mode) 顺序匹配；`None` 表示显式「无状态」。
SCREEN_MODE_RULES: list[tuple[str, str | None]] = [
    (r"^00-05", "D_GEAR"),          # 00-05 主页页面（D档）
    (r"^00-", "NORMAL"),            # 00 域其余 = NORMAL（P 挡组）
    (r"^01-02", "SELF_CHECK"),
    (r"^01-04", "PASSWORD"),
    (r"^01-05密码错误", "PASSWORD"),
    (r"^01-05开机密码输入错误", "PASSWORD"),
    (r"^01-05车主已收到异动报警通知", "MOTION_ALARM"),
    (r"^01-06", "SHUTDOWN"),
    (r"^02-", "SHUTDOWN"),
    (r"^03-", "CHARGE"),
    (r"^06-", "D_GEAR"),
    (r"^07-01", "NORMAL"),          # 07-01P档-小心左侧来车
    (r"^07-", "NORMAL"),            # 07 域其余为 BSD/RCW 浮层，出向在 NORMAL 菜单机内
    (r"^1[123]-", "NORMAL"),        # 08/09/11/12/13 各域
    (r"^10-0[45]", "CAST"),         # 10-04/10-05 全屏导航
    (r"^10-", "NORMAL"),
    (r"^14-", None),                # 全局来电/通话弹窗 = 浮层
    (r"^15-", "P_D_BY_NAME"),       # 15 域按屏名 P/D 后缀判定
    (r"^16-", "UPGRADE"),
    (r"^17-", "NORMAL"),
    (r"^08-", "NORMAL"),
    (r"^09-", "NORMAL"),
]


def screen_mode(screen: str) -> str | None:
    """屏名（md 文件名去扩展名）→ HMI mode；无状态屏返回 None。

    15 域特例：名字含 `—P` / `- P` / `P档` → NORMAL；含 `- D` / `D档` → D_GEAR。
    """
    for pat, mode in SCREEN_MODE_RULES:
        if re.search(pat, screen):
            if mode == "P_D_BY_NAME":
                if re.search(r"(—P|\sP$|P档)", screen):
                    return "NORMAL"
                if re.search(r"(- D|\sD$|D档)", screen):
                    return "D_GEAR"
                return None
            return mode
    return None


# ---------------------------------------------------------------- 源态归一化
NON_MODE_FILE = "—（非 mode 文件）"
NON_STATE_LABEL = "<非状态触发>"

# src_mode 归一化规则（写死在此，改口径请同步改注释）：
#   * `HMI_MODE_XXX`            → `XXX`（去前缀，得到裸 mode 名）
#   * `XXX`（全大写标识符形态）   → 原样（json 里的 src_mode 已是裸 mode 名）
#   * 其它（`—（非 mode 文件）`、空值、非标识符）→ NON_STATE_LABEL
#     —— 这类边来自非 mode 文件（OTA 服务 / 整车 IPC / 调试 CLI / 按键回调），
#        其**源态不是 HMI 状态机状态**，故一律折叠成同一个非状态哨兵。
#        注意：哨兵只用于「源态无屏」的判定，不表示它们是同一来源；
#        逐条追溯请看 json 的 file/func 字段。
BARE_MODE_RE = re.compile(r"^[A-Z][A-Z0-9_]*$")


def norm_src(src_mode: str) -> str:
    s = (src_mode or "").strip()
    if s.startswith("HMI_MODE_"):
        return s[len("HMI_MODE_"):]
    if BARE_MODE_RE.match(s):
        return s
    return NON_STATE_LABEL


def norm_target(raw_target: str) -> str | None:
    """代码边的目标归一化：只认 `HMI_MODE_XXX`；其余（`target`/`next`/`mode`
    这类正则抽取残渣，或空值）返回 None —— 它们不是状态转移目标。"""
    t = (raw_target or "").strip()
    if t.startswith("HMI_MODE_"):
        return t[len("HMI_MODE_"):]
    return None


# ---------------------------------------------------------------- §六 解析
def iter_ue_files(root: str, exclude_domains: set[str]):
    """返回按 (域, 屏名) 排序的 (域, 屏名, 路径)。"""
    ue_root = os.path.join(root, "ue")
    out = []
    for dirpath, _dirnames, filenames in os.walk(ue_root):
        for fn in filenames:
            if not fn.endswith(".md"):
                continue
            rel = os.path.relpath(os.path.join(dirpath, fn), ue_root)
            dom = rel.split(os.sep)[0]
            if dom in exclude_domains:
                continue
            out.append((dom, fn[:-3], os.path.join(dirpath, fn)))
    out.sort(key=lambda x: (x[0], x[1]))
    return out


def extract_sec6(text: str) -> str | None:
    """取 `## 六、界面跳转` 一节正文（到下一个 `## ` 或文件尾）。无该节返回 None。"""
    m = SEC6_RE.search(text)
    if not m:
        return None
    rest = text[m.end():]
    nxt = H2_RE.search(rest)
    return rest[: nxt.start()] if nxt else rest


def parse_sec6_rows(body: str, screen: str):
    """§六 正文 → [(from, trigger, to_raw, target, type)]。

    只吃形如 `| 来源 | 触发 | 去向 | 类型 |` 的四列数据行：
      * 必须以 `|` 开头；
      * 切分后必须恰为 4 个非空单元格（表头 / 分隔行天然被排除）；
      * 表头行按首格 `来源` 再排一次。
    `to_raw` = 去向单元格原文（strip 后）；`target` = 行首反引号标识符，无则 `?`。
    """
    rows = []
    for line in body.split("\n"):
        s = line.strip()
        if not s.startswith("|"):
            continue
        if re.match(r"^\|[\s\-:|]+\|$", s):        # 分隔行 | --- | --- | --- | --- |
            continue
        cells = [c.strip() for c in s.strip("|").split("|")]
        if len(cells) != 4 or any(c == "" for c in cells):
            continue
        if cells[0] == "来源":                      # 表头
            continue
        to_raw = cells[2]
        m = re.match(r"^`([^`]+)`", to_raw)         # 只认行首反引号标识符
        target = m.group(1) if m else "?"
        src = cells[0] if cells[0] not in ("-", "—") else screen
        rows.append((src, cells[1], to_raw, target, cells[3]))
    return rows


def target_kind(target: str) -> str:
    if target in LITERALS:
        return target
    if target.startswith("HMI_MODE_"):
        return "HMI_MODE_*"
    if target.startswith("MENU_STATE_"):
        return "MENU_STATE_*"
    for p in IDENT_PREFIXES:
        if target.startswith(p):
            return p + "*"
    if SCREEN_ID_RE.match(target):
        return "屏号"
    return "OTHER"


IDENT_HEAD_RE = re.compile(r"^`[^`]+`")


def plain_text(to_raw: str) -> str:
    """§3 表「原文」列：去掉**行首**反引号标识符，再去掉包裹的全角括号。

    例：`` `MENU_STATE_PREVIEW`（展开一级菜单形态（00-04 主页菜单展开）） ``
        → `` 展开一级菜单形态（00-04 主页菜单展开 ``（`lstrip/rstrip` 会去掉**所有**
        连续的首 `（` 与尾 `）`，这正是上一版索引的既有口径）。
    纯散文单元格（行首无标识符）原样返回。
    """
    t = IDENT_HEAD_RE.sub("", to_raw, count=1)
    return t.lstrip("（").rstrip("）")


# ---------------------------------------------------------------- 构建
def build(root: str, exclude_domains: set[str]):
    files = iter_ue_files(root, exclude_domains)

    ue_transitions = []                 # 有序，文档顺序
    shape = Counter()                   # §六 形态统计（保持首次出现顺序）
    per_screen: "OrderedDict[str, list]" = OrderedDict()
    screen_modes: dict[str, str | None] = {}

    for _dom, screen, path in files:
        with open(path, encoding="utf-8") as fh:
            text = fh.read()
        body = extract_sec6(text)
        if body is None:
            shape["无§六（alias 桩）"] += 1
            continue
        shape["已结构化"] += 1
        screen_modes[screen] = screen_mode(screen)
        rows = parse_sec6_rows(body, screen)
        per_screen[screen] = rows
        for src, trig, to_raw, target, typ in rows:
            ue_transitions.append({
                "from": src, "trigger": trig, "to_raw": to_raw,
                "target": target, "type": typ,
            })
    return {
        "files": files,
        "shape": shape,
        "per_screen": per_screen,
        "screen_modes": screen_modes,
        "ue_transitions": ue_transitions,
    }


# ---------------------------------------------------------------- 对账 A~E
def fold_ue_edges(b: dict) -> list[tuple[str, str]]:
    """UE 声明边折叠成 (源态, 目标态)，按首现顺序去重。

    折叠规则：
      * 源：屏名 → screen_mode()；无状态屏 → 该边不参与折叠。
      * 目标：`HMI_MODE_X` → X；`MENU_STATE_*` → `NORMAL`（菜单机只在 NORMAL 内）；
        `屏号` → 该屏的 mode（未登记的屏 → 跳过）；其余（浮层/同屏/外部/out_of_scope/?）→ 跳过。
    """
    sm = b["screen_modes"]
    # 目标屏 → mode（用于折叠「屏号」类去向）
    tgt_screen_mode = {scr: sm.get(scr) for scr in b["per_screen"]}
    edges, seen = [], set()
    for r in b["ue_transitions"]:
        s = sm.get(r["from"])
        if not s:
            continue
        t = r["target"]
        if t.startswith("HMI_MODE_"):
            d = t[len("HMI_MODE_"):]
        elif t.startswith("MENU_STATE_"):
            d = "NORMAL"
        elif SCREEN_ID_RE.match(t):
            d = tgt_screen_mode.get(t)
            if not d:
                continue
        else:
            continue
        if (s, d) not in seen:
            seen.add((s, d))
            edges.append((s, d))
    return edges


def code_edges(calls: list[dict]):
    """代码边 (源态, 目标态)，首现顺序去重；并返回被丢弃的非状态目标边（去重）。"""
    edges, seen, junk, junk_seen = [], set(), [], set()
    for c in calls:
        src = norm_src(c.get("src_mode", ""))
        raw_tgt = (c.get("target") or "").strip()
        tgt = norm_target(raw_tgt)
        if tgt is None:
            if (src, raw_tgt) not in junk_seen:
                junk_seen.add((src, raw_tgt))
                junk.append((src, raw_tgt, c.get("file", "")))
            continue
        key = (src, tgt)
        if key not in seen:
            seen.add(key)
            edges.append(key)
    return edges, junk


def reconcile(b: dict, calls: list[dict]):
    """A~E 五组对账。

    判据（与 transition-format-spec / 本文件头注释一致）：
      MODES_WITH_SCREEN = 有交付屏的 mode（由 UE 屏清单反推）
      C = 双方一致：代码边 ∩ UE 声明边，且源态有屏
      A = 代码有、UE 未声明，且源态有屏（真缺口）
      E = 源态无屏的代码边（动画 / 产线 / 外部触发 / 非 mode 文件，属预期）
      B = UE 声明、代码无对应边
      D = UE 声明的 `MENU_STATE_*` 去向集合（机器 B）
    """
    cedges, junk = code_edges(calls)
    uedges = fold_ue_edges(b)
    ue_set, code_set = set(uedges), set(cedges)

    modes_with_screen = {m for m in b["screen_modes"].values() if m}
    known = set(HMI_MODES)

    C = sorted(e for e in cedges if e[0] in modes_with_screen and e in ue_set)
    A = sorted(e for e in cedges if e[0] in modes_with_screen and e not in ue_set)
    E = sorted(e for e in cedges if e[0] not in modes_with_screen)
    B = sorted(e for e in uedges if e not in code_set)
    D = sorted({r["target"] for r in b["ue_transitions"]
                if r["target"].startswith("MENU_STATE_")})
    return {
        "code_edges": cedges, "ue_edges": uedges, "junk": junk,
        "A": A, "B": B, "C": C, "D": D, "E": E,
        "modes_with_screen": sorted(modes_with_screen & known),
    }


# ---------------------------------------------------------------- 渲染
def render_md(b: dict, rec: dict, date_str: str, root: str) -> str:
    L = []
    A, B, C, D, E = rec["A"], rec["B"], rec["C"], rec["D"], rec["E"]
    ue = b["ue_transitions"]
    L.append("# UE 跳转索引与状态机对账（§六 结构化后**机械生成**）")
    L.append("")
    L.append("> **本文件由 `ue/*/*.md` 的 §六 四列表直接生成**"
             "（格式规范见 [transition-format-spec.md](./transition-format-spec.md)）。")
    L.append("> 生成脚本：`mastergo-to-lvgl/scripts/gen_transition_index.py`"
             "（`--check` 可复现校验）。上一版是「正则猜散文」产物，已废 —— 本版无推断成分。")
    L.append("> 关联：[state-screen-map.md](./state-screen-map.md)（状态 ↔ 屏 映射表）。")
    L.append("")

    # ---- §1 总览
    L.append("## 1. 总览")
    L.append("")
    L.append("- §六 形态：{%s}" % ", ".join(
        "%r: %d" % (k, v) for k, v in b["shape"].items()))
    L.append("- 跳转条目 **%d** 条" % len(ue))
    L.append("")
    kinds = Counter(target_kind(r["target"]) for r in ue)
    L.append("| 去向标识类别 | 条数 | 占比 |")
    L.append("| --- | --- | --- |")
    for k, n in kinds.most_common():
        pct = round(100.0 * n / len(ue)) if ue else 0
        L.append("| `%s` | %d | %d%% |" % (k, n, pct))
    L.append("")
    nq = kinds.get("?", 0)
    ok = len(ue) - nq
    L.append("> **可对账率**：上表中除 `?` 外全部为结构化标识 → **%d%%**"
             "（`?` = %d 处，原文已留档待人工确认）"
             % (round(100.0 * ok / len(ue)) if ue else 0, nq))
    L.append("")

    # ---- §2 对账
    L.append("## 2. 与基线状态机对账（散文已消除，本次为**机械比对**）")
    L.append("")
    L.append("```")
    L.append("UE 声明边 %d   代码边 %d" % (len(rec["ue_edges"]), len(rec["code_edges"])))
    if rec["junk"]:
        L.append("（另有 %d 条非状态目标边 = 代码快照里的正则残渣（`target`/`next`/`mode`），"
                 "非状态转移，未计入 A~E；详见脚本 stdout 诊断）" % len(rec["junk"]))
    L.append("")
    L.append("## A. 代码有、UE 未声明 —— 源态有屏（真缺口 %d 条）" % len(A))
    for s, d in A:
        L.append("  - %s → %s" % (s, d))
    L.append("")
    L.append("## B. UE 声明、代码无对应边（%d 条）" % len(B))
    for s, d in B:
        L.append("  - %s → %s" % (s, d))
    L.append("")
    L.append("## C. 双方一致（%d 条）" % len(C))
    L.append("  " + "、".join("%s→%s" % (s, d) for s, d in C))
    L.append("")
    L.append("## D. UE 声明的菜单态去向（机器 B，共 %d 种）" % len(D))
    L.append("  " + "、".join(":" + x for x in D))
    L.append("")
    L.append("## E. 源态无屏的代码边（动画/产线/外部触发，%d 条，属预期）" % len(E))
    L.append("  " + "、".join("%s→%s" % (s, d) for s, d in E))
    L.append("```")
    L.append("")

    # ---- §3 逐屏索引
    L.append("## 3. 逐屏索引")
    L.append("")
    for screen, rows in b["per_screen"].items():
        L.append("### %s" % screen)
        L.append("")
        L.append("| 触发 | 去向标识 | 类型 | 原文 |")
        L.append("| --- | --- | --- | --- |")
        for _src, trig, to_raw, target, typ in rows:
            tdisp = target if target != "?" else "?"
            L.append("| %s | `%s` | %s | %s |"
                     % (trig, tdisp, typ, plain_text(to_raw)))
        L.append("")
    return "\n".join(L).rstrip("\n") + "\n"


def render_json(b: dict, rec: dict, date_str: str, calls: list[dict]) -> dict:
    return OrderedDict([
        ("schema", SCHEMA),
        ("generated", date_str),
        ("note", NOTE),
        ("ue_transitions", b["ue_transitions"]),
        # ★ 代码侧为基线快照：原样继承既有 json，本脚本不重算、不推断。
        #   仅在基线更新时另行重取该字段（见文件头「设计约束 1」）。
        ("code_mode_switch_calls", calls),
    ])


# ---------------------------------------------------------------- 差异报告
def diff_ue(old: list[dict], new: list[dict]):
    key = lambda r: (r.get("from"), r.get("trigger"), r.get("to_raw"),
                     r.get("target"), r.get("type"))
    o = Counter(key(r) for r in old)
    n = Counter(key(r) for r in new)
    added = list((n - o).elements())
    removed = list((o - n).elements())
    return added, removed


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(
        description="从 ue/**/*.md 的 §六 四列表机械重建 transition-index.json/.md")
    ap.add_argument("--root", default=DEFAULT_ROOT, help="parsed_ui_ue 库根（必填：--root 或环境变量 MG_TRANSITION_ROOT）")
    ap.add_argument("--out-json", default=None, help="默认 <root>/transition-index.json")
    ap.add_argument("--out-md", default=None, help="默认 <root>/transition-index.md")
    ap.add_argument("--inherit-from", default=None,
                    help="代码侧快照来源 json，默认 <root>/transition-index.json")
    ap.add_argument("--date", default=None, help="固定 generated 字段（YYYY-MM-DD）")
    ap.add_argument("--exclude-domain", action="append", default=[],
                    help="跳过的域（可重复），如 --exclude-domain 00")
    ap.add_argument("--check", action="store_true",
                    help="只与既有产物比对，不写盘；有差异退出码 1")
    ap.add_argument("--quiet", action="store_true")
    args = ap.parse_args(argv)

    if not args.root:
        ap.error("--root 未提供（基线不内置机器路径；请传 --root 或设 MG_TRANSITION_ROOT）")
    root = os.path.abspath(args.root)
    out_json = args.out_json or os.path.join(root, "transition-index.json")
    out_md = args.out_md or os.path.join(root, "transition-index.md")
    inherit = args.inherit_from or os.path.join(root, "transition-index.json")
    date_str = args.date or _dt.datetime.now().strftime("%Y-%m-%d")

    if not os.path.isfile(inherit):
        sys.stderr.write(
            "ERROR: 找不到代码侧快照 %s\n"
            "       本脚本不重算代码侧；请用 --inherit-from 指定既有 transition-index.json。\n"
            % inherit)
        return 2
    with open(inherit, encoding="utf-8") as fh:
        old_doc = json.load(fh)
    calls = old_doc.get("code_mode_switch_calls", [])

    b = build(root, set(args.exclude_domain))
    rec = reconcile(b, calls)
    new_doc = render_json(b, rec, date_str, calls)
    new_md = render_md(b, rec, date_str, root)

    # 差异诊断的基线 = 将要写出的产物（out_json）本身，而非 --inherit-from；
    # 后者只提供代码侧快照。
    base_ue = []
    if os.path.isfile(out_json):
        try:
            with open(out_json, encoding="utf-8") as fh:
                base_ue = json.load(fh).get("ue_transitions", [])
        except (ValueError, OSError):
            base_ue = []
    added, removed = diff_ue(base_ue, b["ue_transitions"])

    if not args.quiet:
        print("== 重建结果 ==")
        print("  root: %s" % root)
        print("  §六 形态: %s" % dict(b["shape"]))
        print("  ue_transitions: 既有产物 %d → 重建 %d"
              % (len(base_ue), len(b["ue_transitions"])))
        print("  新增 %d 条 / 消失 %d 条" % (len(added), len(removed)))
        for r in added[:40]:
            print("    + %s | %s | %s" % (r[0], r[1], r[3]))
        for r in removed[:40]:
            print("    - %s | %s | %s" % (r[0], r[1], r[3]))
        if len(added) > 40 or len(removed) > 40:
            print("    （差异超过 40 条，仅列前 40）")
        if os.path.abspath(inherit) != os.path.abspath(out_json):
            print("  注：代码侧快照继承自 %s，与产物路径不同" % inherit)
        print("== 对账 A~E（本脚本 / 上一版 md 手记）==")
        print("  UE 声明边 %d   代码边(有效) %d   非状态目标边(残渣,丢弃) %d"
              "  原始去重代码边 %d"
              % (len(rec["ue_edges"]), len(rec["code_edges"]), len(rec["junk"]),
                 len(rec["code_edges"]) + len(rec["junk"])))
        print("  A=%d (旧 7)  B=%d (旧 12)  C=%d (旧 10)  D=%d (旧 19)  E=%d (旧 22)"
              % (len(rec["A"]), len(rec["B"]), len(rec["C"]), len(rec["D"]), len(rec["E"])))
        print("  有屏 mode: %s" % ", ".join(rec["modes_with_screen"]))
        if rec["junk"]:
            print("  丢弃的非状态目标边（正则残渣，如 target/next/mode）:")
            for s, t, f in rec["junk"]:
                print("    - %s → %r  (%s)" % (s, t, f))

    if args.check:
        problems = []
        if os.path.isfile(out_json):
            with open(out_json, encoding="utf-8") as fh:
                cur = json.load(fh)
            if cur.get("code_mode_switch_calls") != calls:
                problems.append("代码侧快照与 --inherit-from 不一致")
            if cur.get("ue_transitions") != b["ue_transitions"]:
                problems.append("json.ue_transitions 与重建结果不一致"
                                "（新增 %d / 消失 %d）" % (len(added), len(removed)))
        else:
            problems.append("缺少 %s" % out_json)
        if os.path.isfile(out_md):
            with open(out_md, encoding="utf-8") as fh:
                cur_md = fh.read()
            if cur_md != new_md:
                problems.append("transition-index.md 与重建结果不一致")
        else:
            problems.append("缺少 %s" % out_md)
        if problems:
            sys.stderr.write("\n".join(["CHECK FAILED:"] + ["  - " + p for p in problems]) + "\n")
            return 1
        print("CHECK OK: 产物可从当前 ue/**/*.md 逐字节复现")
        return 0

    with open(out_json, "w", encoding="utf-8") as fh:
        json.dump(new_doc, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
    with open(out_md, "w", encoding="utf-8") as fh:
        fh.write(new_md)
    if not args.quiet:
        print("已写出:\n  %s\n  %s" % (out_json, out_md))
    return 0


if __name__ == "__main__":
    sys.exit(main())
