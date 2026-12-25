# -*- coding: utf-8 -*-
"""adjudicate.py — merge 语义裁决（FB-PRD-MASTER-001/K-15，M-05；UNIFIED V2.2 UNIF-06/08 扩展）。

结构归脚本·语义归 AI：本模块只做
  prep  —— 确定性提取裁决候选并**内联局部上下文**（UNIF-06：三类→六类切片，
           每条含条目自身 snippet；质量正确性类第 7 类走前置闸门 UNIF-09，不在此）；
  apply —— 按 AI 裁决 JSON（schema 固化）执行 MERGE/RESOLVE/KEEP_BOTH/SPLIT/ASSIGN_ANCHOR，
           derived_from 全叠加，全量落 audit；并直执行脚本自判的 auto_merge 高置信
           重复对（UNIF-08：打通 resolve_potential_dups "判而不执" 断裂点，R6）。
AI 不可用 → 不调用 apply，维持现状折叠行为（降级不阻塞）。

UNIF-06 切片清单（候选单位：条/组）：
  1 unmatched_high_confidence  归位（ASSIGN_ANCHOR）   —— domain_judge conf≥阈值 + 条目 snippet + 域锚点候选
  2 semantic_divergence_groups 拆分（SPLIT）           —— W2 守卫产物 + 折叠来源片段
  3 cross_anchor_same_values   同值裁定（MERGE/KEEP_BOTH）
  4 manual_review_dups         跨源疑似重复（MERGE/KEEP_BOTH，新）
  5 anchor_dups                锚点多义（SPLIT/KEEP_BOTH=CONFIRM，新）
  6 cross_source_conflicts     取值冲突（RESOLVE，新）+ cross_domain_dups（MERGE，新）
  （auto_merge_dups：脚本判定高置信重复，apply 直执行，不经 AI）

红线①：脚本零产品专名；裁决基准（法规>客户规格>协议>企标>基线）由 config
merge.adjudication_priority 提供（AI prompt 读取，脚本不内置领域规则）。
"""
from __future__ import annotations
import json
import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import source_loop

# ── 通用工具 ──────────────────────────────────────────────────────────────

def load_merged(path: str):
    return source_loop.load_merged_entries(path)


def _load_drift(drift_path: Optional[str]) -> Dict[str, Any]:
    """merge-drift-report 为 yaml.dump 产物（.md 后缀、YAML 内容）。失败降级空表。"""
    if not drift_path or not Path(drift_path).exists():
        return {}
    try:
        import yaml
        d = yaml.safe_load(Path(drift_path).read_text(encoding="utf-8"))
        return d if isinstance(d, dict) else {}
    except Exception:
        return {}


_DESC_MAX = 200
_PARAM_MAX = 8


def _snippet(e: dict) -> Dict[str, Any]:
    """条目瘦身快照（裁决包内联上下文；KB 级预算的单元）。"""
    params: Dict[str, Any] = {}
    for k, p in (e.get("params") or {}).items():
        if len(params) >= _PARAM_MAX:
            break
        if isinstance(p, dict):
            params[k] = {"value": str(p.get("value", ""))[:60], "unit": p.get("unit", ""),
                         "source": p.get("source", "")}
        else:
            params[k] = {"value": str(p)[:60]}
    dfs = e.get("derived_from") or []
    if isinstance(dfs, dict):
        dfs = [dfs]
    df_slim = [{"file": str(d.get("file", ""))[:80], "section": str(d.get("section", ""))[:40]}
               for d in dfs[:3] if isinstance(d, dict)]
    return {
        "req_id": e.get("req_id", ""),
        "temp_id": e.get("temp_id", ""),
        "anchor_id": e.get("anchor_id", ""),
        "title": str(e.get("title", ""))[:120],
        "description": str(e.get("description", ""))[:_DESC_MAX],
        "params": params,
        "derived_from": df_slim,
        "tags": (e.get("tags") or [])[:4],
    }


