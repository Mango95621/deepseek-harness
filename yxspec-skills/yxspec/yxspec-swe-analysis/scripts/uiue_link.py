#!/usr/bin/env python3
"""uiue_link.py — UIUE 交互事实闭环单源模块（V2.20）。

解决的问题：UI/UE 文档以「整份挂载 + 需求来源引用计数」进入 SW-SRS，Worker 引用一下
文档就过关，「这个按钮点了发什么、对端产生什么效果、界面怎么回显」没有任何产物强制
写出、也没有分母证明无遗漏。本模块把 UE 树逐条抽成**带 ID 的交互事实**（分母），跨屏
同一交互聚为**交互单元 UXU**，经挂接矩阵（UXU → PRD → 通道 token → 对端效果 → 界面反馈）
进入 brief，由 Worker 按「交互链」块承接，verify V43~V45 机检闭环。

消费方（禁止各自抄副本）：
  - uiue-fact-extract.py   事实抽取 + 聚类 + 归域
  - uiue-link-brief.py     挂接 worker 派工 brief
  - uiue-link-merge.py     挂接结果校验 + 矩阵渲染（人工过目）
  - brief_gen.py           SWR worker brief §2.4 交互单元清单
  - verifier.py            V43 覆盖 / V44 交互链通道 token / V45 PRD 挂接一致

本模块 stdlib-only。
"""
from __future__ import annotations

import json
import re
from collections import OrderedDict
from pathlib import Path

# ── 事实类别 ──────────────────────────────────────────────────────────
# code：事实 ID 段；carry：是否进入 UXU 必承接分母（界面分区 / 小仓表等索引性内容不进）
KINDS = OrderedDict([
    ("op",    {"code": "OP", "label": "用户操作"}),
    ("event", {"code": "EV", "label": "事件（非用户主动触发）"}),
    ("elem",  {"code": "EL", "label": "可交互元素"}),
    ("cond",  {"code": "DC", "label": "显示条件"}),
    ("jump",  {"code": "JP", "label": "界面跳转"}),
    ("gap",   {"code": "GP", "label": "设计稿未覆盖的界面与逻辑"}),
    ("note",  {"code": "NT", "label": "大仓级备注"}),
])

# UE 章节标题 → 事实类别（标题按「## 一、xxx」取中文名，子标题按「### xxx」）
_SECTION_KIND = {
    "可见元素": "elem",
    "显示条件": "cond",
    "用户操作": "op",
    "界面跳转": "jump",
    "设计稿未覆盖的界面与逻辑": "gap",
}
_SUB_KIND = {"事件（非用户主动触发）": "event"}
_HEADER_FIRST_CELLS = {"元素", "前置", "事件", "去向", "元素/状态", "分区", "区域", "名称",
                       "小仓", "#", "公共件", "状态"}

# 可交互元素判定（名称或语义首句）：按钮 / 开关 / 滑条 / 页签 / 列表项 / 输入 / 键
_INTERACTIVE_NAME = re.compile(
    r"btn|button|switch|slider|tab|key|list|item|toggle|check|knob|input|edit|search|"
    r"radio|select|drop|progress_thumb|thumb", re.I)
_INTERACTIVE_DESC = re.compile(
    r"按钮|按键|开关|滑动条|滑条|滑块|可点击|单击|点击|长按|拖动|列表项|输入框|页签|标签页|"
    r"下拉|勾选|单选|键盘")

PENDING_RE = re.compile(r"〔待确认[^〕]*〕")
_ANNOT_RE = re.compile(r"〔[^〕]*〕")
_LINK_RE = re.compile(r"\[([^\]]*)\]\([^)]*\)")
_VARIANT_SUFFIX_RE = re.compile(r"_(?:n|s|d|p|h|on|off|sel|nor|dis|press|disable)$", re.I)

UXU_RE = re.compile(r"UXU-\d{4}")
CHAIN_HEAD_RE = re.compile(r"【交互链\s*((?:UXU-\d{4}[、,，/\s]*)+)】")
CHAIN_SEGMENTS = ("①", "②", "③", "④", "⑤")
CHAIN_SEGMENT_NAMES = ("触发", "本侧处理", "通道", "对端效果", "界面反馈")

# 通道 token：协议总线由 specs/protocols/*.json 文件名前缀派生（signal_index 单源）；
# 非协议通道限定为下列本地类别，第二段写子系统/页面，第三段写动作（可选）。
LOCAL_BUSES = {
    "LOCAL": "MPU 本地子系统（播放器/文件系统/WiFi/蓝牙协议栈外的本机服务/音频通道/持久化等）",
    "NAV": "界面路由（页面/弹窗/返回栈）",
    "UI": "纯界面内本地状态（控件态切换、无业务副作用）",
    "TIMER": "定时器/超时（写明时长与到期动作）",
}
TOKEN_RE = re.compile(r"`?([A-Z]{2,6}/[^\s`，,；;。]+)`?")


