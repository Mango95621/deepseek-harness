#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mapping_shard_merge.py — 合并各分片映射结果回 mod-swr-mapping.json（swe-arch-mapping §3）。

机械合并：把各片段 mappings 写回 mapping.modules[swr_id] 的 primary/secondary/rationale。
不应用 proposal（新模块裁决权在主会话，由其分配 MOD-ID 后回填）。
冲突/完整性检测：
- SWR 重复归属（同一 SWR 出现在多片段）→ rc=2 报告
- SWR 覆盖完整性（非 skipped SWR 必须被某片覆盖）→ 缺失即报告
- proposal 跨片聚类（同名/近名 proposal 归并汇总，供主会话裁决去重）
"""
import argparse
import json
import sys
from collections import defaultdict
from pathlib import Path


def _norm_name(s):
    return (s or "").strip().lower().replace("-", "_").replace(" ", "_")


def main():
    ap = argparse.ArgumentParser(description="合并映射分片 → mod-swr-mapping.json")
    ap.add_argument("--fragments-dir", required=True, help="map-frag-*.json 所在目录")
    ap.add_argument("--mapping", required=True, help="skeleton mod-swr-mapping.json（待回填）")
    ap.add_argument("--out", required=True, help="输出 mod-swr-mapping.json")
    args = ap.parse_args()

    payload = json.loads(Path(args.mapping).read_text(encoding="utf-8"))
    modules = payload.get("modules", {})

    # 收集片段
    frag_mappings = {}  # swr_id -> {primary, secondary, rationale}
    dup_swrs = []
    proposals = []
    frag_count = 0
    for fp in sorted(Path(args.fragments_dir).glob("map-frag-*.json")):
        try:
            data = json.loads(fp.read_text(encoding="utf-8"))
        except (json.JSONDecodeError, OSError):
            continue
        frag_count += 1
        for m in data.get("mappings", []):
            sid = m.get("swr_id")
            if not sid:
                continue
            if sid in frag_mappings:
                dup_swrs.append(sid)
            frag_mappings[sid] = {
                "primary": m.get("primary"),
                "secondary": m.get("secondary") or [],
                "rationale": m.get("rationale", ""),
            }
        proposals.extend(data.get("proposals", []) or [])

    # 回填
    filled = 0
    for sid, ent in modules.items():
        if (ent or {}).get("skipped"):
            continue
        if sid in frag_mappings:
            ent["primary"] = frag_mappings[sid]["primary"]
            ent["secondary"] = frag_mappings[sid]["secondary"]
            ent["rationale"] = frag_mappings[sid]["rationale"]
            filled += 1

    # 完整性：非 skipped SWR 应全部被覆盖
    expected = {sid for sid, e in modules.items() if not (e or {}).get("skipped")}
    missing = sorted(expected - set(frag_mappings.keys()))

    # proposal 跨片聚类
    clusters = defaultdict(list)
    for p in proposals:
        clusters[_norm_name(p.get("proposal_name"))].append(p)
    dup_proposals = {k: v for k, v in clusters.items() if len(v) > 1}

    # SI-21：proposal 聚合结果持久化到 _meta.proposals——裁决者只读 mapping 即可分配
    # MOD-ID 并回填 assigned_mod_id 与对应 SWR.primary，不必回读各分片 fragment
    meta_proposals = []
    for key, items in clusters.items():
        first = items[0] or {}
        swr_ids = sorted({s for it in items for s in (it.get("swr_ids") or [])})
        src_shards = sorted({str(it.get("shard") or it.get("src_shard") or "")
                             for it in items} - {""})
        meta_proposals.append({
            "name": first.get("proposal_name") or key,
            "layer": first.get("layer"),
            "swr_ids": swr_ids,
            "src_shards": src_shards,
            "duty_hint": first.get("duty_hint") or first.get("duty") or "",
            "assigned_mod_id": None,
        })
    payload.setdefault("_meta", {})["proposals"] = meta_proposals

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")

    print("mapping_shard_merge: %d 片段，回填 %d/%d SWR → %s" % (
        frag_count, filled, len(expected), args.out))
    if dup_swrs:
        print("⚠ 重复归属 SWR %d 个：%s" % (len(dup_swrs), dup_swrs[:10]), file=sys.stderr)
    if missing:
        print("⚠ 未覆盖 SWR %d 个：%s（回退主会话串行填充 + UF）" % (len(missing), missing[:10]), file=sys.stderr)
    if proposals:
        print("ℹ proposal %d 个（跨片聚类后 %d 个唯一候选）→ 已写入 %s._meta.proposals，"
              "主会话裁决后回填 assigned_mod_id 与对应 SWR.primary" % (
                  len(proposals), len(clusters), args.out), file=sys.stderr)
        for name, items in dup_proposals.items():
            print("  ⚠ 跨片同名 proposal '%s' 出现 %d 次（去重合并）" % (name, len(items)), file=sys.stderr)
    # rc：重复或缺失为异常（主会话需介入）；仅 proposal 为正常
    rc = 1 if (dup_swrs or missing) else 0
    return rc


if __name__ == "__main__":
    sys.exit(main())
