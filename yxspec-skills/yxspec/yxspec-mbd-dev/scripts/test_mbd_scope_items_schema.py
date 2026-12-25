#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""UF-20260914-004 修复回归：scope_items 结构字段（v3 版本闸）。

根因：`mbd-dev-plan` 步骤 1.2a 的契约对 `model_element: state` / `transition` 类条目
**只要求标记、不要求状态集**，自检只覆盖「正文条目数 == scope_items 数」与
`port/timer` 类信号与时基。于是 `mbd-dev-model` 步骤 2.3-5 / 2.6② 要求的
「以 scope_items 逐项推导的预期结构（状态数/迁移数）为核对基准」**失去推导依据**，
形态漂移（声明 state 却摊平成单态 + Local 变量）在门禁语义内零成本通过。

实测对照（同一批次、同一执行者、唯一变量=任务书）：
  MOD-006 条目 11/12 给了五态枚举 + 默认态 + 跳变语义表 → 产出 5/5 图真状态机（17 态）
  MOD-003/004 只有 30/5 条 `model_element: state` 语义描述 → 产出 11 张单态摊平图

修法：任务书 frontmatter 增 `scope_items_schema`（版本闸）与结构字段
`states[]`（首项默认态；单态须给 `states_singleton_reason`）/ `transitions[]`；
`gen_rte_contract._parse_scope_items` 对 v3 起 fail-closed，存量（未声明）不阻断
但在 stderr 显式登记缺口（2026-09-14 用户裁定：存量不返工、不得静默放行）。
"""

import pytest

import gen_rte_contract as G
from mbd_arch import ArchError


# `tasks` 是 _parse_scope_items 的**独立入参**（不在 plan_entry 里），形状与调用点
# gen_rte_contract.py:280 一致：dict 列表，不是裸 int 列表。
TASKS = [{"period_ms": 10}]


def _entry(items, *, schema=None):
    """构造 plan_entry：_parse_scope_items 消费的键 + 版本闸声明。"""
    e = {"scope_items": items, "plan_file": "MOD-003-light-ctrl.md"}
    if schema is not None:
        e["scope_items_schema"] = schema
    return e


def _state_item(**over):
    it = {"swr": "SWR-FUN-0100", "item": "近光开/关策略",
          "in_model": True, "model_element": "state", "wrapper_note": ""}
    it.update(over)
    return it


def _transition_item(**over):
    it = {"swr": "SWR-FUN-0093", "item": "设防指令跳变迁移",
          "in_model": True, "model_element": "transition", "wrapper_note": ""}
    it.update(over)
    return it


# ---------- 版本闸解析 ----------

@pytest.mark.parametrize("ver,expect", [
    ("v3", True), ("3", True), ("3.1", True), ("scope_items/v3", True),
    ("v2", False), ("", False), ("none", False), ("scope_items/v2", False),
])
def test_scope_schema_version_gate(ver, expect):
    assert G._scope_schema_at_least(ver, 3) is expect


# ---------- v3：state 类必须有可推导的状态集 ----------

def test_v3_state_without_states_fails_closed():
    """v3 下 state 类无名无数 → raise（下游无从推导预期状态数）。"""
    with pytest.raises(ArchError) as ei:
        G._parse_scope_items(_entry([_state_item()], schema="v3"),
                             "light_ctrl", [], TASKS)
    assert "状态集" in str(ei.value)


def test_v3_state_single_state_without_reason_fails():
    """单态不是一律违规，但必须显式给理由——只写 1 个状态且无 reason → raise。"""
    with pytest.raises(ArchError):
        G._parse_scope_items(_entry([_state_item(states=["单态"])], schema="v3"),
                             "light_ctrl", [], TASKS)


def test_v3_state_single_state_with_reason_passes():
    """显式声明单态理由 → 放行，且 reason 必须透传（显式是唯一通道）。"""
    out = G._parse_scope_items(
        _entry([_state_item(states=["即时函数"],
                            states_singleton_reason="该条为无记忆的组合逻辑，非互斥模式")],
               schema="v3"),
        "light_ctrl", [], TASKS)
    assert out[0]["states_singleton_reason"].startswith("该条为无记忆")
    assert out[0]["states"] == ["即时函数"]


def test_v3_state_with_states_passes_and_passthrough():
    """多态状态集通过，且 states 透传给下游（check_sf_states H3 的预期值来源）。"""
    out = G._parse_scope_items(
        _entry([_state_item(states=["undefined", "关机设防", "开机"])], schema="v3"),
        "pwr_mgr", [], TASKS)
    assert out[0]["states"] == ["undefined", "关机设防", "开机"]
    assert out[0]["transitions"] == []


# ---------- v3：transition 类必须有迁移语义 ----------

def test_v3_transition_without_transitions_fails_closed():
    with pytest.raises(ArchError) as ei:
        G._parse_scope_items(_entry([_transition_item()], schema="v3"),
                             "pwr_mgr", [], TASKS)
    assert "迁移" in str(ei.value)


def test_v3_transition_with_transitions_passes():
    out = G._parse_scope_items(
        _entry([_transition_item(transitions=[{"from": "关机设防", "to": "关机解防",
                                              "guard": "bit0~1 0→1"}])], schema="v3"),
        "pwr_mgr", [], TASKS)
    assert out[0]["transitions"][0]["to"] == "关机解防"


# ---------- 存量口径：未声明版本 → 不阻断，但不能静默 ----------

def test_legacy_without_schema_is_not_blocked(capsys):
    """存量任务书（未声明 scope_items_schema）不阻断（2026-09-12 裁定），
    但缺口须逐条打印到 stderr 显式登记——「不返工」≠「不登记」。"""
    out = G._parse_scope_items(_entry([_state_item()]), "light_ctrl", [], TASKS)
    assert out[0]["states"] == []          # 缺口如实反映在返回值里
    err = capsys.readouterr().err
    assert "未声明 scope_items_schema" in err
    assert "scope_items[0]" in err


def test_legacy_transition_gap_also_registered(capsys):
    G._parse_scope_items(_entry([_transition_item()]), "pwr_mgr", [], TASKS)
    assert "transitions 为空" in capsys.readouterr().err


def test_v3_schema_declared_no_legacy_notice(capsys):
    """声明了 v3 且条目合规 → 不应打印存量缺口提示（避免噪声淹没真信号）。"""
    G._parse_scope_items(_entry([_state_item(states=["a", "b"])], schema="v3"),
                         "light_ctrl", [], TASKS)
    assert "未声明 scope_items_schema" not in capsys.readouterr().err


# ---------- 既有规则不回归 ----------

def test_existing_rules_still_enforced():
    """v2 既有判据不受本次改动影响：in_model=false 必须 none + wrapper_note 非空。"""
    bad = {"swr": "SWR-FUN-0201", "item": "NVM 读写",
           "in_model": False, "model_element": "state", "wrapper_note": "x"}
    with pytest.raises(ArchError):
        G._parse_scope_items(_entry([bad], schema="v3"), "light_ctrl", [], TASKS)


def test_empty_scope_items_still_fail_closed():
    with pytest.raises(ArchError):
        G._parse_scope_items(_entry([], schema="v3"), "light_ctrl", [], TASKS)