# ── 文本规范化 ──────────────────────────────────────────────────────
def clean_cell(s: str) -> str:
    """剥 markdown 链接 / 〔…〕批注 / 多余空白，保留事实正文。"""
    s = _LINK_RE.sub(r"\1", s or "")
    s = _ANNOT_RE.sub("", s)
    s = s.replace("**", "").replace("`", "")
    return re.sub(r"\s+", " ", s).strip(" ；;。")


def _sig_text(s: str) -> str:
    """聚类签名用文本：clean 后再去掉帧特有噪声（帧号 / 本帧取值 / 标点）。"""
    s = clean_cell(s)
    s = re.sub(r"【[^】]*】", "", s)
    s = re.sub(r"\d{2}-\d{2}", "", s)
    s = re.sub(r"本帧[^；;，,。]*", "", s)
    s = re.sub(r"（本屏）|本屏", "", s)
    return re.sub(r"[\s，,；;。：:（）()]+", "", s)


def element_base(name: str) -> str:
    """元素名去变体后缀（qt_ac_btn_mode_face_n → qt_ac_btn_mode_face），用于跨屏聚类。"""
    n = re.sub(r"\s+", " ", (name or "").strip())
    prev = None
    while prev != n:
        prev, n = n, _VARIANT_SUFFIX_RE.sub("", n)
    return n


def _qt_names(text: str) -> list[str]:
    return sorted(set(m.group(0).strip() for m in re.finditer(r"qt_[A-Za-z0-9_ ]+?(?=[\s）)，,；;|]|$)", text or "")))


# ── 单屏键 ──────────────────────────────────────────────────────────
def frame_key_of(path: Path, ue_tree_root: Path) -> str:
    """ue/<目录>/<单屏>.md → `<目录>/<单屏>`（与 config-inject-ue / 屏域映射同口径）。"""
    rel = path.relative_to(ue_tree_root)
    if len(rel.parts) < 2:
        return f"(root)/{path.stem}"
    return f"{rel.parts[0]}/{path.stem}"


def frame_code(frame_key: str) -> str:
    """事实 ID 的屏段：`qa_主页/10-00qb_home` → `10-00`；公共件/大仓说明 → `PUB-<n>`。"""
    m = re.match(r"(\d{2}-\d{2})", frame_key.split("/", 1)[-1])
    if m:
        return m.group(1)
    return "PUB-" + re.sub(r"[^0-9A-Za-z一-鿿]+", "", frame_key.split("/", 1)[-1])[:12]


# ── 抽取 ────────────────────────────────────────────────────────────
def _iter_table_rows(md_text: str):
    """逐行产出 (章节, 子章节, cells)。表头行 / 分隔行跳过。"""
    sec = sub = None
    for line in md_text.splitlines():
        m = re.match(r"^##\s+[一二三四五六七八九十]+、(.+?)\s*$", line)
        if m:
            sec, sub = m.group(1).strip(), None
            continue
        m = re.match(r"^##\s+(.+?)\s*$", line)
        if m and not line.startswith("###"):
            sec, sub = m.group(1).strip(), None
            continue
        m = re.match(r"^###\s+(.+?)\s*$", line)
        if m:
            sub = m.group(1).strip()
            continue
        if not line.lstrip().startswith("|") or re.match(r"^\|\s*:?-{2,}", line.strip()):
            continue
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        if not cells or cells[0] in _HEADER_FIRST_CELLS:
            continue
        if all(not c for c in cells):
            continue
        yield sec, sub, cells


def _kind_of(sec: str | None, sub: str | None, frame_key: str) -> str | None:
    if sub in _SUB_KIND:
        return _SUB_KIND[sub]
    if sec and sec.startswith("大仓级备注"):
        return "note"
    for k, v in _SECTION_KIND.items():
        if sec and sec.startswith(k):
            return v
    # 公共件（_公共/状态栏）章节名不同：按表头语义兜底到元素类
    if frame_key.startswith("_公共/") and sec and "公共件" in sec:
        return "elem"
    return None


def _is_interactive(cells: list[str]) -> bool:
    name = cells[0] if cells else ""
    desc = clean_cell(cells[1] if len(cells) > 1 else "")[:60]
    return bool(_INTERACTIVE_NAME.search(name) or _INTERACTIVE_DESC.search(desc))


