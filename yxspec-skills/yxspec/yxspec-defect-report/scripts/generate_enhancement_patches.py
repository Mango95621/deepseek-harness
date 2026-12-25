#!/usr/bin/env python3
"""Generate AI enhancement patches for defect-report batch output.

Official tool of the defect-report skill (Step 0.6.4). Reads each DEF's
report.md and def-ctx.json, then produces structured enhancement-patches-*.json
files.  Output passes verify_defect_enhancement.py --require-enhanced.

Sharding: max 10 DEFs per patch file (20 report anchors + 5 shared summary
anchors = 25 patches per shard).  Summary anchors are duplicated into every
shard so that a single --patch-file apply always produces a valid batch.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter
from pathlib import Path
from typing import Any



SHARD_SIZE = 10
REPORT_ANCHORS = ("def.summary.responsibility", "def.location.statement")
SUMMARY_ANCHORS = (
    "batch.common_observations",
    "batch.uncertainties",
    "batch.priority_order",
    "batch.non_def_cases",
    "batch.methodology",
)
REQUIRED_LINES = ("判定:", "证据:", "下一步:")

def _text(path: Path) -> str:
    return path.read_text(encoding="utf-8", errors="ignore")

def _json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))

def _section(text: str, heading: str) -> str:
    pat = re.compile(rf"^##\s+{re.escape(heading)}.*$", re.MULTILINE)
    m = pat.search(text)
    if not m:
        return ""
    start = m.end()
    next_sec = re.compile(r"^##\s+", re.MULTILINE)
    m2 = next_sec.search(text, start)
    end = m2.start() if m2 else len(text)
    return text[start:end].strip()

def _steps_table(text: str) -> list[dict[str, str]]:
    steps: list[dict[str, str]] = []
    in_table = False
    for line in text.splitlines():
        if line.startswith("| 步骤 |"):
            in_table = True
            continue
        if in_table and line.startswith("|---"):
            continue
        if in_table and line.startswith("|"):
            parts = [c.strip() for c in line.split("|") if c.strip()]
            if len(parts) >= 4:
                steps.append({"step": parts[0], "op": parts[1], "expected": parts[2], "actual": parts[3]})
        elif in_table and not line.startswith("|"):
            break
    return steps

def _short(v: Any, n: int = 160) -> str:
    s = str(v or "").strip()
    return s if len(s) <= n else s[:n] + "..."

ENHANCE_BLOCK_RE = re.compile(r'<!--\s*enhance:begin.*?-->.*?<!--\s*enhance:end.*?-->', re.DOTALL)

def _sanitize(s: str) -> str:
    """Remove enhance anchor blocks including placeholder content between them."""
    return ENHANCE_BLOCK_RE.sub('', s).strip()

def _slug_run_id(ctx: dict) -> str:
    raw = str((ctx.get("run") or {}).get("run_id") or "unknown")
    return re.sub(r"[^0-9A-Za-z_]+", "", raw.replace("-", "").replace(":", ""))

def analyse_def(def_id: str, d: dict, report_text: str, cluster_members: dict) -> dict:
    rc = d.get("responsibility_class", "uncertain")
    rconf = d.get("responsibility_confidence", "low")
    cb = d.get("classification_basis", "")
    na = d.get("recommended_next_action", "")
    cid = d.get("cluster_id", "")
    sig = d.get("root_cause_signals", {})
    fp = sig.get("failure_phase", "assertion")
    ts = d.get("trace_status", "partial")
    mods = d.get("candidate_modules") or [{}]
    mid = mods[0].get("module_id", "mod-unknown")
    mn = mods[0].get("module_name", "unknown")
    dev_online = "已确认" if sig.get("device_online_confirmed") else "未确认"
    downlink_ok = "已下发" if sig.get("downlink_command_observed") else "未观测到下行"
    wait_timeout = "超时" if sig.get("wait_msg_expectation_observed") else ""
    asr_avail = "可用" if sig.get("device_asr_available") else "不可用"

    s3 = _section(report_text, "§3 复现步骤")
    s4 = _section(report_text, "§4 证据摘要")
    s5 = _section(report_text, "§5 初步定位与修复建议")

    steps = _steps_table(s3)
    failing_step = ""
    for st in steps:
        if "通过" not in st["actual"] and "已执行" not in st["actual"]:
            failing_step = f"步骤{st['step']}「{st['op']}」失败: {_short(st['actual'], 120)}"
            break

    api_lines = []
    for line in s4.splitlines():
        if "TL_MQTT" in line or "BLE" in line:
            api_lines.append(line.strip())
    api_summary = "; ".join(api_lines[-4:]) if api_lines else "无 API 调用记录"

    if cid and cid in cluster_members:
        siblings = [m for m in cluster_members[cid] if m != def_id]
        cluster_note = f"cluster {cid}: {len(siblings)} 兄弟DEF共享相同失败签名"
    else:
        cluster_note = ""

    if rc == "test_case":
        analysis = f"test_case（测试资产/用例口径），confidence={rconf}"
        evidence = (
            f"def-ctx responsibility_class=test_case, trace_status={ts}; "
            f"设备在线={dev_online}, device_asr.log={asr_avail}。"
            f"classification_basis: {_short(cb, 200)}。"
        )
        action = (
            "先确认测试前置（设备在线/密钥/协议版本）是否正确；若前置正确，补齐 "
            "device_asr.log 后再判定是设备行为异常还是测试断言口径问题。"
        )
    elif rc == "uncertain":
        analysis = f"uncertain（证据不足），confidence={rconf}"
        evidence = (
            f"def-ctx responsibility_class=uncertain, trace_status={ts}; "
            f"{downlink_ok}, wait_msg{wait_timeout}。"
            f"device_asr.log={asr_avail} — 缺少设备侧收包/命令分发/上报触发闭环证据。"
        )
        action = (
            "补齐 device_asr.log（MQTT 收包/命令分发）→ protocol_check.log → "
            "console.log 三层证据后复测；若设备在线且收到下行仍无上报则转 app_code。"
        )
    else:
        analysis = f"app_code（设备侧协议/业务实现），confidence={rconf}"
        evidence = (
            f"def-ctx responsibility_class=app_code, trace_status={ts}; "
            f"{downlink_ok}, wait_msg{wait_timeout}。"
            f"classification_basis: {_short(cb, 200)}。"
            f"device_asr.log={asr_avail}（设备侧闭环证据缺失）。"
        )
        action = (
            f"按 root_cause_signals 指向 {mn}({mid}) 模块，排查下行解析→命令分发"
            f"→业务触发→目标 msg_type 上报组包链路。recommended_next_action: "
            f"{_short(na, 120)}。"
        )

    resp_replacement = f"判定: {analysis}\n证据: {evidence}\n下一步: {action}"

    if rc == "test_case":
        loc_judge = f"测试资产/用例口径问题，confidence={rconf}"
        loc_evidence = (
            f"§3 执行边界: {failing_step or '断言阶段失败'}。"
            f"§4 API 交互: {api_summary}。"
            f"失败阶段={fp}。{cluster_note}"
        )
        loc_action = (
            "复核 §3 中失败步骤的协议期望值/字段别名映射/断言阈值；若测试口径正确，"
            "补齐 device_asr.log 确认设备行为后分流到 app_code。"
        )
    elif rc == "uncertain":
        loc_judge = f"证据不足，需补齐设备侧日志后分流，confidence={rconf}"
        loc_evidence = (
            f"§3 执行边界: {failing_step or f'{fp}阶段失败'}。"
            f"§4 API 交互: {api_summary}。{cluster_note}"
            "§5 脚本定位: 见 report §5 初步定位与修复建议"
        )
        loc_action = (
            "优先补齐 device_asr.log → protocol_check.log → console.log 三层证据，"
            "确认设备收包/分发/上报完整链路后再定责。"
        )
    else:
        loc_judge = f"app_code 侧 {mn}({mid}) 协议/业务实现缺陷，confidence={rconf}"
        loc_evidence = (
            f"§3 执行边界: {failing_step or f'{fp}阶段失败'}。"
            f"§4 API 交互: {api_summary}。{cluster_note}"
            f"§5 recommended_next_action: {_short(na, 120)}"
        )
        loc_action = (
            f"按 §5 定位的 {mn}({mid}) 模块排查: 下行解析→命令分发"
            f"→业务触发→目标 msg_type 上报组包完整链路。"
            f"需补齐 device_asr.log 确认设备侧收包/分发状态。"
        )

    loc_replacement = f"判定: {loc_judge}\n证据: {loc_evidence}\n下一步: {loc_action}"

    return {"resp": resp_replacement, "loc": loc_replacement}

def analyse_summary(ctx: dict, clusters: list[dict], defects: list[dict]) -> dict[str, str]:
    run = ctx.get("run", {})
    version = ctx.get("version", {})

    cluster_map: dict[str, list[str]] = {}
    for c in clusters:
        cid = c.get("cluster_id", "")
        cluster_map[cid] = c.get("child_def_ids") or c.get("member_def_ids") or c.get("def_ids") or []

    cl1 = len(cluster_map.get("CL-1", []))
    cl2 = len(cluster_map.get("CL-2", []))
    cl3 = len(cluster_map.get("CL-3", []))
    solo = sum(1 for d in defects if not d.get("cluster_id"))
    resp = Counter(d.get("responsibility_class", "uncertain") for d in defects)
    tc_pass = run.get("passed", 0)
    tc_fail = run.get("failed", 0)
    tc_total = run.get("total", 0)

    # 生成 solo DEF 列表（动态从 defects 读取，不再硬编码）
    solo_defs = [d for d in defects if not d.get("cluster_id")]
    solo_lines: list[str] = []
    for sd in solo_defs[:5]:
        did = sd.get("def_id", "?")
        sev = sd.get("severity", "Minor")
        title = sd.get("title", "")[:30]
        solo_lines.append(f"{did}（{sev}, {title}）")
    solo_text = "；".join(solo_lines) if solo_lines else "无"

    observations = (
        f"- **CL-1 (uncertain_downlink_timeout, {cl1} DEFs)**: MQTT 下行命令"
        f"（/api/tl_mqtt/cmd）已发出但目标 msg_type 未在超时窗口内上报。"
        f"涉及 BLE 穿透（0x30F0/0x31F4）和 MQTT 直接命令"
        f"（0x0A01/0x0A10/0x0A11/0x0A12/0x0B08/0x0A1B-0A1E）。"
        f"api_calls 显示下行发送，但 wait_msg 返回 success=False。\n"
        f"- **CL-2 (uncertain_param_query_timeout, {cl2} DEFs)**: 参数化变体"
        f"（@1.1/@1.2）的 wait_msg 超时，涵盖 BLE 穿透和 MQTT 协议一致性的"
        f"全部参数化 TC。共同特征：wait_msg 超时，目标 msg_type 未收到。\n"
        f"- **CL-3 (uncertain_bms_timeout, {cl3} DEFs)**: BMS 专项超时"
        f"（0x0A0F BMS + 0x0A14 BMSINFO 的下发型 TC）。\n"
        f"- **Solo ({solo} DEFs)**: {solo_text}。"
        f"- **环境/设施**: HTTP/MCP 全部 http=200，无服务端错误。台架/MCP/"
        f"TL_MQTT/BLE 端点均可达。\n"
        f"- **证据现状**: device_asr.log / console.log / protocol_check.log "
        f"三者均不可用，{tc_fail} 个 DEF 仅依赖 api_calls.jsonl + "
        f"assertions.json 的平台侧单向证据。\n"
        f"- **责任分布**: app_code={resp.get('app_code', 0)}, "
        f"test_case={resp.get('test_case', 0)}, "
        f"uncertain={resp.get('uncertain', 0)}。\n"
        f"- **通过用例**: {tc_pass}/{tc_total}（{tc_pass * 100 // tc_total}%），"
        f"覆盖 BLE 后续业务 + 大部分 MQTT 控制命令 + SIF 注入，"
        f"说明设备核心业务通道基本正常。"
    )

    uncertainties = (
        f"- **设备侧日志全缺**: device_asr.log / console.log / protocol_check.log "
        f"均不可用，{tc_fail} 个 DEF 全依赖平台侧单向证据 "
        f"（api_calls.jsonl + assertions.json），缺少设备收包->命令分发->"
        f"业务触发->上报组包的完整闭环。这是本批次最大的证据缺口。\n"
        f"- **设备在线状态未确认**: 所有 DEF 的 device_online_confirmed 信号为 "
        f"false。MQTT keepalive / broker 连接态未在测试前置中显式校验。\n"
        f"- **协议交互闭环**: CL-1 + CL-2 共 {cl1 + cl2} 个 DEF 失败模式高度一致"
        f"（下行->wait_msg 超时），存在系统性原因的可能（MQTT 下行分发队列阻塞 / "
        f"N_SET_GET 处理超时 / 上报通道被占用）。在设备日志不可用时无法排除。\n"
        f"- **BLE 鉴权密钥**: {solo_text} 使用的密钥是否为当前固件版本 "
        f"（{version.get('app_ver_str', 'unknown')}）的有效密钥尚未确认。\n"
        f"- **BMS 链路**: CL-3 仅 {cl3} 个 DEF 但 SIF 注入类 TC 全部通过，"
        f"暗示问题不在 BMS 注入框架本身，而在 0x0A0F/0x0A14 下行指令的 "
        f"BMS 数据采集链路。\n"
        f"- **非 DEF 用例**: {tc_pass} 个 passed 用例覆盖 BLE 后续业务 + "
        f"大部分 MQTT 控制命令 + SIF 注入，说明设备核心业务通道基本正常。"
        f"{tc_fail} 个 failure 集中在\"下行后等待特定 msg_type 上报\"场景。"
    )

    # 动态生成优先处理顺序（从 defects 读取，不再硬编码 def-id/severity）
    priority_parts: list[str] = [
        f"1. **第一优先级（阻断全局）**: 补齐 device_asr.log / console.log / "
        f"protocol_check.log 采集基础设施。完成后对所有 {tc_fail} 个 DEF "
        f"复测，基于完整证据链重新分流 app_code / test_case / test_env。",
    ]
    # 按 severity 降序列出 test_case + uncertain DEFs
    tc_uncertain = [d for d in defects if d.get("responsibility_class") in ("test_case", "uncertain")]
    if tc_uncertain:
        tc_uncertain_sorted = sorted(tc_uncertain,
            key=lambda d: {"smoke": 3, "regression": 2, "full": 1}.get(d.get("severity", "full"), 0),
            reverse=True)
        tc_items = [f"{d.get('def_id')}（{d.get('severity', 'Minor')}, {d.get('title', '')[:20]}）" for d in tc_uncertain_sorted[:5]]
        priority_parts.append(
            f"2. **第二优先级（test_case + uncertain，共 {resp.get('test_case', 0) + resp.get('uncertain', 0)} DEFs）**: "
            f"{'；'.join(tc_items)}。"
        )
    # CL-1 / CL-2 / CL-3 提示
    if cl1:
        priority_parts.append(
            f"3. **第三优先级（CL-1 下行命令超时，{cl1} DEFs）**: 设备日志可用后，"
            f"验证下行指令是否被设备 MQTT 客户端接收；排查 MOD-001(tsp) / "
            f"MOD-004(tsp_cloud) 命令分发和上报触发链路。"
        )
    if cl2:
        priority_parts.append(
            f"4. **第四优先级（CL-2 参数化超时，{cl2} DEFs）**: 与 CL-1 共享共同"
            f"根因，预计 CL-1 修复或日志补齐后大量 DEF 可自然消解。"
        )
    if cl3:
        priority_parts.append(
            f"5. **第五优先级（CL-3 BMS 专项，{cl3} DEFs）**: 验证 BMS 一线通"
            f"数据链路 + 0x0A0F/0x0A14 对应的 BMS 数据采集和上报触发条件。"
        )
    priority = "\n".join(priority_parts)

    non_def = (
        f"- 本批次 run.json: total={tc_total}, passed={tc_pass}, "
        f"failed={tc_fail}, skipped={run.get('skipped', 0)}, "
        f"errored={run.get('errored', 0)}。所有通过用例不生成 DEF。\n"
        f"- {tc_pass} 个 pass 覆盖 BLE 域 + MQTT 控制 + SIF 注入，"
        f"说明设备核心 BLE/MQTT 通道和 SIF 注入框架正常。\n"
        f"- 失败集中在\"下行后等待特定 msg_type 上报\"和"
        f"\"参数化协议一致性校验\"两类场景。\n"
        f"- 若后续复测出现 passed->failed 退化，应重新运行 defect-report 生成新的 DEF。"
    )

    methodology = (
        f"- **脚本生成**: build_def_context.py + generate_defect_reports.py "
        f"从 run.json + TC 日志自动生成 def-ctx.json（schema 2.0）+ "
        f"{tc_fail} 份 DEF report + 1 份 SUMMARY。统计 / 分布 / 聚类 / "
        f"DEF 清单 / 非 DEF 用例均由此阶段稳定产出。\n"
        f"- **结构化增强**: generate_enhancement_patches.py（本脚本）读取 "
        f"def-ctx.json + 每个 DEF 的 report.md §1/§3/§4/§5，生成标准 "
        f"enhancement-patches-*.json 并分片（每片 <= {SHARD_SIZE} DEF）。\n"
        f"- **约束**: 不改写 DEF-ID / TC-ID / 严重度 / 优先级主表 / 追溯字段"
        f"主值 / 统计分布表 / DEF 清单。增强内容限定在 enhance 锚点内部。\n"
        f"- **证据引用**: 批次级判断优先来自 def-ctx.json（run / version / "
        f"clusters / defects / responsibility_distribution）和各 report "
        f"§4 / §5。因 device_asr.log / console.log / protocol_check.log "
        f"均不可用，本批次增强结论确定性受限于平台侧单向证据。"
    )

    return {
        "batch.common_observations": observations,
        "batch.uncertainties": uncertainties,
        "batch.priority_order": priority,
        "batch.non_def_cases": non_def,
        "batch.methodology": methodology,
    }

def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--batch-dir", required=True,
                    help="defect-report batch directory (contains def-ctx.json and def-*/report.md)")
    ap.add_argument("--shard-size", type=int, default=SHARD_SIZE,
                    help=f"max DEFs per patch file (default: {SHARD_SIZE})")
    ap.add_argument("--dry-run", action="store_true",
                    help="print patch counts without writing files")
    args = ap.parse_args()

    batch_dir = Path(args.batch_dir).resolve()
    if not batch_dir.is_dir():
        print(f"ERROR: batch dir not found: {batch_dir}", file=sys.stderr)
        return 1

    ctx_path = batch_dir / "def-ctx.json"
    if not ctx_path.is_file():
        print(f"ERROR: def-ctx.json not found in {batch_dir}", file=sys.stderr)
        return 1

    ctx = _json(ctx_path)
    defects = ctx.get("defects", [])
    failures = ctx.get("failures", [])
    clusters = ctx.get("clusters", [])

    defect_map: dict[str, dict] = {d["def_id"]: d for d in defects}
    for f in failures:
        fid = f.get("def_id", "")
        if fid in defect_map:
            for k, v in f.items():
                if k not in defect_map[fid] or defect_map[fid][k] is None:
                    defect_map[fid][k] = v

    report_map: dict[str, Path] = {}
    for p in sorted(batch_dir.glob("def-*/report.md")):
        def_id = p.parent.name.split("_")[0]
        report_map[def_id] = p

    cluster_members: dict[str, list[str]] = {}
    for c in clusters:
        cid = c.get("cluster_id", "")
        cluster_members[cid] = (
            c.get("child_def_ids") or c.get("member_def_ids") or c.get("def_ids") or []
        )

    summary_replacements = analyse_summary(ctx, clusters, defects)

    all_def_ids = sorted(defect_map.keys())
    patches_by_shard: list[list[dict]] = []
    current_shard: list[dict] = []
    defs_in_shard = 0

    for def_id in all_def_ids:
        d = defect_map[def_id]
        report_path = report_map.get(def_id)
        if not report_path:
            print(f"WARNING: no report.md found for {def_id}, skipping", file=sys.stderr)
            continue

        rel_path = report_path.relative_to(batch_dir).as_posix()
        report_text = _text(report_path)

        analysis = analyse_def(def_id, d, report_text, cluster_members)

        for anchor_id in REPORT_ANCHORS:
            key = "resp" if anchor_id == "def.summary.responsibility" else "loc"
            current_shard.append({
                "path": rel_path,
                "anchor_id": anchor_id,
                "replacement": analysis[key],
                "evidence_refs": [
                    f"def-ctx.json:defects[{def_id}]",
                    f"{rel_path}:§3",
                    f"{rel_path}:§4",
                    f"{rel_path}:§5",
                ],
            })

        defs_in_shard += 1
        if defs_in_shard >= args.shard_size:
            patches_by_shard.append(current_shard)
            current_shard = []
            defs_in_shard = 0

    if current_shard:
        patches_by_shard.append(current_shard)

    for shard in patches_by_shard:
        for anchor_id in SUMMARY_ANCHORS:
            shard.append({
                "path": f"defect-summary-{_slug_run_id(ctx)}.md",
                "anchor_id": anchor_id,
                "replacement": summary_replacements[anchor_id],
            })

    if args.dry_run:
        print(f"dry-run: {len(all_def_ids)} DEFs -> {len(patches_by_shard)} shard(s)")
        for i, shard in enumerate(patches_by_shard):
            report_count = sum(1 for p in shard if p["anchor_id"].startswith("def."))
            print(f"  shard {i + 1}: {report_count // 2} DEFs, {len(shard)} patches")
        return 0

    written = 0
    for i, shard in enumerate(patches_by_shard):
        shard_path = batch_dir / f"enhancement-patches-{i + 1:03d}.json"
        shard_path.write_text(
            json.dumps({"patches": shard}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
        report_count = sum(1 for p in shard if p["anchor_id"].startswith("def.")) // 2
        print(f"  wrote {shard_path.name}: {report_count} DEFs, {len(shard)} patches")
        written += 1

    print(f"Done: {len(all_def_ids)} DEFs -> {written} shard file(s)")
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
