#!/usr/bin/env python3
# strategies/fresh/archive/scripts/guard.py
"""archive 策略运行件 —— --fresh 先破归档的确定性半（旧命令 --fresh Step A 内联 bash 收编）。

只做三件机械事（语义判定「用户是否请求 fresh + 本轮 scope」由主 agent 在 strategy.md 侧完成）：
  1. 归档清单校验：specs_tr_dir 下仅白名单 glob（--patterns）命中的 sqt-tr 产物可移动；
     scope 外 / 受保护目录命中 → rc=1 拒绝（防误归档红线）
  2. 隔离移动：命中文件 → archive_root/<run_id>/<原相对名>.OLD.md（不 rm、不留原地副本）
  3. .gitignore 隔离保证：archive_root 未在 .gitignore 则追加

输出协议：stdout JSON（{"ok": bool, "stats": {...}, "issues": [...]}）。
退出码：0 = 归档完成；1 = 白名单外命中 / 无文件可归档。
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


def run(specs_tr_dir: Path, archive_root: Path, run_id: str,
        patterns: list[str], protected_dirs: list[str], gitignore: Path) -> dict:
    issues: list[str] = []
    moved: list[str] = []
    protected_hit: list[str] = []
    escaped: list[str] = []
    if not specs_tr_dir.is_dir():
        return {"ok": False, "stats": {}, "issues": [f"SQT-TR 产物目录不存在: {specs_tr_dir}"]}

    tr_root = specs_tr_dir.resolve()
    prot_roots = [Path(d).resolve() for d in protected_dirs if str(d).strip()]

    # ── 1. 白名单盘点 + 红线校验（先全部校验，再动手——防半途误归档）
    # 单层 glob 值（如 `sqt-tr-func-*.md`）按 rglob 递归命中（旧命令「保留相对目录结构」隐含可含子目录）；
    # 含目录分隔的显式路径值（如 `sub/*.md`）保持单层语义，由调用方精确指定。
    candidates: list[Path] = []
    for pat in patterns:
        hits = sorted(specs_tr_dir.rglob(pat)) if "/" not in pat else sorted(specs_tr_dir.glob(pat))
        candidates.extend(hits)
    candidates = sorted(set(candidates))
    if not candidates:
        return {"ok": False, "stats": {"moved": [], "protected_hit": []},
                "issues": [f"归档清单为空（{specs_tr_dir} 下白名单 {patterns} 无命中；"
                           f"scope 内无旧产物 = 无需归档，请核对 --top/--domain/--all 口径）"]}
    # 红线①（包含性）：每个归档候选必须 resolve 后仍在本阶段产物目录内 ——
    # 校验对象是**候选文件**（不是 specs_tr_dir 的归属），故 `--patterns "../prd/*.md"` 之类越界逃逸必被拦。
    for src in candidates:
        sr = src.resolve()
        if sr != tr_root and tr_root not in sr.parents:
            escaped.append(sr.as_posix())
    if escaped:
        issues.append("归档候选越出 SQT-TR 产物目录（fresh 红线·防误归档）: " + ", ".join(sorted(escaped)))
    # 红线②（显式保护清单）：受保护上游输入目录（prd/inputs/协议 references 等）绝不可在可移动集内
    for src in candidates:
        sr = src.resolve()
        for pr in prot_roots:
            if (sr == pr or pr in sr.parents) and pr.as_posix() not in protected_hit:
                protected_hit.append(pr.as_posix())
    if protected_hit:
        issues.append("受保护上游输入目录在可移动集内，严禁归档（fresh 红线）: " + ", ".join(protected_hit))

    # ── 2. 隔离移动（**保留相对目录结构**，叶子改名 <stem>.OLD.md；不 rm、不留原地副本）
    dst_dir = archive_root / run_id
    for src in candidates:
        if issues:
            break                       # 任一红线命中即整体拒绝，不半途归档
        try:
            rel = src.resolve().relative_to(tr_root)
        except ValueError:
            continue                    # 已计入 escaped，前面已拦
        dst = dst_dir / rel.parent / (src.stem + ".OLD.md")
        if dst.exists():
            issues.append(f"归档位已占用（防重复归档）: {dst}")
            continue
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(src), str(dst))
        moved.append(f"{src.as_posix()} -> {dst.as_posix()}")

    if issues:
        return {"ok": False, "stats": {"moved": moved, "protected_hit": protected_hit,
                                       "escaped": sorted(escaped)},
                "issues": issues}

    # ── 3. .gitignore 隔离保证
    gi_action = ensure_gitignored(gitignore, archive_root.as_posix())

    return {"ok": True,
            "stats": {"moved": moved, "moved_count": len(moved),
                      "patterns": patterns, "protected_hit": protected_hit,
                      "gitignore": gi_action, "archive_dir": dst_dir.as_posix()},
            "issues": []}


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="fresh-archive guard")
    p.add_argument("--specs-tr-dir", required=True, help="SQT-TR 产物目录（归档清单所在）")
    p.add_argument("--archive-root", required=True, help="归档区根（project/.fresh-archive）")
    p.add_argument("--run-id", required=True, help="本轮归档目录名（fresh-YYYYMMDD-HHMMSS）")
    p.add_argument("--patterns", required=True,
                   help="本轮 scope 归档 glob（逗号分隔白名单；--all 用三类全集）")
    p.add_argument("--protected-dirs", required=True, help="受保护上游输入目录清单（逗号分隔，红线）")
    p.add_argument("--gitignore", required=True, help="项目 .gitignore 路径")
    p.add_argument("--json", action="store_true", help="stdout JSON 计数")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    result = run(Path(a.specs_tr_dir), Path(a.archive_root), a.run_id,
                 [x.strip() for x in a.patterns.split(",") if x.strip()],
                 [x.strip() for x in a.protected_dirs.split(",") if x.strip()],
                 Path(a.gitignore))
    return _emit(result, a.json)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
