#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mbd_contract.py — 统一 SW-IF/RTE contract 共享原语（阶段2 / 阶段4）。

纯函数，无 I/O 副作用（文件读取除外）。路径一律显式传参，默认值只用本仓相对约定。
禁止硬编码任何本机绝对路径（禁 E:\）。

统一通过 mbd_arch.load_arch_modules 读取 .arch_modules.json（fail-closed）：
  - 文件缺失 / JSON 损坏 / modules 为空 / mode 非法 → 抛 ArchError（绝不静默当作无 MBD）。

数据模型（阶段2）：
  - module.mode = c | mbd（ai 旧值归一化为 c）
  - implementation.mode = c | mbd | hybrid
  - slices[] 含 type：mbd_model / c_wrapper / c_scheduler / integration / verification

RTE contract 正式字段（阶段4）：
  id / name / ctype / dims / direction / producer / consumers / period_ms / default / derived_from
"""
from __future__ import annotations

import json
import os
import re
import sys
from typing import Optional, Tuple

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

from mbd_arch import ArchError, load_arch_modules  # noqa: E402
# 类型书写形态归一表单一来源（UF-20260911-006 丙方案）：与 check_port_bridge 同口径，
# 避免两处各存一份 _CTYPE_NORM 日后漂移。check_port_bridge 只依赖标准库，无循环导入。
from check_port_bridge import norm_ctype  # noqa: E402


def _read_json(path: str) -> Optional[dict]:
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError, json.JSONDecodeError):
        return None


def mbd_modules_from_arch(arch_modules_path: str) -> list:
    """.arch_modules.json 中 mode==mbd 的模块（fail-closed：读失败/损坏/无 modules → 抛）。

    返回 [{module_id, module_name}]；目录约定：生成代码按 module_name 落 <gen_root>/<module_name>/。
    """
    modules = load_arch_modules(arch_modules_path)  # fail-closed
    return sorted(
        ({"module_id": m["module_id"], "module_name": m["module_name"]}
         for m in modules if m.get("mode") == "mbd"),
        key=lambda x: x["module_id"])


def mbd_module_names_from_arch(arch_modules_path: str) -> list:
    """mbd 模块 proj 约定 module_name（供行级校验用），fail-closed。"""
    modules = load_arch_modules(arch_modules_path)
    return [m.get("module_id") for m in modules if m.get("mode") == "mbd"]


MANIFEST_NAME = "mbd_codegen_manifest.json"


def load_codegen_manifest(gdir: str) -> Optional[dict]:
    """读模块生成目录的 mbd_codegen_manifest.json；缺失/损坏 → None（fail-closed 由调用方判）。

    返回完整 dict（含全部自定义字段原样透传，如 "origin": "matlab-mcp"——mandifest 字段集
    以 R3 契约为准不做白名单过滤，mbd-dev-codegen 步骤 3.0 守门经 manifest_origin() 消费）。
    """
    p = os.path.join(gdir, MANIFEST_NAME)
    if not os.path.isfile(p):
        return None
    try:
        with open(p, encoding="utf-8") as f:
            d = json.load(f)
        return d if isinstance(d, dict) else None
    except (OSError, ValueError, json.JSONDecodeError):
        return None


MANIFEST_ORIGIN_MCP = "matlab-mcp"


def manifest_origin(gdir: str) -> Optional[str]:
    """mbd-dev-codegen 步骤 3.0 真实性守门消费点：返回 manifest.origin 值。

    origin == "matlab-mcp" → 产物来自 MATLAB MCP 真实建模+codegen 链（含
    manifest.derived_from 指向建模任务书）；缺失/其他值 → 视为降级交付候选，
    由守门方呈报用户（禁止静默收口）。manifest 缺失/损坏 → None。
    """
    m = load_codegen_manifest(gdir)
    if m is None:
        return None
    o = m.get("origin")
    return o if isinstance(o, str) and o else None


def check_mbd_generated(arch_modules_path: str, mbd_gen_root: str) -> Tuple[bool, list]:
    """每个 mbd 模块判 <mbd_gen_root>/<module_name>/ 已生成 ERT 代码（R3 manifest 契约）。

    R3 §6：不再由 module_name 猜模型文件名，以 mbd_codegen_manifest.json 声明为准：
      - 缺 manifest → fail-closed（rc=2）；
      - manifest 声明 model_c/model_h/rtwtypes_h 必须存在且非空；
      - 模型头文件导出的 *_U/*_Y/*_initialize/*_step 与 wrapper 使用一致（由调用方/gate 进一步验）。
    返回 (ok, missing[]).
    """
    mbd = mbd_modules_from_arch(arch_modules_path)
    missing = []
    for m in mbd:
        gdir = os.path.join(mbd_gen_root, m["module_name"])
        if not os.path.isdir(gdir):
            missing.append({"module_id": m["module_id"], "path": gdir, "item": "生成目录缺失"})
            continue
        manifest = load_codegen_manifest(gdir)
        if manifest is None:
            missing.append({"module_id": m["module_id"],
                            "path": os.path.join(gdir, MANIFEST_NAME),
                            "item": f"缺 {MANIFEST_NAME}（不再由 module_name 猜文件名）"})
            continue
        # 以 manifest 声明的文件名为准
        for rel in ("model_c", "model_h", "rtwtypes_h"):
            fname = manifest.get(rel)
            if not fname:
                missing.append({"module_id": m["module_id"], "path": gdir,
                                "item": f"manifest 缺 {rel}"})
                continue
            p = os.path.join(gdir, fname)
            if not os.path.isfile(p) or os.path.getsize(p) == 0:
                missing.append({"module_id": m["module_id"], "path": p,
                                "item": f"manifest 声明 {rel}={fname} 但文件缺失/为空"})
    return (not missing), missing


_C_IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def validate_rte_signal(s: dict) -> list:
    """校验单个 RTE 信号（阶段4 正式字段），返回错误串（空=通过）。"""
    errs = []
    if not isinstance(s, dict):
        return ["信号必须为对象"]
    if "id" not in s or not s.get("id"):
        errs.append("缺 id")
    if "name" not in s or not s.get("name"):
        errs.append("缺 name")
    elif not _C_IDENT_RE.match(s["name"]):
        errs.append(f"name 非法 C 标识符或含非法字符: {s['name']!r}")
    if "ctype" not in s or not s.get("ctype"):
        errs.append("缺 ctype")
    if "direction" not in s or not s.get("direction"):
        errs.append("缺 direction")
    elif s["direction"] not in ("IN", "OUT"):
        errs.append(f"direction 非法: {s.get('direction')!r}（合法 IN/OUT）")
    if "producer" not in s or not isinstance(s.get("producer"), (str, list)) or not s.get("producer"):
        errs.append("缺 producer")
    if "consumers" not in s or not isinstance(s.get("consumers"), list):
        errs.append("缺 consumers 或非 list")
    if "period_ms" not in s or not isinstance(s.get("period_ms"), int):
        errs.append("period_ms 必须为 int")
    if "derived_from" not in s or not isinstance(s.get("derived_from"), list) or not s.get("derived_from"):
        errs.append("缺 derived_from")
    # 禁 wildcard 进入 name / id
    for f in ("name", "id"):
        v = s.get(f)
        if isinstance(v, str) and "*" in v:
            errs.append(f"{f} 含通配符 *")
    return errs


def check_rte_contract(rte_contract_path: str, rte_file_path: str) -> Tuple[bool, list]:
    """rte_contract.json 逐信号断言 ASW_RTE.h 含 `extern <ctype> <name>` 且类型相符。

    阶段4 强校验：
      - 信号必须为正式字段（id/name/ctype/dims/direction/producer/consumers/period_ms/derived_from）
      - ASW_RTE.h 必须含 `extern <ctype> <name>`；类型按**书写形态归一**后比较
        （`uint8_t` ≡ `uint8_T` ≡ `uint8`；`boolean_T` ≡ `boolean_t`），与姊妹检查器
        `check_port_bridge.adjudicate_module` 同口径——**位宽差异仍判不一致**（`u8` ≠ `u16`）。
        （2026-09-11 UF-20260911-006 丙方案：原为字面精确匹配，与 skill 步骤 3.1「按生成码
        重写头文件」分支互斥，改为归一化以消解该矛盾。）
      - 任务原型 Task_<...>_<period>ms
    返回 (ok, missing[])。rte_contract 缺失/损坏 → 硬失败（fail-closed）。
    """
    d = _read_json(rte_contract_path)
    if d is None:
        return False, [{"module_id": "?", "item": f"rte_contract.json 缺失/损坏: {rte_contract_path}"}]
    if not os.path.isfile(rte_file_path):
        return False, [{"module_id": "?", "item": f"ASW_RTE.h 缺失: {rte_file_path}"}]
    with open(rte_file_path, encoding="utf-8") as f:
        text = f.read()
    missing = []
    seen_names = set()
    for m in (d.get("modules") or []):
        mid = m.get("module") or "?"
        signals = m.get("signals") or []
        # 重复信号检测
        for s in signals:
            if not isinstance(s, dict):
                continue
            nm = s.get("name")
            if nm and nm in seen_names:
                missing.append({"module_id": mid, "item": f"重复信号: {nm}"})
            if nm:
                seen_names.add(nm)
            # 正式字段校验
            errs = validate_rte_signal(s)
            if errs:
                missing.append({"module_id": mid, "item": f"信号 {nm} 字段非法: {';'.join(errs[:3])}"})
                continue
            ctype = s.get("ctype")
            name = s["name"]
            # 类型比对按**书写形态归一**（UF-20260911-006 丙方案）：uint8_t / uint8_T / uint8 等价，
            # 但 uint8 与 uint16 位宽不同仍如实判不一致（norm_ctype 映射保持 u8 ≠ u16）。
            # 与姊妹检查器 check_port_bridge.adjudicate_module 同口径。
            m_decl = re.search(rf'extern\s+([\w_]+)\s+{re.escape(name)}\s*;', text)
            if m_decl is None:
                missing.append({"module_id": mid, "item": f"信号 {name} 缺失"})
            elif norm_ctype(m_decl.group(1)) != norm_ctype(ctype):
                missing.append({"module_id": mid,
                                "item": f"信号 {name} 类型不一致"
                                        f"（期望 {ctype}，实得 {m_decl.group(1)}）"})
        for t in (m.get("tasks") or []):
            if isinstance(t, dict):
                period = t.get("period_ms")
            else:
                period = t
            if period:
                name = f"Task_{mid}_{period}ms"
                if f"{name}(" not in text:
                    missing.append({"module_id": mid, "item": f"任务原型 {name} 缺失"})

    # ---- 反向检查（fail-closed，清单 4）：ASW_RTE.h 中 mbd 模块相关 extern 信号
    #      必须已声明于 rte_contract（前缀匹配 module_name；反向=以真实 extern 为准，
    #      防 contract 缺声明导致 wrapper/模型引用的信号无契约）----
    declared = {s["name"] for m in (d.get("modules") or [])
                for s in (m.get("signals") or [])
                if isinstance(s, dict) and s.get("name")}
    seen_rev = set()
    for m in (d.get("modules") or []):
        mn = m.get("module") or ""
        mid = m.get("module_id") or m.get("module") or "?"
        if not mn:
            continue
        for _ctype, _name in re.findall(r'extern\s+(\w+)\s+(\w+)\s*;', text):
            if _name.startswith(mn + "_") and _name not in seen_rev:
                seen_rev.add(_name)
                if _name not in declared:
                    missing.append({"module_id": mid,
                                    "item": f"ASW_RTE.h 信号 {_name} 未声明于 rte_contract"
                                            f"（反向校验：实际 extern 必须有一致声明）"})
    return (not missing), missing
