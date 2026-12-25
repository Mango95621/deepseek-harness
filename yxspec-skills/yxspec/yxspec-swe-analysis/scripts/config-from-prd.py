#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""gen-config 策略（implement: config）—— 前置 gate 判定 + 从 PRD 自动生成 swe-swr-config.yaml 骨架 + 顺产 prd_index.json。

迁移自旧 swe-analysis pipeline.py 的 gate / gen-config 两个子命令（旧 Step 1/2）。
旧 gate 不立步：PRD 存在性 = 本步 io.inputs 门控自代（gate/check-input 模板槽），
blocking CLQ 判定 = 本 run.py rc 语义（clarify 产物缺席 = 跳过该项，非本命令实现）。

行为（与旧仓语义逐条对齐）：
  1. blocking CLQ 检查（旧 cmd_gate）：glob <clarify_root>/**/clq_index.json，存在则取首个，
     severity=blocking 且 status ∉ CLOSED_STATUSES 即 FAIL（rc=1，issues 即停步原因）。
  2. pre-clarify 自动检测（旧 PRE_CLARIFY_PATH）：存在即输出 pre_clarify_present=true（提示不阻断）。
  3. 从 PRD 生成 config 骨架（旧 config_gen.generate_config + render_config_yaml），
     落盘 <out>（覆盖幂等，派生产物）；生成后 selfcheck：domains 非空 + docs 路径可解析。
  4. 顺产 prd_index.json（旧 gen-config 内已调 parse_prd，同一份解析落盘，供 parse-prd 步新鲜度跳过
     及下游 brief/merge/verify 消费——同一 PRD 只解析一次）。

维护模式（旧 pipeline.py validate-config 子命令；非流程内动作、不立步）：
  `--mode validate-config --config <既有 config>` 深度校验既有 config（constraint_files 存在 /
  docs 路径可解析 / protocol_anchors 引用已声明 / prd_file 派生存在 / 可选 --check-prd 交叉核对），
  并打印硬编码假设清单（接入新项目时一眼可见）。

输出协议：stdout JSON（{"ok", "stats", "issues"}，UTF-8）；
退出码：0 = PASS；1 = FAIL（gate 项缺失 / selfcheck 不过 / config 校验不过，issues 即停步原因）。

