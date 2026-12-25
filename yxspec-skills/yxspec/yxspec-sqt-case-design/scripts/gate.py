#!/usr/bin/env python3
# strategies/load/gate-load/scripts/gate.py
"""gate-load 策略运行件 —— Gate 0~6 判定（旧命令 Gate Check 六门机械半收编）。

语义半（SQT-TR 三分法分组 / 功能域清单提取 / cmd_id 逐条精计）由主 agent 在 load-context 步完成；
本脚本只做存在性/verdict 行式解析/内容可读性类机械判定并落判定留痕。

六门（旧 Gate 0~6 逐字口径）：
  Gate 0  spec_id 配置（缺失经 vendored naming ensure-config 兜底）        → 硬
  Gate 1  SQT-TP 主文件存在                                              → 硬
  Gate 2  SQT-TR 分文件存在                                              → 硬
  Gate 3  SYS-ARCH 存在（缺失 WARNING，测试上下文基于 SQT-TR 推导）        → 软
  Gate 4  review-sqt_strategy verdict ∈ {approved, conditional}           → 硬（双 review 硬门 1）
  Gate 5  review-sqt_tr verdict ∈ {approved, conditional}                 → 硬（双 review 硬门 2）
  Gate 6  IF 协议 references 强制消费检查（验内容非验存在；全缺仅 IF blocked）→ 软（IF 类）

输出协议：stdout JSON（{"ok": bool, "rc": int, "stats": {...}, "issues": [...], "warnings": [...]}），
并把留痕写 --out（gate-status.json，post 可检产物）。
自包含仅 stdlib；spec_id 兜底经 --naming 指向的 vendored yxspec_naming.py（spec-id/ensure-config）。
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import subprocess
import sys
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")


def _posix(p) -> str:
    return str(p).replace("\\", "/")


def _read(p) -> str:
    with open(p, "r", encoding="utf-8", errors="replace") as f:
        return f.read()


def _glob_hits(patterns: list[str]) -> list[str]:
    hits: list[str] = []
    for g in patterns:
        hits.extend(sorted(glob.glob(g, recursive=True)))
    return sorted(set(_posix(h) for h in hits))


def _spec_id(spec_config: str, naming: str) -> tuple[str | None, str | None]:
    """spec_id 唯一来源 = project/config/yxspec.json；缺失时经 vendored naming ensure-config 兜底。"""
    if os.path.exists(spec_config):
        try:
            data = json.loads(_read(spec_config))
            sid = (data or {}).get("spec_id")
            if sid:
                return str(sid), None
        except (OSError, ValueError, json.JSONDecodeError):
            pass
    if naming and os.path.exists(naming):
        try:
            proc = subprocess.run([sys.executable, naming, "ensure-config"],
                                  capture_output=True, text=True, encoding="utf-8",
                                  timeout=30)
            if proc.returncode == 0:
                payload = json.loads((proc.stdout or "{}"))
                sid = payload.get("spec_id")
                if sid:
                    return str(sid), f"spec_id 配置缺失，已 ensure-config 兜底创建（值={sid}，仍以磁盘现值为准）"
        except (OSError, ValueError, subprocess.TimeoutExpired):
            pass
    return None, "spec_id 不可得（配置缺失且 ensure-config 未成功）"


def _review_verdict(review_files: list[str], passed_words: list[str]) -> tuple[bool, str, str]:
    """双 review 硬门：取最新一份报告提取 verdict——final_verdict 机器行（REPORT/SIGNOFF 头部）
    优先，旧版报告回落审查结论表格行；两种形态都不可解析 = unknown。返回 (是否通过, verdict 值,
    报告文件名)。报告缺失 = missing（均不通过，不设跳过豁免；只看最新一份，不回落旧报告）。"""
    if not review_files:
        return False, "missing", ""
    latest = review_files[-1]
    text = _read(latest)
    m = (re.search(r"(?m)^\s*(?:final_verdict|verdict)\s*[:：=]\s*([A-Za-z_-]+)", text)
         or re.search(r"(?m)^\|\s*\**(?:AI\s*)?审查结论\**\s*\|\s*\**([A-Za-z]+)\**", text))
    if not m:
        return False, "unknown", os.path.basename(latest)
    verdict = m.group(1).strip().lower()
    ok = any(w == verdict or w in verdict for w in passed_words)
    return ok, verdict, os.path.basename(latest)


def _if_demand(tr_files: list[str], keywords: list[str]) -> tuple[bool, list[str]]:
    """Gate 6 口径：SQT-TR 分文件含接口语义关键词即判「存在 IF 需求」。"""
    text = "\n".join(_read(p) for p in tr_files) if tr_files else ""
    hit = [k for k in keywords if k and k in text]
    return bool(hit), hit


def gate(spec_config: str, tp_dir: str, tr_dir: str, sys_dir: str, parsed_dir: str,
         tp_globs: list[str], tr_globs: list[str], sys_arch_glob: str,
         review_tp_globs: list[str], review_tr_globs: list[str],
         verdict_pass: list[str], if_keywords: list[str],
         references_glob: str, naming: str, out: str) -> dict:
    issues: list[str] = []
    warnings: list[str] = []
    stats: dict = {}

    # ── Gate 0: spec_id 配置（硬）
    spec_id, warn = _spec_id(spec_config, naming)
    if spec_id:
        stats["spec_id"] = spec_id
        if warn:
            warnings.append(warn)
    else:
        issues.append("Gate 0: " + str(warn))

    # ── Gate 1: SQT-TP 存在（硬）
    tp_files = [p for p in _glob_hits(tp_globs) if os.path.isdir(tp_dir) or os.path.exists(p)]
    stats["tp_files"] = tp_files
    if not tp_files:
        issues.append("Gate 1: 测试策略方案未完成，请先执行 yxspec-sqt-strategy")
    else:
        stats["tp_count"] = len(tp_files)

    # ── Gate 2: SQT-TR 存在（硬）
    tr_files = [p for p in _glob_hits(tr_globs) if os.path.exists(p)]
    stats["tr_files"] = tr_files
    if not tr_files:
        issues.append("Gate 2: 测试需求未完成，请先执行 yxspec-sqt-tr-analysis")
    else:
        stats["tr_count"] = len(tr_files)

    # ── Gate 3: SYS-ARCH（推荐，缺失 WARNING）
    sys_arch = _glob_hits([os.path.join(sys_dir, sys_arch_glob)]) if os.path.isdir(sys_dir) else []
    stats["sys_arch_files"] = sys_arch
    if not sys_arch:
        warnings.append("Gate 3: [WARNING: 无 SYS-ARCH，测试上下文（组件交互/接口协议细节/时序约束/"
                        "性能阈值/故障注入点）基于 SQT-TR 推导]")
    else:
        stats["sys_arch"] = sys_arch[0]

    # ── Gate 4: review-sqt_strategy verdict 硬门
    ok4, v4, f4 = _review_verdict(_glob_hits(review_tp_globs), verdict_pass)
    stats["review_tp_verdict"] = v4
    stats["review_tp_report"] = f4
    if not ok4:
        issues.append(f"Gate 4: 测试策略方案审查未通过（verdict={v4}，报告={f4 or '缺失'}），"
                      "请先执行 review sqt_strategy")

    # ── Gate 5: review-sqt_tr verdict 硬门
    ok5, v5, f5 = _review_verdict(_glob_hits(review_tr_globs), verdict_pass)
    stats["review_tr_verdict"] = v5
    stats["review_tr_report"] = f5
    if not ok5:
        issues.append(f"Gate 5: 测试需求审查未通过（verdict={v5}，报告={f5 or '缺失'}），"
                      "请先执行 review sqt_tr")

    # ── Gate 6: IF 协议 references 强制消费检查（验内容非验存在）
    if_demand, kw_hit = (False, [])
    if tr_files:
        if_demand, kw_hit = _if_demand(tr_files, if_keywords)
    stats["if_demand"] = if_demand
    stats["if_keyword_hits"] = kw_hit
    refs = [p for p in _glob_hits([references_glob])
            if os.path.getsize(p) > 0] if references_glob else []
    parsed_hits = [d for d in sorted(glob.glob(os.path.join(parsed_dir, "**", "*"), recursive=True))
                   if os.path.isfile(d)] if os.path.isdir(parsed_dir) else []
    stats["references_files"] = refs[:20]
    stats["references_count"] = len(refs)
    stats["parsed_doc_count"] = len(parsed_hits)
    stats["if_source"] = "references" if refs else ("parsed" if parsed_hits else "missing")
    if if_demand:
        if refs:
            stats["if_source_level"] = 1
        elif parsed_hits:
            stats["if_source_level"] = 2
            warnings.append("Gate 6: [WARNING: skill references 缺失，降级 raw doc]")
        else:
            stats["if_source_level"] = 0
            stats["if_blocked"] = True
            warnings.append("Gate 6: IF 类 blocked——IF 接口测试缺少协议 references 输入源，"
                            "SQT-TP §7.4.1 未提供有效 *-parser/references/*.md"
                            f"（SQT-TR 命中接口语义: {', '.join(kw_hit)}）。"
                            "方案 1（推荐）：提供协议解析能力 references 目录；方案 2：提供原始协议文档"
                            "并执行 SOR 文档解析（降级备用源）；方案 3：重新执行 sqt-strategy 更新输入源清单。"
                            "本阻塞仅作用于 IF 类，FUNC/NFR 可继续")
    else:
        stats["if_blocked"] = False

    rc = 1 if issues else (2 if warnings else 0)
    return {"ok": rc != 1, "rc": rc, "stats": stats, "issues": issues, "warnings": warnings,
            "gates": {"0_spec_id": bool(spec_id), "1_tp": bool(tp_files), "2_tr": bool(tr_files),
                      "3_sys_arch": bool(sys_arch), "4_review_tp": ok4, "5_review_tr": ok5,
                      "6_if_source": stats["if_source"]},
            "mode": "gate", "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="sqt-case-design gate-load")
    p.add_argument("--spec-config", required=True, help="project/config/yxspec.json（spec_id 唯一来源）")
    p.add_argument("--tp-dir", required=True, help="SQT-TP 产物目录（Gate 1）")
    p.add_argument("--tr-dir", required=True, help="SQT-TR 分文件目录（Gate 2 + Gate 6 判定源）")
    p.add_argument("--sys-dir", required=True, help="SYS-ARCH 目录（Gate 3 推荐项）")
    p.add_argument("--parsed-dir", required=True, help="客户原始协议文档解析结果目录（Gate 6 优先级 2）")
    p.add_argument("--tp-glob", required=True, help="SQT-TP 主文件 glob（Gate 1）")
    p.add_argument("--tr-glob", required=True, help="SQT-TR 分文件 glob（Gate 2）")
    p.add_argument("--sys-arch-glob", required=True, help="SYS-ARCH 文件名口径（Gate 3）")
    p.add_argument("--review-tp-glob", required=True, help="review-sqt_strategy 报告 glob（Gate 4）")
    p.add_argument("--review-tr-glob", required=True, help="review-sqt_tr 报告 glob（Gate 5）")
    p.add_argument("--review-verdict-pass", required=True, help="双 review verdict 通过词表（逗号分隔）")
    p.add_argument("--if-keywords", required=True, help="IF 需求判定关键词（逗号分隔，全链统一口径）")
    p.add_argument("--references-glob", required=True, help="协议 references glob（Gate 6 优先级 1，验消费）")
    p.add_argument("--naming", required=True, help="vendored yxspec_naming.py 路径（spec-id/ensure-config）")
    p.add_argument("--out", required=True, help="判定留痕 JSON 输出路径（gate-status.json）")
    p.add_argument("--json", action="store_true", help="stdout JSON 计数")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    result = gate(spec_config=a.spec_config, tp_dir=a.tp_dir, tr_dir=a.tr_dir, sys_dir=a.sys_dir,
                  parsed_dir=a.parsed_dir,
                  tp_globs=[x.strip() for x in a.tp_glob.split(",") if x.strip()],
                  tr_globs=[x.strip() for x in a.tr_glob.split(",") if x.strip()],
                  sys_arch_glob=a.sys_arch_glob,
                  review_tp_globs=[x.strip() for x in a.review_tp_glob.split(",") if x.strip()],
                  review_tr_globs=[x.strip() for x in a.review_tr_glob.split(",") if x.strip()],
                  verdict_pass=[x.strip().lower() for x in a.review_verdict_pass.split(",") if x.strip()],
                  if_keywords=[x.strip() for x in a.if_keywords.split(",") if x.strip()],
                  references_glob=a.references_glob, naming=a.naming, out=a.out)
    out_path = Path(a.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
