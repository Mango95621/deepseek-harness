#!/usr/bin/env python3
# strategies/load/gate-load/scripts/gate.py
"""gate-load 策略运行件 —— Gate 0~3 判定 + 输入盘点（旧 Gate 0~3 + Step 2 机械半收编）。

语义半（PRD 三源语义提取 / cmd_id 逐条精计 / TP 各消费点内容精读）由主 agent 在
strategy.md 侧完成；本脚本只做存在性/命中/清单/计数类机械判定并落判定留痕。

  --mode gate   四项 gate：rc 0=全过 / 2=带 WARNING 过（SQT-TP 缺失、IF 源缺失仅 IF 类
                blocked、协议源降级 parsed）/ 1=硬阻塞（PRD 缺失、spec_id 不可得）。
  --mode scan   输入盘点：PRD 文件清单 + REQ-F 计数 + 验收准则计数 + IF 协议源登记与
                parser references 命中数 + TP 框架消费点登记。rc 0=盘点落盘 / 1=硬输入缺失。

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
    """Gate 2 口径：PRD 含接口语义关键词即判「存在 IF 需求」。返回 (是否存在, 命中关键词)。"""
    text = "\n".join(_read(p) for p in prd_files) if prd_files else ""
    hit = [k for k in keywords if k and k in text]
    return bool(hit), hit


def gate(spec_config: str, prd_dir: str, parsed_dir: str, protocols_glob: str,
         parser_skills_glob: str, tp_glob: str, prd_globs: list[str],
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

    # ── Gate 1: PRD 存在（FUNC/NFR 主输入，硬阻塞）
    prd_files = _first_hit(prd_dir, prd_globs) if os.path.isdir(prd_dir) else []
    stats["prd_files"] = prd_files
    if not prd_files:
        issues.append("Gate 1: PRD 文档缺失，测试需求分析阶段阻塞，请先完成需求阶段产出 PRD")
    else:
        stats["prd_count"] = len(prd_files)

    # ── Gate 2: IF 协议输入源（缺失仅 IF 类 blocked；口径与上游 sqt-strategy Gate 3 同源对齐）
    if_demand, kw_hit = (False, [])
    if prd_files:
        if_demand, kw_hit = _if_demand(prd_files, if_keywords)
    stats["if_demand"] = if_demand
    stats["if_keyword_hits"] = kw_hit
    protocols = sorted(_posix(p) for p in glob.glob(protocols_glob)) if protocols_glob else []
    parser_refs = sorted(_posix(p) for p in glob.glob(parser_skills_glob)) if parser_skills_glob else []
    parsed_hits = [d for d in sorted(glob.glob(os.path.join(parsed_dir, "**", "*"), recursive=True))
                   if os.path.isfile(d)] if os.path.isdir(parsed_dir) else []
    stats["protocol_meta_files"] = protocols
    stats["parser_reference_files"] = parser_refs
    stats["parsed_doc_count"] = len(parsed_hits)
    # 三优先级：1=协议解析 skill references 设计期目录 **或** 项目协议元数据 project/specs/protocols/*.json
    #（二者同为「cmd_id 全集·主输入源」，与上游 sqt-strategy Gate 3 口径对齐——后者是本项目实际在册形态）；
    # 2=parsed 解析结果降级。注：parser references glob 为技能源码树路径，消费方工作区通常不存在，
    # 若只认它会导致「协议元数据齐备却仍报降级」的假 WARNING。
    stats["if_source"] = ("parser" if parser_refs else ("protocols" if protocols
                          else ("parsed" if parsed_hits else "missing")))
    if if_demand:
        if parser_refs or protocols:
            stats["if_source_level"] = 1
        elif parsed_hits:
            stats["if_source_level"] = 2
            warnings.append("Gate 2: [WARNING: 协议解析 skill references 缺失，降级 parsed 解析结果为输入源；"
                            "IF 文档 §3.3 状态列须填 已加载(parsed 降级) 并在 §1 登记警告]")
        else:
            stats["if_source_level"] = 0
            stats["if_blocked"] = True
            warnings.append("Gate 2: IF 类 blocked——IF 接口测试缺少协议文档输入源"
                            f"（PRD 命中接口语义: {', '.join(kw_hit)}）。请：方案1（推荐）接入项目协议解析能力"
                            "（命名 *-parser，内含 references/*.md）；方案2 提供原始协议文档至 project/inputs/raw/ "
                            "并执行 SOR 文档解析转换。本阻塞仅作用于 IF 类，FUNC/NFR 可独立生成")
    else:
        stats["if_blocked"] = False

    # ── Gate 3: SQT-TP 软依赖（WARN 不阻塞）
    tp_files = sorted(_posix(p) for p in glob.glob(tp_glob)) if tp_glob else []
    stats["sqt_tp_files"] = tp_files
    if tp_files:
        stats["tp_mode"] = "framework"
    else:
        stats["tp_mode"] = "independent"
        warnings.append("Gate 3: [WARNING: 未找到 SQT-TP，测试层级/域划分/FD 短码由本命令独立生成，"
                        "待 SQT-TP 补齐后经 review 的 TP 对齐检查项回溯校验]")

    rc = 1 if issues else (2 if warnings else 0)
    return {"ok": rc != 1, "rc": rc, "stats": stats, "issues": issues, "warnings": warnings,
            "mode": "gate", "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}


def scan(spec_config: str, prd_dir: str, parsed_dir: str, protocols_glob: str,
         parser_skills_glob: str, tp_glob: str, prd_globs: list[str],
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

    # PRD 三源机械计数：需求 ID（REQ-F-NNNNNN）与验收准则/描述/来源三列标记
    req_ids: list[str] = []
    ac_lines = desc_lines = src_lines = 0
    for p in prd_files:
        text = _read(p)
        req_ids.extend(sorted(set(re.findall(r"REQ-F-\d{6}", text))))
        ac_lines += len(re.findall(r"验收准则|验收标准|Acceptance", text))
        desc_lines += len(re.findall(r"描述", text))
        src_lines += len(re.findall(r"来源|source", text, re.IGNORECASE))
    stats["req_id_total"] = len(sorted(set(req_ids)))
    stats["req_ids_sample"] = sorted(set(req_ids))[:10]
    stats["acceptance_marks"] = ac_lines
    stats["description_marks"] = desc_lines
    stats["source_marks"] = src_lines

    # IF 基线来源登记（口径权威 = constants §0.26；精细计数在 tri-classify §3.4 落表时完成）
    protocols = sorted(_posix(p) for p in glob.glob(protocols_glob)) if protocols_glob else []
    parser_refs = sorted(_posix(p) for p in glob.glob(parser_skills_glob)) if parser_skills_glob else []
    parsed_hits = [d for d in sorted(glob.glob(os.path.join(parsed_dir, "**", "*"), recursive=True))
                   if os.path.isfile(d)] if os.path.isdir(parsed_dir) else []
    stats["protocol_meta_files"] = protocols
    stats["parser_reference_files"] = parser_refs
    stats["parsed_docs_sample"] = [_posix(p) for p in parsed_hits[:10]]
    stats["if_source"] = ("parser" if parser_refs else ("protocols" if protocols
                          else ("parsed" if parsed_hits else "missing")))
    stats["cmd_id_baseline_note"] = ("IF 覆盖完备性基线 = 协议文档定义的合法 cmd_id 总数（而非 PRD 接口需求条数）；"
                                     "计数口径权威 = sqt-strategy stage references/rules/sqt-constants.md §0.26"
                                     "（只计已定义指令行；预留/管理帧/非 cmd_id 通道不计）；"
                                     "精细计数与来源节号在 tri-classify IF 分支 §3.4 落表时登记")

    # TP 框架消费点登记
    tp_files = sorted(_posix(p) for p in glob.glob(tp_glob)) if tp_glob else []
    stats["sqt_tp_files"] = tp_files
    stats["tp_mode"] = "framework" if tp_files else "independent"

    if prd_files:
        demand, kw_hit = _if_demand(prd_files, if_keywords)
        stats["if_demand"] = demand
        stats["if_keyword_hits"] = kw_hit

    rc = 1 if issues else 0
    return {"ok": rc == 0, "rc": rc, "stats": stats, "issues": issues, "warnings": warnings,
            "mode": "scan", "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="sqt-tr-analysis gate-load")
    p.add_argument("--mode", required=True, choices=["gate", "scan"])
    p.add_argument("--spec-config", required=True, help="project/config/yxspec.json（spec_id 唯一来源）")
    p.add_argument("--prd-dir", required=True, help="PRD 主文件目录（Gate 1）")
    p.add_argument("--parsed-dir", required=True, help="客户原始协议文档解析结果目录（Gate 2 优先级 2）")
    p.add_argument("--protocols-glob", required=True, help="协议元数据 glob（Gate 2 优先级 1 补充）")
    p.add_argument("--parser-skills-glob", required=True, help="协议解析 skill references glob（Gate 2 优先级 1）")
    p.add_argument("--tp-glob", required=True, help="SQT-TP 主文件 glob（Gate 3 软依赖）")
    p.add_argument("--prd-globs", required=True, help="PRD 文件名口径（逗号分隔，大小写双口径）")
    p.add_argument("--if-keywords", required=True, help="IF 需求判定关键词（逗号分隔，Gate 2 口径）")
    p.add_argument("--naming", required=True, help="vendored yxspec_naming.py 路径（spec-id/ensure-config）")
    p.add_argument("--out", required=True, help="判定留痕 JSON 输出路径（gate-status.json）")
    p.add_argument("--json", action="store_true", help="stdout JSON 计数")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    prd_globs = [x.strip() for x in a.prd_globs.split(",") if x.strip()]
    kws = [x.strip() for x in a.if_keywords.split(",") if x.strip()]
    common = dict(spec_config=a.spec_config, prd_dir=a.prd_dir, parsed_dir=a.parsed_dir,
                  protocols_glob=a.protocols_glob, parser_skills_glob=a.parser_skills_glob,
                  tp_glob=a.tp_glob, prd_globs=prd_globs, if_keywords=kws,
                  naming=a.naming, out=a.out)
    result = gate(**common) if a.mode == "gate" else scan(**common)
    out_path = Path(a.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