def _norm_domain(type_code: str, domain: str) -> str:
    """UNIF-06 域码归一化：'04'+type F → 'F:04'（domain_judge 输出域码与前缀分离，混用归一）。"""
    tc = str(type_code or "").strip().upper()
    dom = str(domain or "").strip().strip(":")
    if not dom:
        return ""
    if ":" in dom:  # 已归一形态
        return dom.upper() if tc == "H" else dom
    if re.fullmatch(r"\d{1,2}", dom) and tc:
        return f"{tc}:{int(dom):02d}"
    # S-2b（2026-09-24）：worker 域码第三形态 "F01"（字母+两位数字、无冒号）——
    # 旧实现直通返回 → _domain_anchor_candidates 查无候选（含伞形）→ ASSIGN_ANCHOR 全灭。
    m = re.fullmatch(r"([A-Z])0?(\d{1,2})", dom)
    if m:
        return f"{m.group(1)}:{int(m.group(2)):02d}"
    return dom


# ── prep：六类候选切片（内联上下文）───────────────────────────────────────

def _value_sig(e: dict) -> List[str]:
    sigs: List[str] = []
    for _k, p in (e.get("params") or {}).items():
        if isinstance(p, dict) and p.get("source") == "extracted":
            v = str(p.get("value", "") or "")
            if v:
                sigs.append(source_loop.normalize(v))
    return sorted(sigs)


_SAFE_ANCHOR_PREFIX = ("UNMATCHED", "UNANCHORED", "PENDING")


def _is_formal(e: dict) -> bool:
    aid = str(e.get("anchor_id", "")).upper()
    return bool(e.get("req_id")) and not aid.startswith(_SAFE_ANCHOR_PREFIX) and bool(aid)


def _domain_anchor_candidates(anchor_index_path: Optional[str], norm_domain: str,
                              limit: int = 10) -> List[Dict[str, Any]]:
    """该域锚点候选（anchor_id/name/keywords 前 5），供 ASSIGN_ANCHOR 裁决就近选锚。

    层 B（域伞形兜底）：is_umbrella 伞形锚点**始终追加在候选末尾**（不受 limit 截断），
    供 merge-judge 在具体锚点语义不匹配时 fallback ASSIGN 到域伞形。"""
    if not norm_domain or not anchor_index_path or not Path(anchor_index_path).exists():
        return []
    try:
        aidx = json.loads(Path(anchor_index_path).read_text(encoding="utf-8"))
    except Exception:
        return []
    # type-domain 双匹配（2026-09-02 修复）：norm_domain 形如 "H:07" → type=H + domain=07。
    # 旧实现只按 domain 过滤（A:07/P:07/H:07 域码碰撞），H/M/T 条目 candidates 被先载入的
    # A/P 锚点填满 limit 截断 → H-07 等硬线锚点丢失（座垫/轮动引脚漏归位）。
    if ":" in norm_domain:
        want_type, want = norm_domain.split(":", 1)
    else:
        want_type, want = "", norm_domain
    out: List[Dict[str, Any]] = []
    umbrellas: List[Dict[str, Any]] = []
    for aid, info in (aidx.get("entries") or {}).items():
        if not isinstance(info, dict):
            continue
        if str(info.get("domain", "")) != want:
            continue
        if want_type and str(info.get("type_code", "")) != want_type:
            continue  # type-domain 双匹配（域码跨 type 碰撞）
        item = {"anchor_id": aid, "name": str(info.get("name", ""))[:60],
                "keywords": [str(k) for k in (info.get("keywords") or [])[:5]]}
        if info.get("is_umbrella"):
            umbrellas.append(item)
            continue
        out.append(item)
        if len(out) >= limit:
            break
    out.extend(umbrellas)  # 伞形锚点恒在末尾兜底
    return out


