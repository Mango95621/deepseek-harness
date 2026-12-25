#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""readiness 策略（provides: readiness_report）—— 三类资产就绪盘点 + 工具链/SOR 可达性。

旧子流程 A（`--asset=inventory`）的机械半：逐项检查并产出报告，**不生成任何资产**。
判定结果只进报告与 warnings，不设停步（就绪盘点是信息动作，不是门控）。

自包含：仅标准库。路径全部 required 收参（零硬编码）。产物 = 人读报告 + 机读 JSON 摘要（同一次扫描两半）。
退出码：0 完成。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass


def emit(obj: dict, rc: int = 0) -> int:
    print(json.dumps(obj, ensure_ascii=False, default=str))
    return rc


def _dir_stats(path: Path) -> dict:
    if not path.exists():
        return {"path": str(path), "exists": False, "kind": "missing", "count": 0}
    if path.is_file():
        return {"path": str(path), "exists": True, "kind": "file",
                "count": 1, "bytes": path.stat().st_size}
    files = [p for p in path.rglob("*") if p.is_file()]
    return {"path": str(path), "exists": True, "kind": "dir", "count": len(files),
            "bytes": sum(p.stat().st_size for p in files)}


def _read_head(path: Path, lines: int = 40) -> list[str]:
    """读文件头若干行（头部生成依据登记情况检查用）；读不动返回空表（自足降级）。"""
    try:
        with path.open(encoding="utf-8", errors="replace") as fh:
            out = []
            for _ in range(lines):
                line = fh.readline()
                if not line:
                    break
                out.append(line.rstrip("\n"))
            return out
    except OSError:
        return []


def _mapping_pairs_status(path: Path) -> dict:
    """已升格/初稿映射对台账的规模与裁决状态（文本计数，不解析 markdown 结构）。"""
    if not path.is_file():
        return {"path": str(path), "exists": False, "pair_ids": [],
                "approved": 0, "decided": 0, "note": "台账不存在 = 尚未完成 DP-1 首轮裁决"}
    text = path.read_text(encoding="utf-8", errors="replace")
    ids: list[str] = []
    for m in re.finditer(r"\bMP-(\d{1,4})\b", text):
        pid = f"MP-{m.group(1)}"
        if pid not in ids:
            ids.append(pid)
    approved = len(re.findall(r"\bapproved\b", text, re.IGNORECASE))
    rejected = len(re.findall(r"\brejected\b", text, re.IGNORECASE))
    return {"path": str(path), "exists": True, "pair_ids": sorted(ids),
            "pair_count": len(ids), "approved": approved, "rejected": rejected,
            "decided": approved + rejected,
            "note": "approved/rejected 计数为文本出现次数（含表头说明），仅作规模参考"}


def _count_files(root: Path, patterns: tuple[str, ...]) -> list[str]:
    if not root.is_dir():
        return []
    hits: list[str] = []
    for pat in patterns:
        hits.extend(p.as_posix() for p in sorted(root.rglob(pat)) if p.is_file())
    return sorted(set(hits))


