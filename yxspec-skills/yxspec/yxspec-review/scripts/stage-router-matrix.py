#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# strategies/router/matrix/run.py
"""matrix 策略（provides: stage-router）—— 15 stage 权威映射表判定（stage 合法性 + 门控检查）。

读同 cell assets/stage_matrix.json（唯一 stage 数据源，正文/run.py 零 stage 硬编码）：
  1. stage 合法性——不在 stages 表 → rc=1，列全部合法值
  2. 目标产物存在——target_glob（含 fallback/分域变体）至少命中一个文件；glob 可含 {spec_id}
     占位（sys_arch 等按 spec_id 精确定位，避免 sys-arch-qa-*/旁支产物被选为审查对象）
  3. 检查单存在——references/checklists/<checklist>（缺失即阻塞，不新造）
  4. per_module stage 的 INDEX/模块产物门控（swe_coding_plan/swe_coding 走 coding-plan INDEX）

自包含仅 stdlib（argparse/json/glob/os/re/sys）；路径参数 required=True 零 DEFAULT；
UTF-8 输出；--json 吐计数；退出码语义在 config（magic 值不写死逻辑）。
"""
from __future__ import annotations

import argparse
import glob
import json
import yaml
import os
import re
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")

_HERE = Path(__file__).resolve().parent
# 包内落点 scripts/<cap>-<impl>/run.py ↔ <技能根>/references/<cap>-<impl>/（打包后检查单在 references/ 类型根；
# assets/stage_matrix.json 走 --matrix 参数由调用方传入，不经此路径）
_ASSETS = _HERE.parent.parent / "references" / _HERE.name
if not _ASSETS.is_dir():          # 源码树直跑回退：<cell>/scripts ↔ <cell>/references
    _ASSETS = _HERE.parent / "references"
sys.path.insert(0, str(_ASSETS))


def _load_matrix(path: Path) -> dict:
    with open(path, encoding="utf-8") as f:
        return yaml.safe_load(f)


def _has_files(pattern: str) -> list[str]:
    return sorted(glob.glob(pattern, recursive=True))


def _current_batch_dir(ws: str) -> str | None:
    """当前编码批次目录（workspace 相对，如 project/tasks/coding-20260909-001）。

    与 swe-coding-plan/do/verify 的 coding_batch.current-batch 同语义（扫 coding-{date}-{seq} 取 max seq），
    但本包零跨包依赖，故就地按同规则 glob 复算。无批次 → None（回退矩阵字面路径）。
    """
    hits = sorted(glob.glob(os.path.join(ws, "project/tasks/coding-[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9]")))
    return os.path.relpath(hits[-1], ws).replace(os.sep, "/") if hits else None


def check_module_gates(stage_cfg: dict, workspace: str, spec_id: str) -> dict:
    """per_module stage 的门控补充（旧文「门控检查——stage 专属补充」段的机械部分）。"""
    ws = workspace.rstrip("/")
    out: dict = {"issues": [], "stats": {}}
    # 批次布局优先：swe-coding-plan/do 产物在 project/tasks/coding-{seq}/ 下，INDEX 在批次根；
    # 无批次时回退矩阵/旧布局字面路径（兼容未迁移的工作区）。
    batch = _current_batch_dir(ws)
    index_rel = f"{batch}/coding-plan-index.md" if batch else "project/tasks/coding-plan/coding-plan-index.md"
    index_p = Path(ws) / index_rel
    if stage_cfg["checklist"].startswith("review-swe_coding"):
        # swe_coding_plan / swe_coding：INDEX 门控（SWR 覆盖由机械门禁复跑兜，这里查在不在）
        if not index_p.exists():
            out["issues"].append(f"coding-plan-index.md 不存在: {index_rel}")
            return out
        out["stats"]["coding_plan_index"] = "ok"
        if stage_cfg["report_stem"] == "review-swe_coding":
            # swe_coding 补充：INDEX 至少一个模块 status=done/verified（否则提示先执行编码执行命令）
            text = index_p.read_text(encoding="utf-8", errors="replace")
            statuses = re.findall(r"status:\s*([\w_]+)", text)
            done_like = [s for s in statuses if s in ("done", "done_with_blocked_tasks", "verified")]
            out["stats"]["modules_status_done"] = len(done_like)
            if not done_like:
                out["issues"].append(
                    "coding-plan-index.md 无任何模块 status=done/verified——先执行编码执行命令（swe-coding-do）")
    else:
        # 其余 stage：目标产物 glob 至少一个模块文件
        hits = _has_files(os.path.join(ws, stage_cfg["target_glob"]))
        out["stats"]["module_artifacts"] = len(hits)
        if not hits:
            out["issues"].append(f"无模块产物文件命中: {stage_cfg['target_glob']}")
    return out


