#!/usr/bin/env python3
# strategies/load/gate-load/scripts/gate.py
"""gate-load 策略运行件 —— Gate 0~3 判定 + 输入盘点（旧 Gate 0~3 + Step 2 机械半收编）。

语义半（PRD 功能域语义归属 / SYS-ARCH 章节语义提取 / cmd_id 逐条精计）由主 agent 在
strategy.md 侧完成；本脚本只做存在性/命中/清单/计数类机械判定并落判定留痕。

  --mode gate   四项 gate：rc 0=全过 / 2=带 WARNING 过（SYS-ARCH 缺失、IF 源缺失仅 IF 类
                blocked、protocols 降级 parsed）/ 1=硬阻塞（PRD 缺失、spec_id 不可得）。
  --mode scan   输入盘点：PRD 文件清单 + REQ-F 计数 + 验收准则计数 + SYS-ARCH 各节命中行数 +
                IF 协议源登记与 protocols 命中数。rc 0=盘点落盘 / 1=硬输入缺失。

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


def _first_hit(directory: str, globs: list[str]) -> list[str]:
    """目录下按多 glob 口径命中（磁盘实际为准，大小写双口径逐个试）。"""
    hits: list[str] = []
    for g in globs:
        hits.extend(sorted(glob.glob(os.path.join(directory, g))))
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


def _if_demand(prd_files: list[str], keywords: list[str]) -> tuple[bool, list[str]]:
    """Gate 3 口径：PRD 含接口语义关键词即判「存在 IF 需求」。返回 (是否存在, 命中关键词)。"""
    text = "\n".join(_read(p) for p in prd_files) if prd_files else ""
    hit = [k for k in keywords if k and k in text]
    return bool(hit), hit


def gate(spec_config: str, prd_dir: str, sys_dir: str, parsed_dir: str,
         protocols_glob: str, prd_globs: list[str], sys_arch_glob: str,
         if_keywords: list[str], naming: str, out: str) -> dict:
    issues: list[str] = []
    warnings: list[str] = []
    stats: dict = {}

    # ── Gate 0: spec_id 配置
    spec_id, warn = _spec_id(spec_config, naming)
    if spec_id:
        stats["spec_id"] = spec_id
        if warn:
            warnings.append(warn)
    else:
        issues.append("Gate 0: " + str(warn))

    # ── Gate 1: PRD 存在（硬阻塞）
    prd_files = _first_hit(prd_dir, prd_globs) if os.path.isdir(prd_dir) else []
    stats["prd_files"] = prd_files
    if not prd_files:
        issues.append("Gate 1: PRD 文档缺失，测试策略方案阶段阻塞，请先完成需求阶段产出 PRD")
    else:
        stats["prd_count"] = len(prd_files)

    # ── Gate 2: SYS-ARCH（推荐，缺失 WARN）
    sys_arch = _first_hit(sys_dir, [sys_arch_glob]) if os.path.isdir(sys_dir) else []
    stats["sys_arch_files"] = sys_arch
    if not sys_arch:
        warnings.append("Gate 2: [WARNING: 无独立架构文档，被测对象/接口范围/环境架构基于 PRD 推导]")
    else:
        stats["sys_arch"] = sys_arch[0]

    # ── Gate 3: IF 协议输入源（IF 缺失仅 IF 类 blocked）
    if_demand, kw_hit = (False, [])
    if prd_files:
        if_demand, kw_hit = _if_demand(prd_files, if_keywords)
    stats["if_demand"] = if_demand
    stats["if_keyword_hits"] = kw_hit
    protocols = sorted(_posix(p) for p in glob.glob(protocols_glob)) if protocols_glob else []
    parsed_hits = [d for d in sorted(glob.glob(os.path.join(parsed_dir, "**", "*"), recursive=True))
                   if os.path.isfile(d)] if os.path.isdir(parsed_dir) else []
    stats["protocol_meta_files"] = protocols
    stats["parsed_doc_count"] = len(parsed_hits)
    stats["if_source"] = "protocols" if protocols else ("parsed" if parsed_hits else "missing")
    if if_demand:
        if protocols:
            stats["if_source_level"] = 1
        elif parsed_hits:
            stats["if_source_level"] = 2
            warnings.append("Gate 3: [WARNING: 协议元数据 protocols/*.json 缺失，降级 parsed 原始文档]")
        else:
            stats["if_source_level"] = 0
            stats["if_blocked"] = True
            warnings.append("Gate 3: IF 类 blocked——IF 接口测试缺少协议文档输入源"
                            f"（PRD 命中接口语义: {', '.join(kw_hit)}），请提供协议文档输入源后再执行；"
                            "本阻塞仅作用于 IF 类，FUNC/NFR 章节可继续")
    else:
        stats["if_blocked"] = False

    rc = 1 if issues else (2 if warnings else 0)
    return {"ok": rc != 1, "rc": rc, "stats": stats, "issues": issues, "warnings": warnings,
            "mode": "gate", "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}


def scan(spec_config: str, prd_dir: str, sys_dir: str, parsed_dir: str,
         protocols_glob: str, prd_globs: list[str], sys_arch_glob: str,
         if_keywords: list[str], naming: str, out: str) -> dict:
    issues: list[str] = []
    warnings: list[str] = []
    stats: dict = {}

    spec_id, warn = _spec_id(spec_config, naming)
    if spec_id:
        stats["spec_id"] = spec_id
        if warn:
            warnings.append(warn)
    else:
        issues.append("spec_id 不可得")

    prd_files = _first_hit(prd_dir, prd_globs) if os.path.isdir(prd_dir) else []
    stats["prd_files"] = prd_files
    if not prd_files:
        issues.append("输入盘点: PRD 缺失，无法盘点")

    # PRD 机械计数：需求 ID（REQ-F-NNNNNN）与验收准则行
    req_ids: list[str] = []
    ac_lines = 0
    for p in prd_files:
        text = _read(p)
        req_ids.extend(sorted(set(re.findall(r"REQ-F-\d{6}", text))))
        ac_lines += len(re.findall(r"验收准则|验收标准|Acceptance", text))
    stats["req_id_total"] = len(sorted(set(req_ids)))
    stats["req_ids_sample"] = sorted(set(req_ids))[:10]
    stats["acceptance_marks"] = ac_lines

    # SYS-ARCH 各节命中（机械行计数）
    sys_sections: dict = {}
    for p in _first_hit(sys_dir, [sys_arch_glob]):
        text = _read(p)
        for name, pat in (("subsystem", r"子系统"), ("hw_arch", r"硬件架构|硬件选型"),
                          ("interface", r"接口设计|接口定义"), ("state_machine", r"状态机")):
            sys_sections[name] = sys_sections.get(name, 0) + len(re.findall(pat, text))
    stats["sys_sections"] = sys_sections

    # IF 源登记与基线来源
    protocols = sorted(_posix(p) for p in glob.glob(protocols_glob)) if protocols_glob else []
    parsed_hits = [d for d in sorted(glob.glob(os.path.join(parsed_dir, "**", "*"), recursive=True))
                   if os.path.isfile(d)] if os.path.isdir(parsed_dir) else []
    stats["protocol_meta_files"] = protocols
    stats["parsed_docs_sample"] = [_posix(p) for p in parsed_hits[:10]]
    stats["if_source"] = "protocols" if protocols else ("parsed" if parsed_hits else "missing")
    stats["cmd_id_baseline_note"] = ("计数口径权威 = references/rules/sqt-constants.md §0.26"
                                     "（只计已定义指令行；预留/管理帧/非 cmd_id 通道不计）；"
                                     "精细计数与来源节号在 tp-render §4.2/§7.4.1 落表时登记")

    if prd_files:
        demand, kw_hit = _if_demand(prd_files, if_keywords)
        stats["if_demand"] = demand
        stats["if_keyword_hits"] = kw_hit

    rc = 1 if issues else 0
    return {"ok": rc == 0, "rc": rc, "stats": stats, "issues": issues, "warnings": warnings,
            "mode": "scan", "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="sqt-strategy gate-load")
    p.add_argument("--mode", required=True, choices=["gate", "scan"])
    p.add_argument("--spec-config", required=True, help="project/config/yxspec.json（spec_id 唯一来源）")
    p.add_argument("--prd-dir", required=True, help="PRD 主文件目录（Gate 1）")
    p.add_argument("--sys-dir", required=True, help="SYS-ARCH 目录（Gate 2 推荐项）")
    p.add_argument("--parsed-dir", required=True, help="客户原始协议文档解析结果目录（Gate 3 优先级 2）")
    p.add_argument("--protocols-glob", required=True, help="协议元数据 glob（Gate 3 优先级 1）")
    p.add_argument("--prd-globs", required=True, help="PRD 文件名口径（逗号分隔，大小写双口径）")
    p.add_argument("--sys-arch-glob", required=True, help="SYS-ARCH 文件名口径（Gate 2）")
    p.add_argument("--if-keywords", required=True, help="IF 需求判定关键词（逗号分隔，旧 Gate 3 口径）")
    p.add_argument("--naming", required=True, help="vendored yxspec_naming.py 路径（spec-id/ensure-config）")
    p.add_argument("--out", required=True, help="判定留痕 JSON 输出路径（gate-status.json）")
    p.add_argument("--json", action="store_true", help="stdout JSON 计数")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    prd_globs = [x.strip() for x in a.prd_globs.split(",") if x.strip()]
    kws = [x.strip() for x in a.if_keywords.split(",") if x.strip()]
    common = dict(spec_config=a.spec_config, prd_dir=a.prd_dir, sys_dir=a.sys_dir,
                  parsed_dir=a.parsed_dir, protocols_glob=a.protocols_glob,
                  prd_globs=prd_globs, sys_arch_glob=a.sys_arch_glob,
                  if_keywords=kws, naming=a.naming, out=a.out)
    result = gate(**common) if a.mode == "gate" else scan(**common)
    out_path = Path(a.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
