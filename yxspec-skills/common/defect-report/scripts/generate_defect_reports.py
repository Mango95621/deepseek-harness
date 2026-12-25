#!/usr/bin/env python3
"""Generate per-def report.md files from defect-report def-ctx.json.

Formal tool for defect-report skill. It consumes schema 2.x def-ctx.json and
renders one report.md per real DEF plus a batch summary, without project-specific
hardcoding.
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
from collections import Counter
from datetime import datetime
from pathlib import Path
from typing import Any


TBD = "tbd — 待人工确认"
TEMPLATE_VERSION = "v1.1.0"
UNREPLACED_FIELD_RE = re.compile(r"\{[A-Za-z0-9_.-]+\}")


def safe_text(v: Any, default: str = TBD) -> str:
    if v is None:
        return default
    if isinstance(v, (list, tuple)):
        return ", ".join(str(x) for x in v) if v else default
    if isinstance(v, dict):
        return json.dumps(v, ensure_ascii=False)
    s = str(v).strip()
    return s if s else default



def lower_preserve_hex(v: Any) -> str:
    text = safe_text(v, "")
    if not text:
        return text
    parts: list[str] = []
    last = 0
    for m in re.finditer(r"0x[0-9A-Fa-f]+", text):
        parts.append(text[last:m.start()].lower())
        h = m.group(0)
        parts.append("0x" + h[2:].upper())
        last = m.end()
    parts.append(text[last:].lower())
    return "".join(parts)

def slug(s: Any, max_len: int = 32) -> str:
    text = safe_text(s, "缺陷")
    # 白名单：仅保留 \w(含中文/字母/数字/下划线) 与连字符，其余符号(空格 @ . : / 引号
    # <>|?* 全/半角括号等)折叠为单个下划线 —— 对齐 auto_test environment._safe_name，
    # 避免生成 Windows 非法或带 @ / 尾点 / 尾空格的目录名导致克隆失败。
    text = re.sub(r"[^\w-]+", "_", text)
    text = re.sub(r"_+", "_", text).strip("_")
    return (lower_preserve_hex(text)[:max_len] or "缺陷")


def short_title(title: Any) -> str:
    return re.sub(r"\s+", " ", safe_text(title, "测试失败"))[:48]


def module_of(item: dict) -> dict:
    mods = item.get("candidate_modules") or []
    if mods:
        mod = dict(mods[0])
        mod.setdefault("module_path", item.get("module_path") or TBD)
        return mod
    return {"module_id": "mod-unknown", "module_name": TBD, "confidence": "none", "module_path": item.get("module_path") or TBD}


def req_ids(item: dict) -> list[str]:
    chain = item.get("trace_chain") or {}
    return chain.get("sys_req_ids") or []


def swr_ids(item: dict) -> list[str]:
    chain = item.get("trace_chain") or {}
    return chain.get("swr_ids") or item.get("derived_requirements") or []


def api_table(calls: list[dict]) -> str:
    if not calls:
        return "| n/a | n/a | n/a | n/a | n/a | 无报文记录 |"
    rows = []
    for c in calls[:8]:
        desc = f"{safe_text(c.get('service'))} {safe_text(c.get('method'))} {safe_text(c.get('path'))}; success={c.get('resp_success')}; http={c.get('http_status')}; latency={c.get('latency_ms')}ms"
        rows.append(f"| {safe_text(c.get('ts'))} | TX/RX | HTTP/MCP | {safe_text(c.get('service'))} | {safe_text(c.get('req'), '{}')} | {desc} |")
    return "\n".join(rows)


def history_block(history: list[dict]) -> str:
    if not history:
        return "无历史记录，首次发现"
    rows = ["| Run ID | def-id | 状态 | 报告路径 |", "|--------|--------|------|---------|"]
    for h in history:
        rows.append(f"| {safe_text(h.get('run_id'))} | {safe_text(h.get('def_id'))} | {safe_text(h.get('status'))} | `{safe_text(h.get('report_path'))}` |")
    return "\n".join(rows)


def sibling_rows(item: dict, all_items: list[dict]) -> str:
    cid = item.get("cluster_id")
    if not cid:
        return "| 无 | 无同 cluster 缺陷 | 无 | 无 |"
    rows = []
    for other in all_items:
        if other.get("cluster_id") == cid and other.get("def_id") != item.get("def_id"):
            mod = module_of(other)
            rows.append(f"| 兄弟 | {other.get('def_id')} | {short_title(other.get('title'))} | {mod.get('module_id')} |")
    return "\n".join(rows) if rows else "| 无 | 无同 cluster 兄弟缺陷 | 无 | 无 |"


def _execution_notes(item: dict) -> tuple[str, str, str]:
    ev = item.get("evidence") or {}
    boundary = ev.get("execution_boundary") or {}
    steps = item.get("scenario_steps") or []
    if not steps:
        return TBD, TBD, "未抽取到完整 feature 步骤"
    pending = boundary.get("pending_scenario_steps") or []
    rows = []
    executed = set(boundary.get("executed_step_names") or [])
    failure = boundary.get("failing_step_name")
    for idx, st in enumerate(steps, 1):
        name = safe_text(st.get("name"))
        if name == failure:
            actual = safe_text(item.get("error") or ev.get("failing_step_name"), "失败")
        elif name in executed:
            actual = "已执行"
        else:
            actual = "未执行（前序步骤失败）"
        rows.append(f"| {idx} | {safe_text(st.get('keyword'))} {name} | 通过/继续下一步 | {actual} |")
    pending_names = [safe_text(p.get("name")) for p in pending]
    summary = "；".join(pending_names[:4]) if pending_names else "无未执行步骤"
    phase = safe_text(boundary.get("failure_phase"), "unknown")
    return "\n".join(rows), summary, phase


def _root_cause_hypotheses(item: dict, mod: dict) -> list[str]:
    signals = item.get("root_cause_signals") or {}
    if signals.get("evidence_gap_requires_retest") or item.get("responsibility_class") == "test_env" and signals.get("failed_downlink_api"):
        return [
            "def 级 api_calls/assertions 缺失，或 API 证据证明下行未发出、设备未连接、平台前置失败，当前无代码修复条件。",
            "device_asr.log、全量 console.log、protocol_check.log 是辅助定位证据，缺失时只标记辅助证据待补，不单独作为 app/test_env 归因依据。",
            "需补齐本 def 的 api_calls.jsonl、assertions.json 或修复平台下行前置后复测；复测证明设备收到下行但未触发上报时，再转 app_code 定位。",
        ]
    if signals.get("param_query_no_reply"):
        return [
            "平台已成功下发 TL_S/N_SET_GET 参数查询，但未观测到设备上报 N_SET_GETINFO，协议交互闭环未形成。",
            "当前 reply_msg_type/reply_raw_hex 为空且 N_SET_GETINFO 日志为空，不能按已收到响应后的字段缺失处理。",
            "需补设备侧 MQTT 收包、N_SET_GET 分发、配置读取和 N_SET_GETINFO 上报证据；确认设备收到但不回再转 app_code。",
        ]
    if signals.get("device_info_disconnect_inconsistent"):
        return [
            "TL_MQTT device_info 在线态与 broker/disconnect_device 当前连接态不一致，测试前置未闭合。",
            "device_info.is_online 可能来自最近消息或设备目录缓存，不等同于 broker 当前 client_id 已连接。",
            "disconnect_device 未携带 IMEI 或默认 IMEI/连接池状态与测试上下文不一致，导致未进入重连业务验证。",
        ]
    if item.get("responsibility_class") == "uncertain":
        return [
            "当前只证明 MCP/平台侧未观测到期望结果，缺少设备侧收包、命令分发或上报触发证据。",
            "需先补齐设备 ASR/MQTT 服务日志，再区分测试平台、脚本等待窗口或 app 实现问题。",
            f"候选业务模块为 {mod.get('module_id')}，但暂不应直接派发编码修复。",
        ]
    return [
        f"{mod.get('module_id')} 对应业务链路输出与测试期望不一致。",
        "测试期望与当前版本日志格式或接口字段可能存在不一致，需结合协议锚点复核。",
        "设备/通信链路在该场景下响应超时或状态未达到前置条件。",
    ]


def def_report_template_path() -> Path:
    # v5 声明式落位：脚本随 cell 的 scripts/，结构权威模板随同一 cell 的 templates/
    # （源包内为 <skill>/references/def-report.md.tpl，仅目录名不同、内容逐字同源）。
    return Path(__file__).resolve().parents[1] / "templates" / "def-report.md.tpl"


def load_def_report_template() -> str:
    path = def_report_template_path()
    if not path.is_file():
        raise SystemExit(f"DEF report template missing: {path}")
    return path.read_text(encoding="utf-8")


def apply_template(template: str, values: dict[str, str]) -> str:
    # 只校验「模板自带占位键」是否残留，不扫描 value 文本带入的花括号——
    # evidence.console_slice 等值天然含协议文本里的合法花括号（BLE {uuid}、MQTT {types}），
    # 若对渲染后全文做正则校验会误判为未替换占位 → SystemExit 中断整域生成。
    template_keys = set(UNREPLACED_FIELD_RE.findall(template))
    rendered = template
    for key, value in sorted(values.items(), key=lambda kv: len(kv[0]), reverse=True):
        rendered = rendered.replace("{" + key + "}", value)
    leftovers = sorted(k for k in template_keys if k in rendered)
    if leftovers:
        raise SystemExit("unreplaced template fields: " + ", ".join(leftovers[:20]))
    return rendered


def run_timestamp(run_id: Any) -> str:
    raw = safe_text(run_id, datetime.now().strftime("%Y-%m-%d_%H%M%S"))
    return re.sub(r"[^0-9A-Za-z_]+", "", raw.replace("-", "").replace(":", "")) or datetime.now().strftime("%Y%m%d_%H%M%S")


def derive_out_root(report_root: Path, ctx: dict) -> Path:
    run = ctx.get("run") or {}
    imei = slug(run.get("imei") or "unknown_imei", 32)
    return (report_root / f"{imei}_{run_timestamp(run.get('run_id'))}").resolve()


def anchor_block(anchor_id: str, body: str) -> str:
    return f"<!-- enhance:begin id={anchor_id} mode=replace -->\n{body.strip()}\n<!-- enhance:end id={anchor_id} -->"


def log_ref(archive_logs: bool, rel_path: str, source_path: Any = "") -> str:
    if archive_logs:
        return rel_path
    src = safe_text(source_path, "def-ctx.json evidence")
    return f"未归档（--no-archive）；源证据: {src}"


def non_def_case_rows(ctx: dict) -> str:
    cases = ctx.get("non_def_cases") or []
    if not cases:
        run = ctx.get("run") or {}
        skipped = int(run.get("skipped") or 0)
        if skipped <= 0:
            return "- 本批次未识别到 skipped/untested/undefined/manual 等未纳入 DEF 的非通过用例。"
        return f"- 本批次 run.skipped={skipped}，旧版 def-ctx 未提供逐用例 non_def_cases 明细，需回看 run.json。"
    rows = ["| TC-ID | 状态 | 标题 | 未纳入 DEF 原因 |", "|-------|------|------|----------------|"]
    for case in cases[:50]:
        rows.append(f"| {safe_text(case.get('tc_id'))} | {safe_text(case.get('status'))} | {short_title(case.get('title'))} | {safe_text(case.get('reason'))} |")
    return "\n".join(rows)


def report_for(item: dict, ctx: dict, all_items: list[dict], archive_logs: bool = True) -> str:
    template = load_def_report_template()
    now = ctx.get("generated_at") or datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    run = ctx.get("run") or {}
    ver = ctx.get("version") or {}
    ev = item.get("evidence") or {}
    mod = module_of(item)
    module_path = item.get("module_path") or mod.get("module_path") or TBD
    responsibility_class = item.get("responsibility_class") or "uncertain"
    responsibility_confidence = item.get("responsibility_confidence") or "low"
    responsibility_reason = item.get("responsibility_reason") or "证据不足，需人工复核责任分类"
    classification_basis = item.get("classification_basis") or responsibility_reason
    sys_reqs = req_ids(item)
    swrs = swr_ids(item)
    tc_id = (item.get("tc_ids") or [item.get("tc_id") or TBD])[0]
    title = short_title(item.get("title"))
    failure = safe_text(item.get("error") or ev.get("failing_step_name"), "自动化用例失败")
    console = safe_text(ev.get("console_slice"), "未抽取到控制台片段")
    if len(console) > 3000:
        console = console[:3000] + "\n...（已截断，完整内容见控制台日志路径）"
    asr = ev.get("device_asr") or {}
    evidence_refs = ((ctx.get("evidence") or {}).get("failure_evidence_refs") or [])
    tc_dir_name = safe_text(item.get("tc_dir_name"))
    source_ref = next((r for r in evidence_refs if r.get("tc_id") == tc_id), {})
    console_path = log_ref(archive_logs, "../logs/console.log", (ctx.get("evidence") or {}).get("console_log"))
    asr_source = asr.get("path") or (ctx.get("evidence") or {}).get("device_asr_log")
    asr_line = log_ref(archive_logs, "../logs/device_asr.log", asr_source) if asr.get("available", (ctx.get("asr_log_status") or {}).get("available")) else f"不可用 — {safe_text(asr.get('reason') or (ctx.get('asr_log_status') or {}).get('reason'))}"
    api_calls_path = log_ref(archive_logs, f"../logs/{tc_dir_name}/api_calls.jsonl", source_ref.get("api_calls"))
    assertions_path = log_ref(archive_logs, f"../logs/{tc_dir_name}/assertions.json", source_ref.get("assertions"))
    protocol_check_path = log_ref(archive_logs, f"../logs/{tc_dir_name}/protocol_check.log", source_ref.get("protocol_check"))
    req_impact = item.get("requirement_impact") or {}
    closure = item.get("closure_evidence") or {}
    tags = item.get("tags") or []
    defect_type = "regression" if "regression" in tags else ("interface" if item.get("target_root_cause") == "protocol" else "functional")
    sev = item.get("severity", "Minor")
    pri = item.get("def_priority", "P3-Medium")
    hist = item.get("history") or []
    protocol = ev.get("protocol_check") or {}
    protocol_note = safe_text(protocol.get("slice"), safe_text(protocol.get("reason"), "protocol_check.log 未提供有效异常行"))
    reg_tcs = item.get("regression_tcs") or [tc_id]
    feature_rows, pending_summary, failure_phase = _execution_notes(item)
    hypotheses = _root_cause_hypotheses(item, mod)
    sibling_count = 0
    if item.get("cluster_id"):
        sibling_count = sum(1 for other in all_items if other.get("cluster_id") == item.get("cluster_id") and other.get("def_id") != item.get("def_id"))
    history_count = len(hist)
    def_id_disp = lower_preserve_hex(item.get("def_id"))
    mod_id_disp = lower_preserve_hex(mod.get("module_id"))
    sev_disp = lower_preserve_hex(sev)
    pri_disp = lower_preserve_hex(pri)
    scenario_ref = f"feature {safe_text(item.get('scenario_file'))}:{safe_text(item.get('scenario_line'))}，场景 {safe_text(item.get('scenario_name'), title)}"
    tags_text = ", ".join(tags) if tags else TBD
    root_cause_signals = safe_text(item.get("root_cause_signals"), "wait_msg / assertion_failure / auto_test_fail")
    requirement_text = ", ".join(sys_reqs[:6]) if sys_reqs else TBD
    swr_text = ", ".join(swrs[:12]) if swrs else TBD
    close_condition = closure.get("close_condition") or "缺陷修复后，关联回归用例在同等环境下通过，日志证据完整留档。"

    summary_anchor = anchor_block(
        "def.summary.responsibility",
        "待补充：AI 增强占位。必须基于 def-ctx、api_calls、assertions 和 report §3/§5 回填判定、证据、下一步。",
    )
    location_anchor = anchor_block(
        "def.location.statement",
        "待补充：AI 增强占位。必须基于 classification_basis、recommended_next_action 和 DEF 级证据回填显著声明。",
    )
    values = {
        "def.id": def_id_disp,
        "def.title": f"{title} 自动化验证失败",
        "report.time": safe_text(now),
        "reporter": "AI-AutoTest",
        "severity": sev_disp,
        "priority": pri_disp,
        "def.type": defect_type,
        "tc.id": tc_id,
        "requirement.ids": requirement_text,
        "asil": "QM",
        "def.summary.phenomenon": f"自动化测试用例 `{tc_id}` 在场景「{title}」执行失败。失败步骤为 `{safe_text(ev.get('failing_step_name'), failure)}`，错误信息显示：{failure}。",
        "def.summary.responsibility_anchor": summary_anchor,
        "def.expected_behavior": f"系统应满足关联需求 `{requirement_text}`，测试步骤完成后断言通过，并能在日志或接口响应中取得期望数据。",
        "def.actual_behavior": f"测试在本轮执行中失败，关键接口/日志未返回期望结果。失败证据路径：控制台={console_path}。",
        "def.failure_criterion": f"自动化断言失败：{failure}",
        "run.imei": safe_text(run.get("imei")),
        "run.id": safe_text(run.get("run_id")),
        "version.app": safe_text(ver.get("app_ver_str")),
        "version.commit": safe_text(ver.get("commit")),
        "version.branch": safe_text(ver.get("branch")),
        "run.started_at": safe_text(run.get("started")),
        "run.finished_at": safe_text(run.get("finished")),
        "precondition.device_online": f"设备 `{safe_text(run.get('imei'))}` 在线，product_key=`{safe_text(run.get('product_key'))}`。",
        "precondition.test_env": "使用本次 auto_test 日志对应测试环境。",
        "precondition.feature_ref": f"执行 {scenario_ref}。",
        "precondition.tags": f"测试标签：{tags_text}。",
        "repro.step.action": "见 def-ctx scenario_steps",
        "repro.step.expected": "通过/继续下一步",
        "repro.step.actual": "见下方复现操作表",
        "repro.failure_step": safe_text(ev.get("failing_step_name"), failure),
        "repro.failure_actual": failure,
        "repro.current_hits": "1",
        "repro.current_total": "1",
        "history.count": str(history_count),
        "repro.minimal_set": f"仅执行 `{tc_id}` 对应 scenario，并保留 `console.log`、`device_asr.log`、`api_calls.jsonl`、`assertions.json`；当前证据路径见 §4。",
        "evidence.console_slice": console,
        "evidence.message.ts": "n/a",
        "evidence.message.bus": "HTTP/MCP",
        "evidence.message.id": "n/a",
        "evidence.message.data": "见 api_calls.jsonl",
        "evidence.message.note": "见下方报文记录",
        "evidence.error.code": "ASSERT_FAILED",
        "evidence.error.meaning": "自动化断言失败",
        "evidence.error.location": f"{safe_text(item.get('scenario_file'))}:{safe_text(item.get('scenario_line'))}",
        "evidence.device_log_path": asr_line,
        "evidence.api_calls_path": api_calls_path,
        "evidence.assertions_path": assertions_path,
        "def.location.statement_anchor": location_anchor,
        "location.root_cause_hypothesis_1": hypotheses[0],
        "location.root_cause_hypothesis_2": hypotheses[1],
        "location.root_cause_hypothesis_3": hypotheses[2],
        "module.path": module_path,
        "module.check_direction": f"按责任分类 {responsibility_class} 复核对应模块/测试资产链路：{classification_basis}",
        "fix.direction_1": f"先按 `def-ctx.json` 中 `{def_id_disp}` 的 `evidence.api_calls` 和 `assertions` 复核失败点。",
        "fix.direction_2": f"若为产品逻辑缺陷，修复 `{mod_id_disp}` 对应处理路径；若为测试资产口径问题，走需求/用例澄清。",
        "regression.tc_ids": ", ".join(reg_tcs),
        "regression.additional_tc": "建议增加该失败签名的边界/异常路径验证。",
        "regression.env": "bench + auto_test，保留完整日志归档。",
        "trace.status": safe_text(item.get("trace_status")),
        "trace.gap_reason": safe_text(item.get("trace_gap_reason"), ""),
        "root_cause.target": safe_text(item.get("target_root_cause")),
        "root_cause.confidence": safe_text(item.get("root_cause_confidence"), "medium"),
        "root_cause.reason": safe_text(item.get("root_cause_reason"), "依据失败步骤、API 调用结果和候选模块做初步分类"),
        "root_cause.signals": root_cause_signals,
        "recommended.next_action": safe_text(item.get("recommended_next_action"), "模块修复 / 测试资产修订 / 环境复测"),
        "responsibility.class": responsibility_class,
        "responsibility.confidence": responsibility_confidence,
        "responsibility.reason": responsibility_reason,
        "classification.basis": classification_basis,
        "requirement_impact.action": safe_text(req_impact.get("action"), "none"),
        "requirement_impact.reason": safe_text(req_impact.get("reason"), "未识别需求影响"),
        "ci.regression_required": "required" if item.get("ci_regression_required") else "not_required",
        "cluster.id": safe_text(item.get("cluster_id"), ""),
        "cluster.sibling_count": str(sibling_count),
        "closure.close_condition": close_condition,
        "trace.sys_req_ids": requirement_text,
        "trace.swr_ids": swr_text,
        "trace.module_id": mod_id_disp,
        "trace.ddd_id": TBD,
        "trace.cr_id": TBD,
    }
    rendered = apply_template(template, values)
    rendered = rendered.replace("| 1 | 见 def-ctx scenario_steps | 通过/继续下一步 | 见下方复现操作表 |\n| N | " + safe_text(ev.get("failing_step_name"), failure) + " | 通过/继续下一步 | " + failure + " |", feature_rows)
    rendered = rendered.replace("| n/a | TX/RX | HTTP/MCP | n/a | 见 api_calls.jsonl | 见下方报文记录 |", api_table(ev.get("api_calls") or []))
    rendered = rendered.replace("| ASSERT_FAILED | 自动化断言失败 | " + f"{safe_text(item.get('scenario_file'))}:{safe_text(item.get('scenario_line'))}" + " |", f"| ASSERT_FAILED | 自动化断言失败 | {safe_text(item.get('scenario_file'))}:{safe_text(item.get('scenario_line'))} |\n| PROTOCOL_CHECK | {protocol_note} | {protocol_check_path} |")
    return rendered


def merge_items(ctx: dict) -> list[dict]:
    raw = ctx.get("defects") or ctx.get("failures") or []
    by_def = {f.get("def_id"): f for f in ctx.get("failures", [])}
    items = []
    for d in raw:
        base = dict(by_def.get(d.get("def_id"), {}))
        base.update(d)
        if "tc_id" in by_def.get(d.get("def_id"), {}) and not base.get("tc_ids"):
            base["tc_ids"] = [by_def[d.get("def_id")]["tc_id"]]
        items.append(base)
    return items


def validate(ctx: dict, items: list[dict], strict: bool) -> None:
    run = ctx.get("run") or {}
    run_expected = (run.get("failed") or 0) + (run.get("errored") or 0)
    # build_def_context 从 console.log 独立重解析 failures，第一性证据；run.json 的
    # errored 历史上漏统计（behave Status.name="error" 不匹配旧 "errored" 口径），故以
    # def-ctx 实际 failures 数为准，run.json 仅作下限告警（防 build 漏抓）。
    ctx_failures = len(ctx.get("failures") or [])
    expected = max(run_expected, ctx_failures)
    if run_expected > len(items):
        raise SystemExit(f"DEF count contract failed: run.json failed+errored={run_expected} but only {len(items)} items built (build 漏抓 failure)")
    if ctx_failures and ctx_failures > len(items):
        raise SystemExit(f"DEF count contract failed: def-ctx failures={ctx_failures} but only {len(items)} items (merge 去重异常)")
    if strict:
        for item in items:
            for key in ("def_id", "title", "target_root_cause", "trace_status"):
                if not item.get(key):
                    raise SystemExit(f"{item.get('def_id')}: missing {key}")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--ctx", required=True, help="def-ctx.json path")
    ap.add_argument("--out-root", help="defect report batch output directory; explicit final batch dir")
    ap.add_argument("--report-root", help="defect reports root; derive <imei>_<run_id> batch dir from def-ctx")
    ap.add_argument("--logs-dir", help="auto_test logs directory to archive; required unless --no-archive")
    ap.add_argument("--no-archive", action="store_true", help="do not copy logs/; report paths point to source evidence refs")
    ap.add_argument("--template-version", default=TEMPLATE_VERSION, help="def report template version, default v1.1.0")
    ap.add_argument("--overwrite", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--strict", action="store_true")
    args = ap.parse_args()

    ctx_path = Path(args.ctx).resolve()
    ctx = json.loads(ctx_path.read_text(encoding="utf-8"))
    if args.report_root:
        out_root = derive_out_root(Path(args.report_root).resolve(), ctx)
    elif args.out_root:
        out_root = Path(args.out_root).resolve()
    else:
        raise SystemExit("--out-root or --report-root is required")
    logs_dir = Path(args.logs_dir).resolve() if args.logs_dir else None
    if not args.no_archive and logs_dir is None:
        raise SystemExit("--logs-dir is required unless --no-archive is set")
    if not args.no_archive and logs_dir and not logs_dir.is_dir():
        raise SystemExit(f"logs dir not found: {logs_dir}")
    if out_root.exists() and any(out_root.iterdir()) and not args.overwrite and not args.dry_run:
        raise SystemExit(f"output directory not empty: {out_root} (use --overwrite)")
    items = merge_items(ctx)
    validate(ctx, items, args.strict)
    print(f"reports={len(items)} out={out_root} archive_logs={not args.no_archive}")
    if args.dry_run:
        return 0
    out_root.mkdir(parents=True, exist_ok=True)
    # --overwrite 幂等：清掉上一轮残留的 def-2026-*/defect-summary-*.md，保证 disk==本轮 def-ctx。
    # 修同域多次生成 → 孤儿目录堆积、def-ctx 只剩最后一批导致 agent 少报的脱节问题。
    # （logs/ 归档由下方单独 rmtree+copytree 处理，此处不动。）
    if args.overwrite:
        for old in out_root.glob("def-2026-*"):
            if old.is_dir():
                shutil.rmtree(old, ignore_errors=True)
        for old in out_root.glob("defect-summary-*.md"):
            try:
                old.unlink()
            except OSError:
                pass
    (out_root / "def-ctx.json").write_text(json.dumps(ctx, ensure_ascii=False, indent=2), encoding="utf-8")
    logs_target = out_root / "logs"
    if not args.no_archive:
        if logs_target.exists() and args.overwrite:
            shutil.rmtree(logs_target)
        if not logs_target.exists():
            shutil.copytree(logs_dir, logs_target)

    for item in items:
        mod = module_of(item)
        ddir = out_root / f"{lower_preserve_hex(item.get('def_id'))}_{lower_preserve_hex(mod.get('module_id'))}_{slug(item.get('title'), 20)}"
        ddir.mkdir(parents=True, exist_ok=True)
        (ddir / "report.md").write_text(report_for(item, ctx, items, archive_logs=not args.no_archive), encoding="utf-8")

    run = ctx.get("run") or {}
    run_id = run.get("run_id") or datetime.now().strftime("%Y-%m-%d_%H%M%S")
    ts = str(run_id).replace("-", "").replace(":", "")
    sev_counter = Counter(i.get("severity", "Unknown") for i in items)
    mod_counter = Counter(module_of(i).get("module_id", "mod-unknown") for i in items)
    resp_counter = Counter(i.get("responsibility_class", "uncertain") for i in items)
    root_counter = Counter(i.get("target_root_cause", "Unknown") for i in items)
    clusters = ctx.get("clusters") or []
    cluster_lines = []
    for c in clusters:
        members = c.get("child_def_ids") or c.get("member_def_ids") or c.get("def_ids") or []
        cluster_lines.append(f"| {safe_text(c.get('cluster_id'))} | {safe_text(c.get('common_signature_prefix') or c.get('signature') or c.get('error_signature'))} | {safe_text(c.get('involved_msg_types') or c.get('msg_types'))} | {len(members)} | {', '.join(members)} |")
    defect_lines = []
    for item in items:
        mod = module_of(item)
        defect_lines.append(f"| {item.get('def_id')} | {safe_text(item.get('cluster_id'), '-')} | {short_title(item.get('title'))} | {mod.get('module_id')} | {item.get('severity')} | {item.get('def_priority')} | 100% | {len(item.get('history') or [])} 次 | {', '.join(req_ids(item)[:3]) if req_ids(item) else TBD} |")
    summary = f"""# 缺陷汇总报告

