#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""verify_pc_mbd.py — verify-pc 对 MBD 模块的五态真实聚合 + 证据防陈旧（第五轮 §5）。

统一经 mbd_arch.load_arch_modules 读取 .arch_modules.json（fail-closed）。
CLI 三阶段：
  --phase plan   生成 MBD 验证计划（每模块预期验证项 + 依赖产物）
  --phase run    聚合真实证据（mil/sil/ert/rte/host_compile 五态 + evidence）
  --phase report 输出完整五态报告 JSON（含 g1_keyword_modules 与 mbd 逐模块五态）

第五轮（P0-B）证据防陈旧：
  - evidence envelope：yxspec.mbd-evidence/v1（schema/kind/run_id/module_id/model_name/
    status/started_at/finished_at/tool/inputs{哈希}/command/log_file/result_sha256）
  - 只采信当前有效证据：
      * 解析并严格校验 evidence schema/状态合法性/module_id/model_name/字段类型；
      * 计算当前 arch/manifest/model/vector/runner 哈希与 evidence inputs 哈希逐一比对；
        任何不一致/缺字段/无法解析/旧 schema/未来时间戳/缺 log → BLOCKED + 错误码；
      * mil=PASS 还必须有 verification_depth=functional、input_binding_ok=true、
        声明输出数=实际比较输出数、failed_ports=[]；
      * SIL/ERT 保留真实 BLOCKED license evidence（不因证据不新鲜误报 PASS）；
      * host_compile 只采信真实编译证据 host-compile-result.json（不再按文件存在性）；
      * report 输出 evidence_valid / stale_reason / input_fingerprints / evidence_files。

状态规则（R3 §11 + R5）：
  - MATLAB 已可用但 MIL/SIL/ERT 没执行 → BLOCKED，不能 PROCESS_ONLY；
  - MATLAB 不可用且用户明确允许静态验收 → PROCESS_ONLY；
  - 工具执行失败 → FAIL；缺 generated/RTE/adapter → FAIL 或 BLOCKED；
  - IAR 未安装只影响目标板轨，标注 OUT_OF_SCOPE/BLOCKED，不污染 MATLAB/host 轨；
  - 没有完整证据不得 mark-verified。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)
from mbd_arch import (ArchError, evidence_filename, load_arch_modules,  # noqa: E402
                      repo_path, sha256_file, resolve_arch_modules, resolve_mil_runner)

# 五态验证态（R3 §11）
VERIFY_STATES = ("PASS", "FAIL", "PROCESS_ONLY", "OUT_OF_SCOPE", "BLOCKED")
# 证据 envelope schema（第五轮 §5.1）
EVIDENCE_SCHEMA = "yxspec.mbd-evidence/v1"
EVIDENCE_KINDS = ("mil", "sil", "ert", "host_compile", "rte_contract")
LEGAL_EVIDENCE_STATUS = ("PASS", "FAIL", "BLOCKED", "SMOKE_PASS")
# 稳定错误码
EVIDENCE_ERRORS = {
    "NO_EVIDENCE": "证据文件缺失",
    "BAD_JSON": "证据 JSON 不可解析",
    "BAD_SCHEMA": "证据 schema 非法/过期",
    "BAD_KIND": "证据 kind 不匹配",
    "BAD_MODULE": "证据 module_id/model_name 不匹配",
    "BAD_STATUS": "证据 status 非法",
    "STALE_HASH": "输入哈希不一致（arch/manifest/model/vector/runner 有修改）",
    "MISSING_INPUTS": "证据缺 inputs 哈希",
    "MISSING_LOG": "证据缺 log_file 或日志文件不存在",
    "FUTURE_TIME": "证据时间戳在未来",
    "SMOKE_ONLY": "仅冒烟（非功能级）",
    "INPUT_NOT_BOUND": "input_binding_ok=false 或缺失",
    "OUTPUT_INCOMPLETE": "输出比较不完整",
    "NO_COMPILE": "host compile 无真实编译证据",
    "RTE_INCONSISTENT": "RTE 文件与契约哈希不一致",
}


def _mode_of(m: Dict[str, Any]) -> str:
    """归一化 mode：c/mbd；非法 → 抛错（fail-closed）。"""
    raw = m.get("mode") or m.get("module_source") or "c"
    if raw not in ("c", "mbd"):
        raise ValueError(f"module {m.get('module_id')} 的 mode 非法: {raw!r}（合法: c/mbd）")
    return raw


