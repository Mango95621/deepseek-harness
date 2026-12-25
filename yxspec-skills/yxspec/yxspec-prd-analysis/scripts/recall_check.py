"""recall_check.py — W8(2026-08-18): 功能召回基线测试（golden set）。

对产物 PRD 逐条跑 golden-claims.yaml 断言（确定性匹配，零 LLM 依赖），
输出召回率报告。断言三类：
  1. 存在性断言：expect_keywords_any 任一关键词在期望 type 章节窗口命中
  2. 位置断言：expect_type 限定 F/P/H/M/T/R 章（AGPS 被吸收到 P 类时 F 断言报 miss）
  3. 豁免断言：waived: true + waiver_reason（人工裁决 out-of-scope，miss 不计但留痕）

背景（2026-08-18 回归）：17 项偏差中 DIRECT_CMD/N_BMS 多包/AGPS-F/SOS 等"静默丢失"
均无法被结构校验（verify 4/4）发现——所有既有验证都不测功能召回。本命令是防
"整改自伤"（如 R10-④ skip_data_tables 副作用）的唯一手段。

用法:
    python3 recall_check.py --prd project/specs/prd/prd-xxx.md \
        --claims project/config/golden-claims.yaml \
        --report project/inputs/extracted/prd/recall-report.json

退出码: 非 waived miss > 0 → 1（供 sign-off P3 / CI 消费）；--no-strict → 恒 0。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional

import yaml


# type_code → PRD 章节标题正则（与 verifier.check_gq GQ-2 的章节格式兼容）
_TYPE_CHAPTER_PATTERNS = {
    "F": r"^#\s*第3章",
    "P": r"^#\s*第4章",
    "H": r"^#\s*第5章",
    "M": r"^#\s*第6章",
    "T": r"^#\s*第7章",
    "R": r"^#\s*第8章",
}

_CHAPTER_SPLIT_RE = re.compile(r"^#\s*第\d+章.*$", re.MULTILINE)


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def split_type_windows(prd_text: str) -> Dict[str, str]:
    """把 PRD 全文按『第N章』切成 type 窗口。

    Returns:
        {"F": "第3章全文", ..., "_full": 全文}
        无法切分（无章节标题）时所有 type 都指向 _full（降级，报告中标注）。
    """
    windows: Dict[str, str] = {"_full": prd_text}
    marks = list(_CHAPTER_SPLIT_RE.finditer(prd_text))
    if not marks:
        return windows
    segments: List[str] = []
    for i, m in enumerate(marks):
        start = m.start()
        end = marks[i + 1].start() if i + 1 < len(marks) else len(prd_text)
        segments.append(prd_text[start:end])
    for tc, pat in _TYPE_CHAPTER_PATTERNS.items():
        for seg in segments:
            if re.match(pat, seg.strip().split("\n", 1)[0], re.M) or re.search(pat, seg[:60]):
                windows[tc] = seg
                break
    return windows


def check_claim(claim: Dict[str, Any], windows: Dict[str, str]) -> Dict[str, Any]:
    """跑单条断言，返回 {id, status: HIT|MISS|WAIVED|SKIP, hit_at, detail}。

    匹配语义（确定性）：
      - expect_keywords_any: 任一关键词在期望窗口命中 → HIT
      - expect_keywords_all: 全部命中才算 HIT（与 any 互斥，同时给以 all 为准）
      - expect_type: F/P/H/M/T/R → 只在该章窗口搜；缺省/unknown → 全文搜
      - case_sensitive: 缺省 False（AGPS/agps 等价；0x 码不区分大小写）
    """
    cid = str(claim.get("id", "?"))
    desc = str(claim.get("desc", ""))
    expect_type = str(claim.get("expect_type", "") or "").strip().upper()
    kw_any = [str(k) for k in (claim.get("expect_keywords_any") or [])]
    kw_all = [str(k) for k in (claim.get("expect_keywords_all") or [])]
    severity = str(claim.get("severity", "P2"))

    result: Dict[str, Any] = {
        "id": cid, "desc": desc, "severity": severity,
        "expect_type": expect_type or "ANY",
        "status": "SKIP", "hit_at": "", "detail": "",
    }

    if claim.get("waived"):
        result["status"] = "WAIVED"
        result["detail"] = f"人工豁免: {claim.get('waiver_reason', '')}"
        return result

    if not kw_any and not kw_all:
        result["detail"] = "断言无关键词（expect_keywords_any/all 至少一项）"
        return result

    # 窗口选择：expect_type 指定且窗口存在 → 该章；否则全文
    if expect_type in _TYPE_CHAPTER_PATTERNS and expect_type in windows:
        window = windows[expect_type]
        scope = f"第{_TYPE_CHAPTER_PATTERNS[expect_type]}"
    else:
        window = windows["_full"]
        scope = "全文"

    flags = 0 if claim.get("case_sensitive") else re.IGNORECASE

    def _find(kw: str) -> Optional[int]:
        try:
            m = re.search(re.escape(kw), window, flags)
        except re.error:
            m = None
        return m.start() if m else None

    hits: List[str] = []
    misses: List[str] = []
    for kw in (kw_any or kw_all):
        pos = _find(kw)
        if pos is not None:
            hits.append(kw)
        else:
            misses.append(kw)

    if kw_all:
        ok = not misses
    else:
        ok = bool(hits)

    if ok:
        result["status"] = "HIT"
        result["hit_at"] = ",".join(hits[:3])
        result["detail"] = f"{scope} 命中: {hits[:3]}"
    else:
        result["status"] = "MISS"
        result["detail"] = f"{scope} 未命中: {misses[:3]}"
    return result


def run_recall_check(
    prd_path: str,
    claims_path: str,
    report_path: Optional[str] = None,
) -> Dict[str, Any]:
    """执行召回断言全集，输出报告。

    Returns:
        {claims_total, hit, miss, waived, skip, misses: [...], report_path}
    """
    if not os.path.exists(prd_path):
        raise FileNotFoundError(f"PRD 不存在: {prd_path}")
    if not os.path.exists(claims_path):
        raise FileNotFoundError(
            f"golden-claims 不存在: {claims_path} — 首轮项目请先建断言集（见 recall_check.py 模块注释）")

    prd_text = Path(prd_path).read_text(encoding="utf-8", errors="ignore")
    data = yaml.safe_load(Path(claims_path).read_text(encoding="utf-8")) or {}
    claims = data.get("claims", []) or []

    windows = split_type_windows(prd_text)
    degraded = len(windows) == 1  # 只有 _full → 章节切分失败，位置断言降级为全文

    results = [check_claim(c, windows) for c in claims]
    hit = sum(1 for r in results if r["status"] == "HIT")
    miss = [r for r in results if r["status"] == "MISS"]
    waived = sum(1 for r in results if r["status"] == "WAIVED")
    skip = sum(1 for r in results if r["status"] == "SKIP")

    # 源文档版本漂移提示：claims 里声明 source_version 时与 PRD 变更履历比对（尽力而为）
    summary = {
        "generated_at": _now(),
        "prd_path": prd_path,
        "claims_path": claims_path,
        "claims_total": len(claims),
        "hit": hit,
        "miss": len(miss),
        "waived": waived,
        "skip": skip,
        "recall_rate": round(hit / len(claims) * 100, 1) if claims else 0.0,
        "window_degraded": degraded,
        "misses": [
            {"id": m["id"], "desc": m["desc"], "severity": m["severity"],
             "expect_type": m["expect_type"], "detail": m["detail"]}
            for m in miss
        ],
        "results": results,
    }

    print("=" * 60)
    print("PRD Recall Check (golden set) — W8")
    print("=" * 60)
    print(f"  PRD: {prd_path}")
    print(f"  claims: {len(claims)}  HIT {hit} / MISS {len(miss)} / WAIVED {waived} / SKIP {skip}")
    print(f"  recall rate: {summary['recall_rate']}%{'  [窗口降级:全文匹配]' if degraded else ''}")
    if miss:
        print("  !! MISS 清单:")
        for m in miss:
            print(f"    [{m['severity']}] {m['id']} {m['desc'][:60]} ({m['detail'][:60]})")

    if report_path:
        Path(report_path).parent.mkdir(parents=True, exist_ok=True)
        Path(report_path).write_text(
            json.dumps(summary, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"  → report: {report_path}")

    return summary


def main() -> int:
    parser = argparse.ArgumentParser(description="W8: 功能召回基线测试（golden set）")
    parser.add_argument("--prd", required=True, help="产物 PRD 路径")
    parser.add_argument("--claims", default="project/config/golden-claims.yaml",
                        help="golden 断言集 YAML 路径")
    parser.add_argument("--report", default=None, help="报告 JSON 输出路径（缺省 extracted_dir 下）")
    parser.add_argument("--no-strict", action="store_true",
                        help="miss 不影响退出码（默认 miss>0 → rc 1）")
    args = parser.parse_args()

    report = args.report
    if not report:
        report = os.path.join("project", "inputs", "extracted", "prd", "recall-report.json")

    summary = run_recall_check(args.prd, args.claims, report)
    hard_miss = sum(1 for m in summary["misses"])
    if hard_miss and not args.no_strict:
        print(f"\n[RECALL] {hard_miss} 条断言 MISS — 召回不达标（可裁决后 waived 或修复）")
        return 1
    print("\n[RECALL] OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
