#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""registry/five-source run.py —— registry 步 5 源门控 + validation 三项判定 + CR 链尾探测（仅 stdlib）。

收编旧 .claude/scripts/gate_arch_if.py 的 --gate registry 判定（IF-INDEX + sw-shared-types 存在）与
旧 controller §2 的 5 源存在性门控（test -s 链，任一缺失拒绝生成）；validation 三项的机械对账
（旧 rules/registry-build.md §validation）收编为 --mode validate。

  --mode entry      前置门禁（--gate registry 判定 + 5 源按序检查）：
                    rc=0 放行；rc=2 前置缺失（停步回 index-types）；rc=7 5 源缺失（拒绝生成，stderr 列缺谁）。
  --mode validate   validation 三项对账（对 contract-registry-build 的产物 JSON 跑；零阻塞语义由调用方
                    按下述 rc 处置——partial 不是失败）：
                    rc=0 三项全过（status=pass）；
                    rc=1 有缺项（status=partial：module_catalog 集合对账 / DSC 完整性 / API 白名单总数）；
                    rc=2 产物缺失/损坏。
  --mode cr-probe   CR 链尾收尾探测：glob cr-*/cr-*-impact.md 读 frontmatter status，
                    pending 清单 → rc=0 且 pending_count>0（需收尾）；无 stub / 全 done → rc=0 且
                    pending_count=0（自跳）；输出判定留痕写 --out（post 可检）。

