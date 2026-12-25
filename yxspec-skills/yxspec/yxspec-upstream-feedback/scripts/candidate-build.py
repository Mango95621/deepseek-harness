#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""build — 反馈候选合成（策略 cell：candidate/build）。

职责（旧单体 yxspec-upstream-feedback §3 + §4.1~§4.4 + §5 的确定性化）：
  ① 读根因归属判定件（upstream-feedback 的 resolve-cause 产物）
  ② 收齐上游证据参数（CLI 显式值优先，判定件补缺）
  ③ 必填 / 条件必填机械校验（artifact 层 vs tooling 层两档；旧 §3 表逐行）
  ④ 合成精确命令（显式参数式 + payload 式两形）、参数表、feedback_candidate payload
  ⑤ 渲染四段呈现骨架（templates/candidate.md.tpl）并落盘候选件 candidate.json

缺参时（rc=2）：仍落盘候选件，但 `recommended_command`/`recommended_command_payload` 为 null
且 display 只给缺参提示——**禁编造命令段**落成代码，不靠话术（旧 §5 禁止事项的机械化）。

零越界写盘：不创建 UF-*.md、不更新 feedback-index.json、不写任务台账文件。
自包含：仅标准库；不 import core/；只写 --out 指定的路径。
"""
from __future__ import annotations

import argparse
import datetime
import json
import re
import sys
from pathlib import Path

CANDIDATE_SCHEMA = "yxspec.upstream-feedback-candidate/v1"
COMMAND_PREFIX = "yxspec"          # 命令身份前缀（skill.name 第一段）；本命令归 feedback 命令收口
SEVERITY_VALUES = ("blocking", "major", "minor", "advisory")
ISSUE_TYPE_VALUES = ("missing", "ambiguous", "conflict", "trace_gap", "contract_gap",
                     "stale_input", "wrong_level", "protocol_gap", "other")
LAYER_VALUES = ("artifact", "tooling")
# 旧 §3 表逐行：必填字段（键路径 → 人读说明）
REQUIRED_FIELDS = (
    ("title", "UF 标题（含上游 ID 或问题对象）"),
    ("severity", "blocking|major|minor|advisory"),
    ("issue_type", "missing|ambiguous|conflict|trace_gap|contract_gap|stale_input|wrong_level|protocol_gap|other"),
    ("root_cause_layer", "artifact（数据产物错）|tooling（command/skill/agent 生成器错）"),
    ("origin.stage", "发现问题的阶段"),
    ("origin.command", "发现问题的命令（如 yxspec:swe-arch）"),
    ("origin.artifact", "发现问题的下游产物或中间产物"),
    ("origin.anchors", "证据锚点（章节/行号/Step 名，≥1）"),
    ("origin.evidence_summary", "一句话证据摘要"),
    ("upstream.stage", "需修复的上游阶段"),
    ("why_not_local_fix", "为什么不能在当前阶段局部修补"),
)
# 「为何是系统性/复发缺陷」的判据词（tooling 层 why_not_local_fix 须命中其一）
SYSTEMIC_MARKERS = ("系统性", "复发", "再现", "复现", "重生成", "打地鼠", "同型", "multiple", "recur")


def _now() -> str:
    return datetime.datetime.now().isoformat(timespec="seconds")


def _norm_path(raw: str, repo_root: Path) -> str:
    if not raw:
        return ""
    s = str(raw).replace("\\", "/").strip()
    try:
        p = Path(s)
        if p.is_absolute():
            return p.resolve().relative_to(repo_root).as_posix()
    except (ValueError, OSError):
        return s
    return s


def _list(v) -> list[str]:
    if v is None:
        return []
    if isinstance(v, str):
        return [v] if v.strip() else []
    return [str(x) for x in v if str(x).strip()]


def _yaml_scalar(v) -> str:
    s = "" if v is None else str(v)
    if s == "" or re.search(r"[:#\[\]{},&*!|>'\"%@`]|^\s|\s$", s):
        return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'
    return s


def _yaml_lines(obj, indent: int = 0) -> list[str]:
    """极简 YAML 块输出（本脚本自包含，仅覆盖候选件用到的 dict/list/scalar）。"""
    pad = "  " * indent
    out: list[str] = []
    if isinstance(obj, dict):
        for k, v in obj.items():
            if isinstance(v, (dict, list)) and v:
                out.append(f"{pad}{k}:")
                out += _yaml_lines(v, indent + 1)
            elif isinstance(v, (dict, list)):
                out.append(f"{pad}{k}: {'{}' if isinstance(v, dict) else '[]'}")
            else:
                out.append(f"{pad}{k}: {_yaml_scalar(v)}")
    elif isinstance(obj, list):
        for it in obj:
            if isinstance(it, (dict, list)):
                out.append(f"{pad}-")
                out += _yaml_lines(it, indent + 1)
            else:
                out.append(f"{pad}- {_yaml_scalar(it)}")
    return out


def _yaml_block(obj) -> str:
    return "\n".join(_yaml_lines(obj))


def _emit(obj: dict, as_json: bool, rc: int) -> int:
    if as_json:
        print(json.dumps(obj, ensure_ascii=False, indent=2, default=str))
    else:
        print(json.dumps(obj, ensure_ascii=False, default=str))
    return rc


def _build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="build", description="反馈候选合成（candidate/build）")
    p.add_argument("--assessment", required=True, help="根因归属判定件路径（config.assessment_file）")
    p.add_argument("--out", required=True, help="候选件落盘路径（config.candidate_file）")
    p.add_argument("--template", required=True, help="四段呈现骨架模板路径（config.template）")
    p.add_argument("--repo-root", required=True, help="工作区根（路径归一用；禁默认值）")
    p.add_argument("--tooling-target-prefixes", default=".claude/commands .claude/skills .claude/agents",
                   help="tooling 层目标白名单前缀（空格分隔）")
    p.add_argument("--title", default="")
    p.add_argument("--severity", default="", choices=[""] + list(SEVERITY_VALUES))
    p.add_argument("--issue-type", default="", choices=[""] + list(ISSUE_TYPE_VALUES))
    p.add_argument("--root-cause-layer", default="", choices=[""] + list(LAYER_VALUES))
    p.add_argument("--origin-stage", default="")
    p.add_argument("--origin-command", default="")
    p.add_argument("--origin-artifact", default="")
    p.add_argument("--origin-anchor", action="append", default=[])
    p.add_argument("--evidence", action="append", default=[])
    p.add_argument("--upstream-command", default="")
    p.add_argument("--upstream-artifact", action="append", default=[])
    p.add_argument("--upstream-id", action="append", default=[])
    p.add_argument("--tooling-target", action="append", default=[])
    p.add_argument("--blocked-stage", action="append", default=[])
    p.add_argument("--blocked-artifact", action="append", default=[])
    p.add_argument("--validation-command", default="")
    p.add_argument("--why-not-local-fix", default="")
    p.add_argument("--draft-payload", default="", help="feedback_candidate 草稿（只补缺；显式 CLI 优先）")
    p.add_argument("--json", action="store_true", help="stdout 吐计数（台账数据源）")
    return p


def _load_draft(path: str) -> tuple[dict, list[str]]:
    """草稿 payload：只补缺、未识别字段如实回报（不静默吞）。"""
    if not path:
        return {}, []
    p = Path(path)
    if not p.exists():
        return {}, [f"draft_missing:{path}"]
    try:
        raw = p.read_text(encoding="utf-8")
        if p.suffix.lower() in (".yaml", ".yml"):
            import yaml
            data = yaml.safe_load(raw) or {}
        else:
            data = json.loads(raw)
    except Exception as e:                                    # noqa: BLE001（草稿不可读 → 如实回报）
        return {}, [f"draft_unreadable:{e}"]
    if not isinstance(data, dict):
        return {}, ["draft_not_object"]
    if "feedback_candidate" in data and isinstance(data["feedback_candidate"], dict):
        return dict(data["feedback_candidate"]), []
    return dict(data), []


def main(argv=None) -> int:
    a = _build_parser().parse_args(argv)
    repo_root = Path(a.repo_root).resolve()
    assess_p = Path(a.assessment)
    if not assess_p.is_absolute():
        assess_p = repo_root / assess_p
    if not assess_p.exists():
        return _emit({"ok": False, "error": f"判定件缺失：{assess_p}（先跑上游根因归属判定步）"}, a.json, 4)
    try:
        asmt = json.loads(assess_p.read_text(encoding="utf-8"))
    except (OSError, ValueError) as e:
        return _emit({"ok": False, "error": f"判定件不可读/非法 JSON：{assess_p}: {e}"}, a.json, 4)

    tpl_p = Path(a.template)
    if not tpl_p.is_absolute():
        tpl_p = repo_root / tpl_p
    if not tpl_p.exists():
        return _emit({"ok": False, "error": f"呈现骨架模板缺失：{tpl_p}"}, a.json, 4)

    draft, draft_notes = _load_draft(a.draft_payload)

    def pick(cli_val, key_path: str, fallback=""):
        """取值优先级：显式 CLI > 草稿 payload > 判定件 > fallback。"""
        if cli_val not in ("", None):
            return cli_val
        node = draft
        for part in key_path.split("."):
            node = node.get(part) if isinstance(node, dict) else None
        if node not in (None, "", [], {}):
            return node
        node = asmt
        for part in key_path.split("."):
            node = node.get(part) if isinstance(node, dict) else None
        return node if node not in (None, "", [], {}) else fallback

    def pick_list(cli_vals, key_path: str):
        if cli_vals:
            return [str(x) for x in cli_vals if str(x).strip()]
        node = asmt
        for part in key_path.split("."):
            node = node.get(part) if isinstance(node, dict) else None
        return _list(node)

    problem = str(asmt.get("reason") or "")
    title = str(pick(a.title, "title") or "")
    severity = str(pick(a.severity, "severity") or "")
    issue_type = str(pick(a.issue_type, "issue_type") or asmt.get("issue_type_hint") or "")
    layer = str(pick(a.root_cause_layer, "root_cause_layer") or "")
    asmt_origin = asmt.get("origin") or {}
    anchors = [str(x) for x in a.origin_anchor if str(x).strip()] or _list(asmt_origin.get("anchors"))
    origin = {
        "stage": str(pick(a.origin_stage, "origin.stage") or ""),
        "command": str(pick(a.origin_command, "origin.command") or ""),
        "artifact": _norm_path(str(pick(a.origin_artifact, "origin.artifact") or ""), repo_root),
        "anchors": anchors,
        "evidence_summary": str((a.evidence[0] if a.evidence else "")
                                or asmt_origin.get("evidence_summary") or ""),
    }
    upstream = {
        "stage": str(pick("", "upstream.stage") or asmt.get("recommended_upstream_stage") or ""),
        "command": str(a.upstream_command or ""),
        "artifacts": [_norm_path(p, repo_root) for p in pick_list(a.upstream_artifact, "upstream.artifacts")],
        "item_ids": pick_list(a.upstream_id, "upstream.item_ids"),
        "tooling_targets": [_norm_path(p, repo_root) for p in pick_list(a.tooling_target, "upstream.tooling_targets")],
    }
    downstream = {
        "blocked_stages": pick_list(a.blocked_stage, "downstream.blocked_stages"),
        "blocked_artifacts": [_norm_path(p, repo_root) for p in _list(a.blocked_artifact)] or
                             [_norm_path(p, repo_root) for p in _list((asmt.get("downstream") or {}).get("blocked_artifacts"))],
        "validation_command": str(a.validation_command or ""),
    }
    why_not_local = str(pick(a.why_not_local_fix, "why_not_local_fix") or "")

    # ── ③ 必填 / 条件必填机械校验 ──────────────────────────────────────────────
    missing: list[str] = []
    state = {"title": title, "severity": severity, "issue_type": issue_type,
             "root_cause_layer": layer, "origin.stage": origin["stage"],
             "origin.command": origin["command"], "origin.artifact": origin["artifact"],
             "origin.anchors": origin["anchors"], "origin.evidence_summary": origin["evidence_summary"],
             "upstream.stage": upstream["stage"], "why_not_local_fix": why_not_local}
    for key, _desc in REQUIRED_FIELDS:
        if not state.get(key):
            missing.append(key)
    if severity and severity not in SEVERITY_VALUES:
        missing.append(f"severity:非法值({severity})")
    if issue_type and issue_type not in ISSUE_TYPE_VALUES:
        missing.append(f"issue_type:非法值({issue_type})")
    if layer == "artifact":
        if not upstream["artifacts"]:
            missing.append("upstream.artifacts")
        if not upstream["item_ids"]:
            missing.append("upstream.item_ids")
    elif layer == "tooling":
        if not upstream["tooling_targets"]:
            missing.append("upstream.tooling_targets")
        prefixes = tuple(x for x in str(a.tooling_target_prefixes).split() if x)
        off = [t for t in upstream["tooling_targets"] if prefixes and not t.startswith(prefixes)]
        if off:
            missing.append("upstream.tooling_targets:不在白名单前缀下(" + " ".join(off) + ")")
        if why_not_local and not any(m in why_not_local.lower() for m in SYSTEMIC_MARKERS):
            missing.append("why_not_local_fix:未说明为何是系统性/复发缺陷（tooling 层须给研判依据）")
    if severity in ("blocking", "major") and not downstream["blocked_stages"]:
        missing.append("downstream.blocked_stages")

    ready = not missing and str(asmt.get("root_cause_owner")) == "upstream"
    owner = str(asmt.get("root_cause_owner") or "")
    if owner and owner != "upstream":
        missing.append(f"root_cause_owner={owner}:非 upstream，不产候选命令（改道见 routing）")

    blocking_question = str(asmt.get("blocking_question") or "")
    if not ready and not blocking_question:
        blocking_question = "请补齐：结论字段与上游证据锚点（上游权威产物路径 / 上游条目 ID 或生成器文件路径）。"

    seq = 1 + int(datetime.datetime.now().timestamp() % 1000)
    candidate_id = f"UFC-{datetime.datetime.now().strftime('%Y%m%d')}-{seq:03d}"

    candidate: dict = {
        "title": title,
        "severity": severity,
        "issue_type": issue_type,
        "root_cause_layer": layer,
        "origin": origin,
        "upstream": upstream,
        "downstream": downstream,
        "why_not_local_fix": why_not_local,
        "recommended_command": None,
        "recommended_command_payload": None,
    }

    # ── ④ 命令合成（ready 才产；缺参一律 null = 禁编造的命令段）────────────────
    if ready:
        to_stage = upstream["stage"]
        if layer == "tooling":
            parts = [f"/{COMMAND_PREFIX}:feedback create",
                     f"  --from {origin['stage']}", f"  --to {to_stage}",
                     f"  --severity {severity}", f"  --issue-type {issue_type}",
                     "  --root-cause-layer tooling", f"  --title \"{title}\"",
                     f"  --origin-command \"{origin['command']}\"",
                     f"  --origin-artifact \"{origin['artifact']}\""]
            parts += [f"  --origin-anchor \"{x}\"" for x in origin["anchors"]]
            parts += [f"  --tooling-target \"{x}\"" for x in upstream["tooling_targets"]]
        else:
            parts = [f"/{COMMAND_PREFIX}:feedback create",
                     f"  --from {origin['stage']}", f"  --to {to_stage}",
                     f"  --severity {severity}", f"  --issue-type {issue_type}",
                     f"  --title \"{title}\"",
                     f"  --origin-command \"{origin['command']}\"",
                     f"  --origin-artifact \"{origin['artifact']}\""]
            parts += [f"  --origin-anchor \"{x}\"" for x in origin["anchors"]]
            parts += [f"  --upstream-artifact \"{x}\"" for x in upstream["artifacts"]]
            parts += [f"  --upstream-id \"{x}\"" for x in upstream["item_ids"]]
        parts += [f"  --blocked-stage \"{x}\"" for x in downstream["blocked_stages"]]
        parts += [f"  --blocked-artifact \"{x}\"" for x in downstream["blocked_artifacts"]]
        if downstream["validation_command"]:
            parts.append(f"  --validation-command {downstream['validation_command']}")
        parts.append(f"  --evidence \"{origin['evidence_summary']}\"")
        parts.append(f"  --why-not-local-fix \"{why_not_local}\"")
        candidate["recommended_command"] = " \\\n".join(parts)
        candidate["recommended_command_payload"] = \
            f"/{COMMAND_PREFIX}:feedback create --payload feedback_candidate"

    # ── ② 参数表（旧 §4.3 五列式）─────────────────────────────────────────────
    param_rows = [
        {"param": "from", "value": origin["stage"], "evidence": "当前执行阶段（现象发现处）"},
        {"param": "to", "value": upstream["stage"], "evidence": f"根因位于上游阶段（{asmt.get('reason', '')[:48]}）"},
        {"param": "severity", "value": severity, "evidence": "见结论段判据"},
        {"param": "issue_type", "value": issue_type, "evidence": asmt.get("issue_type_hint") or "见现象描述"},
    ]
    if upstream["item_ids"]:
        param_rows.append({"param": "upstream_id", "value": "、".join(upstream["item_ids"]),
                           "evidence": "上游权威产物条目"})
    if upstream["tooling_targets"]:
        param_rows.append({"param": "tooling_target", "value": "、".join(upstream["tooling_targets"]),
                           "evidence": "生成器缺陷根因文件（tooling 层）"})

    result = {
        "schema": CANDIDATE_SCHEMA,
        "generated_at": _now(),
        "feedback_command_ready": ready,
        "root_cause_owner": owner,
        "root_cause_layer": layer,
        "recommended_upstream_stage": upstream["stage"],
        "candidate_id": candidate_id,
        "source_assessment": _norm_path(str(assess_p), repo_root),
        "missing_required_fields": missing,
        "blocking_question": "" if ready else blocking_question,
        "draft_notes": draft_notes,
        "feedback_candidate": candidate,
        "display": {
            "headline": "",
            "missing_markdown": "",
            "sections": {},
            "param_rows": param_rows,
        },
        "written_by": "candidate/build",
    }

    # ── ⑤ 四段呈现骨架渲染 ────────────────────────────────────────────────────
    if ready:
        result["display"]["headline"] = (f"**反馈候选就绪**：`{origin['stage']}` 的根因位于上游 "
                                         f"`{upstream['stage']}`（{layer} 层），可直接执行候选命令。")
        missing_md = ("**必填与条件必填校验全部通过**——可直接执行下列候选命令；正式落盘与状态机流转归\n"
                      "反馈闭环命令（本命令不创建 UF 文件、不更新索引）。")
        cmd_intro = ("参数完整，可直接复制执行；字段较多时用下方 payload 式（候选件本体的 "
                     "`feedback_candidate` 键即 payload）：")
        command_block = "```bash\n" + str(candidate["recommended_command"]) + "\n```"
    else:
        result["display"]["headline"] = (f"**反馈候选未就绪**（`feedback_command_ready: false`）"
                                         f"——根因归属 `{owner or '未定'}`，缺 {len(missing)} 项必填/条件必填，**不得输出可执行命令**。")
        missing_md = ("**禁止事项**：不得编造上游 artifact / 条目 ID / 证据锚点；不得输出看似可执行的\n"
                      "候选命令；不得直接写反馈文件（正式落盘归反馈闭环命令）。")
        cmd_intro = "参数不足：**不输出可执行命令**（旧缺参禁止事项的机械化）；补齐下列缺项后重跑本命令："
        command_block = "\n".join(f"- `{m}`" for m in missing) or "- （无）"
    result["display"]["missing_markdown"] = missing_md

    conclusion_ready = {"feedback_command_ready": True, "root_cause_owner": owner,
                        "root_cause_layer": layer, "recommended_upstream_stage": upstream["stage"],
                        "reason": problem}
    conclusion_missing = {"feedback_command_ready": False, "root_cause_owner": owner,
                          "root_cause_layer": layer, "recommended_upstream_stage": upstream["stage"],
                          "missing_required_fields": missing, "blocking_question": result["blocking_question"]}
    result["display"]["sections"] = {
        "conclusion_ready": conclusion_ready,
        "conclusion_missing": conclusion_missing,
        "command_intro": cmd_intro,
        "command_block": command_block,
        "param_rows": param_rows,
    }

    tpl = tpl_p.read_text(encoding="utf-8")
    out_p = Path(a.out)
    if not out_p.is_absolute():
        out_p = repo_root / out_p
    out_md = (tpl
              .replace("@@HEADLINE@@", result["display"]["headline"])
              .replace("@@CONCLUSION_READY_YAML@@", _yaml_block(conclusion_ready))
              .replace("@@CONCLUSION_MISSING_YAML@@", _yaml_block(conclusion_missing))
              .replace("@@MISSING@@", missing_md)
              .replace("@@COMMAND_INTRO@@", cmd_intro)
              .replace("@@COMMAND_BLOCK@@", command_block)
              .replace("@@PARAM_ROWS@@", "\n".join(
                  f"| {r['param']} | {r['value'] or '—'} | {r['evidence'] or '—'} |" for r in param_rows))
              .replace("@@CANDIDATE_YAML@@", _yaml_block(candidate))
              .replace("@@ARTIFACT_PATH@@", _norm_path(str(out_p), repo_root))
              .replace("@@DRAFT_NOTE@@", "本轮未用草稿 payload" if not a.draft_payload
                       else f"草稿 payload：{a.draft_payload}（只补缺）"))
    result["display"]["rendered_markdown"] = out_md

    out_p.parent.mkdir(parents=True, exist_ok=True)
    out_p.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    return _emit({"ok": True, "out": _norm_path(str(out_p), repo_root),
                  "feedback_command_ready": ready, "root_cause_owner": owner, "root_cause_layer": layer,
                  "recommended_upstream_stage": upstream["stage"],
                  "missing_required_fields": len(missing),
                  "commands": (2 if ready else 0),
                  "param_rows": len(param_rows),
                  "blocked_stages": len(downstream["blocked_stages"]),
                  "draft_notes": draft_notes,
                  "stopped": not ready}, a.json, 0 if ready else 2)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