def prep_candidates(merged_path: str, out_json: str,
                    unmatched_conf_min: float = 0.70,
                    drift_path: Optional[str] = None,
                    anchor_index_path: Optional[str] = None,
                    priority_hint: str = "") -> Dict[str, Any]:
    _meta, entries = load_merged(merged_path)

    # TMP entry_id → merged entry 映射（domain_judge 以 TMP-* 判定，merged 以 MERGED-* 落库）
    by_req: Dict[str, dict] = {e.get("req_id", ""): e for e in entries if isinstance(e, dict)}
    by_tmp: Dict[str, dict] = {}
    for e in entries:
        if not isinstance(e, dict):
            continue
        for tid in ([e.get("temp_id")] if e.get("temp_id") else []) + \
                   (e.get("_merged_sources") or [] if isinstance(e.get("_merged_sources"), list) else []):
            if tid:
                by_tmp[str(tid)] = e

    # 1) 跨锚点同值组：不同 anchor_id 条目 param 值集合完全一致（≥2 值）→ 疑似同内容双条
    by_sig: Dict[str, List[str]] = {}
    for e in entries:
        if not _is_formal(e):
            continue
        sig = "|".join(_value_sig(e))
        if len(_value_sig(e)) >= 2:
            by_sig.setdefault(sig, []).append(e.get("req_id", ""))
    cross_anchor: List[Dict[str, Any]] = []
    for ids in by_sig.values():
        if len(ids) >= 2 and len({i.rsplit("-", 1)[0] for i in ids}) >= 2:
            cross_anchor.append({
                "req_ids": ids,
                "anchor_ids": sorted({i.rsplit("-", 1)[0] for i in ids}),
                "entry_snippets": [_snippet(by_req[i]) for i in ids if i in by_req],
            })

    # 2) 语义折叠分歧组（merger W2 守卫产物，随 merged 透传）+ 折叠来源片段
    diverged: List[Dict[str, Any]] = []
    for e in entries:
        if isinstance(e, dict) and e.get("_suspect_semantic_divergence"):
            diverged.append({
                "req_id": e.get("req_id", ""),
                "anchor_id": e.get("anchor_id", ""),
                "titles": e.get("_merged_titles") or [],
                "entry_snippet": _snippet(e),
                "merged_sources": [str(s)[:120] for s in (e.get("_merged_sources") or [])[:6]],
            })

    # 3) 高置信 UNMATCHED（domain_judge_results 逐文件；UNIF-06：+ snippet + 域码归一 + 域锚点候选）
    import glob as _g
    high_conf: List[Dict[str, Any]] = []
    for f in _g.glob(str(Path(merged_path).parent / "domain_judge_results" / "*")):
        try:
            arr = json.loads(Path(f).read_text(encoding="utf-8"))
        except Exception:
            continue
        # S-2'（2026-09-24）：读取侧形态归一——domain-judge worker 落盘为
        # {entries, results, _meta} dict（双列表同序），旧判据仅认 list → 候选恒 0。
        if isinstance(arr, dict):
            arr = arr.get("results") or arr.get("entries") or []
        for it in arr if isinstance(arr, list) else []:
            # S-2''（2026-09-24）：confidence 键双形态（confidence / domain_confidence）
            conf = float(it.get("confidence") or it.get("domain_confidence") or 0)
            dom_raw = str(it.get("suggested_domain", "") or "")
            if conf < unmatched_conf_min or dom_raw == "UNKNOWN" or not dom_raw:
                continue
            norm = _norm_domain(it.get("domain_type_code", ""), dom_raw)
            e = by_tmp.get(str(it.get("entry_id", "")))
            high_conf.append({
                "entry_id": it.get("entry_id"),
                "req_id": (e or {}).get("req_id", ""),
                "suggested_domain": dom_raw,
                "normalized_domain": norm,
                "confidence": conf,
                "judge_reason": str(it.get("reason", ""))[:160],
                "entry_snippet": _snippet(e) if e else None,
                "domain_anchor_candidates": _domain_anchor_candidates(
                    anchor_index_path, norm),
            })

    drift = _load_drift(drift_path or str(Path(merged_path).with_name("merge-drift-report.md")))

    # 4) manual_review 疑似重复（跨源，证据不足需 AI 裁决）+ 5) auto_merge 高置信（apply 直执行）
    dup_resolutions = drift.get("dup_resolutions") or []
    manual_review: List[Dict[str, Any]] = []
    auto_merge: List[Dict[str, Any]] = []
    for r in dup_resolutions:
        if not isinstance(r, dict):
            continue
        t1, t2 = str(r.get("temp_id_1", "")), str(r.get("temp_id_2", ""))
        e1, e2 = by_tmp.get(t1), by_tmp.get(t2)
        base = {
            "temp_id_1": t1, "temp_id_2": t2,
            "req_id_1": (e1 or {}).get("req_id", ""), "req_id_2": (e2 or {}).get("req_id", ""),
            "title_similarity": r.get("title_similarity") or r.get("similarity"),
            "desc_jaccard": r.get("desc_jaccard"),
            "verdict": r.get("verdict"), "confidence": r.get("confidence"),
            "entry_snippets": [s for s in (_snippet(e1) if e1 else None,
                                           _snippet(e2) if e2 else None) if s],
            "source_files": sorted({str((e or {}).get("derived_from", "") and
                                        (next(iter((e or {}).get("derived_from") or [{ }]), {}).get("file", ""))
                                        if isinstance((e or {}).get("derived_from"), list) else "")
                                       for e in (e1, e2) if e}),
        }
        if r.get("verdict") == "auto_merge":
            auto_merge.append(base)
        elif r.get("verdict") == "manual_review":
            manual_review.append(base)

    # 6) ANCHOR-DUP 锚点多义（同锚点 ≥2 正式条目；FP-UNIQUE 口径，merge 后确定性聚合）
    by_anchor: Dict[str, List[dict]] = {}
    for e in entries:
        if _is_formal(e):
            by_anchor.setdefault(e["anchor_id"], []).append(e)
    anchor_dups: List[Dict[str, Any]] = [
        {"anchor_id": aid, "req_ids": [e.get("req_id", "") for e in group],
         "count": len(group),
         "entry_snippets": [_snippet(e) for e in group[:8]]}
        for aid, group in sorted(by_anchor.items()) if len(group) >= 2
    ]

    # 7) cross-source 取值冲突 + 跨域疑似重复（drift 透传，内联取值与源文）
    cross_source: List[Dict[str, Any]] = []
    for cc in drift.get("cross_source_conflicts") or []:
        if not isinstance(cc, dict):
            continue
        cc = dict(cc)
        vals = cc.get("values") or cc.get("entries") or []
        if isinstance(vals, list):
            cc["values"] = [v if isinstance(v, dict) else {"value": str(v)[:60]}
                            for v in vals[:6]]
        cross_source.append(cc)
    cross_domain: List[Dict[str, Any]] = []
    for cd in drift.get("cross_domain_dups") or []:
        if isinstance(cd, dict):
            cross_domain.append(cd)

    out = {
        # 老三类 key 保留（向后兼容既有消费者）
        "cross_anchor_same_values": cross_anchor,
        "semantic_divergence_groups": diverged,
        "unmatched_high_confidence": high_conf,
        # UNIF-06 新增切片
        "manual_review_dups": manual_review,
        "auto_merge_dups": auto_merge,
        "anchor_dups": anchor_dups,
        "cross_source_conflicts": cross_source,
        "cross_domain_dups": cross_domain,
        "counts": {
            "cross_anchor": len(cross_anchor), "divergence": len(diverged),
            "unmatched_high": len(high_conf), "manual_review": len(manual_review),
            "auto_merge": len(auto_merge), "anchor_dups": len(anchor_dups),
            "anchor_dup_entries": sum(a["count"] for a in anchor_dups),
            "cross_source": len(cross_source), "cross_domain": len(cross_domain),
        },
        # F-18(2026-09-16): 内联【真实裁决基准值】，不再写"由 config 提供"的指针文本。
        # 原实现是指针不是值 → 而 merge-judge agent 硬约束要求"每条 decision 必带 rationale
        # 且引用 priority_hint 中的基准条目"，UNIF-07 又禁止 worker 读取任何其它文件（含 config）
        # ⇒ worker 被要求引用一个拿不到、又不许去读的值（协议自相矛盾）。
        "adjudication_priority_hint": (
            priority_hint or
            "法规 > 客户规格 > 协议 > 企标 > 基线；通信时序以协议为准；OTA/安全取保守值"
        ),
    }
    Path(out_json).parent.mkdir(parents=True, exist_ok=True)
    Path(out_json).write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding="utf-8")
    return dict(out["counts"])


