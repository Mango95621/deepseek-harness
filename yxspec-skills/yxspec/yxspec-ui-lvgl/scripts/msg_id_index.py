#!/usr/bin/env python3
"""msg_id_index.py — 消息 ID 语义词表索引（ui_lvgl_bind 的**主绑定锚点**）

事实依据（2026-09-10 调研，见《ui-lvgl-bind-interface-survey.md》）：

  真实的 UI 数据流是**消息 ID 总线**驱动的，不是 UE 直接调接口函数。语义词表在
  ``project/source/app_src/include/msg_ids.h``：

    - 状态消息（Observer 模式）``MSG_*``   —— 数据类绑定（value_refresh）的锚点
    - 指示灯 ``MSG_IDT_*``（17 个）        —— 状态类绑定（state_light）的锚点
      状态语义已由上游定义：``0=灭 1=亮 2=500ms闪 3=250ms闪``
    - 队列消息（队列模式）``MSG_KEY_*`` / ``MSG_PAGE_*`` / ``MSG_SYS_*``
                                              —— 事件类绑定（page_switch）的锚点

  交叉验证：指示灯恰为 17 个，与架构文档 ``MOD-046 from_idt``「17 路指示灯组件」一致。

**与接口函数的关系**：消息 ID 是主契约；具体由哪个函数消费由 UE 层决定，不在本节点。
``bind_registry_check.py`` 仍会跑一次接口函数匹配，但**降为辅助证据**（写入报告，不决定 status）。

用法::

    import msg_id_index as M
    idx = M.load(Path(".../msg_ids.h"))
    hits = M.match(idx, concepts={0, 5}, category="value_refresh")
"""

from __future__ import annotations

import re
from pathlib import Path

import synonyms as S

# ── 状态语义（上游 msg_ids.h 的注释原文，勿改） ────────────────────────
INDICATOR_STATE_SEMANTICS = "0=灭 1=亮 2=500ms闪 3=250ms闪"

# 修饰词：出现在 ID 名里表示它是某主数据的派生/伴随量，不是主显示对象。
# 用于排序时惩罚（见 rank_key）——避免 `_SPEED_UNIT` 与 `_SPEED` 并列进澄清。
MODIFIER_TOKENS = {
    "UNIT", "AVG", "MAX", "MIN", "FLAG", "SWITCH", "STATE", "CNT", "COUNT",
    "TOTAL", "SUM", "RATE", "RATIO", "LIMIT", "THRESHOLD", "ENABLE", "REMAIN",
}

# binding_class → 允许的消息 ID 类别（强约束，用于提精度）
CLASS_CATEGORY: dict[str, set[str]] = {
    "value_refresh": {"state_data", "state_indicator_data"},
    "state_light": {"state_indicator"},
    "page_switch": {"queue_key", "queue_page"},
    "ui_local": set(),
}

# 类别判定：**精确名优先**，再按前缀。
# 精确名是必需的——MSG_SYS_TIME 是 MSG_SYS_TIMER 的前缀，纯前缀匹配会把
# 定时器事件误判成时间数据（实测踩过）。
_EXACT_CATEGORY: dict[str, str] = {
    "MSG_SYS_TIME": "state_data",
    "MSG_SYS_UPTIME": "state_data",
    "MSG_TEST_MOVE": "queue_sys",
}

_PREFIX_CATEGORY: list[tuple[str, str]] = [
    ("MSG_IDT_", "state_indicator"),        # 指示灯（17 个）
    ("MSG_VEHICLE_", "state_data"),          # 车辆数据
    ("MSG_CHARGE_", "state_data"),           # 充电界面数据
    ("MSG_CAST_", "state_data"),             # 投屏
    ("MSG_KEY_", "queue_key"),               # 按键事件
    ("MSG_PAGE_", "queue_page"),             # 页面事件
    ("MSG_SYS_", "queue_sys"),               # 系统事件（定时器/滴答）
    ("MSG_USER_", "reserved"),               # 预留段
]

# ID 分区基准（msg_ids.h 原文定义；用于解析 `= MSG_XXX_BASE` 形式的显式值）
_ID_BASE: dict[str, int] = {
    "MSG_STATE_BASE": 0x0000,
    "MSG_QUEUE_BASE": 0x8000,
    "MSG_USER_STATE_BASE": 0x1000,
    "MSG_USER_QUEUE_BASE": 0x9000,
}

# 显式忽略：ID 分区基准/别名，不是可绑定的语义 ID
_IGNORE_SUFFIX = ("_BASE", "_MAX", "IS_STATE", "IS_QUEUE")

# 行式匹配：允许显式值为字面量（0x…/十进制）或宏名（MSG_…_BASE）
_LINE_RE = re.compile(
    r"^\s*(MSG_[A-Z0-9_]+)\s*(?:=\s*([A-Za-z0-9_x]+))?\s*,?\s*(?:/\*.*?\*/)?\s*$")


