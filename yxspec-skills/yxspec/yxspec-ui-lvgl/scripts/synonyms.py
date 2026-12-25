#!/usr/bin/env python3
"""synonyms.py — 中英显示对象同义词表（ui_lvgl_bind 的语义归一单源）

用途：把「中文需求描述」与「英文标识符（组件名 / 消息 ID 枚举名）」归一到同一概念下标，
使语义匹配可机械判定。`match_elements.py`（控件匹配）与 `msg_id_index.py`（消息 ID 匹配）
共用本表——**禁止各自维护副本**（口径漂移会导致两处匹配结果不一致）。

词表依据：
  - `project/source/app_src/include/msg_ids.h` 的实际枚举词
    （MSG_VEHICLE_* / MSG_IDT_* / MSG_CHARGE_* / MSG_KEY_* / MSG_PAGE_*）
  - 基线 `MOD-043 from_dial` / `MOD-046 from_idt` 等 UI 模块的接口词

设计约束：组的粒度宁窄勿宽——过宽的组（如把 time 与所有 *_TIME_* 混在一起）会把
"SYS_TIMER" 误配到"时钟显示"。误配的代价是出澄清卡（安全但费人力），漏配的代价是判成
`pending_new_api`（错误结论）。故对高歧义词**单独成组或在调用侧再加 category 约束**。
"""

from __future__ import annotations

import re

# 组 = 同一显示对象的中英/缩写写法。匹配时：两段文本命中同一组 → 视为同一对象。
SYNONYM_GROUPS: list[tuple[str, ...]] = [
    # ── 车辆基础数据（对应 MSG_VEHICLE_*） ──────────────────────────
    ("车速", "speed", "vehspd", "velocity", "速度"),
    ("平均速度", "speed_avg", "avg_speed"),
    # 总里程与小计/单次里程是**不同的显示对象**（对应 MSG_VEHICLE_ODOMETER vs _TRIP），
    # 必须分组——曾误并为一组，致「总里程」同时命中 ODOMETER/TRIP 判成并列（安全但无谓澄清）。
    # 裸「里程」归总里程组（需求里未加限定时通常指总里程）。
    ("总里程", "里程", "odo", "odometer", "mileage"),
    ("小计里程", "单次里程", "trip"),
    ("剩余里程", "续航里程", "remain_dis", "续航", "range"),
    ("电压", "volt", "voltage"),
    ("额定电压", "rated_voltage"),
    ("电流", "current", "ampere"),
    # 「电池」**刻意不入本组**：它是修饰词而非显示对象——「电池电压」「电池温度」的头部名词
    # 分别是电压/温度，若 电池→电量 会把这两条查询染上"电量"概念，与 BATTERY 判成伪并列
    # （实测）。ID 侧的 battery 不受影响（`MSG_IDT_BATTERY_ERR` 靠自身名里的 battery 仍归本组）。
    ("电量", "soc", "battery", "capacity", "电量百分比"),
    ("挡位", "档位", "gear", "驾驶模式", "driving_mode"),
    ("功率", "power", "kw"),
    ("温度", "temp", "temperature", "胎温"),
    ("能耗", "consumption", "energy", "wh"),
    # 「骑行」作独立概念：`MSG_VEHICLE_POWER`（通用功率）与 `_RIDE_POWER_KW`（骑行功率）
    # 概念集若都只有"功率"则无法区分；ride 入组后后者多一个概念，通用查询自然选前者。
    ("骑行", "ride", "riding", "ride_time"),
    ("边撑", "kickstand", "座垫"),

    # ── 时间（对应 MSG_SYS_TIME / MSG_VEHICLE_TIME_*） ──────────
    ("时钟", "clock", "时间显示", "时分", "hour", "minute", "week", "星期"),
    ("日期", "date", "year", "month", "day", "年月日"),

    # ── 故障与报警 ────────────────────────────────────────────────────
    ("故障", "fault", "err", "error", "dtc", "报警", "异常"),
    ("胎压", "tpms", "tire", "pressure", "轮胎", "tirepress", "tire_press"),
    ("雷达", "radar", "bsd", "rcw", "盲区", "后碰撞"),
    ("胎压故障", "tirepress_err"),

    # ── 灯光与指示（对应 MSG_IDT_*） ───────────────────────────────
    ("位置灯", "position"),
    ("近光", "low_light", "auto_low_light", "自动大灯"),
    ("远光", "high_light"),
    ("照明", "lighting", "照明总开关"),
    ("左转", "left"),
    ("右转", "right"),
    ("超车", "overtaking", "超车灯"),
    ("双闪", "hazard"),
    ("雨天", "rainy", "weather_rainy"),
    ("雾灯", "fog"),
    ("定速巡航", "cruise", "cruise_speed"),
    ("陡坡缓降", "rapid_descent"),
    ("坡道驻车", "slope_parking"),
    ("abs", "abs"),
    ("tcs", "tcs"),

    # ── 充电（对应 MSG_CHARGE_*） ──────────────────────────────────
    ("充电", "charge", "charging"),
    ("充电剩余时间", "charge_remain_time"),
    ("充电进度", "charge_process"),
    ("充电指示灯", "charge_indicator"),

    # ── 连接与外设 ────────────────────────────────────────────────────
    ("蓝牙", "bluetooth", "bt", "ble"),
    ("投屏", "cast", "导航投屏"),
    ("定位", "gps"),
    ("信号", "signal", "4g", "signal_4g"),
    ("nfc", "nfc", "刷卡"),

    # ── 多媒体 ────────────────────────────────────────────────────────
    ("音乐", "music"),
    ("电话", "phone", "call", "来电"),
    ("导航", "navi", "navigation"),

    # ── 交互事件（对应 MSG_KEY_* / MSG_PAGE_*） ─────────────────
    # 注意：KEY_UP/DOWN/LEFT/RIGHT 既是"按键方向"也是"指示灯左右转"的词面，
    # 但两者 category 不同（queue_key vs state_indicator），由 msg_id_index 的
    # CLASS_CATEGORY 约束分离，此处共存不会串类。
    ("按键", "key", "keypress", "组合开关"),
    ("页面", "page", "page_push", "page_pop", "page_replace", "page_go_home", "界面跳转"),
    ("确定键", "key_enter", "key_back", "确认键", "返回键"),

    # ── 设置项 ────────────────────────────────────────────────────────
    ("亮度", "bright", "brightness", "backlight", "背光"),
    ("音量", "volume"),
    ("音效", "sound", "audio"),
    ("语言", "language"),
    ("主题", "theme"),
    ("显示模式", "display_mode", "浅色", "深色"),
]

