#!/usr/bin/env python3
# strategies/fresh/archive/scripts/guard.py
"""archive 策略运行件 —— --fresh 先破归档的确定性半（旧命令 --fresh Step A 内联 bash 收编）。

只做三件机械事（语义判定「用户是否请求 fresh」由主 agent 在 strategy.md 侧完成）：
  1. mv 白名单校验：specs_tp_dir 下仅 sqt-tp-*.md 主文件可移动；归档源/归档落点落在受保护目录内、
     或受保护文件混进归档清单 → rc=1 拒绝（宁可不 fresh，不可误归档）
  2. 隔离移动：主文件 → archive_root/<run_id>/sqt-tp-<spec_id>.OLD.md（不 rm、不留原地副本）
  3. .gitignore 隔离保证：archive_root 未在 .gitignore 则追加

输出协议：stdout JSON（{"ok": bool, "stats": {...}, "issues": [...]}）。
退出码：0 = 归档完成；1 = 受保护对象命中 / 无主文件可归档。
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")


def _emit(payload: dict, as_json: bool) -> int:
    text = json.dumps(payload, ensure_ascii=False, indent=2)
    print(text if as_json else text)
    return 0 if payload.get("ok") else 1


def _within(child: Path, parent: Path) -> bool:
    """child 是否等于 parent 或位于 parent 之下（纯词法比较，不依赖路径存在）。"""
    try:
        child.resolve().relative_to(parent.resolve())
        return True
    except ValueError:
        return False


def check_protected(specs_tp_dir: Path, archive_root: Path, main_files: list[Path],
                    protected_files: list[str], protected_dirs: list[str]) -> tuple[list[str], list[str]]:
    """跨阶段红线（防误归档）：归档**动作**触到的受保护对象一律拒绝。

    旧命令 --fresh 红线逐字：project/specs/sqt-tp/ 下三份跨阶段权威输入严禁 mv / 改写；
    严禁触碰 project/specs/sqt-tr/、project/specs/sys/、project/inputs/。
    判据是「会不会被移」而非「在不在场」——三份权威输入与 SQT-TP 主文件同目录共存是常态，
    在场即拒会把每次 fresh 都锁死。返回 (hits, issues)：hits 供留痕，issues 非空即 rc=1 停步。
    """
    hits: list[str] = []
    issues: list[str] = []
    # ① 受保护文件名出现在归档清单里 → 拒绝（对应「严禁 mv」）
    for pf in protected_files:
        p = specs_tp_dir / pf
        if p.exists():
            hits.append(p.as_posix())
            if any(m.resolve() == p.resolve() for m in main_files):
                issues.append(f"受保护文件命中归档清单（严禁 mv）: {p.as_posix()}")
    # ② 归档源或归档落点落在受保护目录内 → 拒绝（对应「严禁触碰」）
    lexical: list[str] = []
    for d in protected_dirs:
        pd = Path(d)
        if _within(archive_root, pd):
            lexical.append(f"{archive_root.as_posix()} ⊂ {pd.as_posix()}")
        if _within(specs_tp_dir, pd):
            lexical.append(f"{specs_tp_dir.as_posix()} ⊂ {pd.as_posix()}")
        for m in main_files:
            if _within(m, pd):
                lexical.append(f"{m.as_posix()} ⊂ {pd.as_posix()}")
    hits.extend(lexical)
    if lexical:
        issues.append("归档源或归档落点落在受保护目录内，严禁归档（fresh 红线）: " + ", ".join(lexical))
    return hits, issues


def ensure_gitignored(gitignore: Path, entry: str) -> str:
    """确保 entry 在 .gitignore；缺失追加。返回动作（present/appended）。"""
    if gitignore.exists():
        for line in gitignore.read_text(encoding="utf-8").splitlines():
            if line.strip() == entry:
                return "present"
    else:
        gitignore.parent.mkdir(parents=True, exist_ok=True)
    with open(gitignore, "a", encoding="utf-8") as f:
        if gitignore.exists() and gitignore.read_text(encoding="utf-8").strip() \
                and not gitignore.read_text(encoding="utf-8").endswith("\n"):
            f.write("\n")
        f.write(f"{entry}\n")
    return "appended"


def run(specs_tp_dir: Path, archive_root: Path, run_id: str,
        protected_files: list[str], protected_dirs: list[str],
        gitignore: Path) -> dict:
    issues: list[str] = []
    moved: list[str] = []
    protected_hit: list[str] = []
    if not specs_tp_dir.is_dir():
        return {"ok": False, "stats": {}, "issues": [f"SQT-TP 产物目录不存在: {specs_tp_dir}"]}

    # ── 1. 白名单盘点（先全部校验，再动手——防半途误归档）
    candidates = sorted(specs_tp_dir.glob("*"))
    main_files = [c for c in candidates if c.is_file() and c.match("sqt-tp-*.md")]
    if not main_files:
        return {"ok": False, "stats": {"protected_hit": []},
                "issues": [f"无 sqt-tp-*.md 主文件可归档（{specs_tp_dir}）"]}
    protected_hit, redline = check_protected(
        specs_tp_dir, archive_root, main_files, protected_files, protected_dirs)
    issues.extend(redline)

    # ── 2. 隔离移动（.OLD.md 命名；spec_id 从文件名派生仅用于归档命名，非产物命名——spec_id 权威在 config）
    dst_dir = archive_root / run_id
    for src in main_files:
        old_name = src.stem + ".OLD.md"
        dst = dst_dir / old_name
        if dst.exists():
            issues.append(f"归档位已占用（防重复归档）: {dst}")
            continue
        if not issues:
            dst_dir.mkdir(parents=True, exist_ok=True)
            shutil.move(str(src), str(dst))
            moved.append(f"{src.as_posix()} -> {dst.as_posix()}")

    if issues:
        return {"ok": False, "stats": {"moved": moved, "protected_hit": protected_hit},
                "issues": issues}

    # ── 3. .gitignore 隔离保证
    gi_action = ensure_gitignored(gitignore, archive_root.as_posix())

    return {"ok": True,
            "stats": {"moved": moved, "moved_count": len(moved),
                      "protected_hit": protected_hit,
                      "gitignore": gi_action, "archive_dir": dst_dir.as_posix()},
            "issues": []}


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="fresh-archive guard")
    p.add_argument("--specs-tp-dir", required=True, help="SQT-TP 产物目录（主文件所在）")
    p.add_argument("--archive-root", required=True, help="归档区根（project/.fresh-archive）")
    p.add_argument("--run-id", required=True, help="本轮归档目录名（fresh-YYYYMMDD-HHMMSS）")
    p.add_argument("--protected-files", required=True, help="受保护文件名清单（逗号分隔）")
    p.add_argument("--protected-dirs", required=True, help="受保护目录清单（逗号分隔）")
    p.add_argument("--gitignore", required=True, help="项目 .gitignore 路径")
    p.add_argument("--json", action="store_true", help="stdout JSON 计数")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    result = run(Path(a.specs_tp_dir), Path(a.archive_root), a.run_id,
                 [x.strip() for x in a.protected_files.split(",") if x.strip()],
                 [x.strip() for x in a.protected_dirs.split(",") if x.strip()],
                 Path(a.gitignore))
    return _emit(result, a.json)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
