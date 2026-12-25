# -*- coding: utf-8 -*-
"""anchor_gen.py — 锚点后置化：自动生成锚点的确定性底座（FB-PRD-ANCHOR-GEN-001 / K-AG1~K-AG4）。

分工（结构归脚本·语义归 AI）：
  prep_clusters   —— 脚本：收集 UNMATCHED/PENDING 条目 + domain-judge 高置信结果，
                      按 (type_code+domain, 语义 shingle) 聚类（P1 簇级生成），出簇候选 JSON；
  validate_defs   —— 脚本：AI 裁决 JSON 校验（name/keywords≥2/domain 白名单/Jaccard 防同义/零自创 ID）；
  allocate_id     —— 脚本：A-{T}-{domain}-{next_seq} 确定性分配（模板∪overlay 取 max+1）；
  apply_decisions —— 脚本：校验通过 → overlay 追加（append-only）+ anchor-gen-log 审计
                      + merged 条目 anchor_id 回填（MATCH/GEN_NEW/单条 PENDING 域占位）。

P2 降级声明：auto-anchor 条目无 params 契约，A.6 params 为尽力而为，下游以 derived_from 回读原文为准。
红线①：本模块零产品专名；域白名单/阈值全部来自配置。
"""
from __future__ import annotations
import json
import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import yaml

import source_loop

_ID_RE = re.compile(r"^A-([FPHMTR])-(\d{2})-(\d{3})$")
_SHINGLE_SIM_MIN = 0.34  # 2-gram shingle Jaccard ≥ 此值视为同簇（可配置覆盖）


# ── prep：PENDING 收集 + 簇级聚类（P1）────────────────────────────────────

def _entry_text(e: dict) -> str:
    parts = [str(e.get("title", "") or ""), str(e.get("description", "") or "")]
    for _k, p in (e.get("params") or {}).items():
        if isinstance(p, dict):
            parts.append(str(p.get("value", "") or ""))
    return source_loop.normalize(" ".join(parts))


def _shingles(text: str) -> set:
    return {text[i:i + 2] for i in range(len(text) - 1)} if len(text) > 1 else {text}


def _judge_domain_map(judge_dir: str) -> Dict[str, dict]:
    """entry_id(TMP-xxx) → {suggested_domain, confidence}（仅高置信）。"""
    out: Dict[str, dict] = {}
    jdir = Path(judge_dir)
    if not jdir.exists():
        return out
    for f in jdir.glob("*"):
        try:
            arr = json.loads(f.read_text(encoding="utf-8"))
        except Exception:
            continue
        for it in arr if isinstance(arr, list) else []:
            if float(it.get("confidence") or 0) >= 0.70 and it.get("suggested_domain") not in (None, "UNKNOWN"):
                out[str(it.get("entry_id"))] = {
                    "domain": str(it.get("suggested_domain")),
                    "confidence": float(it["confidence"]),
                }
    return out


def prep_clusters(merged_path: str, out_json: str,
                  judge_dir: str = "", min_cluster: int = 2) -> Dict[str, Any]:
    _meta, entries = source_loop.load_merged_entries(merged_path)
    jmap = _judge_domain_map(judge_dir) if judge_dir else {}
    pending = []
    for e in entries:
        aid = str(e.get("anchor_id", "")).upper()
        if aid.startswith(("UNMATCHED", "UNANCHORED", "PENDING")):
            tid = str(e.get("temp_id", ""))
            dom = (jmap.get(tid, {}) or {}).get("domain") or str(e.get("suggested_domain") or "") or "UNKNOWN"
            pending.append({"req_id": e.get("req_id", ""), "temp_id": tid,
                            "type_code": str(e.get("_type_code") or "F"),
                            "domain_hint": dom, "text": _entry_text(e)})
    # 聚类：域内 2-gram shingle Jaccard 单遍合并
    clusters: List[Dict[str, Any]] = []
    for p in pending:
        placed = False
        sh = _shingles(p["text"])
        for c in clusters:
            if c["type_code"] == p["type_code"] and c["domain_hint"] == p["domain_hint"]:
                sim = len(sh & c["_sh"]) / max(len(sh | c["_sh"]), 1)
                if sim >= _SHINGLE_SIM_MIN:
                    c["req_ids"].append(p["req_id"])
                    c["texts"].append(p["text"])   # UNIF-15 复核修复：texts 随成员追加（原恒只剩首条，AI 簇命名依据不完整）
                    c["_sh"] |= sh
                    placed = True
                    break
        if not placed:
            clusters.append({"type_code": p["type_code"], "domain_hint": p["domain_hint"],
                             "req_ids": [p["req_id"]], "_sh": set(sh), "texts": [p["text"]]})
    for c in clusters:
        c.pop("_sh")
        c["size"] = len(c["req_ids"])
        c["action_hint"] = ("CLUSTER" if c["size"] >= min_cluster else "SINGLETON")
    out = {"total_pending": len(pending), "min_cluster": min_cluster,
           "clusters": sorted(clusters, key=lambda c: -c["size"])}
    Path(out_json).parent.mkdir(parents=True, exist_ok=True)
    Path(out_json).write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    n_cluster = sum(1 for c in clusters if c["action_hint"] == "CLUSTER")
    return {"pending": len(pending), "clusters": n_cluster,
            "singletons": len(clusters) - n_cluster}