class MsgId:
    """一条消息 ID。"""

    __slots__ = ("name", "value", "category", "concepts")

    def __init__(self, name: str, value: str, category: str):
        self.name = name
        self.value = value
        self.category = category
        self.concepts = S.concepts(name)

    def as_dict(self) -> dict:
        return {"name": self.name, "value": self.value,
                "category": self.category,
                "concepts": S.concept_names(self.concepts)}

    def __repr__(self) -> str:  # pragma: no cover
        return f"<MsgId {self.name}={self.value} {self.category}>"


def _category_of(name: str) -> str:
    if name in _EXACT_CATEGORY:
        return _EXACT_CATEGORY[name]
    for prefix, cat in _PREFIX_CATEGORY:
        if name.startswith(prefix):
            return cat
    return "other"


def load(path: Path) -> dict[str, MsgId]:
    """解析 msg_ids.h → {枚举名: MsgId}。

    按 C 枚举语义处理显式值/递增值；显式值写成宏（``= MSG_QUEUE_BASE``）时，
    用 ``_ID_BASE`` 解析并把计数器对齐到该基准，使后续无值项能正确递增。
    文件缺失/无枚举 → 返回 {}（调用方据此降级，不臆造）。
    """
    if not path or not Path(path).is_file():
        return {}
    text = Path(path).read_text(encoding="utf-8", errors="replace")

    out: dict[str, MsgId] = {}
    for body in re.findall(r"typedef\s+enum\s*\{(.*?)\}\s*\w+\s*;", text, re.S):
        counter: int | None = None
        for line in body.splitlines():
            m = _LINE_RE.match(line)
            if not m:
                continue
            name, lit = m.group(1), m.group(2)
            if name.endswith(_IGNORE_SUFFIX):
                continue
            if lit:
                if lit.lower().startswith("0x") or lit.isdigit():
                    counter = int(lit, 16) if lit.lower().startswith("0x") else int(lit)
                elif lit in _ID_BASE:
                    counter = _ID_BASE[lit]
                # 未知宏：无法定位，counter 保持原值（不臆造数值）
            elif counter is not None:
                counter += 1
            value = hex(counter) if counter is not None else ""
            out[name] = MsgId(name, value, _category_of(name))

    return out


def match(index: dict[str, MsgId], concepts: set[int],
          binding_class: str) -> list[MsgId]:
    """按「概念交集 + 类别约束」匹配消息 ID（返回按 rank_key 排序的命中列表）。

    类别约束来自 ``CLASS_CATEGORY``——这是本匹配的主要精度来源：
    state_light 只可能在 ``MSG_IDT_*`` 里，page_switch 只可能在 KEY/PAGE 里。
    概念交集为空 → 不返回（宁可 pending 也不臆配）。
    """
    allowed = CLASS_CATEGORY.get(binding_class, set())
    if not allowed or not concepts:
        return []
    hits = [m for m in index.values()
            if m.category in allowed and (m.concepts & concepts)]
    hits.sort(key=lambda m: rank_key(m, concepts) + (m.name,))
    return hits


def rank_key(m: "MsgId", concepts: set[int]) -> tuple:
    """排序/判并列的判别键（不含名称——名称只用于可复现的最后排序）。

    ① ``-overlap``：与查询概念的交集越大越相关
    ② ``modifier``：**修饰词惩罚**——``UNIT``/``AVG``/``FLAG``/``SWITCH`` 这类是主数据 ID 的
       派生/伴随量，不应压过主 ID。实测：查询「显示车速数值」时
       ``MSG_VEHICLE_SPEED``(主) 与 ``_SPEED_UNIT``(单位标志)/``_SPEED_AVG``(均值) 交集都是 1，
       不惩罚则三者并列、全进澄清——惩罚后主 ID 唯一胜出。
    ③ ``len(concepts)``：ID 自身概念越少越贴近（同上例，SPEED 概念 1 个、SPEED_AVG 2 个）
    """
    overlap = len(m.concepts & concepts)
    mod = 1 if any(t.upper() in MODIFIER_TOKENS
                   for t in S.split_identifier(m.name)) else 0
    return (-overlap, mod, len(m.concepts))


def best(hits: list["MsgId"], concepts: set[int]) -> tuple[str, list["MsgId"]]:
    """判定命中的唯一性。返回 ('unique'|'ambiguous'|'none', 并列列表)。

    **并列 = 判别键完全相同**（同交集、同修饰词性、同概念数）。仅名称不同不算并列——
    那由名称序决定是可复现的，不是语义歧义。
    """
    if not hits:
        return "none", []
    top_key = rank_key(hits[0], concepts)
    tied = [h for h in hits if rank_key(h, concepts) == top_key]
    return ("unique" if len(tied) == 1 else "ambiguous"), tied


def describe() -> dict:
    """返回类别 → 允许的 binding_class 映射（供 rules 文档/SKILL 引用）。"""
    return {k: sorted(v) for k, v in CLASS_CATEGORY.items()}