# 预编译归一：小写 + 去分隔符
_SEP_RE = re.compile(r"[\s_\-]+")


def norm(text: str) -> str:
    """归一化文本：小写 + 去空白/下划线/连字符。"""
    return _SEP_RE.sub("", (text or "").lower())


_HAS_LATIN = re.compile(r"[a-z]")


def _match_one(g: str, raw: str, words: set[str], joined: str) -> str | None:
    """单个词条是否命中文本。命中返回"实际命中词"，否则 None。

    按词形分流（防短词误配）：
      - **含拉丁字母** → 先整词比对（`split_identifier` 的词元集合）；未中且是多词条
        （含 `_`）再按去分隔符连续串比对。分流是必需的：``'bt'`` 作子串会命中
        ``obtain``/``subtract``，整词比对可挡住；单字词不给连续串兜底，
        否则 ``'right'`` 会命中 ``rightly``（实测误配）。
      - **纯中文** → 子串比对（中文无词边界）。
    """
    gl = g.lower()
    if _HAS_LATIN.search(gl):
        if gl in words:
            return gl
        if "_" in gl and norm(gl) in joined:
            return gl
        return None
    return g if g in raw else None


def concepts(text: str) -> set[int]:
    """返回文本命中的同义词组下标集合。

    **最长匹配优先**：中文无词边界，短词会嵌进长词——``'里程'`` 是 ``'小计里程'``/
    ``'剩余里程'`` 的子串。若不做抑制，需求写「小计里程」会同时命中"总里程"组，
    致 ``MSG_VEHICLE_ODOMETER`` 与 ``_TRIP`` 并列进澄清（安全但无谓）。
    故：收集全部命中后，**命中词是另一命中词真子串的一律丢弃**。

    组内多词条同时命中时取最长的（如"总里程"与"里程"同组，取"总里程"）。
    """
    raw = text or ""
    low = raw.lower()
    words = set(split_identifier(low))
    joined = norm(low)

    hits: list[tuple[int, str]] = []
    for i, grp in enumerate(SYNONYM_GROUPS):
        best: str | None = None
        for g in grp:
            m = _match_one(g, raw, words, joined)
            if m and (best is None or len(m) > len(best)):
                best = m
        if best:
            hits.append((i, best))

    # 抑制**只在中文命中之间**做：中文无词边界，短词会嵌进长词（里程 ⊂ 小计里程）。
    # 拉丁词已按整词匹配，不存在嵌入问题——若一并抑制，`MSG_IDT_TIREPRESS_ERR` 里
    # `err`/`tirepress` 会被更长的 `tirepress_err` 吞掉、概念塌缩（实测踩过）。
    def _cjk(s: str) -> bool:
        return not _HAS_LATIN.search(s.lower())

    out: set[int] = set()
    for i, g in hits:
        if _cjk(g) and any(g != g2 and g in g2 and _cjk(g2) for _j, g2 in hits):
            continue  # 被更长的中文命中词包含 → 丢弃
        out.add(i)
    return out


def concept_names(idxs) -> list[str]:
    """概念下标 → 组首词（中文，用于报告可读性）。"""
    return [SYNONYM_GROUPS[i][0] for i in sorted(idxs)]


def split_identifier(name: str) -> list[str]:
    """标识符 → 词元列表（MSG_VEHICLE_SPEED → ['msg','vehicle','speed']，小写）。"""
    return [p for p in re.split(r"[^A-Za-z0-9]+", name or "") if p]
