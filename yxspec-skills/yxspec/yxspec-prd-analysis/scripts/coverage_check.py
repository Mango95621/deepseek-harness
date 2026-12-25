"""coverage_check.py — parsed 文件 × 锚点全集覆盖差距报告（V2.0 锚点线）。

核心原则：只检测，不修改；报告不阻塞，建议不强制。

在 extract 前运行，扫描 parsed 文件中的 hex 命令码，
与锚点索引 keywords 全集交叉比对，输出三层报告。
"""

from __future__ import annotations
import json
import os
import re
from collections import defaultdict
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

import yaml


# ── hex 命令码提取 ──────────────────────────────────────────────────────────

# 协议文档中的 hex 命令码模式（如 0x01, 0x3A, 0x7E）
HEX_CMD_RE = re.compile(r"\b0x[0-9A-Fa-f]{2}\b")

# 非协议上下文的 hex 码排除模式（寄存器地址、内存偏移等）
EXCLUDE_CONTEXTS = [
    r"寄存器.*0x[0-9A-Fa-f]{2}",
    r"地址.*0x[0-9A-Fa-f]{2,}",
    r"内存.*0x[0-9A-Fa-f]{2,}",
]


def extract_hex_commands(file_path: str) -> Set[str]:
    """从 parsed 文件中提取 hex 命令码集合。

    只在表格行和章节标题中搜索，排除代码块和非协议上下文。
    """
    text = Path(file_path).read_text(encoding="utf-8")

    # 排除非协议上下文行
    for pattern in EXCLUDE_CONTEXTS:
        text = re.sub(pattern, "", text, flags=re.IGNORECASE)

    commands = set()
    for line in text.split("\n"):
        stripped = line.strip()
        # 只在表格行（含 |）、章节标题（含 § 或 ##）、命令列表行中搜索
        if "|" in stripped or stripped.startswith("#") or "§" in stripped or "命令" in stripped or "0x" in stripped:
            found = HEX_CMD_RE.findall(stripped)
            for c in found:
                commands.add(c.upper())

    return commands


# ── 锚点索引 keywords 加载（锚点线 V2.0，替代指纹树 YAML 遍历）───────────────

def load_anchor_keywords(anchor_index_path: str) -> Dict[str, Dict[str, Any]]:
    """加载 anchor_index.json 全部锚点的 keywords + name，
    返回 {keyword_lower: {anchor_id, domain, type, name}}。"""
    idx = json.loads(Path(anchor_index_path).read_text(encoding="utf-8"))

    keywords_map = {}
    for aid, ent in (idx.get("entries", {}) or {}).items():
        if not isinstance(ent, dict):
            continue
        type_code = str(ent.get("type_code", "") or "")
        domain_code = str(ent.get("domain", "") or "")
        name = str(ent.get("name", "") or "")
        kws = list(ent.get("keywords") or [])
        if name and len(name) >= 2:
            kws.append(name)  # 锚点名参与匹配（等价旧 LEAF 名匹配）
        for kw in kws:
            kw_lower = str(kw).strip().lower()
            if kw_lower and len(kw_lower) >= 2:  # 跳过单字
                # hex 码统一大写
                if kw_lower.startswith("0x"):
                    kw_lower = kw_lower.upper()
                keywords_map[kw_lower] = {
                    "anchor_id": aid,
                    "domain": domain_code,
                    "type": type_code,
                    "name": name,
                }
    return keywords_map


def load_anchor_domains(anchor_index_path: str) -> Dict[str, Dict[str, Any]]:
    """加载 anchor_index.json 全部 F-type 类别信息，返回 {domain_code: {fc, name, anchor_count}}。"""
    idx = json.loads(Path(anchor_index_path).read_text(encoding="utf-8"))
    domains = {}
    for dom in idx.get("domains", []):
        if dom.get("type_code") != "F":
            continue
        dc = str(dom.get("domain_code", "") or "")
        if not dc:
            continue
        domains[dc] = {
            "fc": dc.zfill(2),  # 锚点线 fc = 类别 id
            "description": str(dom.get("description", "") or "")[:80],
            "anchor_count": int(dom.get("anchor_count", 0) or 0),
        }
    return domains