# ── apply：裁决执行（UNIF-08：+temp_id 索引 +auto_merge 直执行 +CONFIRM）──

def _merge_into(winner: dict, loser: dict, tag: str = "[RESOLVED: adjudication-merge]") -> None:
    """U-07（FB-PRD-REGR-CONS-001/REV-002 §3.7）：MERGE 执行器无损化，与 merger.py
    无损原则（_collapse_to_unique / _assert_collapse_lossless）对齐：
      ① loser temp_id 必进 winner._merged_from_ids（溯源不断链——PRD 核心职责=提取+来源追溯）；
      ② params 冲突值进 _value_alternatives（禁止 setdefault 静默丢值）；
      ③ description / acceptance_criteria 语义差异登记 OI（禁止静默扁平）；
      ④ derived_from 全叠加（原行为保留）。"""
    # ① 溯源：loser temp_id（及 req_id 兜底）进 winner._merged_from_ids
    lid = str(loser.get("temp_id") or loser.get("req_id") or "")
    if lid:
        mf = winner.setdefault("_merged_from_ids", [])
        if lid not in mf:
            mf.append(lid)
    # ② params：冲突值进 _value_alternatives（带 _from 溯源），不再 setdefault 静默丢弃
    for k, p in (loser.get("params") or {}).items():
        wp = (winner.get("params") or {}).get(k)
        if wp is None:
            winner.setdefault("params", {})[k] = p
            continue
        if isinstance(wp, dict) and isinstance(p, dict):
            if str(wp.get("value")) != str(p.get("value")):
                alts = wp.setdefault("_value_alternatives", [])
                alt = {"value": p.get("value"), "_from": lid}
                if p.get("unit") and not wp.get("unit"):
                    wp["unit"] = p.get("unit")
                if alt not in alts:
                    alts.append(alt)
        elif str(wp) != str(p):
            alts = wp.setdefault("_value_alternatives", []) if isinstance(wp, dict) else None
            if alts is not None and {"value": p, "_from": lid} not in alts:
                alts.append({"value": p, "_from": lid})
    # ③ 语义差异登记 OI：loser 描述/判据与 winner 不同 → OI 留痕，禁止静默扁平
    for fld in ("description", "acceptance_criteria"):
        lv, wv = str(loser.get(fld, "") or "").strip(), str(winner.get(fld, "") or "").strip()
        if lv and lv != wv:
            oi = winner.setdefault("open_issues", [])
            rec = {"oi_id": f"OI-MERGE-{lid}-{fld}",
                   "reason": f"MERGE 吸收 {lid} 的 {fld} 语义差异（U-07 无损留痕）",
                   "loser_text": lv[:200]}
            if rec not in oi:
                oi.append(rec)
    # ④ derived_from 全叠加
    wdf = winner.get("derived_from")
    ldf = loser.get("derived_from")
    if isinstance(wdf, list) and isinstance(ldf, list):
        for d in ldf:
            if d not in wdf:
                wdf.append(d)
    elif isinstance(wdf, dict) and isinstance(ldf, dict):
        winner["derived_from"] = [wdf, ldf]
    tags = winner.setdefault("tags", [])
    tags.append(tag)