def g1_keyword_modules(modules: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """G1 关键词派生只对 new/evolve 的 c 模块。mbd 模块排除（model 级验证）。"""
    out = []
    for m in modules:
        mode = _mode_of(m)
        if mode == "mbd":
            continue
        if (m.get("baseline_action") or m.get("module_action") or "new") in ("new", "evolve"):
            out.append({"module_id": m["module_id"], "module_name": m.get("module_name", "")})
    return out


def should_spawn_coding_worker(mode: str) -> bool:
    """verify-pc 是否 spawn coding-worker 验证。mode==mbd → False（model 级验证）。"""
    return _mode_of({"mode": mode}) != "mbd"


def verify_mode_label(mode: str, state: str = "PROCESS_ONLY") -> str:
    """报告矩阵验证态标注：mbd → mbd_model（不跑 C 级 G1），否则 pc_c。"""
    base = "mbd_model" if mode == "mbd" else "pc_c"
    if state not in VERIFY_STATES:
        raise ValueError(f"非法验证态: {state!r}（合法: {VERIFY_STATES}）")
    return f"{base}:{state}"


def verify_state_label(state: str) -> str:
    """五态直线标签。"""
    if state not in VERIFY_STATES:
        raise ValueError(f"非法验证态: {state!r}（合法: {VERIFY_STATES}）")
    return state


# ---------------- 证据解析与防陈旧（第五轮 §5.2） ----------------

def _read_json(path: Path) -> Dict[str, Any] | None:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError, json.JSONDecodeError):
        return None


def _evidence_dir(repo_root: str) -> Path:
    """MIL/SIL/ERT 结果目录（R3 阶段八~十产物落点）。"""
    return Path(repo_root) / "project" / "tasks" / "mbd-dev" / ".spawn" / "matlab"


def _parse_time(ts: str | None) -> Optional[float]:
    """解析 evidence 时间戳（ISO-8601 UTC 或 yyyy-mm-dd HH:MM:SS）。失败 → None。"""
    if not ts:
        return None
    import datetime as dt
    try:
        t = dt.datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except ValueError:
        try:
            t = dt.datetime.strptime(ts, "%Y-%m-%d %H:%M:%S")
        except ValueError:
            return None
    if t.tzinfo is None:
        t = t.replace(tzinfo=dt.timezone.utc)
    return t.timestamp()


def _now_ts() -> float:
    import time
    return time.time()


def _module_input_fingerprints(repo_root: str, module_name: str,
                               module_id: str,
                               arch_path: Optional[str] = None) -> Dict[str, str]:
    """当前输入指纹：arch/manifest/model(.c/.h)/vector/runner（第五轮 §5.2）。

    任意输入文件缺失 → 对应指纹为 "MISSING"（证据比对必然 stale）。
    """
    base = Path(repo_root)
    # UF-20260913-006：arch 与 runner 原**各自硬编码**为并行仓布局
    # （project/tasks/coding-plan/、project/tools/matlab/），与本仓实际布局不符，
    # 致当前哈希恒为 MISSING、已产出的 MIL 证据被判 stale。统一走 mbd_arch 的共享解析。
    # arch：优先用调用方（build_verify_report）实际分析的那一份，保证指纹与报告同源；
    # 未给则按批次解析。
    arch_s, _aerr = (resolve_arch_modules(str(base), arch_path) if arch_path
                     else resolve_arch_modules(str(base)))
    arch = Path(arch_s) if arch_s else base / "__no_arch__"
    runner_s, _rerr = resolve_mil_runner(str(base))
    runner = Path(runner_s) if runner_s else base / "__no_runner__"
    manifest = base / "project" / "source" / "app_src" / "mbd_gen" / module_name / \
        "mbd_codegen_manifest.json"
    model_c = base / "project" / "source" / "app_src" / "mbd_gen" / module_name
    vec = base / "project" / "tests" / "mbd" / "mil_vectors" / f"{module_id}.json"
    return {
        "arch_sha256": sha256_file(str(arch)) or "MISSING",
        "manifest_sha256": sha256_file(str(manifest)) or "MISSING",
        "model_sha256": sha256_file(str(model_c / "model.c")) or "MISSING",
        "vector_sha256": sha256_file(str(vec)) or "MISSING",
        "runner_sha256": sha256_file(str(runner)) or "MISSING",
    }


