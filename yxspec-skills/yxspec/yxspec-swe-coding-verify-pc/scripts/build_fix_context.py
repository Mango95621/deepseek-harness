#!/usr/bin/env python3
"""build_fix_context.py — 按失败类型构造 fix_context（迁移自 verify.md §6.1 表格）

Input: failure_record（dict，包含 failure_type / evidence_files / candidate_modules / ...）
Output: fix_context（dict，含 confidence + fix_hint + 类型特定字段）
"""

import json
import sys
from pathlib import Path

# Windows 中文环境 stdout 默认 GBK，输出 ✓✗⚠ 等字符会 UnicodeEncodeError，强制 UTF-8
if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass


# 失败类型 → 必填字段映射（迁移 verify.md §6.1 表格）
FAILURE_TYPE_SCHEMA = {
    "compile_error": {
        "required": ["error_signature", "candidate_modules"],
        "default_confidence": "high",
    },
    "reset_detected": {
        "required": ["stage", "reset_evidence", "diagnosis", "candidate_modules"],
        "default_confidence_rule": "diagnosis_based",
    },
    "g1_missing": {
        # failed_vp 是 vp_ids 的映射 alias（见 build_fix_context line ~160），
        # 不作为结构必填字段。结构必填的是 missing_keywords + candidate_modules。
        "required": ["missing_keywords", "candidate_modules"],
        "default_confidence_rule": "single_candidate_high",
    },
    "g2_missing": {
        # 同 g1_missing：failed_vp 由 vp_ids 映射注入，非结构必填。
        "required": ["missing_keywords", "candidate_modules"],
        "default_confidence_rule": "single_candidate_high",
    },
    "c4_broken": {
        "required": ["module", "verdict", "reason", "failed_step", "evidence"],
        "default_confidence": "high",
    },
    "c4_partial": {
        "required": ["module", "passed_steps", "failed_step"],
        "default_confidence": "medium",
    },
    "boot_loop": {
        "required": ["crash_signature", "precise_location", "last_N_lines", "involved_files"],
        "default_confidence": "low",
    },
    "s1_unstable": {
        "required": ["verdict_reasons", "reset_events", "involved_files"],
        "default_confidence": "low",
    },
    "static_contract_missed": {
        "required": ["contract_id", "deviation", "location"],
        "default_confidence": "high",
        "marker": "do_stage_missed",
    },
    "protocol_compliance": {
        # 协议契约合规失败（示例项目 版，无 mqtt）：F5 字段契约失配（field=字段名）/
        # E1 激励注入用例失败（field=case_id 占位，evidence 带三通道采集结果）。
        # 结构化字段 case_id/field/expected/actual/protocol_anchor/retest_k/source_file
        # 走 extra_context（非结构必填），仅 candidate_modules 必填。
        "required": ["candidate_modules"],
        "default_confidence": "high",
    },
}


def derive_confidence(failure_record: dict) -> str:
    """按失败类型决定默认 confidence。可被 failure_record.confidence_hint 覆盖。"""
    if "confidence_hint" in failure_record:
        return failure_record["confidence_hint"]

    ftype = failure_record["failure_type"]
    schema = FAILURE_TYPE_SCHEMA.get(ftype, {})

    if "default_confidence" in schema:
        return schema["default_confidence"]

    rule = schema.get("default_confidence_rule")
    if rule == "diagnosis_based":
        diag = failure_record.get("extra_context", {}).get("diagnosis", {})
        patterns = diag.get("risky_patterns", [])
        if any(p.get("confidence") == "HIGH" for p in patterns):
            return "high"
        if any(p.get("confidence") == "MEDIUM" for p in patterns):
            return "medium"
        return "low"
    if rule == "single_candidate_high":
        return "high" if len(failure_record.get("candidate_modules", [])) == 1 else "medium"

    return "medium"


