#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""pairing 策略（provides: pair_report）—— 映射对发现报告骨架（旧子流程 D1~D3 的机械半）。

D1 协议源扫描（四优先序：protocols/*.json → raw 协议文档 → parsed 解析结果 → clarify 澄清记录）
D3 报告落盘：按包内 tpl 的结构产出候选协议清单骨架 + 配对证据表骨架 + 空白人工确认区（DP-1）
D2（侧别/配对信号判定）是语义判断，由 agent 读报告骨架与协议原文后补写——本脚本不代判。

「非首次 / SOR 未变 / 未 --rescan」→ 复用既有报告不覆盖（旧 --rescan 语义；幂等）。
自包含：仅标准库。退出码：0 产出或复用；2 源全缺（报告仍落盘，供 DP-1 记录判定依据）。
"""
from __future__ import annotations

import argparse
import hashlib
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

HEAD_CHARS = 1200          # 每份文档摘录的头部字符数（定位线索；全文由 agent 按需精读）
RAW_PATTERNS = ("*.md", "*.txt", "*.pdf", "*.doc", "*.docx")
PROTOCOL_PATTERNS = ("*.json", "*.yaml", "*.yml")


def emit(obj: dict, rc: int = 0) -> int:
    print(json.dumps(obj, ensure_ascii=False, default=str))
    return rc


def _digest(path: Path) -> str:
    """文件指纹（mtime + size）—— 用于「SOR 未变则复用」判定。"""
    st = path.stat()
    return f"{int(st.st_mtime)}:{st.st_size}"


def _collect(root: Path, patterns: tuple[str, ...]) -> list[Path]:
    if not root.is_dir():
        return []
    out: dict[str, Path] = {}
    for pat in patterns:
        for p in root.rglob(pat):
            if p.is_file():
                out[p.as_posix()] = p
    return [out[k] for k in sorted(out)]


def _head(path: Path) -> str:
    """文本头部摘录（pdf/doc 等二进制只给「二进制，需宿主文档技能读取」的提示）。"""
    suffix = path.suffix.lower()
    if suffix in (".pdf", ".doc", ".docx", ".ppt", ".pptx", ".xls", ".xlsx"):
        return f"（二进制 {suffix}：需宿主文档技能读取，本报告不摘录）"
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError as exc:
        return f"（读取失败：{exc.__class__.__name__}）"
    head = " ".join(text[:HEAD_CHARS].split())
    return (head[:400] + " …") if len(head) > 400 else head


def _fp_hash(fingerprint: dict) -> str:
    """源指纹摘要（sha256 over 排序后的 path→fingerprint 表）——落在报告注释里供复用判定。"""
    return hashlib.sha256(
        json.dumps(fingerprint, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()


def _ledger_decision(path: Path) -> dict:
    """既有报告的复用判定：读其记录的源指纹摘要（与当前 SOR 指纹比对）。

    摘要只存 hash（路径逐条写进正文会随源规模膨胀）；无指纹注释 = 需重扫。
    """
    if not path.is_file():
        return {"exists": False}
    text = path.read_text(encoding="utf-8", errors="replace")
    m = re.search(r"<!--\s*SQT-SCAFFOLD-SRC-FINGERPRINT:\s*(\{.*?\})\s*-->", text, re.DOTALL)
    if not m:
        return {"exists": True, "fingerprint_hash": None,
                "note": "既有报告无源指纹表 → 视为需重扫（首次由本脚本注入指纹注释）"}
    try:
        return {"exists": True, "fingerprint_hash": json.loads(m.group(1)).get("hash")}
    except json.JSONDecodeError:
        return {"exists": True, "fingerprint_hash": None, "note": "源指纹表不可解析 → 按需重扫"}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="pairing", description="映射对发现报告骨架（D1/D3 机械半）")
    ap.add_argument("--workspace-root", default=".")
    ap.add_argument("--scope", required=True)
    ap.add_argument("--protocols-dir", required=True)
    ap.add_argument("--raw-dir", required=True)
    ap.add_argument("--parsed-dir", required=True)
    ap.add_argument("--clarify-dir", required=True)
    ap.add_argument("--knowledge-index", required=True)
    ap.add_argument("--ledger", required=True, help="长期台账（升格后）——存在且 SOR 未变则可复用")
    ap.add_argument("--out", required=True, help="发现报告落点（初稿）")
    ap.add_argument("--rescan", action="store_true", help="强制重跑发现（默认：既有报告且 SOR 未变时复用）")
    args = ap.parse_args(argv)

    ws = Path(args.workspace_root).resolve()
    out_path = ws / args.out
    protocols = _collect(ws / args.protocols_dir, PROTOCOL_PATTERNS)
    raw_docs = _collect(ws / args.raw_dir, RAW_PATTERNS)
    parsed_docs = _collect(ws / args.parsed_dir, ("*.md", "*.txt"))
    clarify = _collect(ws / args.clarify_dir, ("*.md", "*.yaml", "*.yml", "*.json"))

    fingerprint = {}
    for label, paths in (("protocols", protocols), ("raw", raw_docs),
                         ("parsed", parsed_docs), ("clarify", clarify)):
        for p in paths:
            fingerprint[f"{label}:{p.relative_to(ws).as_posix()}"] = _digest(p)

    ledger_path = ws / args.ledger
    ledger = _ledger_decision(ledger_path)
    fp_hash = _fp_hash(fingerprint)
    reused = False
    if out_path.is_file() and not args.rescan:
        prev = _ledger_decision(out_path)
        if prev.get("fingerprint_hash") == fp_hash:
            reused = True                                # SOR 未变 → 复用既有报告（含人工裁决区）
    if ledger.get("exists") and not args.rescan and not out_path.is_file():
        reused = True                                    # 首次裁决后报告已升格为台账，初稿不再需要

    if not reused:
        lines: list[str] = [
            "# 激励字段映射 — 协议对发现报告",
            "",
            "> **用途**：本报告是 field-mapping 资产多映射对机制的**人工决策载体**（DP-1）。扫描全部协议 SOR",
            "> 后产出候选协议对，**未经下方「人工确认区」逐对批准的对，不得进入映射文档生成**。",
            ">",
            f"> **生成信息**：生成时间：{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}｜"
            f"复用声明：{'重扫（--rescan）' if args.rescan else '首次生成'}",
            f"> 扫描范围：`{args.protocols_dir}` + `{args.raw_dir}` + `{args.parsed_dir}` + `{args.clarify_dir}`",
            f"> 检索索引：`{args.knowledge_index}`"
            + ("" if (ws / args.knowledge_index).is_file() else "（缺失 → 回退直接检索）"),
            "",
            "---",
            "",
            "## 1. 候选协议清单（侧别判定）",
            "",
            "| # | 协议文档（路径） | 协议短名 | 侧别 | 判定依据 |",
            "|---|---|---|---|---|",
        ]
        candidates: list[str] = []
        for group, paths in (("结构化协议元数据", protocols), ("协议 SOR 原始文档", raw_docs),
                             ("解析结果（降级源）", parsed_docs)):
            for i, p in enumerate(paths, 1):
                rel = p.relative_to(ws).as_posix()
                candidates.append(rel)
                lines.append(f"| {len(candidates)} | `{rel}`（{group}） |  |  | {_head(p)} |")
        lines += [
            "",
            "> 侧别定义：**A 型** = 被测设备 ↔ 平台/服务器/云端的连接类协议；",
            "> **B 型** = 被测设备 ↔ 从机/外设的总线类协议。「未定」须在备注给出疑点，交人工判断。",
            "",
            "## 2. 候选映射对",
            "",
            "| 对 ID | A 侧协议 | B 侧协议 | 结构信号 | 内容信号 | 文档信号 | 置信度 | 推荐 |",
            "|---|---|---|---|---|---|---|---|",
            "| MP-01 |  |  |  |  |  | 高/中/低 | 建议配对 / 建议否决（理由） |",
            "",
            "> 置信度口径：三类信号齐备 = 高；两类 = 中；仅一类或语义交集稀疏 = 低。低置信度默认建议否决。",
            "> 排除规则：同为 A 型或同为 B 型不构成映射对；零语义交集的异侧对标低置信度交人工否决；同侧多份各自与对侧成对。",
            "",
            "## 3. 排除记录",
            "",
            "| 排除组合 | 排除理由 |",
            "|---|---|",
            "|  |  |",
            "",
            "## 4. 人工确认区（DP-1 裁决栏，逐对填写）",
            "",
            "> 产出本报告后在此**停止等待**用户逐对裁决。批准的对进入档位裁决（DP-2）。",
            "",
            "| 对 ID | 裁决（approved / rejected） | 修正意见 | 裁决人 | 裁决时间 |",
            "|---|---|---|---|---|",
            "| MP-01 | （待填写） |  |  |  |",
            "",
            "## 5. 后续动作登记（回写）",
            "",
            "| 对 ID | DP-2 档位（①复用/②增量复核/③差分/④全量） | 档位依据 | 初稿路径 / 复用结论 | DP-3 升格批准 |",
            "|---|---|---|---|---|",
            "| MP-01 | （DP-2 后回写） |  |  | （DP-3 后回写：批准人/时间/升格路径） |",
            "",
            "---",
            "",
            f"> 本报告初稿落 `{args.out}`；**DP-1 首轮裁决完成后升格 `{args.ledger}` 成为长期台账**",
            "> （项目内映射对集合 + 生命周期的登记载体，后续 `--mapping=<pair-id>` 与 `--rescan` 以台账为基准）；",
            "> 第 4/5 节是台账，`--mapping=<pair-id>` 直接引用对 ID，`--rescan` 重扫以台账为基准做增量更新。",
            "",
            "## 6. 澄清记录索引（裁决源清单）",
            "",
        ]
        lines += ([f"- `{p.relative_to(ws).as_posix()}`" for p in clarify]
                  or ["- （无澄清记录）"])
        # 源指纹存 hash（覆盖全部四类源；数量规模用计数另记，不把成千上万个路径写进正文）
        fp_text = json.dumps(fingerprint, ensure_ascii=False, sort_keys=True)
        fp_hash = hashlib.sha256(fp_text.encode("utf-8")).hexdigest()
        lines += [
            "",
            f"<!-- SQT-SCAFFOLD-SRC-FINGERPRINT: {json.dumps({'sources': {k: len(v) for k, v in {'protocols': protocols, 'raw': raw_docs, 'parsed': parsed_docs, 'clarify': clarify}.items()}, 'hash': fp_hash}, ensure_ascii=False, sort_keys=True)} -->",
            "",
        ]
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    report_text = out_path.read_text(encoding="utf-8") if out_path.is_file() else ""
    approved = len(re.findall(r"\|\s*MP-\d+\s*\|\s*approved", report_text, re.IGNORECASE))
    pending = len(re.findall(r"（待填写）", report_text))
    summary = {
        "ok": True,
        "reused": reused,
        "report": str(out_path),
        "ledger": args.ledger,
        "ledger_exists": ledger.get("exists", False),
        "scanned": {"protocols": len(protocols), "raw": len(raw_docs),
                    "parsed": len(parsed_docs), "clarify": len(clarify)},
        "candidate_count": len(protocols) + len(raw_docs) + len(parsed_docs),
        "decided_approved": approved,
        "decision_slots_pending": pending,
        "next": ("报告已就绪 → 呈现给用户并**停止等待 DP-1 逐对裁决**"
                 if not reused else "复用既有报告（SOR 未变）→ 直接查看人工确认区裁决状态"),
    }
    if summary["candidate_count"] == 0:
        # Gate 3：D1 扫描零候选 → 报告仍落盘（供 DP-1 记录判定依据），但本步按阻塞处置
        summary["ok"] = False
        summary["error"] = {"code": "NO_PROTOCOL_CANDIDATE",
                            "message": "D1 协议源扫描零候选：raw/protocols/parsed 三处均未定位到协议文档。"
                                       "请提供协议 SOR 输入源后再执行"}
        summary["rc"] = 2
        return emit(summary, 2)
    return emit(summary, 0)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
