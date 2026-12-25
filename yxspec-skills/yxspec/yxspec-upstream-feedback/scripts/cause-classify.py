#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""classify — 根因归属判定（策略 cell：cause/classify）。

职责（旧单体 yxspec-upstream-feedback §2「判定流程」①~④ 的确定性化）：
  ① 读现象（--problem / --problem-source）
  ② 判根因归属 owner ∈ {local, upstream, scope_change, unknown}
  ③ 推荐上游阶段 recommended_upstream_stage（--upstream-stage 或按 STAGE_TABLE 词表提示）
     与推荐典型上游产物（--upstream-artifact，缺时按映射表给典型路径）
  ④ 研判根因层级 root_cause_layer ∈ {artifact, tooling}（语义判定归主 agent；
     本脚本只做机械校验：值域 + upstream/scope_change 必须有推荐上游阶段）
  ⑤ 机械校验 + 落盘 root-cause.json（本步唯一产物；零其它写盘副作用）

数据表唯一实现：STAGE_TABLE / OWNER_VALUES / LAYER_VALUES / ROUTING 常驻本文件——
strategy.md 只指向本文件，不复制表（单源不重复）。

本脚本自包含：仅标准库；不 import core/；不写 config 以外的路径。
"""
from __future__ import annotations

import argparse
import datetime
import json
import re
import sys
from pathlib import Path

# ── 分类法（唯一实现）─────────────────────────────────────────────────────────
OWNER_VALUES = ("local", "upstream", "scope_change", "unknown")
LAYER_VALUES = ("artifact", "tooling")

# 旧单体 §2 表逐行：上游问题类型 → recommended_upstream_stage → 典型 artifact。
# 同一 stage 可对应多类问题；order 决定词表提示的优先级（越靠前越具体）。
STAGE_TABLE: tuple[dict, ...] = (
    {"stage": "sys_elicitation",
     "artifacts": ("project/specs/prd/prd-{spec_id}.md",),
     "problem": "PRD/SOR 条目缺失或客户范围变化",
     "keywords": ("prd", "sor", "客户范围", "需求范围", "范围变化", "elicitation")},
    {"stage": "change",
     "artifacts": ("project/specs/prd/prd-{spec_id}.md",),
     "problem": "客户/SOR/需求范围变化（走变更管理建 CR）",
     "keywords": ("变更", "cr", "change", "范围变更")},
    {"stage": "sys_analysis",
     "artifacts": ("project/specs/sys/sys-req-{spec_id}.md",),
     "problem": "SYS 需求矛盾/不可追溯",
     "keywords": ("sys-req", "系统需求", "sys 需求", "sr-", "sys_analysis")},
    {"stage": "swe_analysis",
     "artifacts": ("project/specs/sw-srs/sw-srs-{spec_id}.md",),
     "problem": "SW-SRS / SWR 漏写、歧义、错误",
     "keywords": ("swr", "sw-srs", "swe_analysis", "软件需求")},
    {"stage": "swe_arch",
     "artifacts": ("project/specs/sw-arch/sw-arch-{spec_id}.md",),
     "problem": "SW-ARCH / SW-IF / Registry / mapping 错误",
     "keywords": ("sw-arch", "sw-if", "registry", "mapping", "接口契约", "模块映射", "derived_from")},
    {"stage": "sqt_strategy",
     "artifacts": ("project/specs/sqt/sqt-tp-{spec_id}.md",),
     "problem": "测试策略上游错误",
     "keywords": ("sqt-tp", "测试策略", "sqt_strategy")},
    {"stage": "sqt_case_design",
     "artifacts": ("project/specs/sqt/sqt-tc-{spec_id}.md",),
     "problem": "测试用例/脚本上游错误",
     "keywords": ("sqt-tc", "测试用例", "用例设计", "sqt_case_design")},
)

# owner → 后续动作（routing）：command 为命令引用模板（{prefix} 由 config/CLI 填）。
ROUTING: dict[str, dict] = {
    "upstream": {"action": "feedback_candidate", "command": "{prefix}:feedback create", "stage": ""},
    "scope_change": {"action": "change_request", "command": "{prefix}:change", "stage": "change"},
    "local": {"action": "fix_local", "command": "", "stage": ""},
    "unknown": {"action": "collect_evidence", "command": "", "stage": ""},
}

DEFAULT_UPSTREAM_SOURCE = "未声明（本轮由调用方未提供；请在 --problem-source 给出发现处命令/stage/产物）"


def _now() -> str:
    return datetime.datetime.now().isoformat(timespec="seconds")


def _sha256_text(text: str) -> str:
    import hashlib
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _norm_path(raw: str, repo_root: Path | None) -> str:
    """路径归一：反斜杠→正斜杠；绝对路径若在 repo_root 下则转仓内相对路径。"""
    if not raw:
        return ""
    s = str(raw).replace("\\", "/").strip()
    if repo_root is not None:
        try:
            p = Path(s)
            if p.is_absolute():
                return p.resolve().relative_to(repo_root.resolve()).as_posix()
        except (ValueError, OSError):
            return s
    return s


def _stage_hint(text: str) -> list[str]:
    """按 STAGE_TABLE 词表提示候选上游阶段（**提示**，不覆盖 --upstream-stage 的显式结论）。"""
    low = (text or "").lower()
    hits: list[str] = []
    for row in STAGE_TABLE:
        if any(k.lower() in low for k in row["keywords"]):
            if row["stage"] not in hits:
                hits.append(row["stage"])
    return hits


def _typical_artifacts(stage: str) -> list[str]:
    for row in STAGE_TABLE:
        if row["stage"] == stage:
            return list(row["artifacts"])
    return []


def _emit(obj: dict, as_json: bool, rc: int) -> int:
    if as_json:
        print(json.dumps(obj, ensure_ascii=False, indent=2, default=str))
    else:
        print(json.dumps(obj, ensure_ascii=False, default=str))
    return rc


def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="classify", description="根因归属判定（cause/classify）")
    p.add_argument("--problem", default="", help="当前问题描述（失败门禁/审查偏离/unresolved 条目）")
    p.add_argument("--problem-source", default="", help="现象来源（命令/stage/产物路径）")
    p.add_argument("--owner", required=True, choices=list(OWNER_VALUES), help="根因归属")
    p.add_argument("--layer", required=True, choices=list(LAYER_VALUES), help="根因层级")
    p.add_argument("--upstream-stage", default="", help="推荐上游阶段（owner=upstream/scope_change 必填）")
    p.add_argument("--origin-stage", default="", help="发现问题的阶段")
    p.add_argument("--origin-command", default="", help="发现问题的命令（如 yxspec:swe-arch）")
    p.add_argument("--origin-artifact", default="", help="发现问题的下游产物或中间产物路径")
    p.add_argument("--origin-anchor", action="append", default=[], help="证据锚点（章节/行号/Step 名，可重复）")
    p.add_argument("--evidence", default="", help="一句话证据摘要")
    p.add_argument("--upstream-artifact", action="append", default=[], help="典型上游权威产物路径（可重复）")
    p.add_argument("--upstream-id", action="append", default=[], help="上游条目 ID（如 SWR/SR/PRD ID，可重复）")
    p.add_argument("--blocking-question", default="", help="要求用户补齐的最小必要信息")
    p.add_argument("--issue-type", default="", help="问题类型提示（missing/ambiguous/conflict/trace_gap/contract_gap/stale_input/wrong_level/protocol_gap/other）")
    p.add_argument("--out", required=True, help="判定件落盘路径（config.cause_file）")
    p.add_argument("--repo-root", required=True, help="工作区根（绝对路径归一用；禁默认值）")
    p.add_argument("--routing-prefix", default="yxspec", help="命令引用前缀（config.routing_prefix）")
    p.add_argument("--force", action="store_true", help="显式覆盖已存在的判定件（默认幂等跳过）")
    p.add_argument("--json", action="store_true", help="stdout 吐判定计数（台账数据源）")
    return p


def main(argv=None) -> int:
    a = _build_parser().parse_args(argv)
    repo_root = Path(a.repo_root).resolve()
    out_p = Path(a.out)
    if not out_p.is_absolute():
        out_p = repo_root / out_p
    problem = (a.problem or "").strip()
    if not problem:
        return _emit({"ok": False, "error": "缺 --problem（当前问题描述为空）"}, a.json, 2)

    # ④ 机械校验：值域已在 argparse choices 内；再校 owner↔stage 的耦合必填
    owner, layer = a.owner, a.layer
    routing = dict(ROUTING[owner])
    routing["command"] = routing["command"].format(prefix=a.routing_prefix)
    if owner == "scope_change":
        routing["stage"] = "change"
    elif owner == "upstream":
        routing["stage"] = a.upstream_stage

    if owner in ("upstream", "scope_change") and not a.upstream_stage:
        return _emit({"ok": False, "error": f"owner={owner} 必须给 --upstream-stage（推荐上游阶段）",
                      "issues": ["missing:upstream_stage"]}, a.json, 2)

    # owner=unknown 且无推定上游阶段 → 设计内停步（证据不足，列缺字段后停；不产候选）
    if owner == "unknown" and not a.upstream_stage:
        return _emit({"ok": False, "stopped": True,
                      "error": "owner=unknown 且无推定上游阶段：证据不足，按设计停步（补齐 --problem-source/"
                               "--upstream-stage 或定位证据锚点后重跑）",
                      "missing_required_fields": ["upstream_stage", "origin_anchors"],
                      "blocking_question": a.blocking_question or "请补：该问题对应的上游权威产物路径与上游条目 ID（或生成器文件路径）。"},
                     a.json, 3)

    # owner=local → 本命令完成即止（不产候选）；仍产出判定件供回溯（下游步不会被派发）
    stage_hint = _stage_hint(f"{problem} {a.issue_type} {a.origin_artifact}")
    rec_stage = a.upstream_stage or (stage_hint[0] if stage_hint else "")
    upstream_artifacts = [_norm_path(p, repo_root) for p in a.upstream_artifact if str(p).strip()]
    if not upstream_artifacts and rec_stage and owner in ("upstream", "scope_change"):
        upstream_artifacts = _typical_artifacts(rec_stage)

    feedback_ready = owner == "upstream"
    doc = {
        "schema": "yxspec.upstream-feedback-cause/v1",
        "generated_at": _now(),
        "root_cause_owner": owner,
        "root_cause_layer": layer,
        "recommended_upstream_stage": rec_stage,
        "recommended_upstream_artifacts": upstream_artifacts,
        "feedback_command_ready": feedback_ready,
        "reason": problem,
        "problem_source": a.problem_source or DEFAULT_UPSTREAM_SOURCE,
        "issue_type_hint": a.issue_type,
        "stage_hints": stage_hint,
        "origin": {
            "stage": a.origin_stage,
            "command": a.origin_command,
            "artifact": _norm_path(a.origin_artifact, repo_root),
            "anchors": [str(x) for x in a.origin_anchor if str(x).strip()],
            "evidence_summary": a.evidence,
        },
        "upstream": {
            "stage": rec_stage,
            "artifacts": upstream_artifacts,
            "item_ids": [str(x) for x in a.upstream_id if str(x).strip()],
        },
        "routing": routing,
        "blocking_question": a.blocking_question,
        "input_sha256": _sha256_text(json.dumps(
            {"problem": problem, "owner": owner, "layer": layer, "stage": rec_stage,
             "origin": [a.origin_stage, a.origin_command, a.origin_artifact, a.origin_anchor],
             "upstream": [a.upstream_artifact, a.upstream_id]}, ensure_ascii=False, sort_keys=True)),
        "written_by": "cause/classify",
    }

    if out_p.exists() and not a.force:
        try:
            prev = json.loads(out_p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            prev = {}
        if prev.get("input_sha256") == doc["input_sha256"]:
            return _emit({"ok": True, "skipped": "idempotent", "out": _norm_path(str(out_p), repo_root),
                          "root_cause_owner": owner, "root_cause_layer": layer,
                          "recommended_upstream_stage": rec_stage,
                          "feedback_command_ready": feedback_ready,
                          "anchors": len(doc["origin"]["anchors"]),
                          "upstream_artifacts": len(upstream_artifacts)}, a.json, 0)
        return _emit({"ok": False, "error": f"判定件已存在且输入不同：{out_p}（重判请先删除该产物，或用 --force 显式覆盖）"}, a.json, 2)

    out_p.parent.mkdir(parents=True, exist_ok=True)
    out_p.write_text(json.dumps(doc, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    rc = 0 if owner != "local" else 3
    return _emit({"ok": True, "out": _norm_path(str(out_p), repo_root),
                  "root_cause_owner": owner, "root_cause_layer": layer,
                  "recommended_upstream_stage": rec_stage,
                  "feedback_command_ready": feedback_ready,
                  "anchors": len(doc["origin"]["anchors"]),
                  "upstream_artifacts": len(upstream_artifacts),
                  "stopped": owner == "local",
                  "note": ("owner=local：本命令完成即止，不产候选——直接修当前阶段（判定件已留痕供回溯）"
                           if owner == "local" else "")}, a.json, rc)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
