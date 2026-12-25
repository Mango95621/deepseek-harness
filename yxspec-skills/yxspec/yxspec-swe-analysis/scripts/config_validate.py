#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""config_validate.py — swe-swr-config.yaml 深度校验（旧 pipeline.py cmd_validate_config 迁移）。

源语义（teamai yxspec-swe-analysis pipeline.py validate-config 子命令）逐条保留：
  1. config.constraint_files[*] 存在于磁盘
  2. config.domains[*].docs[*] 的 parsed_path/raw_path 可解析（swr_io.resolve_doc_path 单源）
  3. config.protocol_anchors.{codes,terms}[*].doc 已在某个 domains[*].docs[*].name 中声明
  4. （可选 --check-prd）每个域的 prd_ids 都能在 prd_index.json 的 entries 中找到
  5. config.prd_file 派生路径存在
并输出 HARDCODED_ASSUMPTIONS：流水线**未**完全配置化的部分集中在清单里，接入新项目时一眼可见。

本文件自包含（stdlib + 同目录 swr_io），不 import core、不依赖 cwd 之外的状态。
"""
from __future__ import annotations

import json
from pathlib import Path

from swr_io import load_config, resolve_doc_path, resolve_prd_path

# ---------------------------------------------------------------------------
# 硬编码假设清单（源 pipeline.py HARDCODED_ASSUMPTIONS 原文保留；路径类条目按新架构改指）
# ---------------------------------------------------------------------------
HARDCODED_ASSUMPTIONS = [
    ("中文 SWR 字段名",
     "verifier.py FIELDS 写死 15 个中文字段（功能描述/输入信息/...）；merger / "
     "worker_prompt / partial_io 中正则全靠这些字符串匹配。换字段名（含改英文）须改代码。"),
    ("中文章节结构（第 1~8 章）",
     "merger.py build_preamble/build_chapter 写死 8 章中文标题与编号；"
     "verifier V12/V16/V17 也基于此匹配。换章节结构须同改 merger + verifier。"),
    ("中文关键词字典（SAFE_KW / LEGAL_KW / NAIVE_KW）",
     "brief_gen.py（ASIL 推断）+ verifier.py（V15 反臆造扫描）两处独立硬编码。"
     "英文 PRD 或非汽车行业项目这些列表不适用。"),
    ("SWR-ID 格式 `{SPEC_ID}-SWR-{CAT}-\\d{4}`",
     "partial_io.py SWR_HEADER_RE + verifier.py 校验正则；类别集合 "
     "{FUN,IF,SAF,PERF,RES} 和 4 位序号硬编码。改格式须改两处正则。"),
    ("目录路径假设",
     "默认假设项目根含 project/inputs/{parsed,raw,baselines,clarify,extracted}、"
     "project/specs/prd/、project/specs/sw-srs/。swr_io.PRE_CLARIFY_PATH 与各策略 "
     "config 的 *_root 键都基于这些假设。不同目录结构须改策略 config（已集中到各 cell config）。"),
    ("中文 worker prompt 模板",
     "worker_prompt.py WORKER_PROMPT_TPL 全中文（行为指令 + C1~C25 自检引用）；"
     "英文 PRD 项目需整体翻译。"),
]


def validate_config(config_path: Path, *, check_prd: bool = False,
                    prd_index_path: Path | None = None) -> dict:
    """深度校验 config；返回 {pass, errors, warnings, summary, hardcoded_assumptions}。"""
    cfg = load_config(Path(config_path))
    errors: list[str] = []
    warnings: list[str] = []

    # 1) constraint_files 存在
    for f in cfg.get("constraint_files", []) or []:
        if not Path(f).exists():
            errors.append(f"constraint_file missing: {f}")

    # 2) docs 路径可解析 + 收集已声明文档名
    declared_names: set[str] = set()
    for dom in cfg.get("domains", []) or []:
        for doc in dom.get("docs", []) or []:
            name = (doc.get("name") or "").strip()
            if not name:
                errors.append(f"{dom.get('id', '?')}: docs[] has entry with empty name")
                continue
            declared_names.add(name)
            parsed = doc.get("parsed_path") or doc.get("raw_path")
            if not parsed:
                errors.append(f"{dom.get('id', '?')}/{name}: neither parsed_path nor raw_path set")
                continue
            if resolve_doc_path(parsed) is None:
                errors.append(f"{dom.get('id', '?')}/{name}: file not found ({parsed})")

    # 3) protocol_anchors 引用的文档须已声明
    pa = cfg.get("protocol_anchors") or {}
    for kind in ("codes", "terms"):
        for key, info in (pa.get(kind) or {}).items():
            doc = (info or {}).get("doc")
            if not doc:
                errors.append(f"protocol_anchors.{kind}.{key}: missing doc")
                continue
            if doc not in declared_names:
                errors.append(
                    f"protocol_anchors.{kind}.{key}: doc '{doc}' not declared in "
                    f"any domains[*].docs[*].name")

    # 4) 可选：PRD-ID 交叉核对（--check-prd 且 prd_index.json 在场）
    if check_prd:
        idx_path = Path(prd_index_path) if prd_index_path else \
            Path("project/inputs/extracted/swe-swr/prd_index.json")
        if not idx_path.exists():
            warnings.append(
                "--check-prd: prd_index.json not found; run `parse-prd` first to enable")
        else:
            with open(idx_path, encoding="utf-8") as fh:
                idx = json.load(fh)
            prd_ids_real = {e.get("prd_id") for e in idx.get("entries", []) or []}
            for dom in cfg.get("domains", []) or []:
                for pid in dom.get("prd_ids", []) or []:
                    if pid not in prd_ids_real:
                        errors.append(
                            f"{dom.get('id', '?')}: prd_id '{pid}' not found in PRD")

    # 5) prd_file 派生路径存在
    prd_file = cfg.get("prd_file")
    if prd_file and not resolve_prd_path(cfg).exists():
        errors.append(f"prd_file missing: {prd_file}")

    ok = len(errors) == 0
    return {
        "pass": ok,
        "errors": errors,
        "warnings": warnings,
        "summary": {
            "declared_docs": len(declared_names),
            "protocol_anchor_codes": len(pa.get("codes") or {}),
            "protocol_anchor_terms": len(pa.get("terms") or {}),
            "domains": len(cfg.get("domains", []) or []),
        },
        "hardcoded_assumptions": [
            {"area": area, "note": note} for area, note in HARDCODED_ASSUMPTIONS
        ],
    }