def _split_alloc_seq(origin: dict, sub_index: int, by_rid: dict,
                     used_by_split: Optional[set] = None) -> str:
    """U-05：SPLIT 子条目独立编号分配（禁止 -S 后缀——正文/A.6 正则口径不兼容）。

    在原条目 base 序号后寻找空档：REQ-F-130002 拆 2 条 → 子0 复用原 ID，
    子1 分配同 fc 内未占用序号（seq+1 起，撞号递增），保证 req_id 全局唯一。
    used_by_split：同批已分配 ID（同批多子条目防撞号）。
    """
    rid = str(origin.get("req_id", ""))
    m = re.match(r"(REQ-[FPHMTR]-(\d{2}))(\d{4})$", rid)
    if not m:
        # MERGED 占位条目（未转正式编号）：保持占位体系，后缀 -N{idx}（子0 复用原
        # ID 无后缀），apply 收尾由 _assign_final_req_ids 统一转正式编号
        return f"{rid}-N{sub_index + 1}" if sub_index else rid
    if sub_index == 0:
        # 子0 复用原 ID（origin remove 后编号即空出，追溯链延续）
        return rid
    prefix, fc, seq = m.group(1), m.group(2), int(m.group(3))
    taken = set(used_by_split or set())
    taken.discard(seq)  # 子0 复用原 ID，其 seq 对子1+ 可作为空档起点
    for known in by_rid:
        km = re.match(r"REQ-[FPHMTR]-(\d{2})(\d{4})$", str(known))
        if km and km.group(1) == fc:
            taken.add(int(km.group(2)))
    cand = seq
    while cand in taken:
        cand += 1
    return f"{prefix}{cand:04d}"


