#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""diff-scan 策略 run.py —— cr-id 解析/自动编号 + input 清点 + §A 匹配回退 + diff-report 骨架。

旧单体 change Step 1（编号规范）/Step 2（读 input）/Gate Check 的确定性部分收编：
  - cr-id：用户预建 cr-{id}/ 目录（input 非空）优先；无预建 → 当日扫描 cr-{YYYYMMDD}-* 取 max+1 自动分配
  - Gate Check：input 目录存在且非空（rc=3）；多 cr 目录 input 非空歧义（rc=4）；raw 基线缺失（rc=1）
  - §A 匹配回退：精确 basename → 去版本号词干（match-rules.json 数据驱动）→ 知识索引语义回退提示 → 新增源
§B 类型分流差异与 AI 归类由主 agent 完成（本脚本只产比对骨架 diff-report.json）。

仅 stdlib；路径全走参数（零 DEFAULT）；UTF-8 输出；--json 吐计数。
退出码：0=PASS；1=raw 基线缺失；3=input 缺失/为空；4=cr-id 歧义。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

RC_OK = 0
RC_NO_RAW = 1
RC_NO_INPUT = 3
RC_AMBIGUOUS = 4

TEXT_EXTS = {".md", ".txt", ".csv", ".json", ".yaml", ".yml", ".xml", ".html", ".log"}


def scan_raw(raw_root: Path) -> list[Path]:
    if not raw_root.is_dir():
        return []
    return [p for p in sorted(raw_root.rglob("*")) if p.is_file()]


def load_version_patterns(rules_path: Path) -> list[str]:
    try:
        with open(rules_path, encoding="utf-8") as f:
            data = json.load(f)
        return [str(p) for p in (data.get("version_suffix_patterns") or [])]
    except (OSError, ValueError):
        return []


def strip_version(name: str, patterns: list[str], strip_chars: str) -> tuple[str, str]:
    """剥离文件名（去扩展名）中的版本后缀 → (词干, 命中的版本串)。"""
    stem = Path(name).stem
    for pat in patterns:
        m = re.search(rf"(?:^|[\s{re.escape(strip_chars)}])({pat})(?=$|[\s{re.escape(strip_chars)}])", stem)
        if m:
            return stem[:m.start(1)].rstrip(strip_chars).strip(), m.group(1)
    return stem, ""


def input_files(cr_dir: Path) -> list[Path]:
    inp = cr_dir / "input"
    if not inp.is_dir():
        return []
    return [p for p in sorted(inp.rglob("*")) if p.is_file()]