# ── hex 码冲突检测 ──────────────────────────────────────────────────────────

def detect_hex_collisions(keywords_map: Dict[str, Dict]) -> List[Dict]:
    """检测同一 hex 码在多个 domain 的 LEAF 中出现的情况。"""
    hex_domains = defaultdict(list)
    for kw, info in keywords_map.items():
        if kw.startswith("0X"):  # hex 码
            domain = info["domain"]
            hex_domains[kw].append(info)

    collisions = []
    for hex_code, entries in hex_domains.items():
        domains = set(e["domain"] for e in entries)
        if len(domains) >= 2:
            collisions.append({
                "hex_code": hex_code,
                "domains": sorted(domains),
                "entries": [{"anchor_id": e["anchor_id"], "name": e["name"]}
                            for e in entries],
            })

    return collisions


# ── 主检查函数 ──────────────────────────────────────────────────────────────

def run_coverage_check(config: Dict[str, Any], strict: bool = False) -> Dict[str, Any]:
    """执行覆盖检查（锚点线 V2.0：parsed × 锚点全集 keywords 交叉比对）。

    Args:
        config: pipeline 配置字典
        strict: True 时 CRITICAL 返回 rc=1

    Returns:
        {critical, warnings, info, verdict, passed, domain_filter_snapshot}
    """
    parsed_dir = config["parsed_dir"]
    anchor_index_path = os.path.join(
        config.get("extracted_dir", "project/inputs/extracted/prd"), "anchor_index.json")
    extracted_dir = config.get("extracted_dir", "project/inputs/extracted/prd")

    # 1. 加载锚点索引数据（锚点线 V2.0）
    keywords_map = load_anchor_keywords(anchor_index_path)
    all_keywords_set = set(keywords_map.keys())

    fp_domains = load_anchor_domains(anchor_index_path)
    domain_filter = config.get("domain_filter", {})
    included = domain_filter.get("include", [])
    excluded = domain_filter.get("exclude", [])

    # 2. 扫描 parsed 文件
    parsed_path = Path(parsed_dir)
    md_files = sorted(parsed_path.glob("**/*.md"))
    file_commands: Dict[str, Set[str]] = {}
    file_names: Dict[str, str] = {}  # stem → full name

    for md_file in md_files:
        fname = md_file.name
        file_names[fname] = str(md_file)
        commands = extract_hex_commands(str(md_file))
        if commands:  # 只记录有 hex 码的文件
            file_commands[fname] = commands

    # 3. 交叉比对
    # P2-coverage(2026-08-19)：口径扩展——不仅查 keywords，还查 merged 条目的
    # description/params 是否已覆盖该命令码（实测 137 个"未匹配"中 ~130 是码值在
    # merged 描述里而非 keywords → 假阳性；真提漏只有 ~3 个）
    merged_text = ""
    merged_path = os.path.join(extracted_dir, "prd-merged.md")
    if os.path.exists(merged_path):
        try:
            merged_text = open(merged_path, encoding="utf-8", errors="ignore").read().lower()
        except Exception:
            merged_text = ""

    critical = []
    warnings = []

    for fname, commands in sorted(file_commands.items()):
        matched = set()
        unmatched = set()
        matched_domains: Dict[str, List[str]] = defaultdict(list)

        for cmd in commands:
            if cmd in all_keywords_set or cmd.lower() in all_keywords_set:
                matched.add(cmd)
                info = keywords_map.get(cmd) or keywords_map.get(cmd.lower(), {})
                domain = info.get("domain", "?")
                matched_domains[domain].append(cmd)
            elif merged_text and cmd.lower() in merged_text:
                # P2-coverage：码值在 merged 描述/参数里已覆盖 → 不算提漏
                matched.add(cmd)
                matched_domains["(merged desc)"].append(cmd)
            else:
                unmatched.add(cmd)

        total = len(commands)
        matched_count = len(matched)
        coverage = matched_count / total if total > 0 else 1.0

        matched_list = sorted(matched)
        unmatched_list = sorted(unmatched)

        # C1: 零覆盖 → 可能缺域
        if coverage == 0.0 and len(unmatched_list) >= 3:
            critical.append({
                "id": "C1",
                "file": fname,
                "total_commands": total,
                "matched_commands": matched_list,
                "unmatched_commands": unmatched_list,
                "coverage": 0.0,
                "suggestion": (
                    f"锚点索引中 {len(unmatched_list)} 个命令码无一匹配。"
                    f"很可能缺少对应的功能域。建议："
                    f"1) 在锚点模板新增对应类别和锚点 "
                    f"2) 或确认该文件是否属于 domain_filter 要排除的域。"
                ),
            })

        # W1: 部分覆盖
        elif coverage < 0.6:
            warnings.append({
                "id": "W1",
                "file": fname,
                "total_commands": total,
                "matched_commands": matched_list,
                "unmatched_commands": unmatched_list,
                "coverage": round(coverage, 2),
                "matched_domains": {k: sorted(v) for k, v in matched_domains.items()},
                "suggestion": (
                    f"覆盖率仅 {coverage:.0%}。{len(unmatched_list)} 个命令码未匹配。"
                    f"建议检查相关域的 keywords 是否需要增强。"
                ),
            })

    # W3: hex 码跨域冲突
    collisions = detect_hex_collisions(keywords_map)
    if collisions:
        warnings.append({
            "id": "W3",
            "count": len(collisions),
            "collisions": collisions,
            "suggestion": (
                f"发现 {len(collisions)} 个 hex 码在多个域中语义不同。"
                "确认各域中的 hex 码含义是否一致。若为跨协议歧义，"
                "建议 keywords 加域前缀区分。"
            ),
        })

    # C2: domain_filter 域不存在
    all_domain_codes = set(fp_domains.keys())
    for d in included:
        if d not in all_domain_codes:
            critical.append({
                "id": "C2",
                "domain": d,
                "suggestion": f"domain_filter.include 中的 '{d}' 不在锚点索引中。"
                               f"请检查域名拼写或先创建该域。",
            })

    # W4: include 域在所有文件中 0 命中
    all_matched_domains = set()
    for _fname, commands in file_commands.items():
        for cmd in commands:
            if cmd in all_keywords_set:
                all_matched_domains.add(keywords_map.get(cmd, {}).get("domain", ""))

    for d in included:
        if d not in all_matched_domains and d in all_domain_codes:
            pass  # 无 hex 码匹配不代表域不应 include（可能有纯文本需求）

    # 4. INFO: 覆盖矩阵 + 建议 keywords
    domain_list = sorted(included) if included else sorted(all_domain_codes)

    coverage_matrix = {}
    for fname, commands in sorted(file_commands.items()):
        row = {}
        for d in domain_list:
            # 计算该文件中属于域 d 的 hex 码命中数
            d_kws = {k for k, v in keywords_map.items() if v["domain"] == d}
            hits = len(commands & d_kws)
            denominator = len(commands) if commands else 1
            # 只输出有命中的域，避免全零矩阵
            row[d] = round(hits / denominator, 2) if denominator > 0 else 0.0
        coverage_matrix[fname] = row

    # 建议 keywords: 未匹配的 hex 码 × 文件名（供人工参考）
    keyword_suggestions = []
    for fname, commands in sorted(file_commands.items()):
        unmatched = sorted(c for c in commands if c not in all_keywords_set)
        if unmatched:
            keyword_suggestions.append({
                "file": fname,
                "unmatched_commands": unmatched,
                "note": "以下 hex 码在锚点索引中无匹配，建议人工确认是否需要新增锚点或增强 keywords",
            })

    # 5. domain_filter 快照
    excluded_with_hits = []
    for d in excluded:
        d_kws = {k for k, v in keywords_map.items() if v["domain"] == d}
        for _fname, commands in file_commands.items():
            if commands & d_kws:
                excluded_with_hits.append({
                    "domain": d,
                    "file": _fname,
                    "matched_commands": sorted(commands & d_kws),
                })

    domain_filter_snapshot = {
        "included": sorted(included) if included else sorted(all_domain_codes),
        "excluded": sorted(excluded),
        "excluded_with_hits": excluded_with_hits,
        "note": "excluded_with_hits 的域被排除但在文档中有引用，请确认排除是否合理",
    }

    # 6. 判定
    has_critical = len(critical) > 0
    has_warnings = len(warnings) > 0

    if has_critical:
        verdict_level = "critical"
        summary = f"{len(critical)} CRITICAL + {len(warnings)} WARNING。建议先修复 CRITICAL 再 extract。"
    elif has_warnings:
        verdict_level = "warn"
        summary = f"{len(warnings)} WARNING。建议人工确认后继续。"
    else:
        verdict_level = "ok"
        summary = "覆盖检查通过。所有 hex 命令码在锚点索引中均有匹配。"

    # 估算 UNANCHORED
    total_unmatched = sum(
        sum(1 for c in cmds if c not in all_keywords_set)
        for cmds in file_commands.values()
    )
    estimated_unanchored = max(0, total_unmatched // 2)  # 粗略估计：每2个未匹配hex码≈1条UNANCHORED

    report = {
        "generated_at": _timestamp(),
        "parsed_files": len(md_files),
        "files_with_commands": len(file_commands),
        "fingerprint_domains": len(all_domain_codes),
        "included_domains": sorted(included) if included else sorted(all_domain_codes),
        "excluded_domains": sorted(excluded),
        "critical": critical,
        "warnings": warnings,
        "info": {
            "coverage_matrix": coverage_matrix,
            "keyword_suggestions": keyword_suggestions,
            "domain_filter_snapshot": domain_filter_snapshot,
        },
        "verdict": {
            "level": verdict_level,
            "blocking": strict and has_critical,
            "summary": summary,
            "estimated_extract_unanchored": estimated_unanchored,
        },
        "passed": not (strict and has_critical),
    }

    return report


# ── CLI 入口 ────────────────────────────────────────────────────────────────

def cmd_coverage_check(args) -> int:
    """coverage-check 子命令入口。"""
    import config as cfg_mod

    config = cfg_mod.load_config(args.config)
    strict = getattr(args, "strict", False)
    out = getattr(args, "out", None) or os.path.join(
        config["extracted_dir"], "coverage-check-report.json"
    )

    print("=" * 60)
    print("PRD Analysis -- Coverage Check")
    print("=" * 60)
    print(f"  parsed_dir:       {config['parsed_dir']}")
    print(f"  anchor_index:     {os.path.join(config['extracted_dir'], 'anchor_index.json')}")
    print(f"  mode:             {'strict (blocking)' if strict else 'warn (non-blocking)'}")
    print()

    report = run_coverage_check(config, strict=strict)

    # 输出摘要
    print(f"Files scanned: {report['files_with_commands']}")
    print(f"Domains:       {report['fingerprint_domains']} total, "
          f"{len(report['included_domains'])} included, "
          f"{len(report['excluded_domains'])} excluded")
    print()

    if report["critical"]:
        print(f"--- CRITICAL ({len(report['critical'])}) ---")
        for c in report["critical"]:
            print(f"  [{c['id']}] {c.get('file', c.get('domain', ''))}")
            print(f"    → {c['suggestion'][:120]}")
        print()

    if report["warnings"]:
        print(f"--- WARNINGS ({len(report['warnings'])}) ---")
        for w in report["warnings"]:
            w_file = w.get('file') or str(w.get('count', '?')) + ' collisions'
            print(f"  [{w['id']}] {w_file}")
            if "coverage" in w:
                print(f"    coverage: {w['coverage']:.0%}, "
                      f"matched: {len(w.get('matched_commands', []))}/{w.get('total_commands', 0)}")
            if "suggestion" in w:
                print(f"    → {w['suggestion'][:120]}")
        print()

    print(f"Verdict: {report['verdict']['level'].upper()}")
    print(f"  {report['verdict']['summary']}")
    print(f"  Estimated UNANCHORED: ~{report['verdict']['estimated_extract_unanchored']}")
    print(f"\nReport: {out}")

    # 写 JSON 报告
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with open(out, "w", encoding="utf-8") as f:
        json.dump(report, f, ensure_ascii=False, indent=2)

    return 1 if (strict and report["critical"]) else 0


# ── helpers ─────────────────────────────────────────────────────────────────

def _timestamp() -> str:
    from datetime import datetime
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")
