#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""gen_rte_contract.py — 从 SW-IF/registry 建立完整 RTE contract（阶段4）。

RTE contract 主源改为 SW-IF + sw-contract-registry（正式接口信号），MBD 任务书只引用接口 ID，
不再重新定义接口真相。策略：
  1. 读取 sw-contract-registry-*.json 的 dsc_contract（producer/subscriber 语义信号）+ shared_type_contract
  2. 叠加 sw-if/*.md 的接口信号（SW-IF 文档函数参数方向）
  3. MBD 任务书只引用接口 ID（rte_signals 里的接口 id），gen 时用 registry/IF 的真实定义
  4. 校验 strip：拒绝 wildcard / 中文括号进 C 标识符 / 重复信号 / 缺 ctype/direction/producer/consumers

fail-closed 语义（R3 §7/§7.1 + 本轮硬化）：
  - rte-signal-map.json 为显式映射主源；路径存在但损坏 → raise；
  - 路径不存在 → raise（不再静默回退！）；显式逃生仅经 --allow-fallback：
    回退旧启发式且输出 `{"contract_src": "fallback"}` 标记，mbd_gate 见标记 → rc=2；
  - 生成后自检：任一 mbd 模块 signals==0 → raise ArchError（fail-closed）；
    （R3 契约口径：MBD 模块 RTE 契约不得为空——light-effect 等经 C 轨 API 输入
    的模块须在 signal-map 中以 wrapper glue 信号显式声明，不允许空 signals 静默通过）
  - sw-if 文件名双代兼容：单 mod `sw-if-*-if-mod-{nnn}.md`（现行规范）与
    双 mod `sw-if-*-if-mod-mod-{nnn}.md`（历史遗留）——derived_from 拼接统一单 mod。

数据模型（阶段2）：模块 mode = c|mbd|hybrid；统一经 mbd_arch.load_arch_modules。
路径一律显式传参，禁止硬编码本机路径。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path
from typing import Optional, Tuple

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)
from mbd_arch import ArchError, load_arch_modules  # noqa: E402
from mbd_contract import validate_rte_signal  # noqa: E402

_C_IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
# scope_items 行为分工契约（R2/R3，v2 起）：
# model_element 合法枚举；in_model=true 时禁止 none，in_model=false 时必须为 none。
_SCOPE_ELEMENT_ENUM = {"state", "transition", "timer", "port", "subsystem", "none"}
# 值域敏感的 model_element 类型：此类项要求 rte_signals 中存在方向匹配的信号，
# 且信号声明 value_domain 时校验覆盖度（R4 规则引擎在 gate 侧复用同一常量）。
_PORT_KIND_ELEMENTS = {"port", "timer", "state", "transition", "subsystem"}
# 契约脊线 = C 标准名（uint8_t 等）。ERT 后缀风格（uint8_T）归一为 C 标准名；
# boolean_T 无 C 标准等价名，直通（RTE.h 由 gen_rte_stub 同源生成时自洽）。
#
# 【2026-09-11 UF-20260911-006 丙方案·更正】原注释断言「与 ASW_RTE.h（**手写** extern uint8_t）
# 及 check_rte_contract **字面精确匹配**一致」——该断言已不成立，且与 mbd-dev-codegen 步骤 3.1
# 「以生成代码实际声明为准重写 ASW_RTE.h」分支互斥（重写必然产出 ERT 形 `uint8_T`，撞字面匹配）。
# 现口径：**两种书写形态等价**——`check_rte_contract` 已改为按 `check_port_bridge.norm_ctype`
# 归一后比较（`uint8_t` ≡ `uint8_T` ≡ `uint8`），ASW_RTE.h 是否被替换为 ERT 形不再影响一致性判定。
# 本处仍产出 C 标准名，是为了给契约一条**稳定脊线**（不随头文件形态漂移），不是因为头文件必须手写。
_CTYPE_MAP = {
    "boolean": "boolean_T", "boolean_T": "boolean_T",
    "uint8": "uint8_t", "uint8_t": "uint8_t", "uint8_T": "uint8_t",
    "uint16": "uint16_t", "uint16_t": "uint16_t", "uint16_T": "uint16_t",
    "uint32": "uint32_t", "uint32_t": "uint32_t", "uint32_T": "uint32_t",
    "int8": "int8_t", "int8_t": "int8_t", "int8_T": "int8_t",
    "int16": "int16_t", "int16_t": "int16_t", "int16_T": "int16_t",
    "int32": "int32_t", "int32_t": "int32_t", "int32_T": "int32_t",
}


def _norm_ctype(raw) -> str:
    if not raw:
        return "boolean_T"
    return _CTYPE_MAP.get(str(raw), str(raw))


def _resolve_registry(registry_glob: str) -> dict:
    """读 sw-contract-registry-*.json（fail-closed：无 registry → 抛）。"""
    import glob as g
    files = g.glob(registry_glob)
    if not files:
        raise ArchError(f"无 sw-contract-registry-*.json（case: {registry_glob}）")
    if len(files) > 1:
        files = sorted(files)
    with open(files[0], encoding="utf-8") as f:
        d = json.load(f)
    if not isinstance(d, dict):
        raise ArchError(f"registry 非法: {files[0]}")
    return d


def _iter_if_signal_rows(sw_if_dir: str, module_id: str, module_name: str) -> list:
    """从 sw-if/MOD-<nnn>.md 提取 RTE 风格信号（参数表 方向 + 类型 + 描述）。"""
    rows = []
    idx = module_id.split("-")[1]
    # 双代兼容：单 mod（现行规范 sw-if-*-if-mod-{nnn}.md）优先，
    # 双 mod（历史遗留 if-mod-mod-{nnn}.md）兜底——消费侧统一单 mod（任务 C）
    candidates = []
    if sw_if_dir:
        candidates = sorted(Path(sw_if_dir).glob(f"sw-if-*-if-mod-{int(idx):03d}.md"))
        if not candidates:
            candidates = sorted(Path(sw_if_dir).glob(f"sw-if-*-if-mod-mod-{int(idx):03d}.md"))
    if not candidates:
        return rows
    text = Path(candidates[0]).read_text(encoding="utf-8")
    # 简单启发：寻找参数表行带 方向 列（IN/OUT）的 3 段式行
    # 用正则匹配 `| <name> | <type> | IN|OUT |`
    for m in re.finditer(r"\|\s*([A-Za-z_]\w*)\s*\|\s*([\w_]+(?:\s*\*)?)\s*\|\s*(IN|OUT)\s*\|",
                         text):
        name, ctype, direction = m.group(1), m.group(2), m.group(3)
        rows.append({"name": name, "ctype": _norm_ctype(ctype.strip(" *")),
                     "dims": [], "direction": direction})
    return rows


def build_rte_contract(arch_modules_path: str, sw_if_dir: str,
                       registry_glob: str, plan_dir: str, spec_id: str = "",
                       signal_map_path: str = "",
                       allow_fallback: bool = False) -> dict:
    """从 SW-IF/registry + rte-signal-map 聚合 rte_contract.json（R3 §7 正式字段）。

    R3 §7.1：rte-signal-map.json 为显式映射主源（interface_id→rte_name→model_port→
    wrapper setter/getter）。存在 signal_map 时以其为准（覆盖 SW-IF 启发式提取），
    derived_from 溯源 SW-IF/registry；**路径不存在 → raise（fail-closed，不再静默回退）**，
    仅 allow_fallback=True（--allow-fallback 显式逃生）时回退旧启发式并在返回
    contract 带 `contract_src: "fallback"` 标记（mbd_gate 见标记判 rc=2 阻断）。
    """
    arch_modules = load_arch_modules(arch_modules_path)  # fail-closed
    reg = _resolve_registry(registry_glob)
    dsc = {x.get("share_data"): x for x in (reg.get("dsc_contract") or []) if isinstance(x, dict)}
    # module_name → module_id
    id_by_name = {m["module_name"]: m["module_id"] for m in arch_modules}
    # mbd 模块清单
    mbd = [m for m in arch_modules if m.get("mode") == "mbd"]

    # 从任务书收集「接口 ID 引用 + 周期 + scope_items」，不做信号真相
    plan = Path(plan_dir)
    plan_by_module = {}
    if plan.is_dir():
        for book in sorted(plan.glob("MOD-*.md")):
            fm = _parse_frontmatter(book.read_text(encoding="utf-8"))
            mn = fm.get("module_name") or ""
            if mn:
                plan_by_module[mn] = {"module_id": fm.get("module_id", ""),
                                      "rte_refs": list(fm.get("rte_signals") or []),
                                      "tasks": [t.get("period_ms") if isinstance(t, dict) else t
                                                for t in (fm.get("tasks") or [])],
                                      # UF-20260914-004：scope_items 契约版本闸（v3 起要求
                                      # state 类带状态集 / transition 类带迁移语义）
                                      "scope_items_schema": str(fm.get("scope_items_schema") or ""),
                                      "scope_items": [s for s in (fm.get("scope_items") or [])
                                                      if isinstance(s, dict)],
                                      "plan_file": str(book)}

    # R3：读取 signal map（显式映射主源，fail-closed）
    signal_map = None
    if signal_map_path:
        if not os.path.isfile(signal_map_path):
            if allow_fallback:
                print(f"[gen_rte_contract] WARN: signal-map 缺失 ({signal_map_path})，"
                      f"--allow-fallback 显式回退启发式（contract_src=fallback，门禁将阻断）",
                      file=sys.stderr)
            else:
                raise ArchError(
                    f"rte-signal-map.json 缺失: {signal_map_path}"
                    f"（fail-closed 不再静默回退；显式逃生仅经 --allow-fallback）")
        else:
            try:
                with open(signal_map_path, encoding="utf-8") as f:
                    signal_map = json.load(f)
            except (OSError, ValueError, json.JSONDecodeError) as e:
                raise ArchError(f"rte-signal-map.json 损坏: {signal_map_path}（{e}）") from e

    modules_out = []
    seen_ids = set()
    for mod in mbd:
        mn = mod["module_name"]
        mid = mod["module_id"]
        signals = []

        if signal_map is not None:
            # ---- R3 主源：signal map 显式映射 ----
            map_mods = {m.get("module_name"): m for m in signal_map.get("modules") or []}
            sm = map_mods.get(mn)
            if sm is None:
                raise ArchError(f"signal map 缺模块 {mn}（map 主源，缺即 fail-closed）")
            for s in sm.get("signals") or []:
                # producer 必填（fail-closed）：IN 方向信号的生产者为上游模块，
                # 不允许 silence 写死当前模块（v1 契约语义：MOD-004 信号 producer=MOD-003）
                if not s.get("producer"):
                    raise ArchError(
                        f"signal map 信号 {s.get('rte_name')}（{mn}）缺 producer"
                        f"（fail-closed：R3 §7.1 显式生产者；IN 信号为上游模块，不允许默认当前模块）")
                sig = {
                    "id": s["interface_id"],
                    "name": s["rte_name"],
                    "ctype": _norm_ctype(s["ctype"]),
                    "dims": s.get("dims") or [],
                    "direction": s["direction"],
                    "producer": s["producer"],
                    "consumers": s.get("consumers") or [],
                    "period_ms": sm.get("period_ms") or _module_period(plan_by_module, mn, 5),
                    "default": s.get("default", False),
                    "derived_from": s.get("derived_from") or [],
                }
                # R4：value_domain 透传（可选字段）——gate 可表达性规则引擎消费
                if s.get("value_domain"):
                    sig["value_domain"] = s["value_domain"]
                # R10：model_port 短名透传（validate_mil_vector.resolve_real_ports 消费）
                mp = s.get("model_port") or ""
                if mp:
                    sig["model_port"] = mp.rsplit(".", 1)[-1]
                # R10b：model_element 透传（check_mbd_scope 推导表按名核对消费）——
                # 与 model_port 语义不同：前者是模型内部元素名（chart Data/状态名），
                # 后者是 Simulink 根端口名。2026-09-13 拆分（UF-20260913-003 后续）。
                me = s.get("model_element") or ""
                if me:
                    sig["model_element"] = me.rsplit(".", 1)[-1]
                # F1-G1：storage_class 透传（符号形态契约）——check_port_bridge 消费
                if s.get("storage_class"):
                    sig["storage_class"] = s["storage_class"]
                signals.append(sig)
        else:
            # ---- 回退：旧启发式（dsc + sw-if 参数行） ----
            for block in dsc.values():
                if mid in (block.get("publisher_modules") or []) or mid in (block.get("subscriber_modules") or []):
                    base = block.get("share_data")
                    name = f"{mn}_{re.sub(r'^g_', '', base)}"
                    if not _C_IDENT_RE.match(name):
                        name = _sanitize(name)
                    is_pub = mid in (block.get("publisher_modules") or [])
                    direction = "OUT" if is_pub else "IN"
                    sig = {
                        "id": f"{mid}:{base}",
                        "name": name,
                        "ctype": _norm_ctype(block.get("share_data_type")),
                        "dims": [],
                        "direction": direction,
                        "producer": (block.get("publisher_modules") or [])[0] if block.get("publisher_modules") else mid,
                        "consumers": block.get("subscriber_modules") or [],
                        "period_ms": _module_period(plan_by_module, mn, 5),
                        "default": _default_for(mid),
                        "derived_from": ["sw-contract-registry-x1-bcm-2026.json",
                                         (f"sw-if/sw-if-{spec_id}-if-mod-"
                                          f"{int(id_by_name[mn].split('-')[1]):03d}.md")
                                         if id_by_name.get(mn) else "sw-if"],
                    }
                    signals.append(sig)
            for row in _iter_if_signal_rows(sw_if_dir, mid, mn):
                name = _sanitize(row["name"])
                if any(s["name"] == name for s in signals):
                    continue  # 去重
                sig = {
                    "id": f"{mid}:if:{row['name']}",
                    "name": name,
                    "ctype": row["ctype"],
                    "dims": row["dims"],
                    "direction": row["direction"],
                    "producer": mid,
                    "consumers": row.get("consumers") or [],
                    "period_ms": _module_period(plan_by_module, mn, 5),
                    "default": False,
                    "derived_from": [f"sw-if/sw-if-{spec_id}-if-mod-{int(mid.split('-')[1]):03d}.md"],
                }
                signals.append(sig)
        # 去重同一 id
        uniq = {}
        for s in signals:
            key = s["id"]
            if key in uniq:
                continue
            uniq[key] = s
        signals = list(uniq.values())
        # 校验
        for s in signals:
            errs = validate_rte_signal(s)
            if errs:
                raise ArchError(f"RTE 信号非法: {s.get('name')}: {';'.join(errs[:3])}")
        _val = [s["id"] for s in signals]
        dup = set(s["id"] for s in signals)
        if len(set(_val)) != len(_val):
            raise ArchError(f"模块 {mn} 存在重复 RTE 信号 id")
        tasks = [{"period_ms": _module_period(plan_by_module, mn, 5)}]
        if signal_map is not None:
            sm = {m.get("module_name"): m for m in signal_map.get("modules") or []}.get(mn)
            if sm and sm.get("period_ms"):
                tasks = [{"period_ms": sm["period_ms"]}]
        # scope_items 行为分工契约（v2）：解析任务书 frontmatter，fail-closed 校验。
        scope = _parse_scope_items(plan_by_module.get(mn, {}), mn, signals, tasks)
        modules_out.append({
            "module": mn,
            "module_id": mid,
            "signals": signals,
            "tasks": tasks,
            "scope": scope,
        })
    # 生成后自检（fail-closed）：任一 mbd 模块 signals==0 → raise。
    # R3 契约口径：MBD 模块 RTE 契约不得为空——经 C 轨 API 输入的模块（如 light-effect）
    # 须在 signal-map 中以 wrapper glue 信号显式声明，不允许空 signals 静默通过。
    for m in modules_out:
        if not m["signals"]:
            raise ArchError(
                f"模块 {m['module']}（{m['module_id']}）RTE signals==0"
                f"（fail-closed：MBD 模块 RTE 契约不得为空，检查 rte-signal-map.json 声明）")
    return {"schema": "yxspec.rte-contract/v2", "spec_id": spec_id,
            "modules": modules_out,
            "contract_src": "signal-map" if signal_map is not None else "fallback"}


def _scope_schema_at_least(ver: str, minimum: int) -> bool:
    """任务书 scope_items_schema 版本闸（UF-20260914-004）。

    接受 `v3` / `3` / `3.1` / `scope_items/v3` 等写法，取其中首个整数比较。
    **未声明或不可解析 → False**：存量 v2 任务书走「不阻断但显式登记缺口」口径
    （2026-09-12 存量不返工裁定 + 2026-09-14 用户裁定 004-② 方案 A）。
    """
    m = re.search(r"(\d+)", str(ver))
    return bool(m) and int(m.group(1)) >= minimum


def _parse_scope_items(plan_entry: dict, module_name: str, signals: list,
                       tasks: list) -> list:
    """解析并 fail-closed 校验任务书 frontmatter 的 scope_items（v2 新增）。

    校验规则（R2 步骤 1.2a 的机检面）：
      - scope_items 缺失/为空 → raise（v2 起行为分工契约不得为空）；
      - 每项必含 swr/item/in_model/model_element；model_element 枚举校验；
      - in_model=true → model_element != none 且所需信号方向在 rte_signals 可表达
        （timer 类另要求 tasks[].period_ms 已定义——时基可表达）；
      - in_model=false → model_element 必须为 none 且 wrapper_note 非空；
      - 信号引用校验为宽松口径：scope_item 可声明 signal 字段点名依赖信号，
        点名的信号不存在 → raise；未点名则只做方向枚举合法性检查（值域覆盖度
        归 R4 gate 规则引擎，需 value_domain 数据，本处不判）。
      - **结构可推导性（UF-20260914-004，`scope_items_schema: v3` 起强制）**：
        `model_element: state` 类条目须带状态集（`states[]` ≥2 项，或显式给出
        `states_singleton_reason` 声明单态理由）；`model_element: transition` 类条目
        须带迁移语义（`transitions[]` 非空）。缺 → raise（fail-closed）。
        依据：下游 `mbd-dev-model` 步骤 2.3-5 / 2.6② 要求「以 scope_items 逐项推导的
        预期结构（状态数/迁移数）为核对基准」——任务书不给状态集时该判据**无基准可比对**，
        成为空转（实测对照：MOD-006 给五态枚举 → 真状态机；MOD-003/004 只标 state → 摊平图）。
      - **存量口径**：未声明 schema 版本（存量 v2 任务书）**不阻断**，但缺口逐条打印到
        stderr 显式登记（不静默放行）。
    """
    raw_items = plan_entry.get("scope_items") or []
    if not raw_items:
        raise ArchError(
            f"模块 {module_name} 任务书缺 scope_items"
            f"（fail-closed：v2 起行为分工契约不得为空，"
            f"任务书 {plan_entry.get('plan_file', '?')} frontmatter 须声明 scope_items[]）")
    sig_dirs = {s["direction"] for s in signals}
    sig_names = {s["name"] for s in signals}
    period_defined = bool(tasks) and any(t.get("period_ms") for t in tasks)
    # UF-20260914-004 版本闸：v3 起结构字段强制；存量（未声明）不阻断但显式登记缺口
    strict = _scope_schema_at_least(plan_entry.get("scope_items_schema") or "", 3)
    legacy_gaps = []
    out = []
    for i, it in enumerate(raw_items):
        if not isinstance(it, dict):
            raise ArchError(f"模块 {module_name} scope_items[{i}] 非对象")
        swr = it.get("swr") or ""
        item = it.get("item") or ""
        in_model = it.get("in_model")
        elem = it.get("model_element") or ""
        note = it.get("wrapper_note") or ""
        if not swr or not item:
            raise ArchError(f"模块 {module_name} scope_items[{i}] 缺 swr/item")
        ref = it.get("signal") or ""
        if in_model is True:
            if elem not in _SCOPE_ELEMENT_ENUM or elem == "none":
                raise ArchError(
                    f"模块 {module_name} scope_items[{i}]（{swr}）in_model=true "
                    f"但 model_element 非法（{elem!r}；枚举={sorted(_SCOPE_ELEMENT_ENUM - {'none'})}）")
            # 端口可表达性（宽松口径）：点名信号必须存在
            if ref and ref not in sig_names:
                raise ArchError(
                    f"模块 {module_name} scope_items[{i}]（{swr}）点名信号 {ref} "
                    f"不在 rte_signals（fail-closed：先扩 rte-signal-map 再 in_model=true）")
            # 时基可表达性：timer/state/transition 类需要任务周期定义
            if elem in {"timer", "state", "transition"} and not period_defined:
                raise ArchError(
                    f"模块 {module_name} scope_items[{i}]（{swr}）model_element={elem} "
                    f"但任务书 tasks 无 period_ms（fail-closed：时基不可表达）")
            # 结构可推导性（UF-20260914-004）：state 类须有状态集、transition 类须有迁移语义。
            # v3 起 fail-closed；存量（未声明 schema）登记缺口、不阻断。
            if elem == "state":
                sts = [x for x in (it.get("states") or []) if str(x).strip()]
                if len(sts) < 2 and not str(it.get("states_singleton_reason") or "").strip():
                    gap = (f"scope_items[{i}]（{swr}）model_element=state 但无状态集"
                           f"（states 少于 2 项且未给 states_singleton_reason）")
                    if strict:
                        raise ArchError(
                            f"模块 {module_name} {gap}——fail-closed（v3）：下游将无从推导"
                            "预期状态数，形态漂移无基准可判")
                    legacy_gaps.append(gap)
            elif elem == "transition":
                if not (it.get("transitions") or []):
                    gap = (f"scope_items[{i}]（{swr}）model_element=transition 但无迁移语义"
                           f"（transitions 为空）")
                    if strict:
                        raise ArchError(
                            f"模块 {module_name} {gap}——fail-closed（v3）：迁移无判据")
                    legacy_gaps.append(gap)
        elif in_model is False:
            if elem != "none":
                raise ArchError(
                    f"模块 {module_name} scope_items[{i}]（{swr}）in_model=false "
                    f"但 model_element={elem!r}（必须为 none）")
            if not note:
                raise ArchError(
                    f"模块 {module_name} scope_items[{i}]（{swr}）in_model=false "
                    f"但 wrapper_note 为空（wrapper 承载职责必须显式登记）")
        else:
            raise ArchError(f"模块 {module_name} scope_items[{i}]（{swr}）缺 in_model 布尔值")
        if ref and ref not in sig_names and in_model is False:
            raise ArchError(
                f"模块 {module_name} scope_items[{i}]（{swr}）点名信号 {ref} "
                f"不在 rte_signals")
        out.append({"swr": swr, "item": item, "in_model": in_model,
                    "model_element": elem, "signal": it.get("signal") or "",
                    "wrapper_note": note,
                    # UF-20260914-004：结构字段透传——下游 check_sf_states 的 H3/H4
                    # 以 states 为「预期状态集」，校核报告 2.6② 以 transitions 为迁移判据源。
                    "states": [str(x) for x in (it.get("states") or []) if str(x).strip()],
                    "states_singleton_reason": str(it.get("states_singleton_reason") or ""),
                    "transitions": list(it.get("transitions") or [])})
    if legacy_gaps:
        # 显式登记（不静默）：存量任务书不阻断，但缺口必须在输出里看得见
        print(f"[gen_rte_contract] 注意：模块 {module_name} 的任务书未声明 scope_items_schema"
              f"（存量口径，不阻断），{len(legacy_gaps)} 条 state/transition 条目缺结构字段"
              f"（状态集/迁移语义）：{legacy_gaps[:3]}"
              f"{' …' if len(legacy_gaps) > 3 else ''}", file=sys.stderr)
    return out


def _module_period(plan_by_module, mn, default):
    p = plan_by_module.get(mn)
    return p["tasks"][0] if p and p["tasks"] and p["tasks"][0] else default


def _default_for(mid):
    return False


def _sanitize(name: str) -> str:
    # 去中文括号/非法字符 → 下划线；保留 C 标识符
    out = re.sub(r"[^A-Za-z0-9_]", "_", name)
    if not out:
        out = "sig"
    if not out[0].isalpha() and out[0] != "_":
        out = "_" + out
    return out


def _parse_frontmatter(text: str) -> dict:
    """解析任务书 YAML frontmatter（v2 起支持列表块）。

    v1 只解析 key: value 标量行，rte_signals/tasks/scope_items 等列表块
    全部落空字符串（历史缺陷：tasks 周期解析失败 → _module_period 落默认值 5）。
    v2 改为：标量行直读；列表块逐行收集 `- {...}` flow 条目，格式依赖
    任务书 frontmatter 规范（flow 风格，每条一行），不做完整 YAML 解析
    （避免引入 PyYAML 依赖），坏行 fail-closed raise。
    """
    m = re.search(r"^---\s*\n(.*?)\n---\s*\n", text, re.DOTALL)
    if not m:
        return {}
    body = m.group(1)
    out = {}
    cur_list_key = None
    for line in body.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        is_list_item = stripped.startswith("- ")
        if not is_list_item and line.startswith((" ", "\t")) is False:
            cur_list_key = None
        if is_list_item:
            item_text = stripped[2:].strip()
            if cur_list_key is None:
                continue
            parsed = _parse_flow_item(item_text)
            if parsed is None:
                raise ArchError(
                    f"frontmatter 列表项解析失败: {item_text[:80]!r}"
                    f"（规范：flow 风格 {{k: v, ...}} 每条一行）")
            out[cur_list_key].append(parsed)
            continue
        if ":" in line:
            k, _, v = line.partition(":")
            k = k.strip()
            v = v.strip().strip('"\'')
            if v == "":
                # 块列表头（rte_signals: / tasks: / scope_items: ...）
                out[k] = []
                cur_list_key = k
            else:
                if v.lower() in ("true", "yes"):
                    out[k] = True
                elif v.lower() in ("false", "no"):
                    out[k] = False
                else:
                    out[k] = v
                cur_list_key = None
    return out


def _parse_flow_item(text: str):
    """解析单行 flow 条目 `- {k: v, ...}` 或裸标量。失败返回 None。"""
    if text.startswith("{"):
        if not text.endswith("}"):
            return None
        inner = text[1:-1]
        item = {}
        # 顶层逗号切分（值内不允许逗号——任务书 flow 条目规范约束）
        depth = 0
        parts, buf = [], []
        for ch in inner:
            if ch in "[{":
                depth += 1
            elif ch in "]}":
                depth -= 1
            if ch == "," and depth == 0:
                parts.append("".join(buf))
                buf = []
            else:
                buf.append(ch)
        if buf:
            parts.append("".join(buf))
        for p in parts:
            if ":" not in p:
                return None
            k, _, v = p.partition(":")
            k = k.strip()
            v = v.strip().strip("'\"")
            if v.lower() == "true":
                item[k] = True
            elif v.lower() == "false":
                item[k] = False
            elif re.fullmatch(r"-?\d+", v):
                item[k] = int(v)
            elif v.startswith("[") and v.endswith("]"):
                inner_list = v[1:-1].strip()
                item[k] = [x.strip().strip("'\"") for x in inner_list.split(",")] if inner_list else []
            else:
                item[k] = v
        return item
    # 裸标量（如 tasks: - {period_ms: 10} 之外的纯值）
    return text


def main(argv: Optional[list] = None) -> int:
    ap = argparse.ArgumentParser(description="从 SW-IF/registry 生成完整 RTE contract")
    ap.add_argument("--arch-modules", required=True, help=".arch_modules.json 路径")
    ap.add_argument("--sw-if-dir", default="project/specs/sw-arch/sw-if")
    ap.add_argument("--registry-glob", default="project/specs/sw-arch/sw-contract-registry-*.json")
    ap.add_argument("--plan-dir", default="project/tasks/mbd-dev/plan")
    ap.add_argument("--signal-map", default="project/specs/mbd-swe/rte-signal-map.json",
                    help="rte-signal-map.json 显式映射主源（R3 §7；缺失→fail-closed）")
    ap.add_argument("--allow-fallback", action="store_true",
                    help="显式逃生：signal-map 缺失时回退旧启发式并输出 "
                         "contract_src=fallback 标记（mbd_gate 见标记 rc=2）")
    ap.add_argument("--out", required=True, help="rte_contract.json 输出路径")
    ap.add_argument("--spec-id", default="", help="spec_id")
    args = ap.parse_args(argv)

    try:
        contract = build_rte_contract(args.arch_modules, args.sw_if_dir,
                                      args.registry_glob, args.plan_dir, args.spec_id,
                                      signal_map_path=args.signal_map,
                                      allow_fallback=args.allow_fallback)
    except ArchError as e:
        print(f"[gen_rte_contract] BLOCK: {e}", file=sys.stderr)
        return 2
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(contract, f, ensure_ascii=False, indent=2)
    total = sum(len(m["signals"]) for m in contract["modules"])
    print(f"[gen_rte_contract] {len(contract['modules'])} modules / {total} signals → {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
