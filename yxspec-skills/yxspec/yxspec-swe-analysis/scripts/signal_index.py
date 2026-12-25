#!/usr/bin/env python3
"""signal_index.py — 协议信号索引与「触发源」token 解析（V2.17 闭环 1+2）。

解决的问题：界面显示类需求写清了「显示什么」，却没有任何产物承载「谁触发它」。
V2.13 的三源挂钩只检查「处理规则里有没有那句触发链散文」——散文进不了下游，
SW-ARCH 分不到模块、coding-plan 派不出调用关系，最终表现为
「函数生成了但没人调用 / 触发方式没做」。

本模块把 project/specs/protocols/*.json（CAN/BLE/UART/TPMS 等已结构化）变成
可解析的信号索引，使「触发源」从散文升级为可机检 token：

    触发源 token 形态： ``BUS/MSG/SIGNAL`` 或 ``BUS/MSG``
      CAN/OBC_ChargeSts/OBC_ChargeCurrent
      UART/0x55.../VehicleSpeed
      BLE/0x7801            （无字段级清单的总线允许两段式）

BUS 由文件名前缀派生（can-matrix-*.json → CAN），不硬编码协议清单。
"""
from __future__ import annotations

import json
import re
from pathlib import Path

DEFAULT_PROTOCOLS_DIR = Path("project/specs/protocols")

# 「本节点接收」判定：CAN 用 source/target + node 表；其余总线解析 direction 的目的端。
# direction 实际取值示例（按项目总线清单）：
#   UART  "MCU→SOC(R&N)" / "SOC→MCU" / "双向(W&N)"
#   BLE   "app_to_dev" / "dev_to_app" / "pc_to_dev"
#   TPMS  "broadcast"
_DIR_SPLIT = re.compile(r'\s*(?:->|→|_to_|=>|至|到)\s*', re.I)
# 「本侧」别名（主控/显示侧）——目的端命中即判为接收
SELF_ALIASES = {"SOC", "IC", "DEV", "仪表", "INSTRUMENT", "CLUSTER"}


def _direction_is_rx(direction: str) -> bool | None:
    """由 direction 字符串判断是否本侧接收；无法判定返回 None。"""
    d = (direction or "").strip()
    if not d:
        return None
    low = d.lower()
    if "双向" in d or "both" in low:
        return True                      # 双向报文本侧也收
    if "broadcast" in low or "广播" in d:
        return True                      # 广播（如 TPMS 传感器）本侧接收
    parts = _DIR_SPLIT.split(d)
    if len(parts) < 2:
        return None
    dest = re.sub(r'[（(].*', '', parts[-1]).strip().upper()
    dest = re.split(r'[^A-Z0-9_\u4e00-\u9fff]', dest)[0] if dest else ""
    return dest in SELF_ALIASES


def _child_names(msg: dict) -> list[str]:
    """取报文下的信号/字段名（CAN=signals，UART=fields，其余可能没有）。"""
    for key in ("signals", "fields", "params"):
        vals = msg.get(key)
        if isinstance(vals, list) and vals:
            return [str(v.get("name")) for v in vals
                    if isinstance(v, dict) and v.get("name")]
    return []


def _bus_of(path: Path) -> str:
    """文件名前缀 → 总线名（can-matrix-<项目代号>.json → CAN）。"""
    return path.name.split("-", 1)[0].upper()


def _is_rx(bus: str, msg: dict, self_node: str | None) -> bool:
    """该报文是否由本节点（主控/显示侧）接收。

    CAN：target 含本节点且 source 不是本节点（矩阵有 source/target 字段）。
    其余总线：direction 字段含指向本侧的箭头/关键词；无 direction 时保守判 True
    （宁可纳入分母让人显式标 unused_reason，也不要静默漏掉触发源）。
    """
    src, tgt = str(msg.get("source", "")), str(msg.get("target", ""))
    if src or tgt:
        if not self_node:
            return True
        return self_node in tgt and self_node not in src
    verdict = _direction_is_rx(str(msg.get("direction", "")))
    # 无法判定方向时保守纳入分母——宁可让人显式标 unused_reason，
    # 也不要静默漏掉一个真实触发源。
    return True if verdict is None else verdict


def load_index(protocols_dir: Path | None = None) -> dict:
    """扫描 protocols 目录，返回信号索引。

    返回 ``{bus: {"doc": str, "messages": {msg_key: {...}}, "tokens": set[str],
                  "rx_tokens": [str]}}``；目录不存在返回 {}（调用方据此 skip）。
    """
    d = protocols_dir or DEFAULT_PROTOCOLS_DIR
    out: dict = {}
    if not d.exists():
        return out
    for f in sorted(d.glob("*.json")):
        try:
            data = json.loads(f.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        msgs = data.get("messages")
        if not isinstance(msgs, list) or not msgs:
            continue
        bus = _bus_of(f)
        # 本节点标识：CAN 矩阵的 node 表里取本侧节点（键名 IC）；其余总线无。
        node = data.get("node") or {}
        self_node = "IC" if isinstance(node, dict) and "IC" in node else None
        entry = {"doc": f.name, "messages": {}, "tokens": set(), "rx_tokens": []}
        for m in msgs:
            if not isinstance(m, dict):
                continue
            mid, mname = str(m.get("id", "")), str(m.get("name", ""))
            keys = [k for k in (mname, mid) if k]
            if not keys:
                continue
            children = _child_names(m)
            rx = _is_rx(bus, m, self_node)
            rec = {"id": mid, "name": mname, "rx": rx, "signals": children,
                   "source": m.get("source"), "target": m.get("target"),
                   "direction": m.get("direction")}
            for k in keys:
                entry["messages"][k] = rec
                entry["tokens"].add(f"{bus}/{k}")
                for c in children:
                    entry["tokens"].add(f"{bus}/{k}/{c}")
            if rx:
                primary = mname or mid
                if children:
                    entry["rx_tokens"].extend(f"{bus}/{primary}/{c}" for c in children)
                else:
                    entry["rx_tokens"].append(f"{bus}/{primary}")
        out[bus] = entry
    return out


def resolve_token(token: str, index: dict) -> tuple[bool, str]:
    """校验一个触发源 token 是否可在索引中解析。返回 (ok, 原因)。"""
    t = (token or "").strip()
    if not t:
        return False, "空 token"
    parts = [p.strip() for p in t.split("/") if p.strip()]
    if len(parts) < 2:
        return False, f"格式应为 BUS/MSG[/SIGNAL]，实际 '{t}'"
    bus = parts[0].upper()
    if bus not in index:
        return False, f"未知总线 '{bus}'（可用：{sorted(index)}）"
    entry = index[bus]
    msg = parts[1]
    if msg not in entry["messages"]:
        return False, f"{bus} 中不存在报文 '{msg}'"
    if len(parts) >= 3:
        sig = parts[2]
        known = entry["messages"][msg]["signals"]
        if known and sig not in known:
            return False, f"报文 '{msg}' 下不存在信号/字段 '{sig}'"
    return True, "ok"


def normalize_token(token: str) -> str:
    """规范化 token（去空白、总线大写），用于覆盖率比对。"""
    parts = [p.strip() for p in (token or "").split("/") if p.strip()]
    if not parts:
        return ""
    parts[0] = parts[0].upper()
    return "/".join(parts)