> Run ID: {run_id}  |  IMEI: {run.get('imei')}  |  生成时间: {ctx.get('generated_at')}

## 统计概览

| 指标 | 值 |
|------|-----|
| 测试执行时间 | {run.get('started')} ~ {run.get('finished')}（耗时 {run.get('duration')}） |
| behave tag | auto_test batch |
| 总用例数 | {run.get('total')} |
| 通过 / 失败 / 错误 / 跳过 | {run.get('passed')} / {run.get('failed')} / {run.get('errored')} / {run.get('skipped')} |
| 生成缺陷报告数 | {len(items)} |

## 严重度分布

| 严重度 | 数量 |
|--------|------|
""" + "\n".join(f"| {k} | {v} |" for k, v in sev_counter.items()) + f"""

## 模块分布

| 模块 | 数量 |
|------|------|
""" + "\n".join(f"| {k} | {v} |" for k, v in mod_counter.items()) + f"""

## 责任分类分布

| responsibility_class | 数量 |
|----------------------|------|
""" + "\n".join(f"| {k} | {v} |" for k, v in resp_counter.items()) + f"""

## 目标根因分布

| target_root_cause | 数量 |
|-------------------|------|
""" + "\n".join(f"| {k} | {v} |" for k, v in root_counter.items()) + f"""

