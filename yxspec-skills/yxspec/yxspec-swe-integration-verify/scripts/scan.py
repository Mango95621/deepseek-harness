#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""grouping 模块/接口确定性提取 + 分组提案 merge 落盘（旧单体 Step 2.1~2.3/2.5/2.7 收编）。

机械提取与语义推导分离：
  - extract 子命令：扫 SW-ARCH 模块表 + SW-IF 接口映射 + .it-sandbox-meta.json pick_log，
    产出「范围接口映射 derive-inventory.json」（LLM 推导的唯一事实底稿，扫描器不猜分组）；
  - merge 子命令：把 LLM 推导证据（derive-L*.yaml，含逐分组 level/id/name/模块/接口/理由）
    机械校验后落 it-grouping-proposal.md（提案表列与旧文 2.5 逐字）。

YAML 解析手写行式（不 import yaml——策略 cell 自包含仅 stdlib；fm_yaml 先例）。
输出协议：stdout JSON（{"ok", "stats", "issues"}，UTF-8）；
退出码：0 = PASS；1 = FAIL（输入缺失 / 分组表不合规）。
"""
from __future__ import annotations

import argparse
import glob as _glob
import json
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

_TABLE_ROW_RE = re.compile(r"^\s*\|(.+)\|\s*$")


# ── 手写行式 YAML 子集（derive-*.yaml 专用：两层的 key: value / list of dict） ──
def _load_derive_yaml(path: Path) -> dict:
    groups: list[dict] = []
    in_groups = False
    cur: dict | None = None
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.rstrip()
        if not line.strip() or line.strip().startswith("#"):
            continue
        if line.startswith(" ") or line.startswith("-"):
            if not in_groups:
                continue
            s = line.strip()
            if s.startswith("- "):
                if cur:
                    groups.append(cur)
                cur = {}
                s = s[2:].strip()
            if cur is None:
                continue
            if ":" in s:
                k, _, v = s.partition(":")
                cur[k.strip()] = v.strip().strip("'\"")
            continue
        key, _, _ = line.partition(":")
        in_groups = key.strip() == "groups"
    if cur:
        groups.append(cur)
    return {"groups": groups}


def cmd_extract(args) -> tuple[dict, list[str]]:
    issues: list[str] = []
    inv: dict = {"modules": [], "interfaces": [], "sandbox_modules": [], "in_scope_interfaces": []}

    sw_arch_files = sorted(_glob.glob(args.sw_arch_glob))
    if not sw_arch_files:
        issues.append(f"SW-ARCH 未命中: {args.sw_arch_glob}")
    else:
        for f in sw_arch_files:
            for line in Path(f).read_text(encoding="utf-8").splitlines():
                m = _TABLE_ROW_RE.match(line)
                if not m:
                    continue
                cells = [c.strip() for c in m.group(1).split("|")]
                if cells and re.fullmatch(r"MOD-\d+", cells[0]):
                    inv["modules"].append({"module_id": cells[0], "row": cells})

    sw_if_files: list[str] = []
    for pat in [p.strip() for p in args.sw_if_globs.split(",") if p.strip()]:
        sw_if_files.extend(sorted(_glob.glob(pat)))
    if not sw_if_files:
        issues.append(f"SW-IF 未命中: {args.sw_if_globs}")
    else:
        for f in sw_if_files:
            for line in Path(f).read_text(encoding="utf-8").splitlines():
                m = _TABLE_ROW_RE.match(line)
                if not m:
                    continue
                cells = [c.strip() for c in m.group(1).split("|")]
                for cell in cells:
                    for ifid in re.findall(r"IF-[A-Z0-9_-]+", cell):
                        if ifid not in inv["interfaces"]:
                            inv["interfaces"].append(ifid)

    meta_p = Path(args.meta_json)
    if not meta_p.exists():
        issues.append(f"沙盒元信息缺失: {meta_p}（先完成 sandbox-prepare 步）")
    else:
        try:
            meta = json.loads(meta_p.read_text(encoding="utf-8"))
        except ValueError as e:
            return inv, [f"沙盒元信息解析失败: {e}"]
        inv["sandbox_commit"] = str(meta.get("sandbox_commit", ""))
        inv["source_branch"] = str(meta.get("source_branch", ""))
        inv["pick_log"] = meta.get("pick_log") or []
        mods: list[str] = []
        for entry in inv["pick_log"]:
            subj = str(entry.get("subject", ""))
            for mod in re.findall(r"MOD-\d+", subj):
                if mod not in mods:
                    mods.append(mod)
        inv["sandbox_modules"] = mods
        if any(str(e.get("strategy", "")) == "manual_prep" for e in inv["pick_log"]):
            # --skip-pick 手动模式（sandbox-prepare 约定）：subject 声明「全量在范围」→ 放行为全量，无 MOD 可提非缺料
            inv["scope_mode"] = "manual_prep_full"
        elif not mods:
            issues.append("pick_log 未识别出任何 MOD-*（subject 缺模块标识？范围过滤将无候选）")

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(inv, ensure_ascii=False, indent=2), encoding="utf-8")
    return inv, issues


def cmd_merge(args) -> tuple[dict, list[str]]:
    issues: list[str] = []
    inv = json.loads(Path(args.inventory).read_text(encoding="utf-8"))
    levels = [l.strip() for l in args.levels.split(",") if l.strip()]
    columns = [c.strip() for c in args.proposal_columns.split(",") if c.strip()]
    width = args.id_seq_width

    groups: list[dict] = []
    derive_files = sorted(_glob.glob(args.derive_glob))
    if not derive_files:
        issues.append(f"无推导证据文件: {args.derive_glob}（LLM 按 references/rules/grouping-rules.md 推导后回填）")
    for f in derive_files:
        groups.extend(_load_derive_yaml(Path(f))["groups"])
    if not groups:
        issues.append("推导证据零分组——先按 grouping-rules.md 完成推导再 merge")

    seq: dict[str, int] = {}
    seen_names: set[str] = set()
    for g in groups:
        lvl = str(g.get("level", "")).strip()
        if lvl not in levels:
            issues.append(f"分组 level 非法: {lvl!r}（允许 {levels}）")
            continue
        seq[lvl] = seq.get(lvl, 0) + 1
        gid = g.get("group_id", "").strip() or f"{lvl}-{seq[lvl]:0{width}d}"
        g["group_id"] = gid
        name = str(g.get("group_name", "")).strip()
        if not name:
            issues.append(f"分组 {gid} 缺 group_name")
        elif name in seen_names:
            issues.append(f"group_name 重复: {name}")
        seen_names.add(name)
        if not str(g.get("participating_modules", "")).strip():
            issues.append(f"分组 {gid} 缺参与模块")
        if not str(g.get("covered_interfaces", "")).strip():
            issues.append(f"分组 {gid} 缺被测接口")
        if not str(g.get("reason", "")).strip():
            issues.append(f"分组 {gid} 缺理由")

    rows = "\n".join(
        "| " + " | ".join(str(g.get({
            "group_id": "group_id", "level": "level", "group_name": "group_name",
            "参与模块": "participating_modules", "被测接口": "covered_interfaces", "理由": "reason",
        }.get(c, c), "")).strip() for c in columns) + " |"
        for g in groups)

    header = "| " + " | ".join(columns) + " |"
    divider = "|" + "|".join(["----------"] * len(columns)) + "|"
    table = "\n".join([header, divider, rows]) if rows else "\n".join([header, divider])
    counts = {lvl: sum(1 for g in groups if g.get("level") == lvl) for lvl in levels}

    doc = (
        "# 集成测试分组提案（it-grouping-proposal）\n\n"
        f"> 推导依据：references/rules/grouping-rules.md（L1/L2/L3 判据）；范围 = sandbox pick_log 实际入仓模块。\n"
        f"> 分组计数：L1 {counts.get('L1', 0)} / L2 {counts.get('L2', 0)} / L3 {counts.get('L3', 0)}"
        f"（共 {len(groups)} 个）。\n"
        f"> source_branch: {inv.get('source_branch', '')} · sandbox_commit: {inv.get('sandbox_commit', '')}\n\n"
        f"{table}\n")
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(doc, encoding="utf-8")

    stats = {"group_total": len(groups), "by_level": counts, "proposal": str(out)}
    return stats, issues


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-integration-verify 分组提取与提案落盘（旧 Step 2）")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_extract = sub.add_parser("extract", help="模块/接口/沙盒范围确定性提取")
    p_extract.add_argument("--sw-arch-glob", required=True)
    p_extract.add_argument("--sw-if-globs", required=True)
    p_extract.add_argument("--meta-json", required=True)
    p_extract.add_argument("--out", required=True, help="范围接口映射 derive-inventory.json 输出")
    p_extract.add_argument("--json", action="store_true", help="兼容占位：输出恒为 JSON")
    p_extract.set_defaults(fn=lambda a: cmd_extract(a))

    p_merge = sub.add_parser("merge", help="推导证据 merge 落提案")
    p_merge.add_argument("--inventory", required=True, help="extract 产物（范围底稿）")
    p_merge.add_argument("--derive-glob", required=True, help="LLM 推导证据 derive-L*.yaml glob")
    p_merge.add_argument("--out", required=True, help="it-grouping-proposal.md 输出")
    p_merge.add_argument("--levels", required=True, help="层级序，逗号分隔")
    p_merge.add_argument("--id-seq-width", type=int, required=True, help="group_id 序号宽度")
    p_merge.add_argument("--proposal-columns", required=True, help="提案表列，逗号分隔")
    p_merge.add_argument("--json", action="store_true", help="兼容占位：输出恒为 JSON")
    p_merge.set_defaults(fn=lambda a: cmd_merge(a))

    args = ap.parse_args()
    result, issues = args.fn(args)   # type: ignore[attr-defined]
    payload = {"ok": not issues, "stats": result if isinstance(result, dict) else {"items": len(result)},
               "issues": issues}
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0 if not issues else 1


if __name__ == "__main__":
    sys.exit(main())