def extract_facts(parsed_root: Path) -> list[dict]:
    """扫 parsed_ui_ue/ue/**.md 抽取全部交互事实（确定性：文件序 + 行序）。"""
    ue_root = parsed_root / "ue"
    facts: list[dict] = []
    if not ue_root.is_dir():
        return facts
    for f in sorted(ue_root.rglob("*.md")):
        if f.stem.endswith("-澄清"):
            continue
        fk = frame_key_of(f, ue_root)
        fcode = frame_code(fk)
        seq: dict[str, int] = {}
        rel = f.relative_to(parsed_root).as_posix()
        text = f.read_text(encoding="utf-8")
        for sec, sub, cells in _iter_table_rows(text):
            kind = _kind_of(sec, sub, fk)
            if kind is None:
                continue
            if kind == "elem" and not _is_interactive(cells):
                continue
            seq[kind] = seq.get(kind, 0) + 1
            raw = " | ".join(cells)
            pending = [p for p in PENDING_RE.findall(raw)]
            facts.append({
                "id": f"UXF-{fcode}-{KINDS[kind]['code']}{seq[kind]:03d}",
                "kind": kind,
                "frame": fk,
                "section": f"{sec}{(' / ' + sub) if sub else ''}",
                "cells": [clean_cell(c) for c in cells],
                "elements": _qt_names(raw) or ([cells[0].strip()] if kind == "elem" else []),
                "pending": pending,
                "source": rel,
            })
    return facts


def _signature(fact: dict) -> str:
    """跨屏聚类签名：同一交互在多帧重复（状态栏主页键 / 同一模式按钮）→ 同 UXU。"""
    k, c = fact["kind"], fact["cells"]
    if k == "elem":
        return f"elem|{element_base(c[0])}"
    if k == "op":      # 前置 | 操作 | 结果
        return "op|" + "|".join(_sig_text(x) for x in c[:3])
    if k == "event":   # 事件 | 触发源 | 本屏响应
        return "event|" + "|".join(_sig_text(x) for x in c[:3])
    if k == "jump":    # 去向 | 条件
        return "jump|" + "|".join(_sig_text(x) for x in c[:2])
    if k == "cond":    # 元素/状态 | 条件
        return "cond|" + "|".join(_sig_text(x) for x in c[:2])
    return f"{k}|" + "|".join(_sig_text(x) for x in c[:3])


def unit_title(kind: str, cells: list[str]) -> str:
    c = cells + ["", "", ""]
    if kind == "elem":
        return f"{element_base(c[0])}：{c[1][:60]}"
    if kind == "op":
        return f"[{c[0][:30]}] {c[1][:40]} → {c[2][:60]}"
    if kind == "event":
        return f"{c[0][:40]}（{c[1][:30]}）→ {c[2][:60]}"
    if kind == "jump":
        return f"→ {c[0][:40]}：{c[1][:60]}"
    if kind == "cond":
        return f"{c[0][:40]}：{c[1][:60]}"
    return " | ".join(x[:40] for x in cells[:3])


def cluster_units(facts: list[dict], screen_map: dict, frame_domains) -> list[dict]:
    """事实 → UXU（签名聚类，确定性编号）；domains = 所含帧命中的全部功能域并集。"""
    groups: "OrderedDict[str, list[dict]]" = OrderedDict()
    for f in facts:
        groups.setdefault(_signature(f), []).append(f)
    units = []
    for n, (sig, fs) in enumerate(groups.items(), start=1):
        uid = f"UXU-{n:04d}"
        frames = list(OrderedDict.fromkeys(f["frame"] for f in fs))
        doms = list(OrderedDict.fromkeys(
            d for fr in frames for d in frame_domains(screen_map, fr)))
        for f in fs:
            f["unit"] = uid
        units.append({
            "id": uid,
            "kind": fs[0]["kind"],
            "title": unit_title(fs[0]["kind"], fs[0]["cells"]),
            "frames": frames,
            "facts": [f["id"] for f in fs],
            "elements": sorted(set(e for f in fs for e in f["elements"])),
            "domains": doms,
            "pending": sorted(set(p for f in fs for p in f["pending"])),
            "sample": fs[0]["cells"],
            "source": fs[0]["source"],
        })
    return units


