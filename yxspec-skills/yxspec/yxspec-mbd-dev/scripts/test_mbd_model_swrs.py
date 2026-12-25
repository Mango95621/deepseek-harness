#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""UF-20260911-029 修复回归：模型独占 SWR 不得物化为 C 轨 business task。

根因：plan 生成侧对 MBD 切片边界零意识，把 `mbd_model` 切片承载的需求照常物化成
C 轨 business_tasks[]；C worker 到 do 阶段才发现「本模块 C 轨无实现内容」只能标
blocked → 模块被迫以 done_with_blocked_tasks 收口且无法收敛为 done。

修法（M-X17）：worker 读 MBD 任务书 scope_items[]，把「全部 in_model:true」的 SWR
判为模型独占 → 不产出覆盖它们的 business task，改记决策 JSON `mbd_model_swrs[]`；
assemble-plan 据此把这些 SWR 移出 frontmatter swrs[]（脱离 C 轨覆盖闸门）
改记 `mbd_model_swrs[]`，并写 `in_model_suppressed: N`。
"""

import assemble_plan as AP
from assemble_plan import _build_swrs, validate_decision


def _biz(swr_ids, desc="d"):
    return {"swr_ids": list(swr_ids), "description": desc, "done_check": ["c"]}


def _decision(bts, mbd=None, coimpl=None):
    d = {"module_id": "MOD-003",
         "baseline_action_actual": "new",
         "protocol_related": False,
         "business_tasks": bts}
    if mbd is not None:
        d["mbd_model_swrs"] = mbd
    if coimpl is not None:
        d["swrs_coimpl"] = coimpl
    return d


# ---------- _build_swrs：模型独占 SWR 移出 C 轨可对账集合 ----------

def test_model_only_swrs_excluded_from_primary():
    """模型独占 SWR 不进 swrs[]（否则覆盖闸门会要求 C 轨覆盖它们）。"""
    srs = {"swrs": [{"id": "SWR-FUN-0105", "summary": "a"},
                    {"id": "SWR-FUN-0116", "summary": "b"}]}
    swrs = _build_swrs(srs, None, {"SWR-FUN-0105"})
    assert [s["id"] for s in swrs] == ["SWR-FUN-0116"]
    assert swrs[0]["role"] == "primary"


def test_model_only_swrs_excluded_from_coimpl():
    """swrs_coimpl 中同判为模型独占的条目一并移出（M-X17 ④）。"""
    coimpl = [{"id": "SWR-FUN-0001", "summary": "x", "primary_mod": "MOD-002"},
              {"id": "SWR-FUN-0002", "summary": "y", "primary_mod": "MOD-005"}]
    swrs = _build_swrs({"swrs": []}, coimpl, {"SWR-FUN-0001"})
    assert [s["id"] for s in swrs] == ["SWR-FUN-0002"]


def test_no_exclusion_is_backward_compatible():
    """不传 mbd_model_ids（非 mbd 模块 / 旧版 worker）→ 行为与修复前完全一致。"""
    srs = {"swrs": [{"id": "SWR-FUN-0105", "summary": "a"}]}
    assert len(_build_swrs(srs, None)) == 1
    assert len(_build_swrs(srs, None, None)) == 1
    assert len(_build_swrs(srs, None, set())) == 1


# ---------- validate_decision：mbd_model_swrs 结构 + 双引擎互斥 ----------

def test_absent_field_is_accepted():
    """向后兼容：字段缺失不报错（存量模块/非 mbd 模块）。"""
    assert validate_decision(_decision([_biz(["SWR-FUN-0001"])])) == []


def test_valid_field_accepted():
    d = _decision([_biz(["SWR-FUN-0116"])],
                  mbd=[{"swr": "SWR-FUN-0105", "item": "灯效状态机"}])
    assert validate_decision(d) == []


def test_overlap_with_business_tasks_rejected():
    """同一 SWR 既判模型独占又物化成 C 轨 task → 拒收（双引擎禁区）。"""
    d = _decision([_biz(["SWR-FUN-0105"])],
                  mbd=[{"swr": "SWR-FUN-0105", "item": "灯效状态机"}])
    errs = validate_decision(d)
    assert len(errs) == 1
    assert "重叠" in errs[0]


def test_malformed_field_rejected():
    assert validate_decision(_decision([_biz(["SWR-FUN-0001"])],
                                       mbd="not-a-list"))
    assert validate_decision(_decision([_biz(["SWR-FUN-0001"])], mbd=["str"]))
    assert validate_decision(_decision([_biz(["SWR-FUN-0001"])],
                                       mbd=[{"swr": "  ", "item": "x"}]))
    assert validate_decision(_decision([_biz(["SWR-FUN-0001"])], mbd=[{}]))