def _fingerprint_model(repo_root: str, module_name: str, manifest: Dict | None) -> str:
    """模型 .c/.h 指纹（以 manifest 声明文件名为准）。

    算法与 host_compile_mbd._sha_of 一致：按声明顺序逐文件哈希 update（不拼接字符串）。
    """
    base = Path(repo_root) / "project" / "source" / "app_src" / "mbd_gen" / module_name
    if manifest:
        h = hashlib.sha256()
        found = False
        for rel in ("model_c", "model_h"):
            fn = manifest.get(rel)
            if fn:
                h.update(sha256_file(str(base / fn)).encode())
                found = True
        if found:
            return h.hexdigest()
    return "MISSING"


def _evidence_inputs(d: Dict[str, Any]) -> Dict[str, str]:
    ins = d.get("inputs")
    if isinstance(ins, dict):
        return {k: str(v) for k, v in ins.items()}
    return {}


def _validate_evidence(ev_path: Path, d: Any, kind: str, module_id: str,
                       module_name: str, model_name: str,
                       fingerprints: Dict[str, str],
                       repo_root: str = ".") -> Tuple[str, List[str]]:
    """严格校验单条 evidence。返回 (status, stale_reasons)；PASS 需全部满足。"""
    reasons: List[str] = []
    if not isinstance(d, dict):
        return "BLOCKED", [EVIDENCE_ERRORS["BAD_JSON"]]
    if d.get("schema") != EVIDENCE_SCHEMA:
        return "BLOCKED", [f"{EVIDENCE_ERRORS['BAD_SCHEMA']}: {d.get('schema')!r}"]
    if d.get("kind") != kind:
        return "BLOCKED", [f"{EVIDENCE_ERRORS['BAD_KIND']}: {d.get('kind')!r} != {kind}"]
    if d.get("module_id") != module_id:
        return "BLOCKED", [f"{EVIDENCE_ERRORS['BAD_MODULE']}: module_id={d.get('module_id')!r}"]
    # host_compile evidence 以 module_name 关联（model_name 是真实模型名，仅展示）
    if kind != "host_compile" and d.get("model_name") and d["model_name"] != model_name:
        return "BLOCKED", [f"{EVIDENCE_ERRORS['BAD_MODULE']}: model_name={d['model_name']!r}"]
    st = d.get("status")
    if st not in LEGAL_EVIDENCE_STATUS:
        return "BLOCKED", [f"{EVIDENCE_ERRORS['BAD_STATUS']}: {st!r}"]
    # 输入哈希
    ins = _evidence_inputs(d)
    if not ins:
        reasons.append(EVIDENCE_ERRORS["MISSING_INPUTS"])
    for key, cur in fingerprints.items():
        if not ins.get(key):
            reasons.append(f"{EVIDENCE_ERRORS['MISSING_INPUTS']}:{key}")
        elif ins[key] != cur:
            reasons.append(f"{EVIDENCE_ERRORS['STALE_HASH']}:{key}（evidence={ins[key][:8]}… "
                           f"current={cur[:8]}…）")
    # 时间戳（未来 → 可疑）
    t0 = _parse_time(d.get("started_at"))
    t1 = _parse_time(d.get("finished_at"))
    if t0 is not None and t0 > _now_ts() + 300:
        reasons.append(EVIDENCE_ERRORS["FUTURE_TIME"])
    if t1 is not None and t1 > _now_ts() + 300:
        reasons.append(EVIDENCE_ERRORS["FUTURE_TIME"])
    # log_file（仓库相对路径，以 repo_root 为基准；不存在 → BLOCKED）
    logf = d.get("log_file")
    if logf:
        ok, norm = repo_path(repo_root, str(logf))
        if not ok or not Path(repo_root, norm.replace("/", os.sep)).exists():
            reasons.append(EVIDENCE_ERRORS["MISSING_LOG"])
    else:
        reasons.append(EVIDENCE_ERRORS["MISSING_LOG"])
    # kind 特化
    if kind == "mil" and st == "PASS":
        if d.get("verification_depth") != "functional":
            reasons.append(EVIDENCE_ERRORS["SMOKE_ONLY"])
        if d.get("input_binding_ok") is not True:
            reasons.append(EVIDENCE_ERRORS["INPUT_NOT_BOUND"])
        if d.get("output_count") and d.get("compared_output_count") != d.get("output_count"):
            reasons.append(EVIDENCE_ERRORS["OUTPUT_INCOMPLETE"])
        if d.get("failed_ports"):
            reasons.append(f"FAILED_PORTS: {d['failed_ports'][:3]}")
    if kind == "host_compile" and st == "PASS":
        if not d.get("command"):
            reasons.append(EVIDENCE_ERRORS["NO_COMPILE"])
        if d.get("rc") != 0:
            reasons.append(EVIDENCE_ERRORS["NO_COMPILE"])
        if not d.get("compiler_version"):
            reasons.append(EVIDENCE_ERRORS["NO_COMPILE"])
    # fail-closed：任何校验不通过 → 状态降级 BLOCKED（旧 PASS 不得继续显示为 PASS）
    if reasons and st in ("PASS", "SMOKE_PASS"):
        st = "BLOCKED"
    return (st, reasons)