## 失败聚类视图（P2.1）

| Cluster | 共性签名 | 涉及 msg_type | 成员 TC 数 | 成员 DEF |
|---------|---------|--------------|-----------|---------|
""" + ("\n".join(cluster_lines) if cluster_lines else "| - | 无聚类 | - | 0 | - |") + f"""

## 缺陷清单

| def-id | Cluster | 标题 | 模块 | 严重度 | 优先级 | 复现率 | 历史复现 | 关联 SR |
|--------|---------|------|------|--------|--------|--------|---------|--------|
""" + "\n".join(defect_lines) + f"""

## 共性观察（待 AI 增强）

<!-- enhance:begin id=batch.common_observations mode=replace -->
> 本节由脚本保留为稳定锚点。执行 defect-report skill 时，AI 必须基于 def-ctx.json、def report §1/§3/§5、失败聚类视图和 auto-test 日志上下文补充批次级判断；不得改写上方统计表和 DEF 清单。

- 待补充：按 responsibility_class / target_root_cause / cluster_id 归纳主要失败模式。
- 待补充：识别 MCP/test-infra/台架/供电/网络等环境设施阻断，明确是否为设备缺陷。
- 待补充：识别已具备设备侧证据的 app_code/protocol 类缺陷，避免与环境阻断混淆。
<!-- enhance:end id=batch.common_observations -->