def apply_adjudication(merged_path: str, adjudication_json: str,
                       out_merged: str, out_audit: str,
                       prep_json: Optional[str] = None,
                       auto_apply_dups: bool = True) -> Dict[str, Any]:
    _meta, entries = load_merged(merged_path)
    by_rid = {e.get("req_id", ""): e for e in entries}
    by_tmp: Dict[str, dict] = {}
    for e in entries:
        if isinstance(e, dict) and e.get("temp_id"):
            by_tmp[str(e["temp_id"])] = e

    # ── 层 A 归位（2026-09-02）：ASSIGN_ANCHOR 后按 anchor_index 回填 _type_code/_domain/req_id ──
    # 根因：splice 渲染按 _type_code+_domain 分组（render_blocks.render_sec32_f），不看 anchor_id；
    # 旧 ASSIGN 只改 anchor_id → _domain 仍 UNKNOWN → 归 §3.2.22「未锚定」+ MERGED 占位 ID。
    _aidx_map: Dict[str, dict] = {}
    _aidx_p = Path(merged_path).parent / "anchor_index.json"
    if _aidx_p.exists():
        try:
            _aidx_map = {aid: info for aid, info in
                         (json.loads(_aidx_p.read_text(encoding="utf-8")).get("entries") or {}).items()
                         if isinstance(info, dict)}
        except Exception:
            _aidx_map = {}
    _used_seq: Dict[Tuple[str, str], int] = {}  # (type, domain) → 已分配最大 seq

    def _bucket_max_seq(tc: str, dom: str) -> int:
        pat = re.compile(rf"^MERGED-{tc}-{re.escape(dom)}-(\d{{3}})$")
        mx = 0
        for ent in entries:
            m = pat.match(str(ent.get("req_id", "") or ""))
            if m:
                mx = max(mx, int(m.group(1)))
        mx = max(mx, _used_seq.get((tc, dom), 0))
        return mx

    def _rehome(e: dict, anchor_id: str) -> Optional[str]:
        """ASSIGN_ANCHOR 归位：锚点 type/domain 回填 + req_id 换目标桶无碰撞新序。"""
        info = _aidx_map.get(anchor_id)
        if not info:
            return "anchor-not-in-index"
        tc = str(info.get("type_code", "") or "")
        dom = str(info.get("domain", "") or "")
        if not tc or not dom:
            return "anchor-no-domain"
        e["anchor_id"] = anchor_id
        e["_type_code"] = tc
        e["_domain"] = dom
        nxt = _bucket_max_seq(tc, dom) + 1
        _used_seq[(tc, dom)] = nxt
        old_rid = str(e.get("req_id", "") or "")
        e["req_id"] = f"MERGED-{tc}-{dom}-{nxt:03d}"
        # 清理陈旧标记（UNMATCHED/U-CHECK/ANCHOR-ASSIGNED 与归位后状态矛盾）
        old_tags = list(e.get("tags") or [])
        e["tags"] = [t for t in old_tags
                     if t != "UNMATCHED" and not str(t).startswith("[U-CHECK")
                     and not str(t).startswith("[ANCHOR-ASSIGNED")]
        e["tags"].append(f"[REHOMED: {anchor_id} → {tc}:{dom}]")
        # 更新索引映射（后续裁决可用新 req_id）
        if old_rid:
            by_rid.pop(old_rid, None)
        by_rid[e["req_id"]] = e
        return None

    def _resolve(d: dict) -> Optional[dict]:
        """裁决目标可给 req_id（MERGED-*）或 temp_id（TMP-*）。"""
        for k in ("req_id", "winner_req_id", "loser_req_id"):
            v = str(d.get(k, "") or "")
            if v in by_rid:
                return by_rid[v]
        for k in ("req_id", "winner_req_id", "loser_req_id", "temp_id"):
            v = str(d.get(k, "") or "")
            if v in by_tmp:
                return by_tmp[v]
        return None

    applied = {"MERGE": 0, "RESOLVE": 0, "KEEP_BOTH": 0, "SPLIT": 0,
               "ASSIGN_ANCHOR": 0, "AUTO_MERGE": 0}
    audit: List[Dict[str, Any]] = []

    # R6：脚本自判 auto_merge 高置信重复对直执行（derived_from 叠加保溯源，audit 可回滚）
    if auto_apply_dups and prep_json and Path(prep_json).exists():
        try:
            prep = json.loads(Path(prep_json).read_text(encoding="utf-8"))
        except Exception:
            prep = {}
        for pair in prep.get("auto_merge_dups") or []:
            w = by_rid.get(str(pair.get("req_id_1", ""))) or by_tmp.get(str(pair.get("temp_id_1", "")))
            l = by_rid.get(str(pair.get("req_id_2", ""))) or by_tmp.get(str(pair.get("temp_id_2", "")))
            rec = {"decision": {"action": "AUTO_MERGE", "pair": [pair.get("temp_id_1"),
                                                                 pair.get("temp_id_2")]},
                   "status": "skipped"}
            try:
                if w and l and w is not l:
                    _merge_into(w, l, "[RESOLVED: auto-merge dup_resolutions]")
                    entries.remove(l)
                    applied["AUTO_MERGE"] += 1
                    rec["status"] = "applied"
            except Exception as ex:
                rec["status"] = f"error:{ex}"
            audit.append(rec)

    decisions = json.loads(Path(adjudication_json).read_text(encoding="utf-8"))
    for d in decisions.get("decisions", []):
        act = str(d.get("action", "")).upper()
        rec = {"decision": d, "status": "skipped"}
        try:
            if act == "MERGE":
                w, l = (by_rid.get(d.get("winner_req_id")) or by_tmp.get(str(d.get("winner_req_id") or ""))), \
                       (by_rid.get(d.get("loser_req_id")) or by_tmp.get(str(d.get("loser_req_id") or "")))
                if w and l and w is not l:
                    _merge_into(w, l)
                    entries.remove(l)
                    applied["MERGE"] += 1
                    rec["status"] = "applied"
            elif act == "RESOLVE":
                e = _resolve(d)
                pk = d.get("param")
                p = (e or {}).get("params", {}).get(pk) if e else None
                if p is not None and d.get("winner_value") is not None:
                    old = p.get("value")
                    p["value"] = d.get("winner_value")
                    p.setdefault("_value_alternatives", [])
                    if old and old != d.get("winner_value"):
                        p["_value_alternatives"].append(old)
                    applied["RESOLVE"] += 1
                    rec["status"] = "applied"
            elif act in ("KEEP_BOTH", "CONFIRM"):  # CONFIRM=确认锚点多义合法（KEEP_BOTH 同义）
                tgt = d.get("req_ids") or ([d.get("req_id")] if d.get("req_id") else [])
                for rid in tgt:
                    e = by_rid.get(rid) or by_tmp.get(str(rid))
                    if e is not None:
                        e.setdefault("tags", []).append("[ADJUDICATED: keep-both/confirm]")
                applied["KEEP_BOTH"] += 1
                rec["status"] = "applied"
            elif act == "SPLIT":
                # U-05（FB-PRD-REGR-CONS-001/P0-1）：SPLIT 执行器防深拷贝损坏——
                # 旧行为：sub_entries 仅 title+params 时机械深拷贝原条目全文 →
                # 18 base ID 产出 35 个 -S 变体（描述雷同/名称错位，重跑必复现）。
                # 新行为：sub_entries 缺独立 description 或 acceptance_criteria →
                # 拒绝拆分（status=rejected-sub-entry-incomplete），登记 OI 保持原条目。
                # 拆分编号改用独立序号 REQ-{tc}-{fc}{seq}（见 _split_alloc_seq），
                # 禁止 -S 后缀（正文/A.6 正则口径不兼容，追溯断裂）。
                e = _resolve(d)
                if e:
                    subs = d.get("sub_entries", []) or []
                    bad = [i for i, sub in enumerate(subs)
                           if not (str(sub.get("description", "")).strip()
                                   and str(sub.get("acceptance_criteria", "")).strip())]
                    if bad:
                        rec["status"] = (
                            "rejected-sub-entry-incomplete:"
                            f"sub_entries[{','.join(map(str, bad))}] 缺独立 description/"
                            "acceptance_criteria——禁止机械复制原条目（U-05），请 merge-judge "
                            "补全子条目语义或改判 KEEP_BOTH；已登记 OI")
                        _oi = e.setdefault("open_issues", [])
                        _oi.append({"oi_id": f"OI-SPLIT-REJECTED-{d.get('req_id', '?')}",
                                    "reason": "SPLIT 被拒：子条目缺独立语义（U-05 防深拷贝损坏）",
                                    "action": "merge-judge 补全或改判 KEEP_BOTH"})
                    else:
                        _used_by_split: set = set()  # 同批子条目防撞号（存 int seq）
                        for i, sub in enumerate(subs):
                            ne = json.loads(json.dumps(e, ensure_ascii=False))
                            ne["req_id"] = _split_alloc_seq(e, i, by_rid, _used_by_split)
                            _m = re.match(r"REQ-[FPHMTR]-(\d{2})(\d{4})$", ne["req_id"])
                            if _m:
                                _used_by_split.add(int(_m.group(2)))
                            ne["title"] = sub.get("title") or e.get("title")
                            ne["description"] = str(sub.get("description", "")).strip()
                            ne["acceptance_criteria"] = str(sub.get("acceptance_criteria", "")).strip()
                            if sub.get("params"):
                                ne["params"] = sub["params"]
                            ne.setdefault("tags", []).append("[SPLIT: adjudication]")
                            ne["derived_from"] = json.loads(json.dumps(
                                e.get("derived_from"), ensure_ascii=False)) \
                                if not isinstance(e.get("derived_from"), (list, dict)) \
                                else json.loads(json.dumps(e.get("derived_from"), ensure_ascii=False))
                            entries.append(ne)
                        if d.get("remove_origin", True):
                            entries.remove(e)
                        applied["SPLIT"] += 1
                        rec["status"] = "applied"
            elif act == "ASSIGN_ANCHOR":
                e = _resolve(d)
                if e and d.get("anchor_id"):
                    err = _rehome(e, d["anchor_id"])  # 层 A：锚点归位 + type/domain/req_id 回填
                    if err:
                        rec["status"] = f"rehome-skipped:{err}"
                    else:
                        applied["ASSIGN_ANCHOR"] += 1
                        rec["status"] = "applied"
        except Exception as ex:  # 单条失败不影响整体
            rec["status"] = f"error:{ex}"
        audit.append(rec)

    # 重写 merged（保持原文件结构：_meta + entries JSON 嵌入）
    text = Path(merged_path).read_text(encoding="utf-8")
    i = text.find("{")
    dec = json.JSONDecoder()
    obj, end = dec.raw_decode(text[i:])
    obj["entries"] = entries
    obj.setdefault("_meta", {})["adjudication_applied"] = applied
    new_text = text[:i] + json.dumps(obj, ensure_ascii=False, indent=2) + text[i + end:]
    Path(out_merged).parent.mkdir(parents=True, exist_ok=True)
    Path(out_merged).write_text(new_text, encoding="utf-8")
    Path(out_audit).parent.mkdir(parents=True, exist_ok=True)
    Path(out_audit).write_text(json.dumps({"applied": applied, "audit": audit},
                                          ensure_ascii=False, indent=1), encoding="utf-8")
    return {"applied": applied, "total_decisions": len(audit),
            "entries_after": len(entries)}