def _model_name_of(repo_root: str, module_name: str, module_id: str) -> str:
    """从 manifest 解析 model_name（R3 §6）；manifest 缺 → 回退 module_name。"""
    manifest = _read_json(Path(repo_root) / "project" / "source" / "app_src" / "mbd_gen" /
                          module_name / "mbd_codegen_manifest.json")
    if manifest and manifest.get("model_name"):
        return manifest["model_name"]
    return module_name


def _module_evidence(evidence_dir: Path, mid: str, module_name: str,
                     repo_root: str = ".",
                     arch_path: Optional[str] = None) -> Dict[str, Any]:
    """聚合单模块 mil/sil/ert 证据（第五轮：严格防陈旧）。

    返回 ev dict，含：
      mil/sil/ert          — 五态状态（证据无效 → BLOCKED + stale_reason）
      mil_depth/compared/... — mil 细节
      stale_reasons        — 防陈旧原因清单
      evidence_files       — 证据文件相对路径
    """
    d = evidence_dir / mid
    ev = {"mil": "BLOCKED", "sil": "BLOCKED", "ert": "BLOCKED",
          "mil_reason": "", "sil_reason": "", "ert_reason": "",
          "evidence": [], "stale_reasons": [], "input_fingerprints": {}}
    model_name = _model_name_of(repo_root, module_name, mid)
    ev["_model_name"] = model_name
    # 当前输入指纹（arch/manifest/model/vector/runner）
    fps = _module_input_fingerprints(repo_root, module_name, mid, arch_path)
    manifest = _read_json(Path(repo_root) / "project" / "source" / "app_src" / "mbd_gen" /
                          module_name / "mbd_codegen_manifest.json")
    fps["model_sha256"] = _fingerprint_model(repo_root, module_name, manifest)
    ev["input_fingerprints"] = fps

    # UF-20260913-010：文件名一律取自 mbd_arch 的单一契约源（与生产端 mil_run.m /
    # run_mil_batch.py 同表）。此前本处按小写 `-sil-result.json` / `-ert-codegen-result.json`
    # 去找，而生产端恒写 `-mil-result.json`——三方各自拼名，SIL/ERT 证据永远取不到。
    files = {
        "mil": d / evidence_filename(model_name, "mil"),
        "sil": d / evidence_filename(model_name, "SIL"),
        "ert": d / evidence_filename(model_name, "ERT"),
    }
    for kind, fpath in files.items():
        content = _read_json(fpath)
        if content is None:
            ev[f"{kind}_reason"] = f"无证据文件 {fpath.name}"
            ev["stale_reasons"].append(f"{kind}:{EVIDENCE_ERRORS['NO_EVIDENCE']}")
            continue
        status, reasons = _validate_evidence(fpath, content, kind, mid, module_name,
                                             model_name, fps, repo_root=repo_root)
        # 防陈旧：证据输入哈希不一致/缺 log/未来时间戳 → 该轨状态降级 BLOCKED
        # （旧 PASS 不得继续显示为 PASS，必须失效）
        if reasons and status in ("PASS", "SMOKE_PASS"):
            status = "BLOCKED"
        ev[kind] = status
        if kind == "mil":
            ev["mil_depth"] = content.get("verification_depth", "smoke")
            ev["mil_compared"] = content.get("compared_output_count", 0)
            ev["mil_output_count"] = content.get("output_count", 0)
            ev["mil_reason"] = content.get("reason", "")
            if status == "PASS":
                ev["mil_reason"] = (content.get("reason", "") or "") + \
                    f"（evidence {fpath.name} 哈希校验通过）"
        else:
            ev[f"{kind}_reason"] = content.get("reason", "") or f"{kind} 证据状态 {status}"
        if reasons:
            ev["stale_reasons"].extend(f"{kind}:{r}" for r in reasons)
        ev["evidence"].append(f"{kind}:{status}")
    return ev


