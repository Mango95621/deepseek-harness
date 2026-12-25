#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""UF-20260911-031 修复回归：物理层承载的 in_model:false 项不得落模块 feature 文件。

根因：M-X17（UF-20260911-029）只处理「全部 in_model:true」这一侧，对**反侧**零意识——
`in_model:false` 的 scope 项被一律物化成 `target_files: features/<module>.c` 的模块
business task，而其 `wrapper_note` 明写本模块侧由 wrapper（`mbd_wrapper/*.c`）承载；
`done_assert` 随之指向只存在于 wrapper 的符号 → C worker 在 target_files 里查不到符号、
又不得重复实现，只能标 blocked（实测 MOD-004 TASK-005/006/008：`lock_ctrl_hbridge_drive`
等全仓 0 命中，真身是 wrapper 的 `lock_ctrl_mbd_hbridge_head_write`）。

修法（M-X18）：worker 读同一份 MBD 任务书 scope_items[]，对 `in_model: false` 项判
本模块侧落在**物理层**（引脚电平/极性译码、H 桥四态、ADC 换算、PWM 物理波形、SDK HAL、
硬件常量）还是**软件层**（总线订阅分发、DSC/RTE 写入、骨架、装配、public API 入口）：
物理层 → 记 `c_wrapper_swrs[]`，其 task 的 target_files 必须是 mbd_wrapper/；软件层 →
仍归模块 business task。validate_decision 据此对「列为 c_wrapper 却落 features/」拒收。

判据是语义（note 里出现 wrapper 字样 ≠ 归 wrapper），故本测试同时用 MOD-003 的
对照样本（软件层 note 含 wrapper 字样）守住「不得误伤」。
"""

from assemble_plan import assemble, validate_decision

WRAPPER_TARGET = "mbd_wrapper/lock_ctrl_mbd_wrapper.c"
FEATURE_TARGET = "features/lock/lock_ctrl/lock_ctrl.c"


def _biz(swr_ids, targets, desc="d"):
    return {"swr_ids": list(swr_ids), "description": desc, "done_check": ["c"],
            "target_files": list(targets)}


def _decision(bts, cw=None):
    d = {"module_id": "MOD-004",
         "baseline_action_actual": "new",
         "protocol_related": False,
         "business_tasks": bts}
    if cw is not None:
        d["c_wrapper_swrs"] = cw
    return d


# ---------- validate_decision：c_wrapper_swrs 结构 + 承载一致性门 ----------

def test_absent_field_is_accepted():
    """向后兼容：字段缺失不报错（存量模块 / 非 mbd 模块 / 旧版 worker）。"""
    assert validate_decision(_decision([_biz(["SWR-FUN-0148"], [FEATURE_TARGET])])) == []


def test_wrapper_targeted_task_accepted():
    """物理层承载的 SWR 落在 mbd_wrapper/ 的 task 上 → 通过。"""
    d = _decision([_biz(["SWR-FUN-0152"], [WRAPPER_TARGET])],
                  cw=[{"swr": "SWR-FUN-0152", "item": "wrapper 读 PB10 并完成极性归一"}])
    assert validate_decision(d) == []


def test_module_feature_task_rejected():
    """MOD-004 形状复现：SWR 判归 c_wrapper，task 却落在 features/ → 拒收。

    这正是修复前 plan 的形态（TASK-005/006/008 指向 lock_ctrl.c，done_assert 用
    lock_ctrl_hbridge_drive 等全仓 0 命中的符号）。
    """
    d = _decision([_biz(["SWR-FUN-0152"], [FEATURE_TARGET])],
                  cw=[{"swr": "SWR-FUN-0152", "item": "wrapper 读 PB10 并完成极性归一"}])
    errs = validate_decision(d)
    assert len(errs) == 1
    assert "mbd_wrapper/" in errs[0]
    assert "SWR-FUN-0152" in errs[0]


def test_software_layer_swr_not_misfired():
    """反误伤（MOD-003 对照）：note 含 wrapper 字样但属软件层 → 不列 c_wrapper_swrs，
    落 features/ 的模块 business task 照常通过。"""
    d = _decision(
        [_biz(["SWR-IF-0031"], [FEATURE_TARGET]),
         _biz(["SWR-FUN-0152"], [WRAPPER_TARGET])],
        cw=[{"swr": "SWR-FUN-0152", "item": "wrapper 读 PB10 并完成极性归一"}])
    assert validate_decision(d) == []


def test_task_without_target_files_rejected():
    """无 target_files 的 task 承载 c_wrapper SWR → 拒收（保守：不含 mbd_wrapper/ 即违规）。"""
    d = _decision([_biz(["SWR-FUN-0152"], [])],
                  cw=[{"swr": "SWR-FUN-0152", "item": "x"}])
    errs = validate_decision(d)
    assert len(errs) == 1
    assert "mbd_wrapper/" in errs[0]


def test_backslash_target_path_normalized():
    """target_files 用反斜杠书写时仍判为 wrapper 目标（路径归一化）。"""
    d = _decision([_biz(["SWR-FUN-0152"], ["mbd_wrapper\\lock_ctrl_mbd_wrapper.c"])],
                  cw=[{"swr": "SWR-FUN-0152", "item": "x"}])
    assert validate_decision(d) == []


def test_malformed_field_rejected():
    assert validate_decision(_decision([_biz(["SWR-FUN-0001"], [FEATURE_TARGET])],
                                       cw="not-a-list"))
    assert validate_decision(_decision([_biz(["SWR-FUN-0001"], [FEATURE_TARGET])],
                                       cw=["str"]))
    assert validate_decision(_decision([_biz(["SWR-FUN-0001"], [FEATURE_TARGET])],
                                       cw=[{"swr": "  ", "item": "x"}]))
    assert validate_decision(_decision([_biz(["SWR-FUN-0001"], [FEATURE_TARGET])],
                                       cw=[{}]))


def test_empty_list_is_noop():
    """空数组等价于未给（零行为变化）。"""
    assert validate_decision(_decision([_biz(["SWR-FUN-0001"], [FEATURE_TARGET])],
                                       cw=[])) == []


def test_frontmatter_records_c_wrapper_swrs():
    """落盘侧：决策含 c_wrapper_swrs → frontmatter 记 c_wrapper_swrs[] + c_wrapper_routed。"""
    d = _decision([_biz(["SWR-FUN-0152"], [WRAPPER_TARGET])],
                  cw=[{"swr": "SWR-FUN-0152", "item": "wrapper 读 PB10 并完成极性归一"}])
    fm = assemble(d, {"module_id": "MOD-004"}, {}, {}, "2026-09-13 00:00:00")
    assert fm["c_wrapper_routed"] == 1
    assert fm["c_wrapper_swrs"][0]["swr"] == "SWR-FUN-0152"


def test_frontmatter_omits_field_when_absent():
    """不给 c_wrapper_swrs → frontmatter 不出现该字段（与修复前逐字一致）。"""
    d = _decision([_biz(["SWR-FUN-0152"], [FEATURE_TARGET])])
    fm = assemble(d, {"module_id": "MOD-004"}, {}, {}, "2026-09-13 00:00:00")
    assert "c_wrapper_swrs" not in fm
    assert "c_wrapper_routed" not in fm
