#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""stub-scaffold 策略 run.py —— per-stage pending stub 脚手架与就位校验。

读 impact.json 的 affected_stages[]，逐 specs-owning 阶段建
project/specs/{stage}/cr-{id}/cr-{id}-impact.md（status: pending，frontmatter 齐备）。
已存在的 stub 跳过不覆盖（下游回填成果不可被重跑冲掉）；非 specs 受影响仅计数回报。

仅 stdlib；路径全走参数（零 DEFAULT）；UTF-8 输出；--json 吐计数。
退出码：0=PASS（或 --verify 全就位）；1=impact 缺失/阶段越界/stub 未就位。
"""
from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")


def fill_stub(template: str, cr_id: str, stage: str, now: str) -> str:
    """按模板填 stub 骨架：frontmatter 实例化 + 章节占位保持模板原文语义。"""
    fm = (
        "---\n"
        f'cr_id: "{cr_id}"\n'
        f'stage: "{stage}"\n'
        "status: \"pending\"\n"
        f"created_at: \"{now}\"\n"
        f"filled_at:   \"{now}\"\n"
        "---\n"
    )
    # 模板正文（frontmatter 之后）原样保留——占位语义是给下游回填者的说明，不预填
    body = template.split("---", 2)[2] if template.startswith("---") and template.count("---") >= 2 else template
    return fm + body


def read_stub(stub: Path) -> dict:
    try:
        text = stub.read_text(encoding="utf-8")
    except OSError:
        return {}
    meta: dict = {}
    key = None
    for line in text.splitlines():
        if line.strip() == "---":
            if key is not None:
                break
            continue
        if ":" in line:
            key, _, val = line.partition(":")
            meta[key.strip()] = val.strip().strip("\"'")
    return meta


def main() -> int:
    ap = argparse.ArgumentParser(description="change stub-scaffold：per-stage stub 脚手架与校验")
    ap.add_argument("--impact", required=True, help="stage-infer 产物 impact.json")
    ap.add_argument("--specs-root", required=True, help="specs 根目录")
    ap.add_argument("--template", required=True, help="cr-stage-impact.md.tpl 模板路径")
    ap.add_argument("--stage-dirs", required=True, help="specs-owning stage 白名单（逗号分隔）")
    ap.add_argument("--status", required=True, help="脚手架 status（本命令恒 pending）")
    ap.add_argument("--verify", action="store_true", help="只校验不写")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    issues: list[str] = []
    impact_p = Path(args.impact)
    tpl_p = Path(args.template)
    if not impact_p.is_file():
        issues.append(f"impact 缺失: {impact_p}")
    if not tpl_p.is_file():
        issues.append(f"stub 模板缺失: {tpl_p}")
    if issues:
        print(json.dumps({"ok": False, "issues": issues}, ensure_ascii=False))
        return 1

    impact = json.loads(impact_p.read_text(encoding="utf-8"))
    stages = list(impact.get("affected_stages", []))
    allowed = [s.strip() for s in args.stage_dirs.split(",") if s.strip()]
    cr_dir = Path(impact.get("cr_dir", ""))
    folder = cr_dir.name
    cr_id = folder.upper()
    specs_root = Path(args.specs_root)

    bad = [s for s in stages if s not in allowed]
    if bad:
        issues.append(f"affected_stages 越出 specs-owning 白名单: {bad}（允许 {allowed}）")
        print(json.dumps({"ok": False, "issues": issues}, ensure_ascii=False))
        return 1

    stubs: list[dict] = []
    created = 0
    skipped = 0
    for st in stages:
        stub = specs_root / st / folder / f"{folder}-impact.md"
        rec = {"stage": st, "path": str(stub), "status": None, "created": False}
        if stub.is_file():
            skipped += 1
            rec["status"] = (read_stub(stub).get("status") or "pending")
        elif not args.verify:
            stub.parent.mkdir(parents=True, exist_ok=True)
            stub.write_text(
                fill_stub(tpl_p.read_text(encoding="utf-8"), cr_id, st,
                          datetime.now().strftime("%Y-%m-%d %H:%M:%S")),
                encoding="utf-8")
            created += 1
            rec["created"] = True
            rec["status"] = args.status
        stubs.append(rec)

    if args.verify:
        for rec in stubs:
            p = Path(rec["path"])
            if not p.is_file():
                issues.append(f"stub 未就位: {p}")
                continue
            meta = read_stub(p)
            if meta.get("status") != args.status:
                issues.append(f"stub status 非 {args.status}: {p} = {meta.get('status')!r}")
            if meta.get("cr_id") != cr_id or meta.get("stage") != rec["stage"]:
                issues.append(f"stub cr_id/stage 与 impact 不一致: {p}")
        n_sec4 = len(impact.get("section4_only", []))
    else:
        n_sec4 = len(impact.get("section4_only", []))

    payload = {
        "ok": not issues,
        "stats": {"affected_stages": stages, "created": created, "skipped_existing": skipped,
                  "section4_only_count": n_sec4, "stubs": stubs},
        "issues": issues,
    }
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0 if not issues else 1


if __name__ == "__main__":
    sys.exit(main())