本 cell 零非 stdlib 依赖：prd_parser/config_gen 随 scripts/ops 以 importlib 按 __file__ 装载；
spec_id 派生 / PRD 路径推导 / CLQ 判定走同目录 swr_io 单源（yaml 加载不经过——本步不读 config）。
"""
from __future__ import annotations

import argparse
import glob
import importlib.util
import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

_SELF = Path(__file__).resolve().parent
_OPS = _SELF / "ops" if (_SELF / "ops").is_dir() else _SELF  # ops/ 缺席 → 回退同目录平铺 vendored
sys.path.insert(0, str(_OPS))          # vendored ops（prd_parser/config_gen/swr_io 同目录平铺导入）

import swr_io  # noqa: E402  (vendored, sibling)


def _load(name: str):
    """按 __file__ 装载随 cell 的 vendored op（不依赖运行 cwd / PYTHONPATH）。"""
    spec = importlib.util.spec_from_file_location(name, _OPS / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


CLOSED_STATUSES = ("answered", "closed", "resolved", "dismissed")


def check_blocking_clq(clarify_root: str) -> tuple[list[str], dict]:
    """旧 cmd_gate 的 CLQ 项：blocking 未关闭 → fail；索引不存在 = 无澄清记录，跳过。"""
    issues: list[str] = []
    stats = {"clq_blocking_total": 0, "clq_blocking_open": 0}
    files = glob.glob(str(Path(clarify_root) / "**" / "clq_index.json"), recursive=True)
    if not files:
        return issues, stats
    try:
        data = json.loads(Path(files[0]).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        issues.append(f"CLQ 索引解析异常（警告，不阻塞）: {e}")
        return issues, stats
    items = data.get("items", []) or []
    blocking_open = [it for it in items
                     if it.get("severity") == "blocking"
                     and it.get("status") not in CLOSED_STATUSES]
    stats["clq_blocking_total"] = sum(1 for it in items if it.get("severity") == "blocking")
    stats["clq_blocking_open"] = len(blocking_open)
    if blocking_open:
        issues.append("存在 {} 条 blocking CLQ 未关闭: {}".format(
            len(blocking_open),
            ", ".join(str(it.get("clq_id", "?")) for it in blocking_open)))
    return issues, stats


def selfcheck_config(cfg: dict) -> list[str]:
    """旧 _gen_config_selfcheck：domains 非空 + docs 路径可解析（resolve_doc_path 单源）。"""
    errors: list[str] = []
    if not cfg.get("domains"):
        errors.append("config has no domains（PRD 可能无 §3.2.x 功能域标题）")
    missing: list[str] = []
    for dom in cfg.get("domains") or []:
        for doc in (dom.get("docs") or []):
            parsed = doc.get("parsed_path") or ""
            if not parsed:
                continue
            if swr_io.resolve_doc_path(parsed) is None:
                missing.append(f"{dom.get('id')}/{doc.get('name')}: {parsed}")
    if missing:
        errors.append(f"docs 路径不可解析 {len(missing)} 个: {missing[:5]}")
    return errors


def run_validate_config(args) -> int:
    """维护模式：深度校验既有 config（旧 pipeline.py validate-config 子命令）。"""
    result: dict = {"ok": False, "stats": {}, "issues": []}
    if not args.config:
        result["issues"].append("--mode validate-config 需要 --config <既有 swe-swr-config.yaml>")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1
    config_validate = _load("config_validate")
    res = config_validate.validate_config(Path(args.config), check_prd=args.check_prd,
                                          prd_index_path=Path(args.prd_index) if args.prd_index else None)
    result["issues"] = list(res["errors"])
    result["stats"] = {
        "pass": res["pass"],
        "warnings": res["warnings"],
        "summary": res["summary"],
        "hardcoded_assumptions": res["hardcoded_assumptions"],
    }
    result["ok"] = res["pass"]
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-analysis gen-config（旧 gate+gen-config；维护模式 validate-config）")
    ap.add_argument("--mode", choices=("gen-config", "validate-config"), default="gen-config",
                    help="默认 gen-config（流程内）；validate-config = 深度校验既有 config（维护模式）")
    ap.add_argument("--prd", help="PRD 文件路径（= 本步 io.inputs.prd；--mode gen-config 必填）")
    ap.add_argument("--out", help="swe-swr-config.yaml 输出路径（= io.outputs.config；--mode gen-config 必填）")
    ap.add_argument("--prd-index-out",
                    help="顺产 prd_index.json 输出路径（= io.outputs.prd_index；--mode gen-config 必填）")
    ap.add_argument("--clarify-root",
                    help="CLQ 索引探测根（glob **/clq_index.json；不存在 = 无澄清记录，跳过；--mode gen-config 必填）")
    ap.add_argument("--parsed-root",
                    help="原始文档树根（= 策略 config.parsed_root，SI-18 basename 兜底；--mode gen-config 必填）")
    ap.add_argument("--config", help="既有 swe-swr-config.yaml 路径（= io.outputs.config；--mode validate-config 必填）")
    ap.add_argument("--prd-index", help="prd_index.json 路径（--mode validate-config --check-prd 用）")
    ap.add_argument("--check-prd", action="store_true",
                    help="validate-config：额外做 PRD-ID 交叉核对（需 prd_index.json 在场）")
    args = ap.parse_args()

    if args.mode == "validate-config":
        return run_validate_config(args)

    missing_args = [k for k in ("prd", "out", "prd_index_out", "clarify_root", "parsed_root")
                    if not getattr(args, k)]
    if missing_args:
        print(json.dumps({"ok": False, "stats": {}, "issues": [
            "--mode gen-config 缺少必填参数: " + ", ".join("--" + k.replace("_", "-") for k in missing_args)]},
            ensure_ascii=False, indent=2))
        return 1

    result: dict = {"ok": False, "stats": {}, "issues": []}
    prd = Path(args.prd)
    if not prd.exists():
        result["issues"].append(f"PRD 不存在: {prd}（由 project/config/yxspec.json 的 spec_id 推导或显式传入）")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1

    issues, clq_stats = check_blocking_clq(args.clarify_root)
    result["issues"].extend(issues)
    result["stats"].update(clq_stats)
    result["stats"]["pre_clarify_present"] = swr_io.PRE_CLARIFY_PATH.exists()

    prd_parser = _load("prd_parser")
    config_gen = _load("config_gen")
    parsed = prd_parser.parse_prd(prd)          # 解析失败（无编号模式）→ 抛错由 except 收
    cfg, _ = config_gen.generate_config(prd, parsed_root=Path(args.parsed_root))
    cfg["spec_id"] = swr_io.derive_spec_id()    # 宪法派生覆盖（禁止 config 硬编码——旧黑名单 #4）

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(config_gen.render_config_yaml(cfg), encoding="utf-8")
    idx = Path(args.prd_index_out)
    idx.parent.mkdir(parents=True, exist_ok=True)
    prd_parser.save(parsed, idx)

    result["issues"].extend(selfcheck_config(cfg))
    result["stats"].update({
        "config": str(out),
        "prd_index": str(idx),
        "domains": len(cfg.get("domains") or []),
        "total_prd_ids": sum(len(d.get("prd_ids") or []) for d in cfg.get("domains") or []),
        "excluded_count": len(cfg.get("_excluded") or []),
        "dropped_docs_count": len(cfg.get("_dropped_docs") or []),
        "spec_id": cfg["spec_id"],
    })
    result["ok"] = not result["issues"]
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
