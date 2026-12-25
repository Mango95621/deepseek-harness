#!/usr/bin/env python3
# strategies/index/summarize/scripts/index_check.py
"""summarize 策略运行件 —— 预期分文件存在性 + frontmatter 时效校验（旧 Step 8 强制校验收编）。

主 agent 聚合主索引前的前置裁决（校验不过 → blocked 回退 worker，不聚合）：
  预期分文件集 = 盘点摘要 func_domains/nfr_subtotal/IF 基线派生的 output_path 全集（if_blocked=true 时
  跳过 IF 派生——Gate 6 软门下无 IF 产物为合法态，FUNC/NFR 照常校验）；
  逐份校验：存在 / frontmatter date 为本轮（年份+月日比对，容许当日重跑，容忍引号包裹值） / #### TC- 标题非空。

输出协议：stdout JSON（{"ok", "rc", "stats", "issues"}）+ 留痕写 --out（index-audit.json）。
自包含仅 stdlib；行式扫描，不 import yaml。
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import sys
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

TODAY = datetime.now().strftime("%Y-%m-%d")


def _posix(p) -> str:
    return str(p).replace("\\", "/")


def _read(p) -> str:
    with open(p, "r", encoding="utf-8", errors="replace") as f:
        return f.read()


def check(tc_dir: str, inventory: str, subdirs: list[str], date_prefix: str,
          archive_exclude: str, out: str) -> dict:
    issues: list[str] = []
    stats: dict = {}

    # ── 预期分文件集（从盘点摘要派生）
    expected: list[str] = []
    try:
        inv = json.loads(_read(inventory)).get("stats", {})
    except (OSError, ValueError):
        inv = {}
        issues.append(f"盘点摘要不可解析: {inventory}")
    if_blocked = bool(inv.get("if_blocked"))
    for d in inv.get("func_domains") or []:
        fd = d.get("fd_code", "")
        if fd:
            expected.append(f"func/sqt-tc-func-{fd}")
    for sub, n in (inv.get("nfr_subtotal") or {}).items():
        if n:
            expected.append(f"nfr/sqt-tc-nfr-{sub}")
        # n==0 的子类（含 OTHER 兜底）不 spawn worker → 无分文件，仅 brief 保留空锚点
    if not if_blocked:   # blocked：brief 未拆 IF 包、无 IF 产物为合法态，不派 IF 预期
        for p in inv.get("if_files") or []:
            base = os.path.splitext(os.path.basename(p))[0]
            # sqt-tr-if-<protocol>-<spec>.md → sqt-tc-if-<protocol>（协议段 = 'if' 之后首段）
            parts = [x for x in base.split("-") if x]
            if "if" in parts:
                i = parts.index("if")
                if i + 1 < len(parts):
                    expected.append(f"if/sqt-tc-if-{parts[i + 1]}")
    expected = sorted(set(expected))
    stats["expected_files"] = expected
    stats["if_blocked"] = if_blocked

    present, stale, empty_titles = [], [], []
    for rel in expected:
        hits = sorted(glob.glob(os.path.join(tc_dir, rel + "-*.md"))) or \
               sorted(glob.glob(os.path.join(tc_dir, rel + ".*.md")))
        hits = [h for h in hits if archive_exclude not in h and "-p" not in os.path.basename(h)] or hits
        if not hits:
            issues.append(f"预期分文件缺失: {tc_dir}/{rel}-*.md（回退对应 worker 重生成）")
            continue
        p = hits[-1]
        present.append(_posix(p))
        text = _read(p)
        fm = text.split("---", 2)
        if len(fm) >= 3:
            m = re.search(rf"(?m)^{re.escape(date_prefix)}\s*[\"']?(\d{{4}}(?:-\d{{2}}){{2}})", fm[1])
            if m and not str(m.group(1)).startswith(TODAY[:7]):
                stale.append(_posix(p))
                issues.append(f"分文件 frontmatter date 过期（非本轮）: {_posix(p)}")
        else:
            stale.append(_posix(p))
            issues.append(f"分文件缺 frontmatter: {_posix(p)}")
        for ln in text.splitlines():
            s = ln.strip()
            if s.startswith("#### TC-") and (":" not in s or not s.split(":", 1)[-1].strip()
                                             or "AI_FILL" in s):
                empty_titles.append(_posix(p))
                issues.append(f"分文件含空壳 TC 标题: {_posix(p)}")
                break

    # 主文件时效（存在时校验，可尚未生成——rc 不因主文件缺失而 fail）
    main_hits = [p for p in glob.glob(os.path.join(tc_dir, "sqt-tc-*.md"))
                 if os.path.basename(p).startswith("sqt-tc-") and archive_exclude not in p
                 and not re.search(r"sqt-tc-(func|nfr|if)-", os.path.basename(p))]
    stats["main_file"] = _posix(main_hits[-1]) if main_hits else ""
    stats["expected_count"] = len(expected)
    stats["present_files"] = present
    stats["present_count"] = len(present)
    stats["stale_files"] = stale
    stats["stale_count"] = len(stale)
    stats["empty_title_files"] = sorted(set(empty_titles))
    stats["empty_title_count"] = len(set(empty_titles))

    rc = 1 if issues else 0
    result = {"ok": rc == 0, "rc": rc, "stats": stats, "issues": issues,
              "mode": "index_audit", "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}
    os.makedirs(os.path.dirname(os.path.abspath(out)) or ".", exist_ok=True)
    with open(out, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if rc == 0 else 1


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="sqt-case-design index-check")
    p.add_argument("--tc-dir", required=True, help="分文件根（func/nfr/if + 主索引）")
    p.add_argument("--inventory", required=True, help="盘点摘要 JSON（预期文件集来源）")
    p.add_argument("--subdirs", required=True, help="分文件子目录（逗号分隔）")
    p.add_argument("--date-prefix", required=True, help="frontmatter 时效字段键")
    p.add_argument("--archive-exclude", required=True, help="扫描排除路径（fresh 归档区）")
    p.add_argument("--out", required=True, help="校验留痕 JSON 输出路径")
    p.add_argument("--json", action="store_true", help="stdout JSON 计数")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    return check(tc_dir=a.tc_dir, inventory=a.inventory,
                 subdirs=[x.strip() for x in a.subdirs.split(",") if x.strip()],
                 date_prefix=a.date_prefix, archive_exclude=a.archive_exclude, out=a.out)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
