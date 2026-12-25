#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""doc-anchor-index 策略（implement: index）—— 原始文档章节锚点预扫 → doc_anchor_index.json。

迁移自旧 pipeline.py 的 build-doc-anchor-index 子命令（旧 Step 3.1）。产物激活两个质量机制：
brief §2.1 锚点速查节（worker 逐章节扫描防漏）+ verify V29（需求来源 §章节号真实性）。
索引缺失时下游均自降级（brief 不渲染 §2.1、V29 降 warn skip），故本步产物为「强烈推荐」而非硬门。

行为：读 config.domains[*].docs[*] 声明的每个 .md 文档，扫 H1~H4 锚点并过滤非需求章节
（目录/前言/术语/修订记录等），按文档 basename 去重后落盘（documents/stats）。

cell config 的 doc_levels / filter_non_req 是**声明性键**（记录旧 doc_mapper 同源默认），
由 scripts/ops/doc_mapper.py 消费其同源常量——本 run.py 不透传，避免假配置面。

输出协议：stdout JSON（{"ok", "stats", "issues"}，UTF-8）；
退出码：0 = PASS（含 0 文档——历史项目可选步语义）；1 = FAIL（config 不可装载）。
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


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-analysis doc-anchor-index（旧 build-doc-anchor-index）")
    ap.add_argument("--config", required=True, help="swe-swr-config.yaml 路径（= 本步 io.inputs.config）")
    ap.add_argument("--out", required=True, help="doc_anchor_index.json 输出路径（= io.outputs.anchor_index）")
    args = ap.parse_args()

    result: dict = {"ok": False, "stats": {}, "issues": []}
    try:
        cfg = swr_io.load_config(Path(args.config))
    except (OSError, ValueError) as exc:
        result["issues"].append(f"config 装载失败: {exc}")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1

    doc_mapper = _load("doc_mapper")
    index = doc_mapper.build_doc_anchor_index(cfg)
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(index, ensure_ascii=False, indent=2), encoding="utf-8")

    skipped_docs = result["stats"]["declared_docs"] = sum(
        len(d.get("docs") or []) for d in cfg.get("domains") or [])
    result["stats"].update({
        "out": str(out),
        "declared_docs": skipped_docs,
        "doc_count": index["stats"]["doc_count"],
        "anchor_count": index["stats"]["anchor_count"],
    })
    if index["stats"]["doc_count"] == 0:
        result["issues"].append(
            "0 个文档扫到锚点（docs 路径不可解析或无 H1~H4 标题）——"
            "brief §2.1 将不渲染、V29 降级 skip（不阻断，可修 config 后重跑）")
    result["ok"] = True
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