零 DEFAULT 路径参数（required=True）；UTF-8 输出；--json 吐计数。
"""
from __future__ import annotations

import argparse
import glob
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import scan_arch as _scan  # noqa: E402


def _load_json(p: Path):
    return json.loads(p.read_text(encoding="utf-8"))


def _emit(payload: dict, as_json: bool) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8")
        except Exception:  # noqa: BLE001
            pass
    if as_json:
        print(json.dumps(payload, ensure_ascii=False))
    return 0


def _fm_status(path: str) -> str:
    try:
        with open(path, "r", encoding="utf-8") as f:
            head = f.read(2048)
    except OSError:
        return "pending"
    if not head.startswith("---"):
        return "pending"
    end = head.find("\n---", 3)
    block = head[3:end if end > 0 else len(head)]
    for line in block.splitlines():
        if line.strip().startswith("status:"):
            val = line.split(":", 1)[1].strip().strip("\"'")
            return val or "pending"
    return "pending"


def _read_frontmatter(path: str) -> dict:
    try:
        with open(path, "r", encoding="utf-8") as f:
            head = f.read(4096)
    except OSError:
        return {}
    if not head.startswith("---"):
        return {}
    end = head.find("\n---", 3)
    block = head[3:end if end > 0 else len(head)]
    fm = {}
    for line in block.splitlines():
        if ":" in line:
            k, _, v = line.partition(":")
            fm[k.strip()] = v.strip().strip("\"'")
    return fm


# ─────────────────────────────────────────────────────────────────────────────
# mode=entry —— 5 源存在性门控（--gate registry 判定 + 按序缺失检查）
# ─────────────────────────────────────────────────────────────────────────────
def _entry(a) -> int:
    # ① --gate registry 判定（IF-INDEX 与 sw-shared-types 存在）
    if_index = sorted(glob.glob(a.if_index_glob))
    if not if_index:
        print(f"[registry] BLOCK：前置产物缺失：无 {a.if_index_glob}（先执行 index-types 步）", file=sys.stderr)
        return 2
    if not Path(a.shared_types).is_file():
        print(f"[registry] BLOCK：前置产物缺失：{a.shared_types}（先执行 index-types 步）", file=sys.stderr)
        return 2
    # ② 5 源按序存在性（任一缺失拒绝生成，旧 exit 7 语义）
    five = [
        ("SW-ARCH", a.sw_arch),
        ("mod-swr-mapping.json", a.mapping),
        ("sw-arch-if-contract.json", a.if_contract),
        ("sw-if-{spec}-index.md", if_index[0]),
        ("sw-shared-types.md", a.shared_types),
    ]
    missing = [(label, p) for label, p in five if not (Path(p).is_file() and Path(p).stat().st_size > 0)]
    if missing:
        for label, p in missing:
            print(f"FAIL:missing {label} ({Path(p).as_posix()})", file=sys.stderr)
        return 7
    return _emit({"ok": True, "mode": "entry", "if_index": Path(if_index[0]).as_posix()}, a.json)


# ─────────────────────────────────────────────────────────────────────────────
# mode=validate —— validation 三项（partial 不是失败，是带条件通过）
# ─────────────────────────────────────────────────────────────────────────────
def _validate(a) -> int:
    p = Path(a.registry)
    if not p.is_file():
        print(f"[registry] FAIL:missing {p.as_posix()}", file=sys.stderr)
        return 2
    try:
        reg = _load_json(p)
    except (ValueError, OSError) as e:
        print(f"[registry] registry JSON 解析失败 {e}", file=sys.stderr)
        return 2

    errs = []

    # ① module_catalog 对账：registry.module_catalog ⊆ mapping.module_catalog ⊆ contract.modules
    reg_cat = set(reg.get("module_catalog") or {})
    mapping = _load_json(Path(a.mapping)) if Path(a.mapping).is_file() else {}
    contract = _load_json(Path(a.if_contract)) if Path(a.if_contract).is_file() else {}
    map_cat = set((mapping.get("module_catalog") or {}).keys())
    con_ids = {m.get("module_id") for m in contract.get("modules") or [] if m.get("module_id")}
    if not reg_cat:
        errs.append("module_catalog 为空")
    if reg_cat - map_cat:
        errs.append(f"module_catalog ⊄ mapping.module_catalog（多出 {sorted(reg_cat - map_cat)[:5]}）")
    if map_cat != con_ids:
        errs.append(f"mapping.module_catalog ≠ contract.modules（mapping 多 {sorted(map_cat - con_ids)[:5]}，"
                    f"contract 多 {sorted(con_ids - map_cat)[:5]}）")

    # ② DSC 完整性：dsc_contract[] 非空
    dsc = reg.get("dsc_contract") or []
    if not dsc:
        errs.append("dsc_contract 为空（SW-ARCH 缺 yxspec:table:dsc 或提取失败）")

    # ③ API 白名单：allowed 类接口总数 == IF-INDEX interface_action ∈ {retain,evolve,new} 行数
    # interface_contract 结构（scan_arch 两种形态）：dict{provider: [api,...]}（legacy）或 list[api]；
    # api 内 call_permission 挂在 quality 子对象（_api_quality）。
    # retain 占位 stub（scan_arch 为保留 caller 信息生成：function=空、derived_from=依赖表）
    # 不是 API 行，不入白名单计数——否则含 retain 模块的项目该门恒 partial（计数口径缺陷）。
    ic = reg.get("interface_contract") or {}
    if isinstance(ic, dict):
        entries = [api for apis in ic.values() for api in (apis or [])]
    else:
        entries = list(ic)

    def _perm(e: dict) -> str:
        q = e.get("quality") or {}
        return q.get("call_permission") or e.get("call_permission") or ""

    def _is_stub(e: dict) -> bool:
        return not str(e.get("function") or "").strip()

    allowed = [e for e in entries if _perm(e) == "allowed" and not _is_stub(e)]
    stub_count = sum(1 for e in entries if _perm(e) == "allowed" and _is_stub(e))
    idx_text = ""
    idx_files = sorted(glob.glob(a.if_index_glob))
    if idx_files:
        idx_text = Path(idx_files[0]).read_text(encoding="utf-8", errors="ignore")
    import re
    idx_rows = re.findall(r"^\|\s*\S+\s*\|\s*MOD-\d+\s*\|\s*(retain|evolve|new)\s*\|", idx_text, re.M)
    if idx_rows and len(allowed) != len(idx_rows):
        errs.append(f"API 白名单总数 {len(allowed)} != IF-INDEX 动作行数 {len(idx_rows)}")

    # ④ UI 业务契约：仅当 registry 登记 ref 或显式传入时启用。UI 失败 rc=1（阻断受影响模块），
    # 既有 validation 三项缺项仍保持 partial/rc=0 语义，两者不互相改写。
    ref = reg.get("ui_business_contract_ref")
    ui_arg = getattr(a, "ui_business_contract", None)
    ui_required = bool(ref) or bool(ui_arg)
    ui_errs = []
    ui_status = "not_configured"
    ui_elig_status = "not_configured"
    ui_blocked = []
    if ui_required:
        workspace_root = Path(getattr(a, "workspace_root", ".") or ".").resolve()
        ref = ref if isinstance(ref, dict) else {}
        contract_path = None
        ref_path = ref.get("path")
        if not ref_path:
            ui_errs.append("ui_business_contract_ref.path 缺失")
        else:
            contract_path = Path(ref_path)
            if not contract_path.is_absolute():
                contract_path = workspace_root / contract_path
            if not contract_path.is_file():
                ui_errs.append(f"UI 业务契约不存在: {contract_path.as_posix()}")
        if ui_arg:
            arg_path = Path(ui_arg)
            if not arg_path.is_absolute():
                arg_path = workspace_root / arg_path
            if contract_path and arg_path.resolve() != contract_path.resolve():
                ui_errs.append("--ui-business-contract 与 registry.ui_business_contract_ref.path 不一致")
            if contract_path is None:
                contract_path = arg_path
        ui_contract = None
        if contract_path and contract_path.is_file():
            try:
                ui_contract = _load_json(contract_path)
            except (ValueError, OSError) as exc:
                ui_errs.append(f"UI 业务契约 JSON 解析失败: {exc}")
            if isinstance(ui_contract, dict):
                actual_sha = _scan._ui_sha256(contract_path)
                if not ref.get("sha256"):
                    ui_errs.append("ui_business_contract_ref.sha256 缺失")
                elif actual_sha != ref["sha256"]:
                    ui_errs.append("UI 业务契约 sha256 与 registry ref 不一致（契约源已漂移）")
                if ui_contract.get("schema") != _scan.UI_BUSINESS_CONTRACT_SCHEMA:
                    ui_errs.append(f"UI 业务契约 schema={ui_contract.get('schema')} 不受支持")
                if ref.get("schema") and ui_contract.get("schema") != ref["schema"]:
                    ui_errs.append("UI 业务契约 schema 与 registry ref 不一致")
                if ref.get("spec_id") and ui_contract.get("spec_id") != ref["spec_id"]:
                    ui_errs.append("UI 业务契约 spec_id 与 registry ref 不一致")
                if ui_contract.get("status") not in ("frozen", "approved") or not ref.get("frozen"):
                    ui_errs.append("UI 业务契约未冻结（status 必须为 frozen/approved 且 ref.frozen=true）")
                ui_result = _scan._ui_validate_contract(
                    ui_contract, reg_cat, idx_text, workspace_root,
                    public_api_counts={
                        "if_index_action_rows": len(idx_rows),
                        "allowed_apis": len(allowed),
                    },
                    contract_path=str(contract_path),
                )
                ui_errs.extend(f"{e.get('type')}: {e.get('message')}" for e in ui_result["errors"])
                ui_elig_status = ui_result["module_eligibility_status"]
                ui_blocked = sorted(
                    mid for mid, item in ui_result["module_eligibility"].items()
                    if item.get("status") == "blocked")
                reg_catalog = reg.get("module_catalog") or {}
                for mid, computed in ui_result["module_eligibility"].items():
                    registered = (reg_catalog.get(mid) or {}).get("ui_consumption_eligibility")
                    if not isinstance(registered, dict):
                        ui_errs.append(f"module_catalog.{mid}.ui_consumption_eligibility 缺失")
                    elif registered.get("status") != computed.get("status"):
                        ui_errs.append(
                            f"{mid} UI 消费资格 registry={registered.get('status')} "
                            f"实际={computed.get('status')}")
                if ref.get("validation_status") != ui_result["status"]:
                    ui_errs.append("ui_business_contract_ref.validation_status 与复算结果不一致")
                if ref.get("module_eligibility_status") != ui_result["module_eligibility_status"]:
                    ui_errs.append("ui_business_contract_ref.module_eligibility_status 与复算结果不一致")
        ui_status = "pass" if not ui_errs else "fail"

    status = "pass" if not errs else "partial"
    if ui_errs:
        print("[registry] UI 业务契约校验失败（受影响模块阻断；rc=1）：", file=sys.stderr)
        for e in ui_errs:
            print(f"  - {e}", file=sys.stderr)
    payload = {"ok": not ui_errs, "mode": "validate", "validation_status": status,
               "errors": errs, "module_catalog": len(reg_cat),
               "dsc_entries": len(dsc), "allowed_apis": len(allowed),
               "allowed_api_stubs": stub_count,
               "if_index_action_rows": len(idx_rows),
               "ui_validation_status": ui_status,
               "ui_errors": ui_errs,
               "ui_module_eligibility_status": ui_elig_status,
               "ui_blocked_modules": ui_blocked}
    if errs:
        print("[registry] validation 缺项（→ status=partial + UF(registry_validation_partial) + continue；"
              "拦截下沉到下游 swe-coding-plan Gate Check）：", file=sys.stderr)
        for e in errs:
            print(f"  - {e}", file=sys.stderr)
    if ui_errs:
        _emit(payload, a.json)
        return 1
    return _emit(payload, a.json)


# ─────────────────────────────────────────────────────────────────────────────
# mode=cr-probe —— CR 链尾收尾探测（pending stub 清单）
# ─────────────────────────────────────────────────────────────────────────────
def _cr_probe(a) -> int:
    specs = Path(a.specs_dir)
    stubs = []
    if specs.is_dir():
        for d in sorted(specs.glob("cr-*")):
            for fp in sorted(d.glob("cr-*-impact.md")):
                fm = _read_frontmatter(str(fp))
                stubs.append({"cr_id": fm.get("cr_id") or d.name, "stage": fm.get("stage") or "sw-arch",
                              "path": str(fp), "status": _fm_status(str(fp))})
    pending = [s for s in stubs if s["status"] != "done"]
    done = [s for s in stubs if s["status"] == "done"]
    payload = {"ok": True, "mode": "cr-probe", "pending": pending, "pending_count": len(pending),
               "done_count": len(done), "skip": len(pending) == 0}
    if a.out:
        outp = Path(a.out)
        outp.parent.mkdir(parents=True, exist_ok=True)
        outp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        payload["out"] = str(outp)
    return _emit(payload, a.json)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="registry-run", description=__doc__)
    ap.add_argument("--mode", required=True, choices=["entry", "validate", "cr-probe"])
    ap.add_argument("--if-index-glob", default=None,
                    help="IF-INDEX glob（= <cell.config.if_index_glob>）")
    ap.add_argument("--shared-types", default=None, help="sw-shared-types.md（= <cell.config.shared_types>）")
    ap.add_argument("--sw-arch", default=None, help="SW-ARCH md（--mode entry 必填）")
    ap.add_argument("--mapping", default=None, help="mod-swr-mapping.json（--mode entry/validate 必填）")
    ap.add_argument("--if-contract", default=None, help="sw-arch-if-contract.json（--mode entry/validate 必填）")
    ap.add_argument("--registry", default=None, help="registry 产物 JSON（--mode validate 必填）")
    ap.add_argument("--ui-business-contract", default=None,
                    help="UI 业务契约 JSON（可选；registry 含 ui_business_contract_ref 时自动校验，"
                         "失败 rc=1）")
    ap.add_argument("--workspace-root", default=".", help="workspace 根（解析契约 path/source_root）")
    ap.add_argument("--specs-dir", default=None, help="CR stub 所在 specs 目录（--mode cr-probe 必填）")
    ap.add_argument("--out", default=None, help="判定留痕落点（--mode cr-probe 可选）")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)

    if args.mode == "entry":
        for req, val in (("if-index-glob", args.if_index_glob), ("shared-types", args.shared_types),
                         ("sw-arch", args.sw_arch), ("mapping", args.mapping),
                         ("if-contract", args.if_contract)):
            if not val:
                print(f"[registry] 用法错误：--mode entry 需要 --{req}", file=sys.stderr)
                return 2
        return _entry(args)
    if args.mode == "validate":
        for req, val in (("registry", args.registry), ("mapping", args.mapping),
                         ("if-contract", args.if_contract), ("if-index-glob", args.if_index_glob)):
            if not val:
                print(f"[registry] 用法错误：--mode validate 需要 --{req}", file=sys.stderr)
                return 2
        return _validate(args)
    # cr-probe
    if not args.specs_dir:
        print("[registry] 用法错误：--mode cr-probe 需要 --specs-dir", file=sys.stderr)
        return 2
    return _cr_probe(args)


if __name__ == "__main__":
    sys.exit(main())
