"""gap_registry.py — 统一 Gap 注册表（V1.0）。

所有管线阶段（F0/F1/F4/Merge/Extract）发现的无法自动修复的 gap，
统一写入此注册表，由 splice 步骤统一注入 PRD A.2 开放问题。

原则：零丢弃 —— 任何 gap 要么自动修复，要么进入 A.2 OI 追溯。
"""

from __future__ import annotations
import json
import os
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def load_registry(registry_path: str) -> Dict[str, Any]:
    """加载 gap 注册表，不存在时返回空结构。"""
    if os.path.exists(registry_path):
        with open(registry_path, "r", encoding="utf-8") as f:
            return json.load(f)
    return {"_meta": {"created_at": _now(), "version": "1.0"}, "gaps": []}


def save_registry(registry: Dict[str, Any], registry_path: str) -> None:
    """保存 gap 注册表。"""
    registry["_meta"]["updated_at"] = _now()
    registry["_meta"]["total_gaps"] = len(registry.get("gaps", []))
    Path(registry_path).parent.mkdir(parents=True, exist_ok=True)
    with open(registry_path, "w", encoding="utf-8") as f:
        json.dump(registry, f, ensure_ascii=False, indent=2)


def add_gap(
    registry_path: str,
    source: str,
    title: str,
    description: str,
    severity: str = "P2",
    suggestion: str = "",
    related_fingerprint: str = "",
    related_req_id: str = "",
) -> str:
    """向注册表追加一条 gap。

    Args:
        registry_path: gap_registry.json 路径
        source: 来源阶段（F0/F1/F4/MERGE/EXTRACT/GENERATE）
        title: 简短标题（≤80 字）
        description: 详细描述（≤200 字）
        severity: P1/P2/P3
        suggestion: 建议修复方向
        related_fingerprint: 关联的指纹
        related_req_id: 关联的 REQ-ID

    Returns:
        gap_id（如 GAP-001）
    """
    registry = load_registry(registry_path)
    gaps = registry.get("gaps", [])

    # 去重：同 source + 同 title 不重复添加
    for g in gaps:
        if g.get("source") == source and g.get("title") == title:
            return g["gap_id"]

    gap_id = f"GAP-{len(gaps) + 1:03d}"
    gap = {
        "gap_id": gap_id,
        "source": source,
        "title": title[:80],
        "description": description[:200],
        "severity": severity,
        "suggestion": suggestion[:200],
        "related_fingerprint": related_fingerprint,
        "related_req_id": related_req_id,
        "detected_at": _now(),
    }
    gaps.append(gap)
    registry["gaps"] = gaps
    save_registry(registry, registry_path)
    return gap_id


def add_gaps_batch(
    registry_path: str,
    gap_list: List[Dict[str, str]],
) -> List[str]:
    """批量添加 gap，返回 gap_id 列表。"""
    ids = []
    for g in gap_list:
        gid = add_gap(
            registry_path=registry_path,
            source=g.get("source", "UNKNOWN"),
            title=g.get("title", ""),
            description=g.get("description", ""),
            severity=g.get("severity", "P2"),
            suggestion=g.get("suggestion", ""),
            related_fingerprint=g.get("related_fingerprint", ""),
            related_req_id=g.get("related_req_id", ""),
        )
        ids.append(gid)
    return ids


def get_gaps_for_oi(registry_path: str) -> List[Dict[str, Any]]:
    """获取所有 gap，转换为 OI 注入格式。

    Returns:
        [{oi_id, title, description, severity, source, req_id, suggestion}]
    """
    registry = load_registry(registry_path)
    gaps = registry.get("gaps", [])
    result = []
    for i, g in enumerate(gaps):
        result.append({
            "oi_id": f"OI-GAP-{i + 1:03d}",
            "title": f"[{g['source']}] {g['title']}",
            "description": g["description"],
            "severity": g.get("severity", "P2"),
            "source": g.get("source", ""),
            "req_id": g.get("related_req_id", ""),
            "suggestion": g.get("suggestion", ""),
        })
    return result


def has_gaps(registry_path: str) -> bool:
    """检查是否有未解决的 gap。"""
    registry = load_registry(registry_path)
    return len(registry.get("gaps", [])) > 0


def get_summary(registry_path: str) -> Dict[str, Any]:
    """获取 gap 摘要统计。"""
    registry = load_registry(registry_path)
    gaps = registry.get("gaps", [])
    by_source = {}
    by_severity = {"P1": 0, "P2": 0, "P3": 0}
    for g in gaps:
        src = g.get("source", "UNKNOWN")
        by_source[src] = by_source.get(src, 0) + 1
        sev = g.get("severity", "P2")
        by_severity[sev] = by_severity.get(sev, 0) + 1
    return {
        "total": len(gaps),
        "by_source": by_source,
        "by_severity": by_severity,
    }
