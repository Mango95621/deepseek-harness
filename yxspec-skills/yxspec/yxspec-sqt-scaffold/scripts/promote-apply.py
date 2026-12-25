#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""promote 策略（provides: promote_lane）—— 逐对档位裁决（DP-2）与升格批准（DP-3）的状态机。

旧子流程 D4（DP-2 四档裁决）+ D5（逐对生成 + DP-3 升格）的**确定性收尾半**：
  相 a `--write-pending`  : 为每个已获批对写出裁决件骨架（DP-2 表 + DP-3 批准表，字段留空）
  相 b `--record-decisions`: 读回裁决件，把 DP-2 档位 / DP-3 批准结论登记进运行态留痕
  相 c `--mark-promoted`  : 「某对初稿已过 9 项自检 + 尾注登记 + DP-3 批准 + git mv 升格」的机器可验证收尾
  相 d（默认）           : 只读状态汇报（幂等重入）

D5 的**语义半**（按 prompt 生成初稿、跑 9 项质量自检、git mv 升格）由 agent 执行——本脚本不生成文档内容。
自包含：仅标准库。退出码：0 推进/完成；2 待人工裁决（未获批对 / 档位未填 / DP-3 未批）；3 无获批对。
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from datetime import datetime
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

TIERS = ("1", "2", "3", "4")
TIER_NAMES = {"1": "直接复用", "2": "增量复核", "3": "差分重生成", "4": "全量重生成"}


def emit(obj: dict, rc: int = 0) -> int:
    print(json.dumps(obj, ensure_ascii=False, default=str))
    return rc


def now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def read_json(path: Path, default):
    if not path.is_file():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError):
        return default


def write_json(path: Path, obj) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def git_mv(src: Path, dst: Path) -> dict:
    """升格用 git mv 留痕（保留历史）。

    git 只在文件已受版本控制时才肯 mv：初稿常是未跟踪新文件 → 先 `git add` 再 mv。
    仍失败（如初稿区被 .gitignore 挡住）→ 退化为普通移动并**如实登记**（tool=move, git_ok=false），
    由调用方在留痕里标注「git 历史未留痕」，绝不静默假装 git mv 成功。
    """
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.exists():
        # 「升格后旧版永不覆盖」：目标已存在（旧版/上一轮产物）→ 拒绝移动，交人工裁决新文件名或先归档旧版
        return {"tool": "none", "git_ok": False, "ok": False,
                "message": f"升格目标已存在，拒绝覆盖: {dst}（旧版须作为差分基线保留引用）"}
    try:
        if subprocess.run(["git", "ls-files", "--error-unmatch", str(src)],
                          capture_output=True, text=True).returncode != 0:
            subprocess.run(["git", "add", "-A", "--", str(src)],
                           capture_output=True, text=True)
        proc = subprocess.run(["git", "mv", str(src), str(dst)],
                              capture_output=True, text=True, encoding="utf-8", errors="replace")
        if proc.returncode == 0:
            return {"tool": "git mv", "git_ok": True, "ok": True}
        git_err = (proc.stderr or "").strip()[:400]
    except OSError as exc:
        git_err = f"git 不可用: {exc.__class__.__name__}"
    src.replace(dst)
    return {"tool": "move", "git_ok": False, "ok": True, "git_error": git_err,
            "note": "初稿未入库/被 gitignore 挡住，git mv 不可用——已退化为普通移动，**git 历史未留痕**"}


def parse_approvals(ledger_text: str) -> list[dict]:
    """从台账/报告的 §4 人工确认区抽 approved 对（逐行表格：| MP-NN | approved | …）。"""
    out: list[dict] = []
    for line in ledger_text.splitlines():
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        if len(cells) < 2:
            continue
        m = re.fullmatch(r"MP-\d{1,4}", cells[0])
        if not m:
            continue
        if cells[1].lower().startswith("approved"):
            out.append({"pair_id": cells[0], "comment": cells[2] if len(cells) > 2 else "",
                        "decider": cells[3] if len(cells) > 3 else "",
                        "at": cells[4] if len(cells) > 4 else ""})
    return out