## 关键不确定性（待 AI 增强）

<!-- enhance:begin id=batch.uncertainties mode=replace -->
- 待补充：列出影响定性的环境、供电、连接态、日志完整性或协议证据缺口。
<!-- enhance:end id=batch.uncertainties -->

## 建议优先处理顺序（待 AI 增强）

<!-- enhance:begin id=batch.priority_order mode=replace -->
1. 待补充：优先修复阻断后续验证的环境/设施问题并复测。
2. 待补充：对证据充分的设备/协议缺陷进入开发定位。
3. 待补充：对证据不足的缺陷补齐 auto-test 证据后再分类。
<!-- enhance:end id=batch.priority_order -->

## 未纳入本批 DEF 的非通过用例（待 AI 增强）

<!-- enhance:begin id=batch.non_def_cases mode=replace -->
{non_def_case_rows(ctx)}
<!-- enhance:end id=batch.non_def_cases -->

## 方法学说明（待 AI 增强）

<!-- enhance:begin id=batch.methodology mode=replace -->
- 脚本生成统计概览、分布表、失败聚类视图、缺陷清单和未纳入 DEF 的非通过用例清单，作为 sqt-defect-feedback 的稳定输入。
- AI 只增强共性观察、关键不确定性、建议优先处理顺序、未纳入本批 DEF 的非通过用例和方法学说明，不得改变 def 数量、def-id、tc-id、严重度/优先级主表。
<!-- enhance:end id=batch.methodology -->
"""
    (out_root / f"defect-summary-{ts}.md").write_text(summary, encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