# ── as-built 证据（uiue-tree.json：代码走查快照，非需求权威，供挂接 / 编码参考）──
def load_asbuilt(tree_path: Path) -> dict:
    """返回 {design_frame(NN-NN): {"page_ids": [...], "edges": [精简边], "controls": [精简控件]}}。"""
    if not tree_path or not tree_path.exists():
        return {}
    try:
        t = json.loads(tree_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    page_frame = {p.get("page_id"): p.get("design_frame") for p in t.get("pages") or []}
    out: dict = {}
    for pid, fr in page_frame.items():
        if fr:
            out.setdefault(fr, {"page_ids": [], "edges": [], "controls": []})["page_ids"].append(pid)
    for c in t.get("controls") or []:
        fr = page_frame.get(c.get("page_id"))
        if fr and c.get("type") not in (None, "label", "image", "img"):
            out[fr]["controls"].append(
                f"{c.get('control_id')}[{c.get('type')}]" + (f" binds={c['binds']}" if c.get("binds") else ""))
    for e in t.get("edges") or []:
        src = e.get("src") or {}
        fr = page_frame.get(src.get("page_id"))
        if not fr:
            continue
        guard = e.get("guard") or {}
        g = f" guard {guard.get('subject')}={guard.get('eq')}" if guard.get("subject") else ""
        cb = next((x.split(":")[-1] for x in e.get("evidence") or [] if x.startswith("static:") and "_cb" in x), "")
        out[fr]["edges"].append(
            f"{e.get('edge_id')}: {src.get('id')} {((e.get('trigger') or {}).get('gesture') or '')}{g}"
            f" → {(e.get('target') or {}).get('type')}:{(e.get('target') or {}).get('id')}"
            f" effect={e.get('effect') or []}" + (f" cb={cb}" if cb else ""))
    return out


# ── 通道 token / 交互链块 ───────────────────────────────────────────
def split_token_value(tok: str) -> tuple[str, str]:
    """`CAN/MMI_ACCtrl/MMI_ACCirculation=1` → (`CAN/MMI_ACCtrl/MMI_ACCirculation`, `1`)。"""
    tok = tok.strip().strip("`").rstrip("。；;，,")
    if "=" in tok:
        a, _, b = tok.partition("=")
        return a.strip(), b.strip()
    return tok, ""


def resolve_channel(tok: str, sig_idx: dict) -> tuple[bool, str]:
    """协议总线经 signal_index 解析；LOCAL/NAV/UI/TIMER 只校验形态（第二段非空）。"""
    import signal_index  # 同目录 vendored
    base, _ = split_token_value(tok)
    parts = [p for p in base.split("/") if p.strip()]
    if len(parts) < 2:
        return False, f"格式应为 BUS/对象[/字段][=值]，实际 '{tok}'"
    bus = parts[0].upper()
    if bus in LOCAL_BUSES:
        return True, "ok"
    if not sig_idx:
        return True, "skipped(no protocols index)"
    return signal_index.resolve_token(base, sig_idx)


def tokens_in(text: str) -> list[str]:
    """抽取文本中的通道 token（BUS/... 形态，BUS 全大写 2~6 位）。"""
    out = []
    for m in TOKEN_RE.finditer(text or ""):
        t = m.group(1)
        if t.split("/", 1)[0] in ("N", "NA", "TBD"):
            continue
        out.append(t)
    return out


def parse_chain_blocks(text: str) -> list[dict]:
    """解析 SWR 正文中的 `【交互链 UXU-xxxx】` 块 → [{units, segments{①..⑤: 文本}}]。

    块写法（规则 12f）：
        【交互链 UXU-0012、UXU-0013】
        ① 触发：…  ② 本侧处理：…  ③ 通道：CAN/…=…  ④ 对端效果：…  ⑤ 界面反馈：…
    段可同行或分行；块止于下一个【交互链 或字段行 `- **` / 标题行。
    """
    blocks = []
    heads = list(CHAIN_HEAD_RE.finditer(text or ""))
    for i, h in enumerate(heads):
        end = heads[i + 1].start() if i + 1 < len(heads) else len(text)
        body = text[h.end():end]
        stop = re.search(r"\n\s*-\s*\*\*|\n#{2,6}\s", body)
        if stop:
            body = body[:stop.start()]
        segs = {}
        marks = [(m.start(), m.group(0)) for m in re.finditer("|".join(CHAIN_SEGMENTS), body)]
        for j, (pos, mk) in enumerate(marks):
            seg_end = marks[j + 1][0] if j + 1 < len(marks) else len(body)
            segs[mk] = body[pos + 1:seg_end].strip(" ：:\n")
        blocks.append({"units": UXU_RE.findall(h.group(1)), "segments": segs})
    return blocks


def load_matrix(path: Path) -> dict | None:
    if not path or not Path(path).exists():
        return None
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