# ── validate + allocate ──────────────────────────────────────────────────

def _kw_set(keywords: List[str]) -> set:
    return {source_loop.normalize(k) for k in keywords or [] if str(k).strip()}


def _jaccard(a: set, b: set) -> float:
    return len(a & b) / len(a | b) if (a or b) else 0.0


def validate_and_allocate(decisions_json: str, anchor_index_path: str,
                          overlay_path: str, domain_whitelist: List[str],
                          sim_max_jaccard: float = 0.5) -> Dict[str, Any]:
    """校验 AI 裁决 + 确定性 ID 分配。返回 {valid: [...], errors: [...]}。"""
    idx = json.loads(Path(anchor_index_path).read_text(encoding="utf-8")).get("entries", {})
    overlay = _load_overlay(overlay_path)
    for aid, e in overlay.items():  # overlay 并入查重/序号基线
        idx.setdefault(aid, e)
    wl = {str(d).strip() for d in domain_whitelist or []}
    d = json.loads(Path(decisions_json).read_text(encoding="utf-8"))
    valid, errors = [], []
    for dec in d.get("decisions", []):
        act = str(dec.get("action", "")).upper()
        if act == "MATCH_EXISTING":
            aid = str(dec.get("anchor_id", ""))
            if aid in idx:
                valid.append({"action": "MATCH_EXISTING", "req_ids": dec.get("req_ids", []),
                              "anchor_id": aid, "rationale": dec.get("rationale", "")})
            else:
                errors.append({"decision": dec, "error": f"anchor_id 不存在: {aid}"})
        elif act == "GEN_NEW":
            name = str(dec.get("name", "")).strip()
            kws = [str(k).strip() for k in dec.get("keywords", []) if str(k).strip()]
            tc, dom = str(dec.get("type_code", "")), str(dec.get("domain", ""))
            if not name:
                errors.append({"decision": dec, "error": "name 为空"}); continue
            if len(kws) < 2:
                errors.append({"decision": dec, "error": "keywords < 2"}); continue
            if f"{tc}:{dom}" not in wl and dom not in wl:
                errors.append({"decision": dec, "error": f"domain 不在白名单: {tc}:{dom}"}); continue
            kset = _kw_set(kws)
            dup = None
            for aid2, e2 in idx.items():
                if str(e2.get("type_code")) == tc and str(e2.get("domain")) == dom:
                    if _jaccard(kset, _kw_set(e2.get("keywords") or [])) >= sim_max_jaccard:
                        dup = aid2
                        break
            if dup:
                errors.append({"decision": dec,
                               "error": f"与同域既有锚点 {dup} keywords 相似度过高（防同义重复）"})
                continue
            new_id = _allocate_id(idx, tc, dom)
            # UNIF-15 首跑修复（2026-08-31）：分配后立即登记回 idx——否则同批同域
            # 多个 GEN_NEW 全部取相同 max+1 撞号（实证：域 04 七簇全分到 A-F-04-001），
            # 且同批新锚点互不参与 Jaccard 查重。append-only 语义不受影响（idx 为本批内存态）。
            idx[new_id] = {"anchor_id": new_id, "name": name, "keywords": kws,
                           "type_code": tc, "domain": dom}
            valid.append({"action": "GEN_NEW", "req_ids": dec.get("req_ids", []),
                          "anchor_id": new_id, "name": name, "keywords": kws,
                          "type_code": tc, "domain": dom,
                          "rationale": dec.get("rationale", "")})
        elif act == "DOMAIN_PLACEHOLDER":  # P1：孤立单条仅域归属
            valid.append({"action": "DOMAIN_PLACEHOLDER",
                          "req_ids": dec.get("req_ids", []),
                          "type_code": dec.get("type_code"), "domain": dec.get("domain"),
                          "rationale": dec.get("rationale", "")})
        else:
            errors.append({"decision": dec, "error": f"未知 action: {act}"})
    return {"valid": valid, "errors": errors, "index_size": len(idx)}


