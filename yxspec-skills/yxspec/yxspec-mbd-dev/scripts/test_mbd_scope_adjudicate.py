#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""UF-20260913-002/-003 修复回归：check_mbd_scope 的事实提取编码自检与判据三分类。

背景（两条 UF 的实测结论，见 project/feedback/）：
- 002：`collect_facts_matlab` 生成的 .m 曾带 UTF-8 中文注释 → GBK 区域 MATLAB 解析失败，
  三模块事实提取全数失败、推导表从未产出。
- 003：判据与本项目建模形态不匹配，122 条中 26 条 missing 全为假阴性——
  ① 时序通道只读转移条件，而本模型是「单态 + during」（实测 7/6/50 条转移标签全空）；
  ② 命名通道大小写敏感致 `_Flg_`/`_Cmd_` 切分从未生效；
  ③ `model_element: port` 错用 state/data 作核对面；
  ④ 无 signal 锚点的条目被**静默判 pass**（未核对却记通过）。

本测试用**合成事实**锁住上述口径，不依赖 MATLAB 会话（真机端到端另有 verify 记录）。
"""

import pytest

import check_mbd_scope as C


# ---------- 桩：合成 module / facts ----------

def _mod(scope, signals=None):
    return {"module": "stub_mod", "module_id": "MOD-XXX",
            "signals": signals or [], "scope": scope}


def _item(swr, elem, in_model=True, signal=""):
    return {"swr": swr, "item": f"{swr}-{elem}", "in_model": in_model,
            "model_element": elem, "signal": signal}


def _facts(states=(), state_labels=(), transitions=(), data=(),
           inports=(), outports=(), timers=None):
    f = {"states": list(states), "stateLabels": list(state_labels),
         "transitions": list(transitions), "data": list(data),
         "inports": list(inports), "outports": list(outports)}
    if timers is not None:
        f["timers"] = list(timers)
    return f


def _verdicts(result):
    return [r["verdict"] for r in result["rows"]]


# ---------- ① 时序通道：during 正文可取证（UF-20260913-003）----------

def test_timer_evidence_found_in_state_during_label():
    """单态+during 形态：时序/计数写在 state 的 during 正文里，转移标签为空。

    修前该通道只读转移条件 → 结构性判 missing；修后应能取证判 pass。
    （信号名与模型内元素名需可经别名或 model_port 对上——此处取可经 `_Flg_` 切分对上者。
    注意别名机制只剥「模块前缀 + 中段标签」，`HbDir_Cmd` → `hb_dir` 这类再缩写必须靠
    model_port，见 test_model_port_mapping_bridges_free_abbreviation。）
    """
    facts = _facts(states=["Run"], state_labels=[
        "Run\nduring:\n    dbc = dbc + uint16(1);\n    %% lock position debounce 30ms (6 ticks)"])
    mod = _mod([_item("SWR-FUN-0001", "timer", signal="Mod_Flg_LockPos")])
    r = C.adjudicate(mod, facts)
    assert _verdicts(r) == ["pass"], r["rows"][0]["evidence"]


def test_transition_only_surface_still_works_when_labels_empty():
    """对照：若时序确实写在转移条件里（非本仓形态），原通道仍应判 pass（不回归）。"""
    facts = _facts(states=["A"], transitions=["debounce_after_50ms"])
    mod = _mod([_item("SWR-FUN-0001", "timer", signal="Mod_Flg_Debounce")])
    r = C.adjudicate(mod, facts)
    assert _verdicts(r) == ["pass"], r["rows"][0]["evidence"]


# ---------- ② 判据三分类：无锚点 → unverifiable，不得 missing / 不得静默 pass ----------

def test_timer_without_signal_anchor_is_unverifiable_not_missing():
    facts = _facts(states=["Run"], state_labels=["Run\nduring:\n    t = t + uint16(1);"])
    mod = _mod([_item("SWR-FUN-0002", "timer", signal="")])
    r = C.adjudicate(mod, facts)
    assert _verdicts(r) == ["unverifiable"], r["rows"][0]["evidence"]


def test_state_without_signal_anchor_is_unverifiable_not_silent_pass():
    """修前该形态会**静默判 pass**（一次未做的核对被记为通过）——本测试锁住该回归。"""
    facts = _facts(states=["Run"], state_labels=["Run\nduring:\n    x = uint8(1);"])
    mod = _mod([_item("SWR-FUN-0003", "state", signal="")])
    r = C.adjudicate(mod, facts)
    assert _verdicts(r) == ["unverifiable"], r["rows"][0]["evidence"]


def test_unverifiable_not_counted_as_fail():
    """fail 只计 missing/unexpected——否则 rc=2 会被取证面缺失刷爆。"""
    facts = _facts(states=["Run"], state_labels=["Run\nduring:\n    x = uint8(1);"])
    mod = _mod([_item("SWR-FUN-0004", "state", signal="")])
    r = C.adjudicate(mod, facts)
    assert r["fail"] == []
    assert len(r["unverifiable"]) == 1


# ---------- ③ 命名通道：大小写不敏感切分 + 根端口面 ----------

def test_alias_split_is_case_insensitive():
    """`Lock_Flg_FuncCfg_Cmd` 的 `_Flg_` 是 CamelCase；修前大小写敏感致切分从未生效。"""
    facts = _facts(states=["Run"], data=["func_cfg_cmd"])
    mod = _mod([_item("SWR-FUN-0005", "state", signal="Lock_Flg_FuncCfg_Cmd")])
    r = C.adjudicate(mod, facts)
    assert _verdicts(r) == ["pass"], r["rows"][0]["evidence"]


def test_port_element_checked_against_root_ports():
    """`model_element: port` 的核对面 = 模型根 Inport/Outport（不是 state/data）。"""
    facts = _facts(inports=["Mod_Flg_LowBeam_Cmd"], outports=["Mod_S_StatusWord"])
    mod = _mod([_item("SWR-IF-0001", "port", signal="Mod_Flg_LowBeam_Cmd")])
    r = C.adjudicate(mod, facts)
    assert _verdicts(r) == ["pass"], r["rows"][0]["evidence"]


def test_port_missing_when_root_port_surface_available_but_no_match():
    facts = _facts(inports=["Mod_Flg_Other_Cmd"])
    mod = _mod([_item("SWR-IF-0002", "port", signal="Mod_Flg_LowBeam_Cmd")])
    r = C.adjudicate(mod, facts)
    assert _verdicts(r) == ["missing"], r["rows"][0]["evidence"]


# ---------- ④ model_port 显式映射（UF-20260913-003 F5 供给链）----------

def test_model_port_mapping_bridges_free_abbreviation():
    """别名机制无法桥接的自由缩写（Lock_S_HbHeadDir_Cmd ↔ hb_dir）靠显式 model_port。"""
    facts = _facts(states=["Run"], data=["hb_dir"])
    signals = [{"name": "Lock_S_HbHeadDir_Cmd", "model_port": "hb_dir"}]
    mod = _mod([_item("SWR-FUN-0006", "state", signal="Lock_S_HbHeadDir_Cmd")], signals)
    r = C.adjudicate(mod, facts)
    assert _verdicts(r) == ["pass"], r["rows"][0]["evidence"]


def test_without_model_port_free_abbreviation_is_missing_not_pass():
    """对照：不给 model_port 且别名桥不过去 → 判 missing（取证面可得，故不是 unverifiable）。"""
    facts = _facts(states=["Run"], data=["hb_dir"])
    mod = _mod([_item("SWR-FUN-0007", "state", signal="Lock_S_HbHeadDir_Cmd")])
    r = C.adjudicate(mod, facts)
    assert _verdicts(r) == ["missing"], r["rows"][0]["evidence"]


def test_model_element_preferred_over_model_port():
    """键语义拆分（2026-09-13）：checker 取 model_element 作映射，model_port 已归还给
    「Simulink 根端口名」语义（validate_mil_vector 消费）。两键并存时须取前者——
    若误取 model_port（= 根端口名），自由缩写 hb_dir 会匹配不上而误判 missing。
    """
    facts = _facts(states=["Run"], data=["hb_dir"])
    signals = [{"name": "Lock_S_HbHeadDir_Cmd",
                "model_port": "Lock_S_HbHeadDir_Cmd",   # 根端口名
                "model_element": "hb_dir"}]             # 内部元素名
    mod = _mod([_item("SWR-FUN-0009", "state", signal="Lock_S_HbHeadDir_Cmd")], signals)
    r = C.adjudicate(mod, facts)
    assert _verdicts(r) == ["pass"], r["rows"][0]["evidence"]


def test_model_port_fallback_when_model_element_absent():
    """向后兼容：未拆键的既有产物只有 model_port → 仍作映射源（零回归）。"""
    facts = _facts(states=["Run"], data=["hb_dir"])
    signals = [{"name": "Lock_S_HbHeadDir_Cmd", "model_port": "hb_dir"}]
    mod = _mod([_item("SWR-FUN-0010", "state", signal="Lock_S_HbHeadDir_Cmd")], signals)
    r = C.adjudicate(mod, facts)
    assert _verdicts(r) == ["pass"], r["rows"][0]["evidence"]


# ---------- ⑤ 反侧判据不回归（in_model=false）----------

def test_in_model_false_branch_unchanged():
    """in_model=false 的既有口径（不强制模型缺席核对）不得因本条修复被放宽或收紧。"""
    facts = _facts(states=["Run"], data=["some_flag"])
    mod = _mod([_item("SWR-FUN-0008", "state", in_model=False, signal="Mod_Flg_X")])
    r = C.adjudicate(mod, facts)
    assert _verdicts(r) == ["pass"]
    assert r["rows"][0]["evidence"] == "wrapper 承载（不强制模型缺席核对）"


# ---------- ⑥ 事实提取脚本必须纯 ASCII（UF-20260913-002）----------

def test_extract_template_is_pure_ascii_and_gbk_decodable():
    raw = C._M_EXTRACT_TEMPLATE.encode("utf-8")
    assert all(b < 128 for b in raw), "模板含非 ASCII 字节——GBK 区域 MATLAB 将无法解析"
    raw.decode("gbk")  # 不应抛 illegal multibyte sequence


def test_collect_facts_rejects_non_ascii_template_without_writing(tmp_path):
    """注入非 ASCII 后必须 fail-closed，且**不把坏文件留在工作目录**（写盘前校验）。"""
    orig = C._M_EXTRACT_TEMPLATE
    C._M_EXTRACT_TEMPLATE = orig.replace("% check_mbd_scope", "% 中文注释注入")
    try:
        with pytest.raises(ValueError, match="非 ASCII"):
            C.collect_facts_matlab(str(tmp_path), "no_such_mod", "no_such_mod", str(tmp_path))
        assert not (tmp_path / "extract_scope_facts.m").exists(), "坏模板被写盘了"
    finally:
        C._M_EXTRACT_TEMPLATE = orig


def test_extract_template_function_name_is_valid_matlab_identifier():
    """MATLAB 标识符不得以下划线开头——沿用本仓 _tmp_* 约定命名会报同一条「文本字符无效」。"""
    import re
    m = re.search(r"^function\s+([A-Za-z_][A-Za-z0-9_]*)", C._M_EXTRACT_TEMPLATE, re.M)
    assert m, "模板未定义函数"
    assert not m.group(1).startswith("_"), f"函数名以 _ 开头: {m.group(1)}"