def build_report(cr_dir: Path, raw_root: Path, knowledge_index: Path,
                 rules_path: Path) -> dict:
    """对 input 全文件跑 §A 匹配回退，产出 diff-report 骨架。"""
    patterns = load_version_patterns(rules_path)
    raw_files = scan_raw(raw_root)
    raw_by_name: dict[str, Path] = {}
    raw_by_stem: dict[str, list[Path]] = {}
    for rp in raw_files:
        raw_by_name.setdefault(rp.name, rp)
        stem, ver = strip_version(rp.name, patterns, "_- ")
        raw_by_stem.setdefault(stem.lower(), []).append(rp)

    files: list[dict] = []
    for ip in input_files(cr_dir):
        rel_in = ip.relative_to(cr_dir / "input").as_posix()
        matched: Path | None = raw_by_name.get(ip.name)
        via, version = "exact", ""
        if matched is None:
            stem, version = strip_version(ip.name, patterns, "_- ")
            cands = raw_by_stem.get(stem.lower(), [])
            if len(cands) == 1:
                matched, via = cands[0], "version-stem"
            elif len(cands) > 1:
                files.append({
                    "input": rel_in, "classification": "ambiguous",
                    "raw_baseline": "", "via": "version-stem",
                    "candidates": [str(c) for c in cands],
                    "summary": "", "added": [], "modified": [], "removed": [],
                })
                continue
        if matched is not None:
            classification = "modified"
            summary = (f"基线经 {via} 匹配"
                       + (f"（版本 {version} → 基线 {matched.name}）" if version else "")
                       + "；差异待 §B 分流提取")
            files.append({
                "input": rel_in, "classification": classification,
                "raw_baseline": str(matched), "via": via, "candidates": [],
                "summary": summary, "added": [], "modified": [], "removed": [],
            })
        else:
            hint = ""
            if knowledge_index.is_file():
                hint = f"语义回退索引：{knowledge_index}（第 3 级，未命中）"
            files.append({
                "input": rel_in, "classification": "new",
                "raw_baseline": "", "via": "none", "candidates": [],
                "summary": f"新增源（raw 无同名/同词干）。{hint}".strip(),
                "added": [], "modified": [], "removed": [],
            })
    return {"schema": "yxspec.change-diff/v1", "generated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "cr_dir": str(cr_dir), "raw_root": str(raw_root), "files": files}


def main() -> int:
    ap = argparse.ArgumentParser(description="change diff-scan：cr-id 解析 + §A 匹配回退骨架")
    ap.add_argument("--changes-dir", required=True, help="changes 目录（cr-* 所在）")
    ap.add_argument("--raw-root", required=True, help="raw 基线根目录")
    ap.add_argument("--extracted", required=True, help="diff-report 落点目录")
    ap.add_argument("--match-rules", required=True, help="match-rules.json 路径（版本后缀模式）")
    ap.add_argument("--knowledge-index", required=True, help="语义回退知识索引路径")
    ap.add_argument("--cr-id-re", required=True, help="cr 目录名规范正则")
    ap.add_argument("--cr-id", default=None, help="显式指定 cr 目录名（用户预建；缺省自动裁决）")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    changes = Path(args.changes_dir)
    raw_root = Path(args.raw_root)
    issues: list[str] = []
    stats: dict = {}

    if not raw_root.is_dir():
        print(json.dumps({"ok": False, "rc": RC_NO_RAW,
                          "issues": [f"raw 基线目录缺失: {raw_root}"]}, ensure_ascii=False))
        return RC_NO_RAW

    dir_re = re.compile(args.cr_id_re)
    cr_dirs = ([d for d in sorted(changes.iterdir())
                if d.is_dir() and dir_re.match(d.name)] if changes.is_dir() else [])
    nonempty = [d for d in cr_dirs if input_files(d)]

    if args.cr_id:
        cr_dir = changes / args.cr_id
        if not cr_dir.is_dir() or not input_files(cr_dir):
            print(json.dumps({"ok": False, "rc": RC_NO_INPUT,
                              "issues": [f"显式 cr 目录不存在或 input 为空: {cr_dir}"]}, ensure_ascii=False))
            return RC_NO_INPUT
    elif len(nonempty) == 1:
        cr_dir = nonempty[0]
    elif not nonempty:
        print(json.dumps({"ok": False, "rc": RC_NO_INPUT,
                          "issues": ["无 cr-*/input 非空目录：请先把变更文件投入 project/changes/cr-{id}/input/"]},
                         ensure_ascii=False))
        return RC_NO_INPUT
    else:
        print(json.dumps({"ok": False, "rc": RC_AMBIGUOUS,
                          "issues": [f"多个 cr 目录 input 非空，cr-id 歧义: {[d.name for d in nonempty]}"]},
                         ensure_ascii=False))
        return RC_AMBIGUOUS

    files = input_files(cr_dir)
    if not files:
        print(json.dumps({"ok": False, "rc": RC_NO_INPUT,
                          "issues": [f"input 目录为空: {cr_dir / 'input'}"]}, ensure_ascii=False))
        return RC_NO_INPUT

    report = build_report(cr_dir, raw_root, Path(args.knowledge_index), Path(args.match_rules))
    out_dir = Path(args.extracted)
    out_dir.mkdir(parents=True, exist_ok=True)
    out_p = out_dir / "diff-report.json"
    out_p.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    n_new = sum(1 for f in report["files"] if f["classification"] == "new")
    n_mod = sum(1 for f in report["files"] if f["classification"] == "modified")
    n_amb = sum(1 for f in report["files"] if f["classification"] == "ambiguous")
    stats.update({"cr_dir": str(cr_dir), "input_files": len(files),
                  "new": n_new, "modified": n_mod, "ambiguous": n_amb,
                  "raw_files_indexed": len(scan_raw(raw_root)),
                  "diff_report": str(out_p)})
    if n_amb:
        issues.append(f"{n_amb} 个文件去版本号后多候选，需人工裁决（见 diff-report 的 ambiguous 项）")
    payload = {"ok": not n_amb, "cr_id": cr_dir.name, "stats": stats, "issues": issues}
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return RC_OK if not n_amb else RC_AMBIGUOUS


if __name__ == "__main__":
    sys.exit(main())