def _allocate_id(idx: Dict[str, Any], tc: str, dom: str) -> str:
    mx = 0
    pat = re.compile(rf"^A-{tc}-{dom}-(\d{{3}})$")
    for aid in idx:
        m = pat.match(aid)
        if m:
            mx = max(mx, int(m.group(1)))
    return f"A-{tc}-{dom}-{mx + 1:03d}"


# ── apply：overlay 落库 + merged 回填 + 审计 ──────────────────────────────

def _load_overlay(path: str) -> Dict[str, Any]:
    p = Path(path)
    if not p.exists():
        return {}
    y = yaml.safe_load(p.read_text(encoding="utf-8")) or {}
    return y.get("anchors", {}) or {}


def apply_decisions(validated: Dict[str, Any], merged_path: str,
                    overlay_path: str, log_path: str) -> Dict[str, Any]:
    # overlay append-only
    overlay = _load_overlay(overlay_path)
    added = 0
    for v in validated["valid"]:
        if v["action"] == "GEN_NEW":
            if v["anchor_id"] in overlay:
                continue  # 幂等
            overlay[v["anchor_id"]] = {
                "anchor_id": v["anchor_id"], "name": v["name"],
                "keywords": v["keywords"], "type_code": v["type_code"],
                "domain": v["domain"], "auto_generated": True,
                "generated_at_req_ids": v["req_ids"],
            }
            added += 1
    Path(overlay_path).parent.mkdir(parents=True, exist_ok=True)
    Path(overlay_path).write_text(yaml.dump(
        {"_meta": {"append_only": True, "p2_note": "auto-anchor 条目无 params 契约，"
                   "下游以 derived_from 回读原文为准，不得依赖 A.6 params 完整性"},
         "anchors": overlay},
        allow_unicode=True, sort_keys=False), encoding="utf-8")

    # merged 回填
    _meta, entries = source_loop.load_merged_entries(merged_path)
    by_req = {e.get("req_id", ""): e for e in entries}
    assigned = {"MATCH_EXISTING": 0, "GEN_NEW": 0, "DOMAIN_PLACEHOLDER": 0}
    for v in validated["valid"]:
        aid = v.get("anchor_id") or (
            f"PENDING-{v.get('type_code')}-{str(v.get('domain') or '00')}"
            if v["action"] == "DOMAIN_PLACEHOLDER" else None)
        for rid in v.get("req_ids", []):
            e = by_req.get(rid)
            if e is not None and aid:
                e["anchor_id"] = aid
                e.setdefault("tags", []).append("[AUTO-ANCHOR]")
                assigned[v["action"]] = assigned.get(v["action"], 0) + 1
    text = Path(merged_path).read_text(encoding="utf-8")
    i = text.find("{")
    obj, end = json.JSONDecoder().raw_decode(text[i:])
    obj["entries"] = entries
    obj.setdefault("_meta", {})["anchor_gen_applied"] = assigned
    new_text = text[:i] + json.dumps(obj, ensure_ascii=False, indent=2) + text[i + end:]
    Path(merged_path).write_text(new_text, encoding="utf-8")

    # 审计日志（append-only；UNIF-14 复核清理：删除未使用的死变量 log）
    Path(log_path).parent.mkdir(parents=True, exist_ok=True)
    with open(log_path, "a", encoding="utf-8") as f:
        f.write(json.dumps({"validated": validated["valid"], "errors": validated["errors"],
                            "assigned": assigned, "overlay_added": added},
                           ensure_ascii=False) + "\n")
    return {"overlay_added": added, "assigned": assigned,
            "errors": len(validated["errors"])}