def run(stage: str, workspace: str, matrix_path: str, spec_id: str) -> int:
    mx = _load_matrix(Path(matrix_path))
    stages = mx["stages"]
    ws = workspace.rstrip("/")

    if stage not in stages:
        print(json.dumps({
            "ok": False,
            "error": "invalid_stage",
            "stage": stage,
            "valid_stages": sorted(stages),
            "hint": "stage 参数非法；上方 valid_stages 为全部合法值",
        }, ensure_ascii=False, indent=2))
        return 1   # invalid_stage

    cfg = stages[stage]
    issues: list[str] = []
    stats: dict = {"stage": stage, "aspice": cfg["aspice"], "per_module": cfg["per_module"]}

    # 门控 1：目标产物存在（主 glob；sqt_defect_feedback 有 fallback 变体，ui_lvgl_bind 有配套件 alt 变体）
    # {spec_id} 占位渲染：按 spec_id 精确定位被审产物（sys_arch 旧 glob `sys-arch-*.md` 会命中
    # sys-arch-qa-{spec_id}.md 复核报告并因 mtime 更新被选为 target_latest —— 审错对象）
    patterns = [cfg["target_glob"].replace("{spec_id}", spec_id)]
    if cfg.get("target_glob_fallback"):
        patterns.append(cfg["target_glob_fallback"].replace("{spec_id}", spec_id))
    # target_glob_alt：同批配套件（如 ui_lvgl_bind 三件套的 ue-mapping/registry-diff）——参与命中
    # 集合与 target_latest 选取，但主件缺失仍由 patterns[0] 单列 issues（alt 不能顶替主件）
    for alt in (cfg.get("target_glob_alt") or []):
        patterns.append(str(alt).replace("{spec_id}", spec_id))
    hits: list[str] = []
    for p in patterns:
        hits.extend(_has_files(os.path.join(ws, p)))
    stats["target_hits"] = len(hits)
    if not hits:
        issues.append(f"目标阶段规格产物不存在（glob 无命中）: {patterns[0]}")
    else:
        stats["target_latest"] = max(hits, key=os.path.getmtime)

    # 门控 2：检查单存在（sys_arch 随包缺失 → 阻塞，faithful 保留源行为）
    # 布局兼容：新布局 references/checklists/<file>；旧布局（已交付包）references/<file> 平铺。
    # 两者都认——已分发技能包不会因目录规整而集体停步。
    checklist_p = _ASSETS / "checklists" / cfg["checklist"]
    if not checklist_p.exists():
        flat = _ASSETS / cfg["checklist"]
        if flat.exists():
            checklist_p = flat
    stats["checklist"] = cfg["checklist"]
    if cfg.get("checklist_missing") or not checklist_p.exists():
        issues.append(f"审查检查单缺失（源仓即缺，不新造）: {cfg['checklist']}")
    else:
        stats["checklist_path"] = str(checklist_p)

    # 门控 3：per_module stage 补充门控
    if cfg["per_module"] and not issues:
        mg = check_module_gates(cfg, ws, spec_id)
        issues.extend(mg["issues"])
        stats.update(mg["stats"])

    # 报告落点：矩阵声明 report_dir 为出厂默认；声明 report_dir_batch 的 stage（产物在批次内）由本步解析成
    # 批次实际目录回写 stats——下游 artifact-load/report-gen 只读 stats，不自己拼批次路径。
    report_dir = cfg["report_dir"]
    if cfg.get("report_dir_batch"):
        batch = _current_batch_dir(ws)
        if batch:
            report_dir = f"{batch}/{cfg['report_dir_batch'].strip('/')}"
    stats.update({
        "report_dir": report_dir,
        "report_stem": cfg["report_stem"],
        "mechanical_gates": [g["id"] for g in cfg["mechanical_gates"]],
        "review_token_exception": cfg.get("review_token_exception", ""),
    })
    result = {"ok": not issues, "stage": stage, "stats": stats, "issues": issues}
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if not issues else 2   # rc: ok=0 / gate_blocked=2


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="stage-router")
    p.add_argument("--stage", required=True, help="待审 stage 参数（15 合法值之一，权威表=assets/stage_matrix.json）")
    p.add_argument("--workspace", required=True, help="业务 workspace 根（含 project/）")
    p.add_argument("--matrix", required=True, help="stage 映射表路径（本 cell assets/stage_matrix.json）")
    p.add_argument("--spec-id", required=True, help="spec_id（project/config/yxspec.json）")
    p.add_argument("--json", action="store_true", help="输出 JSON 计数（恒 JSON，此开关保留 CLI 契约一致）")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return run(args.stage, args.workspace, args.matrix, args.spec_id)


if __name__ == "__main__":
    sys.exit(main())
