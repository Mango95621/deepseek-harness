#!/usr/bin/env python3
# strategies/fresh/archive/scripts/guard.py
"""archive 策略运行件 —— --fresh 先破归档的确定性半（旧命令 --fresh Step A 内联 bash 收编）。

只做四件机械事（语义判定「用户是否请求 fresh 及 scope」由主 agent 在 strategy.md 侧完成）：
  1. 归档清单按 scope 命中：--all / --top=func|nfr|if / --domain=<fd> / --subtype=<sub> / --protocol=<p>
  2. mv 白名单校验：specs_tc_dir 下仅 sqt-tc 分文件族与主索引可移动；命中受保护文件/目录 → rc=1 拒绝
  3. 隔离移动：命中清单 → archive_root/<run_id>/（保留相对目录结构；不 rm、不留原地副本）
  4. .gitignore 隔离保证：archive_root 未在 .gitignore 则追加

输出协议：stdout JSON（{"ok": bool, "stats": {...}, "issues": [...]}）。
退出码：0 = 归档完成；1 = 受保护对象命中 / 无命中清单可归档。
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
import yaml
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")


def _emit(payload: dict) -> int:
    print(json.dumps(payload, ensure_ascii=False, indent=2))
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


def scope_hits(tc_dir: Path, briefs_dir: Path, scope: str, domain: str,
               subtype: str, protocol: str, spec_id: str) -> list[Path]:
    """按 scope 精确命中归档清单（分文件 + brief + 主索引；scope 外不动）。"""
    hits: list[Path] = []
    func = nfr = ifc = False
    if scope == "all":
        func = nfr = ifc = True
    elif scope == "func":
        func = True
    elif scope == "nfr":
        nfr = True
    elif scope == "if":
        ifc = True

    def _add_dir(sub: str, patterns: list[str]) -> None:
        base = tc_dir / sub
        if not base.is_dir():
            return
        for pat in patterns:
            hits.extend(sorted(base.glob(pat)))

    if func:
        if domain:
            _add_dir("func", [f"sqt-tc-func-{domain}-*.md"])
        else:
            _add_dir("func", ["sqt-tc-func-*.md"])
    if nfr:
        if subtype:
            _add_dir("nfr", [f"sqt-tc-nfr-{subtype}-*.md"])
        else:
            _add_dir("nfr", ["sqt-tc-nfr-*.md"])
    if ifc:
        if protocol:
            _add_dir("if", [f"sqt-tc-if-{protocol}*.md"])
        else:
            _add_dir("if", ["sqt-tc-if-*.md"])

    # Briefing Pack 按 scope 随归档
    if briefs_dir.is_dir():
        if domain:
            hits.extend(sorted(briefs_dir.glob(f"sqt-tc-brief-func-{domain}-*.md")))
        elif subtype:
            hits.extend(sorted(briefs_dir.glob(f"sqt-tc-brief-nfr-{subtype}-*.md")))
        elif protocol:
            hits.extend(sorted(briefs_dir.glob(f"sqt-tc-brief-if-{protocol}-*.md")))
        elif scope == "all":
            hits.extend(sorted(briefs_dir.glob("sqt-tc-brief-*.md")))

    # 主索引随归档（master-index 步重新聚合）
    if spec_id:
        main = tc_dir / f"sqt-tc-{spec_id}.md"
        if main.exists():
            hits.append(main)
    return sorted(set(hits))


def run(specs_tc_dir: Path, briefs_dir: Path, archive_root: Path, run_id: str,
        scope: str, domain: str, subtype: str, protocol: str, spec_id: str,
        protected_files: list[str], protected_dirs: list[str],
        gitignore: Path) -> dict:
    issues: list[str] = []
    moved: list[str] = []
    protected_hit: list[str] = []
    if not specs_tc_dir.is_dir():
        return {"ok": False, "stats": {}, "issues": [f"SQT-TC 产物目录不存在: {specs_tc_dir}"]}

    # ── 1. 白名单盘点（先全部校验，再动手——防半途误归档）
    candidates = scope_hits(specs_tc_dir, briefs_dir, scope, domain, subtype, protocol, spec_id)
    if not candidates:
        return {"ok": False, "stats": {"protected_hit": []},
                "issues": [f"归档清单 scope={scope} 无命中文件可归档（{specs_tc_dir}）——核对 scope/domain/subtype/protocol 参数"]}
    for pf in protected_files:
        for base in (specs_tc_dir,):
            if (base / pf).exists():
                protected_hit.append(str(base / pf).replace("\\", "/"))
    for pd in protected_dirs:
        p = Path(pd)
        if p.exists():
            protected_hit.append(pd.replace("\\", "/"))
    if protected_hit:
        issues.append("命中跨阶段权威输入，严禁归档（fresh 红线）: " + ", ".join(protected_hit))

    # ── 2. 隔离移动（保留相对目录结构；不 rm、不留原地副本）
    dst_dir = archive_root / run_id
    for src in candidates:
        rel = None
        for base in (specs_tc_dir.parent, briefs_dir.parent):
            try:
                rel = src.relative_to(base)
                break
            except ValueError:
                continue
        dst = dst_dir / (rel if rel is not None else Path(src.name))
        if dst.exists():
            issues.append(f"归档位已占用（防重复归档）: {dst}")
            continue
        if not issues:
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(src), str(dst))
            moved.append(f"{Path(src).as_posix()} -> {dst.as_posix()}")

    if issues:
        return {"ok": False, "stats": {"moved": moved, "protected_hit": protected_hit},
                "issues": issues}

    # ── 3. .gitignore 隔离保证
    gi_action = ensure_gitignored(gitignore, archive_root.as_posix())

    return {"ok": True,
            "stats": {"moved": moved, "moved_count": len(moved),
                      "scope": scope, "domain": domain, "subtype": subtype,
                      "protocol": protocol, "protected_hit": protected_hit,
                      "gitignore": gi_action, "archive_dir": dst_dir.as_posix()},
            "issues": []}


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="fresh-archive guard")
    p.add_argument("--specs-tc-dir", required=True, help="SQT-TC 产物目录（func/nfr/if 分文件 + 主索引所在）")
    p.add_argument("--briefs-dir", required=True, help="Briefing Pack 目录（按 scope 随归档）")
    p.add_argument("--archive-root", required=True, help="归档区根（project/.fresh-archive）")
    p.add_argument("--run-id", required=True, help="本轮归档目录名（fresh-YYYYMMDD-HHMMSS）")
    p.add_argument("--scope", required=True, choices=["all", "func", "nfr", "if"], help="归档范围（--top/--all 对应）")
    p.add_argument("--domain", default="", help="单功能域短码（仅 --top=FUNC，可选）")
    p.add_argument("--subtype", default="", help="单 NFR 子类（仅 --top=NFR，可选）")
    p.add_argument("--protocol", default="", help="单协议类型（仅 --top=IF，可选）")
    p.add_argument("--spec-config", required=True, help="project/config/yxspec.json（主索引导命名）")
    p.add_argument("--protected-files", required=True, help="受保护文件名清单（逗号分隔）")
    p.add_argument("--protected-dirs", required=True, help="受保护目录清单（逗号分隔）")
    p.add_argument("--gitignore", required=True, help="项目 .gitignore 路径")
    p.add_argument("--json", action="store_true", help="stdout JSON 计数")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    spec_id = ""
    try:
        spec_id = str((yaml.safe_load(Path(a.spec_config).read_text(encoding="utf-8")) or {}).get("spec_id") or "")
    except (OSError, ValueError, yaml.YAMLError):
        pass
    result = run(Path(a.specs_tc_dir), Path(a.briefs_dir), Path(a.archive_root), a.run_id,
                 a.scope, a.domain, a.subtype, a.protocol, spec_id,
                 [x.strip() for x in a.protected_files.split(",") if x.strip()],
                 [x.strip() for x in a.protected_dirs.split(",") if x.strip()],
                 Path(a.gitignore))
    return _emit(result)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
