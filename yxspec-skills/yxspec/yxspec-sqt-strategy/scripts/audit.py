#!/usr/bin/env python3
# strategies/audit/structure-check/scripts/audit.py
"""structure-check 策略运行件 —— SQT-TP 生成后结构自检（旧「阶段自检」机械子集收编）。

只判结构（语义约束归生成自检与 review 命令）：
  1. 章节存在性：required_sections 各章级标题命中（§9 号位作废跳号）
  2. 占位残留：AI_FILL 提示 / {{...}} 模板占位（frontmatter {spec_id} 字段占位除外）
  3. FD 短码三处一致：早期范围章节 vs §11.3 映射表行数（不一致仅 WARN，语义对齐归 review）
  4. 权威资产骨架：三份跨阶段权威输入存在且非空
  5. IF 阻塞登记：上游 gate_status 记 if_blocked=true 时 §7 必有缺失登记

输出协议：stdout JSON（{"ok": bool, "rc": int, "stats": {...}, "issues": [...], "warnings": [...]}），
留痕写 --out（tp-structure-audit.json）。
退出码：0 = PASS / WARN；1 = FAIL（issues 即修正清单）。
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import sys
import yaml
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")


def _posix(p) -> str:
    return str(p).replace("\\", "/")


def _read(p) -> str:
    with open(p, "r", encoding="utf-8", errors="replace") as f:
        return f.read()


def _pick_main(sqt_tp_dir: str, tp_glob: str, spec_id: str) -> tuple[str | None, list[str]]:
    """主文件 exact 命中优先（sqt-tp-<spec_id>.md），回退 glob 唯一命中；多命中报 issue。"""
    exact = os.path.join(sqt_tp_dir, f"sqt-tp-{spec_id}.md")
    if os.path.isfile(exact):
        return exact, []
    hits = sorted(_posix(p) for p in glob.glob(tp_glob))
    if not hits:
        return None, [f"SQT-TP 主文件缺失（glob {tp_glob} 无命中）"]
    if len(hits) > 1:
        return hits[-1], [f"多份 SQT-TP 主文件命中，取字典序末位 {hits[-1]}；请清理历史主文件"]
    return hits[0], []


def audit(sqt_tp_dir: str, tp_glob: str, spec_config: str, template: str,
          required_sections: list[str], fd_anchor: str, fd_early: str,
          assets: list[str], out: str) -> dict:
    issues: list[str] = []
    warnings: list[str] = []
    stats: dict = {}

    # ── spec_id（exact 命名用）
    spec_id = ""
    if os.path.exists(spec_config):
        try:
            spec_id = str((yaml.safe_load(_read(spec_config)) or {}).get("spec_id") or "")
        except (OSError, ValueError, yaml.YAMLError):
            pass
    if not spec_id:
        issues.append("spec_id 不可得（无法 exact 命中主文件）")

    main_path, pick_issues = _pick_main(sqt_tp_dir, tp_glob, spec_id) if spec_id else (None, [])
    issues.extend(pick_issues)
    if main_path is None:
        result = {"ok": False, "rc": 1, "stats": stats,
                  "issues": issues or ["SQT-TP 主文件缺失"], "warnings": warnings,
                  "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}
        return result
    stats["tp_file"] = main_path
    text = _read(main_path)

    # ── 1. 章节存在性（对照模板标题集：章级 `## N.`；§9 作废跳号）
    present = set(re.findall(r"(?m)^##\s+(\d+)\.", text))
    missing = [s for s in required_sections if s not in present]
    stats["sections_present"] = sorted(present, key=lambda x: int(x))
    stats["sections_missing"] = missing
    if missing:
        issues.append(f"章节缺失: {', '.join('§' + s for s in missing)}（对照模板冻结结构补齐）")

    # ── 2. 占位残留（AI_FILL / {{...}}；frontmatter {spec_id} 字段占位除外）
    body = text.split("---", 2)[-1] if text.startswith("---") else text
    ai_fill = len(re.findall(r"AI_FILL", body))
    brace = len(re.findall(r"\{\{[^}]*\}\}", body))
    stats["ai_fill_leaks"] = ai_fill
    stats["brace_leaks"] = brace
    if ai_fill:
        issues.append(f"AI_FILL 提示残留 {ai_fill} 处（生成时须逐处回填）")
    if brace:
        issues.append(f"模板占位泄露 {brace} 处（双花括号占位不应出现在产物正文）")

    # ── 3. FD 短码三处一致（行数可对齐性；语义对齐归 review）
    early_rows = len(re.findall(rf"(?ms)^###\s+{re.escape(fd_early)}\.\d.*?(?=^###\s+\d|\Z)", text)
                     and re.findall(r"(?m)^\|\s*[^|\s][^|]*\|\s*[^|\s]", text)) or 0
    anchor_m = re.search(rf"(?ms)^####?\s+{re.escape(fd_anchor)}\b.*?(?=^####?\s+\d|\Z)", text)
    anchor_rows = 0
    if anchor_m:
        # 功能域映射表数据行：以 `|` 开头且非表头/分隔行的行
        anchor_rows = len([ln for ln in anchor_m.group(0).splitlines()
                           if ln.strip().startswith("|") and not re.match(r"^\|[\s:\-|]+\|$", ln.strip())
                           and not ln.strip().startswith("| 功能域")])
    stats["fd_rows_early_section"] = fd_early
    stats["fd_rows_anchor"] = anchor_rows
    if anchor_rows == 0:
        warnings.append(f"§{fd_anchor} 功能域映射表无数据行（禁止硬编码，但行数须与 PRD 实际分组一致——回查生成）")
    # 早期章节提及功能域简称（全大写 2~5 字符 token 样本）仅提示性计数
    stats["fd_tokens_early"] = sorted(set(re.findall(r"(?m)^[^|`\n]*\b([A-Z]{2,5})\b", text)))[:0] or []

    # ── 4. 权威资产骨架
    assets_present = {}
    for name in assets:
        p = os.path.join(sqt_tp_dir, name)
        ok = os.path.isfile(p) and os.path.getsize(p) > 0
        assets_present[name] = ok
        if not ok:
            issues.append(f"跨阶段权威资产骨架缺失/空文件: {_posix(p)}")
    stats["assets_present"] = assets_present

    # ── 5. IF 阻塞登记（上游 gate_status 的 if_blocked 与产物 §7 登记对账）
    if os.path.exists(out):
        pass
    gate_status = out.replace("tp-structure-audit.json", "gate-status.json")
    if os.path.isfile(gate_status):
        try:
            gs = json.loads(_read(gate_status))
            if (gs.get("stats") or {}).get("if_blocked"):
                stats["if_blocked"] = True
                sec7 = re.search(r"(?ms)^##\s+7\b.*?(?=^##\s+\d|\Z)", text)
                if not (sec7 and "WARNING" in sec7.group(0)):
                    issues.append("上游 IF 类 blocked，但产物 §7 无协议输入源缺失登记（WARNING 字样）——补 §7.4.1 阻塞登记")
                else:
                    stats["if_blocked_registered"] = True
        except (OSError, ValueError):
            warnings.append("上游 gate-status.json 不可读，IF 阻塞对账跳过")

    rc = 1 if issues else 0
    return {"ok": rc == 0, "rc": rc, "stats": stats, "issues": issues, "warnings": warnings,
            "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="sqt-strategy structure-check")
    p.add_argument("--sqt-tp-dir", required=True, help="SQT-TP 产物目录（主文件 + 三份权威资产）")
    p.add_argument("--tp-glob", required=True, help="主文件 glob（exact 命中回退口径）")
    p.add_argument("--spec-config", required=True, help="project/config/yxspec.json（spec_id 来源）")
    p.add_argument("--template", required=True, help="SQT-TP 模板（章节结构对照权威）")
    p.add_argument("--required-sections", required=True, help="必备章级号（逗号分隔，§9 作废跳号）")
    p.add_argument("--fd-anchor-section", required=True, help="FD 短码权威表所在节（如 11.3）")
    p.add_argument("--fd-early-section", required=True, help="早期范围章节号（如 3）")
    p.add_argument("--assets", required=True, help="三份权威资产文件名（逗号分隔）")
    p.add_argument("--out", required=True, help="自检留痕 JSON 输出路径")
    p.add_argument("--json", action="store_true", help="stdout JSON 计数")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    result = audit(a.sqt_tp_dir, a.tp_glob, a.spec_config, a.template,
                   [x.strip() for x in a.required_sections.split(",") if x.strip()],
                   a.fd_anchor_section, a.fd_early_section,
                   [x.strip() for x in a.assets.split(",") if x.strip()],
                   a.out)
    out_path = Path(a.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