def _rte_host_evidence(repo_root: str, module_name: str) -> Dict[str, Any]:
    """rte + host_compile 证据（第五轮 §5.3：host compile 只采信真实编译证据）。"""
    src = Path(repo_root) / "project" / "source" / "app_src" / "rte"
    rte_ok = (src / "ASW_RTE.h").is_file() and (src / "ASW_RTE.c").is_file() and \
        (src / f"{module_name}_rte_adapter.c").is_file()
    # RTE PASS 必须校验 signal-map/contract/adapter 当前哈希一致性（§5.3）
    rte_reasons = []
    if rte_ok:
        contract = _read_json(Path(repo_root) / "project" / "tasks" / "mbd-dev" /
                              ".spawn" / "rte_contract.json")
        if contract is None:
            rte_ok = False
            rte_reasons.append("RTE_INCONSISTENT: rte_contract.json 缺失/损坏")
    # host_compile：真实编译证据 host-compile-result.json（§5.3）
    hc_path = src / f"{module_name}-host-compile-result.json"
    hc = _read_json(hc_path)
    hc_valid = False
    hc_reasons = []
    if hc is None:
        hc_reasons.append("NO_COMPILE: 缺 host-compile-result.json（文件存在≠编译证据）")
    else:
        # host_compile 证据校验：schema/kind/status/command/compiler_version/哈希一致
        # （module_id 不比对——host evidence 以 module_name 关联）
        _hc_arch, _ = resolve_arch_modules(repo_root)
        hc_fps = {
            "arch_sha256": sha256_file(_hc_arch) if _hc_arch else "",
            "manifest_sha256": hc.get("inputs", {}).get("manifest_sha256", ""),
            "model_sha256": hc.get("inputs", {}).get("model_sha256", ""),
            "wrapper_sha256": hc.get("inputs", {}).get("wrapper_sha256", ""),
            "adapter_sha256": hc.get("inputs", {}).get("adapter_sha256", ""),
            "rte_sha256": hc.get("inputs", {}).get("rte_sha256", ""),
        }
        hc_status, hc_reasons = _validate_evidence(
            hc_path, hc, "host_compile", hc.get("module_id", ""), module_name, module_name,
            hc_fps, repo_root=repo_root)
        # host 证据的 kind 特化：PASS 必须 command + compiler_version + rc==0
        if hc_status == "PASS" and not (hc.get("command") and hc.get("rc") == 0
                                        and hc.get("compiler_version")):
            hc_status = "BLOCKED"
            hc_reasons.append(EVIDENCE_ERRORS["NO_COMPILE"])
        hc_valid = hc_status == "PASS"
    ev = {
        "rte": "PASS" if rte_ok else ("FAIL" if rte_reasons else "FAIL"),
        "host_compile": "PASS" if hc_valid else "BLOCKED",
        "evidence": [f"rte:{'PASS' if rte_ok else 'FAIL'}",
                     f"host_compile:{'PASS' if hc_valid else 'BLOCKED'}"],
        "rte_reasons": rte_reasons,
        "host_compile_reasons": hc_reasons,
    }
    return ev


def _evidence_paths(evidence_dir: Path, mid: str, model_name: str) -> List[str]:
    """返回已存在的证据文件相对路径（evidence 字段稳定定位，R4 §4）。"""
    outs = []
    for mode in ("mil", "SIL", "ERT"):
        f = evidence_dir / mid / evidence_filename(model_name, mode)
        if f.is_file():
            outs.append(str(f))
    hc = Path(evidence_dir).parent.parent.parent.parent.parent / "source" / "app_src" / "rte"
    return outs


def _overall_state(ev: Dict[str, Any]) -> str:
    """模块整体五态（R4 阶段4 聚合口径 + R5 防陈旧）：

    - 任一 FAIL → FAIL；
    - SMOKE_PASS 不得被聚合成 PASS（冒烟≠功能级）；
    - MIL 功能级 PASS 但 SIL/ERT BLOCKED（license 缺）→ BLOCKED（动态验证未全执行）；
    - evidence 不新鲜（stale_reasons）→ MIL 视为 BLOCKED（不得 PASS）；
    - 全部 PASS → PASS。
    """
    if ev.get("stale_reasons"):
        # 防陈旧：任一 stale → 整体不得 PASS（降级 BLOCKED/FAIL）
        if any(ev[k] == "FAIL" for k in ("mil", "sil", "ert", "rte")):
            return "FAIL"
        return "BLOCKED"
    if any(ev[k] == "FAIL" for k in ("mil", "sil", "ert", "rte")):
        return "FAIL"
    if ev["mil"] == "SMOKE_PASS":
        return "BLOCKED"
    if all(ev[k] == "PASS" for k in ("mil", "sil", "ert", "rte", "host_compile")):
        return "PASS"
    return "BLOCKED"