def build_fix_hint(failure_record: dict) -> str:
    """按失败类型生成 fix_hint 文本（worker prompt 用）。"""
    # 优先透传 failure_record 自带的 fix_hint（协议字段表/章节锚点等精准指引），
    # 非空则直接返回；仅当缺失时才回退到按类型生成的模板。
    own_hint = failure_record.get("fix_hint")
    if own_hint:
        return own_hint

    ftype = failure_record["failure_type"]
    ec = failure_record.get("extra_context", {})

    if ftype == "compile_error":
        return (
            "编译错误。请按错误关键词修复：\n"
            "- undeclared / undefined identifier → 补 #include 或添加类型/变量定义\n"
            "- implicit declaration → 在头文件补函数声明\n"
            "- undefined reference → 实现缺失函数或加入编译\n"
            "- too few/many arguments → 修正调用与签名一致\n"
            "- incompatible type → 修正类型转换\n"
            "- multiple definition → 改为声明或加 static\n"
            "- no such file or directory → 修正 #include 路径"
        )

    if ftype == "reset_detected":
        stage = ec.get("stage", "unknown")
        re_ = ec.get("reset_evidence", {})
        diag = ec.get("diagnosis", {})
        high_count = sum(1 for p in diag.get("risky_patterns", []) if p.get("confidence") == "HIGH")
        return (
            f"设备在 {stage} 阶段发生 {re_.get('reconnect_count', 0)} 次硬复位"
            f"（USB 重枚举 {re_.get('usb_reenum_count', 0)} 次）。\n"
            f"诊断发现 {high_count} 个 HIGH 风险项。\n"
            f"涉及模块：{','.join(failure_record.get('candidate_modules', []))}\n"
            f"详见 diagnosis 字段中的 risky_patterns[]。"
        )

    if ftype in ("g1_missing", "g2_missing"):
        keys = ec.get("missing_keywords", [])
        return f"日志缺失关键词：{','.join(keys)}。请检查对应函数是否被调用、日志宏是否正确。"

    if ftype == "c4_broken":
        step = ec.get("failed_step", {})
        return (
            f"协议握手序列中断在步骤 {step.get('id', '?')}：{step.get('pattern', '?')}\n"
            f"deadline={step.get('deadline', '?')}, actual={step.get('actual', '?')}\n"
            f"reason={ec.get('reason', '?')}"
        )

    if ftype == "c4_partial":
        return f"协议握手序列在部分步骤后停止。已通过：{ec.get('passed_steps', [])}；失败：{ec.get('failed_step', {})}"

    if ftype == "boot_loop":
        return f"周期性 boot-loop。签名：{ec.get('crash_signature', '?')}\n精确位置：{ec.get('precise_location', '?')}"

    if ftype == "s1_unstable":
        reasons = ec.get("verdict_reasons", [])
        return f"S1 稳定性窗口失败。原因：{'; '.join(reasons)}"

    if ftype == "static_contract_missed":
        return f"do 阶段漏检的静态契约 {ec.get('contract_id', '?')}：{ec.get('deviation', '?')}（位置：{ec.get('location', '?')}）"

    if ftype == "protocol_compliance":
        return (
            f"协议合规失败：用例 {ec.get('case_id', '?')} 字段 {ec.get('field', '?')}"
            f"（期望 {ec.get('expected', '?')}，实测 {ec.get('actual', '?')}）。\n"
            f"协议锚点：{ec.get('protocol_anchor', '?')}；源码：{ec.get('source_file', '?')}。\n"
            f"请按协议字段表修复组包 / handler 逻辑，重测用例 retest_k={ec.get('retest_k', '?')}。"
        )

    return "通用失败修复，请按 fix_context 中的 evidence 字段逐项排查。"


def build_fix_context(failure_record: dict) -> dict:
    """Main entry: 把 failure_record 转成 worker prompt 中的 fix_context 字段值。"""
    ftype = failure_record["failure_type"]

    if ftype not in FAILURE_TYPE_SCHEMA:
        raise ValueError(f"Unknown failure_type: {ftype}")

    schema = FAILURE_TYPE_SCHEMA[ftype]
    for f in schema["required"]:
        if f not in failure_record and f not in failure_record.get("extra_context", {}):
            raise ValueError(f"failure_record missing required field: {f} for type {ftype}")

    fix_context = {
        "error_type": ftype,
        "confidence": derive_confidence(failure_record),
        "fix_hint": build_fix_hint(failure_record),
        "candidate_modules": failure_record.get("candidate_modules", []),
        "evidence_files": failure_record.get("evidence_files", []),
    }
    fix_context.update(failure_record.get("extra_context", {}))
    if "vp_ids" in failure_record:
        fix_context["failed_vp"] = failure_record["vp_ids"]
    if schema.get("marker"):
        fix_context["source"] = schema["marker"]

    return fix_context


def main():
    """CLI: 读 --failure-record-json <path> 的 failure_record JSON，输出 fix_context JSON 到 stdout。"""
    import argparse
    parser = argparse.ArgumentParser(description="Build fix_context from failure_record")
    parser.add_argument("--failure-record-json", type=str, required=True,
                        help="Path to JSON file containing failure_record")
    args = parser.parse_args()

    with open(args.failure_record_json, "r", encoding="utf-8") as f:
        failure_record = json.load(f)

    try:
        fix_context = build_fix_context(failure_record)
        print(json.dumps(fix_context, indent=2, ensure_ascii=False))
    except ValueError as e:
        print(f"ERROR: {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