def _table(rows: list[tuple[str, ...]], header: tuple[str, ...]) -> list[str]:
    out = ["| " + " | ".join(header) + " |",
           "|" + "|".join("---" for _ in header) + "|"]
    out += ["| " + " | ".join(str(c) for c in r) + " |" for r in rows]
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="readiness", description="三类资产就绪盘点（不生成资产）")
    ap.add_argument("--workspace-root", default=".")
    ap.add_argument("--scope", required=True, help="preflight 落盘的 scope.json（路径与 pending 唯一来源）")
    ap.add_argument("--tp-dir", required=True)
    ap.add_argument("--raw-dir", required=True)
    ap.add_argument("--protocols-dir", required=True)
    ap.add_argument("--parsed-dir", required=True)
    ap.add_argument("--auto-test-root", required=True)
    ap.add_argument("--clarify-dir", required=True)
    ap.add_argument("--report", required=True, help="人读盘点报告落点")
    ap.add_argument("--summary", required=True, help="机读摘要 JSON 落点")
    args = ap.parse_args(argv)

    ws = Path(args.workspace_root).resolve()
    scope = json.loads((ws / args.scope).read_text(encoding="utf-8-sig"))
    tp_dir = ws / args.tp_dir

    # ── ① 三类资产存在性 + 规模 + 头部生成依据登记情况 ─────────────────────
    cap_api_path = tp_dir / "peripheral_skill_capability_api.md"
    step_cap_path = tp_dir / "step_capability.md"
    ledgers = _count_files(tp_dir, ("*-field-mapping.md",))
    drafts = _mapping_pairs_status(ws / scope["paths"]["extracted_dir"] / "field-mapping"
                                  / "field-mapping-pairs.md")

    def asset_row(label: str, path: Path) -> dict:
        st = _dir_stats(path)
        head = _read_head(path) if st["exists"] and path.is_file() else []
        registered = any(("上游真相源" in ln) or ("生成依据" in ln) or ("文档版本" in ln)
                         for ln in head)
        return {"asset": label, "path": str(path), **st,
                "origin_registered": registered,
                "regeneration_advice": "已存在 → 进入再生成档位建议（人工裁决）" if st["exists"]
                                       else "缺失 → 首次生成"}

    capability_api = asset_row("capability-api", cap_api_path)
    step_capability = asset_row("step-capability", step_cap_path)
    fm_origin_registered = False
    for rel in ledgers:
        if any(("生成依据" in ln) or ("文档版本" in ln) for ln in _read_head(tp_dir / rel)):
            fm_origin_registered = True
            break
    field_mapping = {"asset": "field-mapping", "path": str(tp_dir), "exists": bool(ledgers),
                     "kind": "dir" if ledgers else "missing", "count": len(ledgers),
                     "files": ledgers,
                     "origin_registered": fm_origin_registered,
                     "pairs_ledger": str(tp_dir / "field-mapping-pairs.md"),
                     "pairs_ledger_exists": (tp_dir / "field-mapping-pairs.md").is_file(),
                     "regeneration_advice": "已存在 → 逐对走再生成档位建议（DP-2）" if ledgers
                                            else "缺失 → 首次生成（先跑映射对发现 + DP-1）"}

    # ── ② auto_test 工具链就位性 ────────────────────────────────────────
    toolchain = scope.get("toolchain") or {}

    # ── ③ SOR 可达性 ──────────────────────────────────────────────────
    protocols = _count_files(ws / args.protocols_dir, ("*.json",))
    raw_docs = _count_files(ws / args.raw_dir, ("*.md", "*.txt", "*.doc*", "*.pdf"))
    parsed = _count_files(ws / args.parsed_dir, ("*.md",))
    clarify = _count_files(ws / args.clarify_dir, ("*.md", "*.yaml", "*.json"))
    sor = {"protocols_metadata": protocols, "raw_documents": raw_docs,
           "parsed_documents": parsed, "clarify_records": clarify,
           "protocols_dir_present": (ws / args.protocols_dir).is_dir(),
           "raw_dir_present": (ws / args.raw_dir).is_dir(),
           "parsed_dir_present": (ws / args.parsed_dir).is_dir(),
           "knowledge_index_present": bool(scope.get("knowledge_index_present"))}

    # ── ④ 报告 ────────────────────────────────────────────────────────
    lines: list[str] = [
        "# SQT 前置测试基础设施 —— 就绪盘点报告",
        "",
        f"> 生成时间：{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}",
        f"> spec_id：`{scope.get('spec_id')}`（来源 `{scope.get('spec_id_source')}`）",
        f"> 本轮作用域（旧 --asset）：`{scope.get('asset')}`",
        "> 本报告由 readiness 策略机械产出（`--asset=inventory` 的产物）；**不生成任何资产**。",
        "",
        "## 1. 三类资产存在性",
        "",
    ]
    lines += _table(
        [(r["asset"], r["exists"], r["count"], r["origin_registered"], r["regeneration_advice"])
         for r in (capability_api, step_capability, field_mapping)],
        ("资产", "存在", "规模(文件数)", "头部生成依据已登记", "再生成档位建议"))
    lines += [
        "",
        f"> capability-api 路径：`{capability_api['path']}`",
        f"> step-capability 路径：`{step_capability['path']}`",
        f"> field-mapping 已定版文档（{len(ledgers)} 份）：" + ("、".join(f"`{p}`" for p in ledgers) or "（无）"),
        f"> field-mapping 映射对发现台账：`{drafts['path']}`"
        + (f"（对 ID：{'、'.join(drafts.get('pair_ids') or [])}）" if drafts["exists"] else "（不存在）"),
        "",
        "## 2. auto_test 工具链就位性",
        "",
    ]
    lines += _table(
        [("工具链根", "`%s`" % toolchain.get("auto_test_root", "?"), toolchain.get("auto_test_root_exists")),
         ("关键脚本", "、".join(toolchain.get("required_scripts") or []), toolchain.get("ready")),
         ("缺失脚本（pending 源）", "、".join(toolchain.get("missing_scripts") or []) or "（无）", "")],
        ("项", "值", "就位"))
    lines += [
        "",
        ("> 工具链就位 → capability-api 走 `sync_api` 校验收口。" if toolchain.get("ready")
         else "> 工具链未就位 → capability-api 的 `sync_api` 校验记 **pending**；step-capability 记 WARNING"
              "（骨架生成不依赖工具链，机器半本就延后）。"),
        "",
        "## 3. SOR 可达性",
        "",
    ]
    lines += _table(
        [("结构化协议元数据", "`%s`" % args.protocols_dir, len(protocols)),
         ("协议 SOR 原始文档", "`%s`" % args.raw_dir, len(raw_docs)),
         ("解析结果树（降级源）", "`%s`" % args.parsed_dir, len(parsed)),
         ("澄清记录（裁决源）", "`%s`" % args.clarify_dir, len(clarify))],
        ("源", "路径", "命中文件数"))
    lines += [
        "",
        f"> 检索索引 `project/knowledge/index.md`：{'就位' if sor['knowledge_index_present'] else '缺失（回退直接检索）'}。",
        "",
        "## 4. warnings / pending（逐条复述，不得静默）",
        "",
    ]
    warnings = scope.get("warnings") or []
    lines += ([f"- `{w['code']}`：{w['message']}" for w in warnings] or ["- （无）"])
    lines += [
        "",
        "## 5. 再生成档位建议（**待 controller 依人工裁决补写**）",
        "",
        "> 本节为人工决策输入：逐资产给出「①直接复用 / ②增量复核 / ③差分重生成 / ④全量重生成」的"
        "证据与推荐档位，**用户选档后方可执行**。建议文本由本节补写，不落其它文件。",
        "",
    ]

    report_path = ws / args.report
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    summary = {
        "ok": True,
        "generated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "spec_id": scope.get("spec_id"),
        "asset_scope": scope.get("asset"),
        "assets": {"capability_api": capability_api, "step_capability": step_capability,
                   "field_mapping": field_mapping},
        "asset_present_count": sum(1 for r in (capability_api, step_capability, field_mapping) if r["exists"]),
        "toolchain_ready": bool(toolchain.get("ready")),
        "toolchain_pending": toolchain.get("missing_scripts") or [],
        "sor": sor,
        "sor_source_count": sum(1 for k in ("protocols_dir_present", "raw_dir_present", "parsed_dir_present")
                                if sor[k]),
        "warning_count": len(warnings),
        "report": str(report_path),
    }
    summary_path = ws / args.summary
    summary_path.parent.mkdir(parents=True, exist_ok=True)
    summary_path.write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    summary["summary"] = str(summary_path)
    return emit(summary)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
