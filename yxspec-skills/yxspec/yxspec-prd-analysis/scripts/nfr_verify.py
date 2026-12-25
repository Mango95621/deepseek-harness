# -*- coding: utf-8 -*-
"""nfr_verify.py — Block D NFR 语义渲染回验门（FB-PRD-MASTER-001/K-16，M-07）。

AI（generate-worker Block D）输出的 §4~§8 行必须过本门：
  ① 数值/标识符零新增零改写——条目 params（source=extracted）每个值的 quant/ident
     token 必须在成文（规格值列+验收准则列）中命中（与 source_loop 同口径）；
  ② REQ-ID/优先级列与 merged 一致（以 merged 为准重建）；
  ③ 来源/知识库ID 列强制由脚本从 scripted 渲染行重建（AI 不可触碰）。
失败行回退 scripted 渲染行（行级回退，保证不劣于现状）。
红线①：纯脚本，无 AI、无产品专名。
"""
from __future__ import annotations
import re
from typing import Any, Dict, List, Tuple

_ROW_RE = re.compile(r"^\|\s*((?:REQ|MERGED)-[PHMTR]-[A-Za-z0-9\-]+)\s*\|")


def _split_row(line: str) -> List[str]:
    return [c.strip() for c in line.strip().strip("|").split("|")]


def _is_unanchored(e: dict) -> bool:
    aid = str(e.get("anchor_id", ""))
    return aid.upper().startswith("UNMATCHED") or aid.upper().startswith("UNANCHORED")


def _entry_params_tokens(e: dict) -> List[List[str]]:
    """条目各 param 值的 [quant+ident tokens] 集合（source_loop 同口径）。"""
    import source_loop
    out = []
    for _k, p in (e.get("params") or {}).items():
        if not isinstance(p, dict) or str(p.get("source", "")) != "extracted":
            continue
        v = str(p.get("value", "") or "")
        if not v or source_loop._PLACEHOLDER_RE.search(v):
            continue
        toks = source_loop._value_tokens(v)
        out.append(toks["quant"] + toks["ident"])
    return out


def verify_and_merge_block_d(block_d_text: str, merged_entries: List[dict],
                             scripted_nfr_md: str) -> Tuple[str, Dict[str, Any]]:
    """校验 worker Block D 并与 scripted 行合成最终 §4~§8。

    Returns:
        (final_nfr_md, stats)
        stats: {total, worker_rows, verified, fallback: [{req_id, reason}], missing: [req_id]}
    """
    merged_map = {e.get("req_id", ""): e for e in merged_entries
                  if e.get("_type_code") in ("P", "H", "M", "T", "R")
                  and not _is_unanchored(e)}

    # scripted 行账本：req_id → (整行, cells)
    scripted_rows: Dict[str, Tuple[str, List[str]]] = {}
    for ln in scripted_nfr_md.splitlines():
        m = _ROW_RE.match(ln)
        if m:
            scripted_rows[m.group(1)] = (ln, _split_row(ln))

    worker_rows: Dict[str, List[str]] = {}
    for ln in block_d_text.splitlines():
        m = _ROW_RE.match(ln)
        if m:
            worker_rows[m.group(1)] = _split_row(ln)

    import source_loop
    stats: Dict[str, Any] = {"total": len(merged_map), "worker_rows": len(worker_rows),
                             "verified": 0, "fallback": [], "missing": []}
    rebuilt: Dict[str, str] = {}
    for rid, entry in merged_map.items():
        sc = scripted_rows.get(rid)
        if sc is None:
            stats["missing"].append(rid)
            continue
        wr = worker_rows.get(rid)
        if wr is None or len(wr) < 5:
            stats["fallback"].append({"req_id": rid, "reason": "row-missing-or-malformed"})
            continue
        composed = source_loop.normalize("|".join([wr[2] if len(wr) > 2 else "",
                                                   wr[4] if len(wr) > 4 else ""]))
        composed = composed.replace("|", "")
        ok = True
        reason = ""
        for toks in _entry_params_tokens(entry):
            missing_toks = [t for t in toks if not any(t in bv for bv in (composed, composed.replace("|", "")))]
            if missing_toks:
                ok = False
                reason = f"token-miss:{','.join(missing_toks[:3])}"
                break
        if not ok:
            stats["fallback"].append({"req_id": rid, "reason": reason})
            continue
        # 合成：REQ-ID/优先级/来源/知识库ID 取 scripted 权威列，语义列取 worker
        sc_cells = sc[1]
        new_cells = list(wr)
        if len(new_cells) < 7:
            stats["fallback"].append({"req_id": rid, "reason": "cell-count<7"})
            continue
        new_cells[0] = rid
        if len(sc_cells) >= 7:
            new_cells[3] = sc_cells[3]            # 优先级权威
            new_cells[5] = sc_cells[5]            # 来源列脚本重建
            new_cells[6] = sc_cells[6]            # 知识库ID
        rebuilt[rid] = "| " + " | ".join(new_cells) + " |"
        stats["verified"] += 1

    # 逐行替换 scripted 输出中的对应行
    out_lines: List[str] = []
    for ln in scripted_nfr_md.splitlines():
        m = _ROW_RE.match(ln)
        if m and m.group(1) in rebuilt:
            out_lines.append(rebuilt[m.group(1)])
        else:
            out_lines.append(ln)
    return "\n".join(out_lines), stats
