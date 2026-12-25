#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""brief-gen 策略（implement: brief）—— 每个 config 域一份 worker brief → swe-swr-brief-<domain>.md ×N。

迁移自旧 pipeline.py 的 gen-briefs 子命令（旧 Step 6）。确定性渲染（同输入同字节）；
自动注入两类最高优先级约束（存在才注入，缺失跳过——向后兼容）：
  - answered-decisions.md（clarify 导出澄清答案）
  - sw_srs_pre_clarify.md（项目手写架构级约束）
自动检测 doc_anchor_index.json（同目录 → 默认 project 路径），存在则渲染 brief §2.1
锚点速查节（Worker 防漏章节）。

行为：读 config + prd_index → 逐域渲染 brief 落盘 <out-dir>/swe-swr-brief-<domain-id>.md。

输出协议：stdout JSON（{"ok", "stats", "issues"}，UTF-8）；
退出码：0 = PASS；1 = FAIL（config/索引装载失败 / 0 域）。
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

_SELF = Path(__file__).resolve().parent
_OPS = _SELF / "ops" if (_SELF / "ops").is_dir() else _SELF  # ops/ 缺席 → 回退同目录平铺 vendored
sys.path.insert(0, str(_OPS))

import swr_io  # noqa: E402  (vendored, sibling)


def _load(name: str):
    spec = importlib.util.spec_from_file_location(name, _OPS / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def _find_anchor_index(out_dir: Path) -> dict | None:
    """doc_anchor_index 自动检测（旧 cmd_gen_briefs 候选序：out_dir 同级 → 默认 project 路径）。"""
    for cand in (out_dir / "doc_anchor_index.json",
                 Path("project/inputs/extracted/swe-swr/doc_anchor_index.json")):
        if cand.exists():
            try:
                return json.loads(cand.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
    return None


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-analysis brief-gen（旧 gen-briefs）")
    ap.add_argument("--config", required=True, help="swe-swr-config.yaml 路径（= 本步 io.inputs.config）")
    ap.add_argument("--prd-index", required=True, help="prd_index.json 路径（= 本步 io.inputs.prd_index）")
    ap.add_argument("--out-dir", required=True, help="brief 输出目录（= io.outputs.brief_dir）")
    args = ap.parse_args()

    result: dict = {"ok": False, "stats": {}, "issues": []}
    try:
        cfg = swr_io.load_config(Path(args.config))
    except (OSError, ValueError) as exc:
        result["issues"].append(f"config 装载失败: {exc}")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1
    try:
        prd_index = json.loads(Path(args.prd_index).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        result["issues"].append(f"prd_index 装载失败: {exc}（先跑 parse-prd 步）")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1
    domains = cfg.get("domains") or []
    if not domains:
        result["issues"].append("config 无 domains——无 brief 可生成")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1

    swr_io.auto_attach_pre_clarify(cfg)             # V2.6/B3：约束源存在即附加（提示不阻断）
    cfg["prd_file"] = str(swr_io.resolve_prd_path(cfg))   # 容错到真实存在的 PRD 位置
    out_dir = Path(args.out_dir)
    brief_gen = _load("brief_gen")
    anchor = _find_anchor_index(out_dir)
    # V2.20：UIUE 挂接矩阵（uiue-link 步产物，同目录）存在才渲染 §2.4；缺失 = 未接入 UIUE，零阻塞
    matrix_path = out_dir / "uiue_link_matrix.json"
    matrix = None
    if matrix_path.exists():
        try:
            matrix = json.loads(matrix_path.read_text(encoding="utf-8"))
            matrix["_path"] = matrix_path.as_posix()
        except (OSError, json.JSONDecodeError) as exc:
            result["issues"].append(f"uiue_link_matrix.json 不可读: {exc}（重跑 uiue-link 步）")
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 1
        if (matrix.get("stats") or {}).get("redispatch"):
            result["issues"].append("挂接矩阵仍有未通过任务（redispatch 非空）——回 uiue-link 步重派后再生成 brief")
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 1
    written = brief_gen.gen_all_briefs(prd_index, cfg, out_dir,
                                       prd_index.get("prd_mtime", 0),
                                       doc_anchor_index=anchor,
                                       uiue_matrix=matrix)

    empty = [w["shard_id"] for w in written if not w.get("prd_count")]
    result["ok"] = True
    result["stats"] = {
        "out_dir": str(out_dir),
        "briefs": len(written),
        "total_chars": sum(w.get("chars", 0) for w in written),
        "doc_anchor_index_loaded": anchor is not None,
        "pre_clarify_attached": bool(cfg.get("_pre_clarify_present")),
        "uiue_matrix_loaded": matrix is not None,
        "empty_domains": empty,
    }
    if empty:
        result["issues"].append(f"{len(empty)} 个域 0 条 PRD（{empty[:5]}）——检查 config.domains[*].prd_ids")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