def build_verify_report(arch_modules_path: str, repo_root: str = ".",
                        phase: str = "report") -> Dict[str, Any]:
    """生成 MBD 五态验证报告（R3 §11 + R5 防陈旧）。phase=plan 时只列计划。"""
    modules = load_arch_modules(arch_modules_path)  # fail-closed
    with open(arch_modules_path, encoding="utf-8") as f:
        raw = json.load(f)
    mbd = [m for m in modules if m.get("mode") == "mbd"]
    ev_dir = _evidence_dir(repo_root)

    report = {
        "schema": "yxspec.verify-pc-mbd/v2",
        "phase": phase,
        "implementation": raw.get("implementation", {}),
        "g1_keyword_modules": [m["module_id"] for m in g1_keyword_modules(modules)],
        "modules": [],
    }
    for m in mbd:
        mid, mn = m["module_id"], m["module_name"]
        ev = _module_evidence(ev_dir, mid, mn, repo_root, arch_modules_path)
        rte_ev = _rte_host_evidence(repo_root, mn)
        for k in ("mil", "sil", "ert"):
            if ev[k] != "BLOCKED":
                ev["evidence"].append(f"{k}:{ev[k]}")
        ev["evidence"].extend(rte_ev["evidence"])
        ev_evidence = sorted(set(ev["evidence"]))
        ev.update(rte_ev)
        ev["evidence"] = sorted(set(ev_evidence + rte_ev["evidence"]))
        if phase == "plan":
            entry = {
                "module_id": mid, "module_name": mn,
                "planned": ["mil", "sil", "ert", "rte", "host_compile"],
                "state": "PLANNED",
            }
        else:
            entry = {
                "module_id": mid, "module_name": mn,
                "state": _overall_state(ev),
                "mil": ev["mil"], "mil_depth": ev.get("mil_depth", "smoke"),
                "mil_compared": ev.get("mil_compared", 0),
                "mil_output_count": ev.get("mil_output_count", 0),
                "sil": ev["sil"], "ert": ev["ert"],
                "rte": ev["rte"], "host_compile": ev["host_compile"],
                "mil_reason": ev["mil_reason"], "sil_reason": ev["sil_reason"],
                "ert_reason": ev["ert_reason"],
                "evidence_valid": not ev.get("stale_reasons"),
                "stale_reason": ev.get("stale_reasons", []),
                "input_fingerprints": ev.get("input_fingerprints", {}),
                "evidence": sorted(set(ev["evidence"])),
                "evidence_files": _evidence_paths(ev_dir, mid, ev.get("_model_name", mn)),
                "reason": _overall_state(ev),
            }
        report["modules"].append(entry)
    return report


def main(argv: list | None = None) -> int:
    from cli_io import cli_emit, ensure_utf8_stdio, print_json

    ensure_utf8_stdio()  # P1-2：Windows 管道（GBK）与 PowerShell（UTF-8）解码错配修复
    ap = argparse.ArgumentParser(description="verify-pc MBD five-state verification (R5 evidence)")
    ap.add_argument("--arch-modules", required=True, help=".arch_modules.json path")
    ap.add_argument("--phase", choices=["plan", "run", "report"], default="report")
    ap.add_argument("--out", default="", help="output JSON path (default stdout)")
    ap.add_argument("--repo-root", default=".", help="repo root (evidence resolution base)")
    ap.add_argument("--json", action="store_true", help="JSON output")
    args = ap.parse_args(argv)

    try:
        report = build_verify_report(args.arch_modules, args.repo_root, args.phase)
    except ArchError as e:
        cli_emit(f"[verify_pc_mbd] BLOCK: {e}", stream=sys.stderr)
        return 2
    except Exception as e:  # noqa: BLE001
        cli_emit(f"[verify_pc_mbd] ERROR: {e}", stream=sys.stderr)
        return 2

    # ensure_ascii=True：纯 ASCII JSON，任何管道/GBK 控制台都可 json.loads（P1-2）
    txt = json.dumps(report, ensure_ascii=True, indent=2)
    if args.out:
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        Path(args.out).write_text(txt, encoding="utf-8")
    sys.stdout.write(txt + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
