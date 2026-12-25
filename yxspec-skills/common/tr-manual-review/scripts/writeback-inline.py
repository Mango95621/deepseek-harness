#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# strategies/writeback/inline/run.py
"""inline 策略（provides: tr_sources / writeback_record / backup）—— 写回的机械动作（旧 Step 5.2 安全机制）。

两个动作（标注块插入本身由 agent 按布局铁律 Edit，本脚本只做机械面）：

  --action backup：把 scope 内被审 TR 文件复制到 <backup-dir>/backup-<date>/（保留相对目录结构）
                   + 备份清单 backup-manifest.json（源「备份」步骤）
  --action verify：写回后四问校验（源「脚本验证」）——
                   (a) §4 表格数据行数写回前后一致
                   (b) 标注块覆盖的 TR 集合 == §4 表格 TR 集合（全覆盖、无漏无多）
                   (c) §8 计数校验通过（取自 verdict.json 的 counts_check；计数单源，不在此重算）
                   (d) `### 4.x` 小节标题数与 §6 TR→TC 追溯矩阵行数不变
                   任一不过 → rc=--rc-verify-failed（停步）；全过 → 写 writeback_record 并 rc=0。

自包含仅 stdlib；路径参数 required=True 零 DEFAULT；UTF-8 输出；--json 吐计数。
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")

TRID_RE = re.compile(r"^TR-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*-\d+")
ANNOT_RE = re.compile(r"^>\s*\*\*(TR-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*-\d+)\s*[—-]")
SEC4_RE = re.compile(r"^###\s*4\.\d+")
SEC6_RE = re.compile(r"^##\s*6[.\s]")


def emit(obj: dict, as_json: bool, rc: int = 0) -> int:
    print(json.dumps(obj, ensure_ascii=False, indent=2 if as_json else None, default=str))
    return rc


def split_row(line: str) -> list[str]:
    return [c.strip() for c in line.strip().strip("|").split("|")]


def table_tr_ids(text: str) -> list[str]:
    """全部含 TR-ID 列的 markdown 表的数据行 TR-ID（按出现序，去重）。"""
    lines = text.split("\n")
    ids: list[str] = []
    i = 0
    while i < len(lines):
        if not lines[i].strip().startswith("|"):
            i += 1
            continue
        block: list[str] = []
        while i < len(lines) and lines[i].strip().startswith("|"):
            block.append(lines[i])
            i += 1
        hdr_at = None
        for j, raw in enumerate(block):
            if any("tr-id" in c.lower() for c in split_row(raw)):
                hdr_at = j
                break
        if hdr_at is None:
            continue
        for raw in block[hdr_at + 1:]:
            cells = split_row(raw)
            if cells and TRID_RE.match(cells[0]):
                ids.append(cells[0])
    seen: set[str] = set()
    return [x for x in ids if not (x in seen or seen.add(x))]


def annot_tr_ids(text: str) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    for line in text.split("\n"):
        m = ANNOT_RE.match(line)
        if m and m.group(1) not in seen:
            seen.add(m.group(1))
            out.append(m.group(1))
    return out


def count_sec4_headings(text: str) -> int:
    return sum(1 for ln in text.split("\n") if SEC4_RE.match(ln))


def count_sec6_rows(text: str) -> int:
    lines = text.split("\n")
    n = 0
    inside = False
    for ln in lines:
        if SEC6_RE.match(ln):
            inside = True
            continue
        if inside and re.match(r"^##\s*\d", ln):
            break
        if inside and ln.strip().startswith("|"):
            n += 1
    return n


def load_targets(scope_path: str) -> list[str]:
    scope = json.loads(Path(scope_path).read_text(encoding="utf-8"))
    return [t["path"] for t in (scope.get("targets") or []) if t.get("path")]


def do_backup(scope_path: str, backup_dir: str, date: str, json_out: bool) -> int:
    targets = load_targets(scope_path)
    if not targets:
        return emit({"ok": False, "error": "no_targets_in_scope"}, json_out, rc=2)
    dest_root = Path(backup_dir) / f"backup-{date}"
    rows = []
    for rel in targets:
        src = Path(rel)
        if not src.is_file():
            return emit({"ok": False, "error": "target_not_found", "path": rel},
                        json_out, rc=3)
        dst = dest_root / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)
        rows.append({"path": rel, "backup": str(dst.as_posix()),
                     "bytes": dst.stat().st_size,
                     "table_tr_count": len(table_tr_ids(
                         src.read_text(encoding="utf-8", errors="replace")))})
    manifest = {"backup_version": "1.0", "date": date, "files": rows}
    dest_root.mkdir(parents=True, exist_ok=True)
    (dest_root / "backup-manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return emit({"ok": True, "action": "backup", "backup_root": str(dest_root.as_posix()),
                 "file_count": len(rows),
                 "manifest": str((dest_root / "backup-manifest.json").as_posix())},
                json_out)


def do_verify(scope_path: str, backup_dir: str, date: str, verdict_path: str | None,
              out: str, rc_verify_failed: int, json_out: bool) -> int:
    targets = load_targets(scope_path)
    if not targets:
        return emit({"ok": False, "error": "no_targets_in_scope"}, json_out, rc=2)
    dest_root = Path(backup_dir) / f"backup-{date}"
    per_file = []
    all_pass = True
    for rel in targets:
        cur = Path(rel)
        old = dest_root / rel
        if not cur.is_file() or not old.is_file():
            per_file.append({"path": rel, "ok": False,
                             "error": "current_or_backup_missing"})
            all_pass = False
            continue
        cur_text = cur.read_text(encoding="utf-8", errors="replace")
        old_text = old.read_text(encoding="utf-8", errors="replace")
        cur_tbl, old_tbl = table_tr_ids(cur_text), table_tr_ids(old_text)
        ann = annot_tr_ids(cur_text)
        a = {"name": "a_§4表格数据行数不变", "expected": len(old_tbl),
             "actual": len(cur_tbl), "pass": len(cur_tbl) == len(old_tbl)}
        missing = sorted(set(cur_tbl) - set(ann))
        extra = sorted(set(ann) - set(cur_tbl))
        b = {"name": "b_标注TR集合==表格TR集合", "expected": len(cur_tbl),
             "actual": len(ann), "pass": not missing and not extra,
             "missing": missing[:20], "extra": extra[:20]}
        d1 = {"name": "d1_§4.x小节标题数不变",
              "expected": count_sec4_headings(old_text),
              "actual": count_sec4_headings(cur_text),
              "pass": count_sec4_headings(cur_text) == count_sec4_headings(old_text)}
        d2 = {"name": "d2_§6追溯矩阵行数不变",
              "expected": count_sec6_rows(old_text), "actual": count_sec6_rows(cur_text),
              "pass": count_sec6_rows(cur_text) == count_sec6_rows(old_text)}
        ok = all(c["pass"] for c in (a, b, d1, d2))
        all_pass = all_pass and ok
        per_file.append({"path": rel, "ok": ok, "checks": [a, b, d1, d2],
                         "annotated_tr_count": len(ann),
                         "table_tr_count": len(cur_tbl)})

    c = {"name": "c_§8计数校验通过", "pass": True, "source": "verdict.counts_check"}
    if verdict_path and Path(verdict_path).is_file():
        v = json.loads(Path(verdict_path).read_text(encoding="utf-8"))
        cc = v.get("counts_check") or {}
        c["pass"] = bool(cc.get("converged"))
        c["failed_items"] = [i["name"] for i in (cc.get("items") or []) if not i.get("pass")]
    else:
        c["pass"] = False
        c["source"] = "verdict.json 缺失（未收敛不可写回）"
    all_pass = all_pass and c["pass"]

    annotated_total = sum(f.get("annotated_tr_count", 0) for f in per_file)
    record = {
        "writeback_version": "1.0",
        "action": "verify",
        "date": date,
        "backup_root": str(dest_root.as_posix()),
        "files": per_file,
        "counts_check": c,
        "annotated_tr_total": annotated_total,
        "all_pass": all_pass,
    }
    out_path = Path(out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding="utf-8")
    return emit({"ok": all_pass, "action": "verify",
                 "writeback_record": str(out_path.as_posix()),
                 "file_count": len(per_file), "annotated_tr_total": annotated_total,
                 "all_pass": all_pass,
                 "failed": [f["path"] for f in per_file if not f.get("ok")]
                 + ([] if c["pass"] else ["counts_check"])},
                json_out, rc=0 if all_pass else rc_verify_failed)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="writeback-inline")
    p.add_argument("--action", required=True, choices=["backup", "verify"])
    p.add_argument("--scope", required=True, help="审查范围清单 scope.json（被审文件清单）")
    p.add_argument("--backup-dir", required=True, help="备份根目录（config.backup_dir）")
    p.add_argument("--date", required=True, help="备份目录日期戳（yyyy-mm-dd）")
    p.add_argument("--verdict", default=None, help="verdict.json（校验收 c：计数校验单源）")
    p.add_argument("--out", default=None, help="writeback.json 落点（verify 必填）")
    p.add_argument("--rc-verify-failed", type=int, default=5,
                   help="校验未通过时的 rc（config.rc_verify_failed）")
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    if a.action == "backup":
        return do_backup(a.scope, a.backup_dir, a.date, a.json)
    if not a.out:
        return emit({"ok": False, "error": "--out required for verify"}, a.json, rc=1)
    return do_verify(a.scope, a.backup_dir, a.date, a.verdict, a.out,
                     a.rc_verify_failed, a.json)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