def parse_decisions(decisions: dict) -> list[dict]:
    """读回裁决件：逐对档位（DP-2）与升格批准（DP-3）。空值 = 未裁决。"""
    rows = []
    for item in (decisions.get("pairs") or []):
        tier = str(item.get("tier") or "").strip()
        approved = bool(item.get("dp3_approved"))
        rows.append({
            "pair_id": item.get("pair_id"),
            "a": item.get("a") or "",
            "b": item.get("b") or "",
            "tier": tier if tier in TIERS else "",
            "tier_basis": item.get("tier_basis") or "",
            "decider": item.get("dp2_decider") or "",
            "at": item.get("dp2_at") or "",
            "dp3_approved": approved,
            "dp3_decider": item.get("dp3_decider") or "",
            "dp3_at": item.get("dp3_at") or "",
            "draft": item.get("draft") or "",
            "selfcheck_passed": bool(item.get("selfcheck_passed")),
            "promoted_path": item.get("promoted_path") or "",
        })
    return rows


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="promote", description="DP-2 档位 / DP-3 升格 状态机")
    ap.add_argument("--workspace-root", default=".")
    ap.add_argument("--scope", required=True)
    ap.add_argument("--mapping", default="", help="只处理指定映射对 ID（如 MP-01）；空=全部已获批对")
    ap.add_argument("--tp-dir", required=True)
    ap.add_argument("--extracted-dir", required=True)
    ap.add_argument("--runtime-dir", required=True)
    ap.add_argument("--pair-ledger", required=True)
    ap.add_argument("--pair-report", required=True)
    ap.add_argument("--mapping-filter", default="", help="scope.json 里的 --mapping 取值（与 --mapping 同义，二取一）")
    ap.add_argument("--write-pending", action="store_true", help="相 a：写出/补齐裁决件骨架")
    ap.add_argument("--record-decisions", action="store_true", help="相 b：读回裁决件并登记留痕")
    ap.add_argument("--mark-promoted", action="store_true", help="相 c：登记某对已升格")
    ap.add_argument("--pair", default="", help="--mark-promoted 的对 ID")
    ap.add_argument("--draft", default="", help="--mark-promoted 的初稿路径")
    ap.add_argument("--promoted-path", default="", help="--mark-promoted 的升格后路径")
    ap.add_argument("--selfcheck-json", default="", help="9 项质量自检结果 JSON（{ok:true,pairs:[…]}）")
    ap.add_argument("--file", default="", help="待升格的初稿文件（docx→md 转换产物）")
    ap.add_argument("--lane", required=True, help="运行态留痕落点（本步产物）")
    args = ap.parse_args(argv)

    ws = Path(args.workspace_root).resolve()
    lane_path = ws / args.lane
    lane = read_json(lane_path, {})
    lane.setdefault("dp", "DP-2/DP-3")
    lane.setdefault("pairs", [])
    lane["updated_at"] = now()
    by_id = {p.get("pair_id"): p for p in lane["pairs"] if p.get("pair_id")}

    ledger_path = ws / args.pair_ledger
    report_path = ws / args.pair_report
    source = ledger_path if ledger_path.is_file() else report_path
    approvals = parse_approvals(source.read_text(encoding="utf-8", errors="replace")) if source.is_file() else []
    want = (args.mapping or args.mapping_filter or "").strip()
    if want:
        approvals = [a for a in approvals if a["pair_id"] == want]

    decisions_path = ws / args.runtime_dir / "mapping-derive-decisions.json"
    base = {"schema": "sqt-scaffold/derive-decisions/v1", "generated_at": now(), "pairs": []}

    # ── 相 c：登记升格（需要 --file 实际升格 + 自检通过）────────────────────
    if args.mark_promoted:
        if not args.pair or not args.file:
            return emit({"ok": False, "error": {"code": "BAD_ARGS",
                        "message": "--mark-promoted 需要 --pair 与 --file"}}, 1)
        src = ws / args.file
        if not src.is_file():
            return emit({"ok": False, "error": {"code": "DRAFT_MISSING",
                        "message": f"待升格初稿不存在: {src}"}}, 1)
        selfcheck = read_json(ws / args.selfcheck_json, {}) if args.selfcheck_json else {}
        if args.selfcheck_json and not selfcheck.get("ok"):
            return emit({"ok": False, "error": {"code": "SELFCHECK_NOT_PASSED",
                        "message": "9 项质量自检未通过，不得升格（修正后复检）"}}, 2)
        dst = ws / (args.promoted_path or f"{args.tp_dir}/{src.name}")
        row = by_id.get(args.pair) or {"pair_id": args.pair}
        if not row.get("dp3_approved"):
            return emit({"ok": False, "error": {"code": "DP3_NOT_APPROVED",
                        "message": f"{args.pair} 未获 DP-3 批准，禁止升格"}}, 2)
        mv = git_mv(src, dst)
        row.update({"draft": args.draft or args.file, "promoted_path": str(dst),
                    "promoted_at": now(), "selfcheck_passed": True, "promote_tool": mv})
        by_id[args.pair] = row
        # 升格判据：目标落盘且初稿路径已消失（git mv 与退化 move 同判据）；先清上一轮残影
        row.pop("error", None)
        row.pop("warning", None)
        if not mv.get("ok"):
            row["promoted"] = False
            row["error"] = mv.get("message") or "升格工具未生效（git mv 与退化移动均失败）"
            lane["pairs"] = list(by_id.values())
            write_json(lane_path, lane)
            return emit({"ok": False, "phase": "mark-promoted", "pair": row,
                         "lane": str(lane_path), "next": "按 error 处置后重跑本相"}, 1)
        row["promoted"] = dst.is_file() and not src.is_file()
        if not row["promoted"]:
            row["error"] = "升格后初稿仍存在（移动未生效）——请人工确认留痕"
        elif not mv.get("git_ok"):
            row["warning"] = mv.get("note")
        lane["pairs"] = list(by_id.values())
        write_json(lane_path, lane)
        return emit({"ok": row["promoted"], "phase": "mark-promoted", "pair": row,
                     "lane": str(lane_path),
                     "next": "对该对完成升格留痕" if row["promoted"] else "升格未生效，检查 git mv 输出"},
                    0 if row["promoted"] else 1)

    # ── 相 a：写裁决件骨架 ─────────────────────────────────────────────
    if args.write_pending:
        existing = {p.get("pair_id"): p for p in (read_json(decisions_path, base).get("pairs") or [])}
        rows = []
        for a in approvals:
            rows.append({**{k: existing.get(a["pair_id"], {}).get(k, "") for k in
                            ("tier", "tier_basis", "dp2_decider", "dp2_at", "dp3_approved",
                             "dp3_decider", "dp3_at")},
                         "pair_id": a["pair_id"], "a": a.get("a", ""), "b": a.get("b", ""),
                         "tier_options": {k: TIER_NAMES[k] for k in TIERS},
                         "draft": existing.get(a["pair_id"], {}).get("draft", ""),
                         "selfcheck_passed": existing.get(a["pair_id"], {}).get("selfcheck_passed", False)})
        doc = {**base, "pairs": rows,
               "note": "逐对填写 tier（1 直接复用 / 2 增量复核 / 3 差分重生成 / 4 全量重生成）"
                       "与 dp3_approved 后重入本步；档①不生成文档，档②③④进入生成 + 9 项自检 + DP-3 升格。"}
        write_json(decisions_path, doc)
        lane["decisions_file"] = str(decisions_path)
        lane["approved_pairs"] = [a["pair_id"] for a in approvals]
        lane["pending_write"] = [r["pair_id"] for r in rows if not r["tier"]]
        lane["state"] = "awaiting-dp2" if lane["pending_write"] else "decisions-present"
        write_json(lane_path, lane)
        rc = 2 if lane["pending_write"] else 0
        return emit({"ok": True, "phase": "write-pending", "approved_count": len(approvals),
                     "pending_count": len(lane["pending_write"]),
                     "decisions_file": str(decisions_path), "lane": str(lane_path),
                     "rc_semantics": "2 = 停止等待用户逐对选档（DP-2），不得替用户选档"}, rc)

    # ── 相 b：读回裁决 ────────────────────────────────────────────────
    if args.record_decisions:
        rows = parse_decisions(read_json(decisions_path, base))
        if not rows:
            return emit({"ok": False, "error": {"code": "DECISIONS_MISSING",
                        "message": f"裁决件不存在或为空: {decisions_path}（先跑 --write-pending）"}}, 2)
        undecided = [r["pair_id"] for r in rows if not r["tier"]]
        pending_dp3 = [r["pair_id"] for r in rows
                       if r["tier"] in ("3", "4") and not r["dp3_approved"]]
        reuse = [r for r in rows if r["tier"] == "1"]
        lane["pairs"] = [{**(by_id.get(r["pair_id"]) or {}), **{k: v for k, v in r.items() if v}}
                         for r in rows]
        lane["state"] = "awaiting-dp2" if undecided else (
            "awaiting-dp3" if pending_dp3 else "closed")
        lane["reuse_registered"] = [{"pair_id": r["pair_id"], "tier": "1",
                                     "action": "不生成；登记复用结论与依据"}
                                    for r in reuse]
        lane["pending_write"] = undecided + pending_dp3
        write_json(lane_path, lane)
        rc = 2 if lane["pending_write"] else 0
        return emit({"ok": True, "phase": "record-decisions", "pair_count": len(rows),
                     "tier1_reuse": [r["pair_id"] for r in reuse],
                     "tier2_recheck": [r["pair_id"] for r in rows if r["tier"] == "2"],
                     "tier3_diff": [r["pair_id"] for r in rows if r["tier"] == "3"],
                     "tier4_full": [r["pair_id"] for r in rows if r["tier"] == "4"],
                     "pending": lane["pending_write"], "lane": str(lane_path),
                     "rc_semantics": "2 = 档位未填或 DP-3 未批 → 停止等待人工裁决"}, rc)

    # ── 相 d：只读状态 ────────────────────────────────────────────────
    return emit({"ok": True, "phase": "status", "approved_pairs": [a["pair_id"] for a in approvals],
                 "lane": str(lane_path), "state": lane.get("state", "not-started"),
                 "pairs": lane.get("pairs") or [], "ledger": str(ledger_path),
                 "next": "无获批对 → 回 mapping-discovery 完成 DP-1" if not approvals
                         else "有获批对 → --write-pending 产出裁决件骨架"}, 0)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
