#!/usr/bin/env python3
"""build_def_context.py — defect-report skill 的上下文聚合器（schema 2.0）。

把确定性数据抽取工作从 LLM 主上下文搬出，emit def-ctx.json：

  - 读 logs/<run_id>/run.json + console.log + 每条 TC 的 api_calls/assertions/protocol_check
  - 扫已有 defect-reports，算出 next_def_seq 与每条 TC 的 history
  - 对每条 failed/errored case 调 find_module_candidates.py 推 SW-ARCH MOD-xxx 候选
  - 基于 error_signature 生成 summary-only 聚类；不分配 umbrella DEF-ID
  - 每条 failed/errored TC 实例对应一个正式 DEF
  - 为 sqt-defect-feedback 生成追溯、根因、需求影响、CI 回归与 KPI seed
"""

from __future__ import annotations

import argparse
import json
import os
try:
    import fcntl  # Unix；Windows 缺则退化为无锁（仅单进程安全）
except ImportError:
    fcntl = None
import re
import subprocess
import sys
from collections import Counter, defaultdict
from datetime import datetime
from pathlib import Path
from typing import Any

# ── 上游 SQT-TP/SQT-TC 定义的有效值 ────────────────────────────────────
# canonical: SQT-TP §10 优先级矩阵 → P0/P1/P2/P3（4 档，sqt-strategy §0.12.1）
# canonical: SQT-TP §11.5.1 L1 标签全集 → smoke/regression/full

VALID_TEST_PRIORITIES = {"P0", "P1", "P2", "P3"}
VALID_SCOPE_TAGS = {"smoke", "regression", "full"}

# ── 缺陷自身字段（与 tc_priority 独立，禁止跨域映射）─────────────────
# canonical: sqt-strategy §0.21 defect_severity / §0.12.2 defect_priority
VALID_DEFECT_SEVERITIES = {"Critical", "Major", "Minor", "Trivial"}
# tc_priority(测试用例优先级) → defect_severity(缺陷严重度) 推导：测试优先级越高、用例失败暗示的缺陷影响越大
_TC_PRIORITY_TO_SEVERITY = {"P0": "Major", "P1": "Major", "P2": "Minor", "P3": "Trivial"}
# defect_severity → defect_priority 一一映射（修复紧迫度）
_SEVERITY_TO_DEF_PRIORITY = {
    "Critical": "P1-Immediate",
    "Major": "P2-High",
    "Minor": "P3-Medium",
    "Trivial": "P4-Low",
}


def test_priority_rank(value: str) -> int:
    """测试优先级 P0/P1/P2/P3 → 排序权重（P0 最大）。4 档对齐 sqt-strategy §0.12.1（P3 于 2026-07-08 新增）。"""
    return {"P0": 4, "P1": 3, "P2": 2, "P3": 1}.get(value, 0)


def defect_priority_rank(value: str) -> int:
    """缺陷优先级 P1-Immediate~P4-Low → 排序权重（P1-Immediate 最大）。对齐 sqt-strategy §0.12.2。"""
    return {"P1-Immediate": 4, "P2-High": 3, "P3-Medium": 2, "P4-Low": 1}.get(value, 0)


def defect_severity_rank(value: str) -> int:
    """缺陷严重度 Critical/Major/Minor/Trivial → 排序权重（Critical 最大）。对齐 sqt-strategy §0.21。"""
    return {"Critical": 4, "Major": 3, "Minor": 2, "Trivial": 1}.get(value, 0)


def derive_defect_fields(tc_priority: str, tags: set | None = None) -> tuple[str, str]:
    """由 tc_priority 推导缺陷自身字段 (defect_severity, defect_priority)。

    tc_priority 是测试用例优先级（§0.12.1），不等于缺陷优先级（§0.12.2）。
    本函数做单向推导：tc_priority → defect_severity → defect_priority。
    @known-fail 预期失败降级为 Trivial/P4-Low（不计阻塞）。
    """
    tags = tags or set()
    if "known-fail" in tags:
        return "Trivial", "P4-Low"
    sev = _TC_PRIORITY_TO_SEVERITY.get(tc_priority, "Minor") if tc_priority else "Minor"
    return sev, _SEVERITY_TO_DEF_PRIORITY[sev]


def compute_severity_from_tags(tags: set, history_count: int = 0) -> tuple[str, str]:
    """从 feature tags 提取上游原始值 (scope_tag, test_priority)。SQT-TC Meta 不可用时的 fallback。"""
    scope = "smoke" if "smoke" in tags else ("regression" if "regression" in tags else "full")
    prio = "P0" if "P0" in tags else ("P1" if "P1" in tags else ("P2" if "P2" in tags else "P3"))
    return scope, prio

SCHEMA_VERSION = "2.0"
TBD = "tbd — 待人工确认"
VALID_FAILURE_STATUS = {"failed", "errored", "error"}
ROOT_CAUSE_VALUES = ("协议/字段问题", "业务逻辑问题", "测试环境问题", "需求/协议歧义")
IMPACT_VALUES = ("none", "stale", "review_required")
RESPONSIBILITY_VALUES = ("测试用例", "测试脚本", "测试环境", "编码修复", "待确定")

APP_VER_RE = re.compile(r'#\s*define\s+APP_VER_STR\s+"([^"]+)"')
APP_VER_HEADER = "project/source/app_src/config/app_ver_if.h"
DEF_DIR_RE = re.compile(r"^def-(\d{4})-(\d{4})(?:_|$)", re.IGNORECASE)
TC_ROW_RE_TPL = r"\|\s*测试用例\s*\|\s*{tc_id}\s*\|"
TIMEOUT_RE = re.compile(r"等待上报超时|wait_msg.*timeout|timeout|超时", re.IGNORECASE)
ASSERTION_RE = re.compile(r"断言|assert.*fail|expected|actual", re.IGNORECASE)
PARSE_RE = re.compile(r"协议解析|parse.*error|protocol.*fail", re.IGNORECASE)
CMD_HEX_RE = re.compile(r'cmd_hex[=\s]*"?(0[xX]?[0-9A-Fa-f]+)"?')
MSG_TYPE_RE = re.compile(r'msg_type[=\s]*"?([A-Za-z_][A-Za-z0-9_]+)"?')

REPORT_SECTION_ALIASES = {
    "summary": ("§1 缺陷摘要", "缺陷摘要", "q1"),
    "repro": ("§3 复现步骤", "§4 复现步骤", "复现步骤", "q3", "q4"),
    "initial_location": ("§5 初步定位", "§9 初步定位", "初步定位", "修复建议", "q5", "q9"),
    "trace_feedback": ("追溯与反馈字段", "trace feedback", "反馈字段"),
}


def resolve_path(project_root: Path, value: str | None, default: str | None = None) -> Path:
    raw = value or default or ""
    p = Path(raw)
    if p.is_absolute():
        return p.resolve()
    candidate = (project_root / p).resolve()
    if candidate.exists() or str(raw).startswith("project/") or str(raw).startswith("project\\"):
        return candidate
    return p.resolve()


def parse_csv(value: str | None) -> set[str]:
    if not value:
        return set()
    return {part.strip() for part in value.split(",") if part.strip()}


def rel_to_project(path: Path, project_root: Path) -> str:
    try:
        return str(path.resolve().relative_to(project_root.resolve())).replace("\\", "/")
    except ValueError:
        return str(path).replace("\\", "/")


def extract_version(project_root: Path) -> dict:
    info: dict[str, str | None] = {
        "app_ver_str": None,
        "branch": None,
        "commit": None,
        "build_time": None,
    }
    hdr = project_root / APP_VER_HEADER
    if hdr.is_file():
        try:
            for line in hdr.read_text(encoding="utf-8", errors="ignore").splitlines():
                m = APP_VER_RE.search(line)
                if m:
                    info["app_ver_str"] = m.group(1)
                    break
        except OSError:
            pass

    for key, cmd in (
        ("branch", ["git", "rev-parse", "--abbrev-ref", "HEAD"]),
        ("commit", ["git", "rev-parse", "--short=8", "HEAD"]),
    ):
        try:
            proc = subprocess.run(cmd, cwd=str(project_root), capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=5)
            if proc.returncode == 0:
                info[key] = proc.stdout.strip() or None
        except (subprocess.SubprocessError, FileNotFoundError):
            pass

    for meta_path in (
        project_root / "project/source/app_src/_build/build_meta.json",
        project_root / "project/source/app_src/_build/release/build_meta.json",
    ):
        if meta_path.is_file():
            try:
                data = json.loads(meta_path.read_text(encoding="utf-8"))
                info["build_time"] = data.get("build_time") or data.get("timestamp")
                break
            except (OSError, json.JSONDecodeError):
                pass
    return info


def _claims_path(defect_reports_root: Path) -> Path:
    return defect_reports_root / ".def-seq.claims.json"


def _lock_path(defect_reports_root: Path) -> Path:
    return defect_reports_root / ".def-seq.lock"


def _read_claims(defect_reports_root: Path) -> dict:
    """已分配未写盘的 DEF-ID 占位（方案C 并发安全）。{seq_key: run_id}。"""
    try:
        return json.loads(_claims_path(defect_reports_root).read_text(encoding="utf-8"))
    except Exception:
        return {}


def scan_next_def_seq(defect_reports_root: Path, year: str) -> int:
    """max(已写盘目录 glob, 已分配未写盘 claims) + 1。

    claims 由 allocate_def_seq 在锁内预占，本函数计入，保证并发进程不重用正在分配的号。
    """
    max_seq = 0
    if defect_reports_root.is_dir():
        for path in list(defect_reports_root.glob("**/def-*")) + list(defect_reports_root.glob("**/DEF-*")):
            if not path.is_dir():
                continue
            m = DEF_DIR_RE.match(path.name)
            if not m or m.group(1) != year:
                continue
            try:
                max_seq = max(max_seq, int(m.group(2)))
            except ValueError:
                continue
    prefix = f"{year}-"
    for key in _read_claims(defect_reports_root):
        if key.startswith(prefix):
            try:
                max_seq = max(max_seq, int(key[len(prefix):]))
            except ValueError:
                continue
    return max_seq + 1


def allocate_def_seq(defect_reports_root: Path, year: str, count: int, run_id: str) -> int:
    """fcntl 锁内原子分配 count 个连续 DEF-ID，返回起始 seq（方案C，修并发竞态）。

    滑动窗口多域并发生 DEF 时，每域 build_def_context 调本函数：锁内 scan max_seq →
    把 next..next+count-1 写入 claims 占位 → 释放。并发进程 scan 看到 claims，max_seq 正确推进，
    DEF-ID 全局唯一连续、无 renumber、无 dry-run 预估。gen 写真实目录后该号入 glob（claims 冗余但无害）。
    Windows（无 fcntl）退化为无锁，仅单进程安全。
    """
    defect_reports_root.mkdir(parents=True, exist_ok=True)
    lock_fp = open(_lock_path(defect_reports_root), "a", encoding="utf-8")
    try:
        if fcntl:
            fcntl.flock(lock_fp, fcntl.LOCK_EX)
        try:
            claims = _read_claims(defect_reports_root)
            next_seq = scan_next_def_seq(defect_reports_root, year)
            for i in range(count):
                claims[f"{year}-{next_seq + i:04d}"] = run_id
            _claims_path(defect_reports_root).write_text(
                json.dumps(claims, ensure_ascii=False), encoding="utf-8")
            return next_seq
        finally:
            if fcntl:
                fcntl.flock(lock_fp, fcntl.LOCK_UN)
    finally:
        lock_fp.close()


def scan_history(defect_reports_root: Path, tc_id: str) -> list[dict]:
    if not defect_reports_root.is_dir() or not tc_id:
        return []
    pattern = TC_ROW_RE_TPL.format(tc_id=re.escape(tc_id))
    try:
        proc = subprocess.run(
            ["grep", "-rlE", pattern, "--include=report.md", str(defect_reports_root)],
            capture_output=True,
            text=True,
            encoding='utf-8',
            errors='replace',
            timeout=20,
        )
    except (subprocess.SubprocessError, FileNotFoundError):
        return []
    if proc.returncode not in (0, 1):
        return []

    results: list[dict] = []
    for rp_text in proc.stdout.splitlines():
        rp = Path(rp_text.strip())
        if not rp:
            continue
        run_dir_name = rp.parent.parent.name if rp.parent.parent else "unknown"
        run_id_hint = run_dir_name
        if "_" in run_dir_name:
            ts_part = run_dir_name.split("_", 1)[1]
            if len(ts_part) >= 14 and ts_part[:8].isdigit():
                run_id_hint = f"{ts_part[0:4]}-{ts_part[4:6]}-{ts_part[6:8]}_{ts_part[9:11]}{ts_part[11:13]}{ts_part[13:15]}"
        results.append({
            "run_id": run_id_hint,
            "report_path": str(rp).replace("\\", "/"),
            "def_id": rp.parent.name.split("_", 1)[0].lower() if rp.parent.name.lower().startswith("def-") else None,
            "status": "FAIL",
        })
    results.sort(key=lambda r: r["run_id"], reverse=True)
    return results


OUTLINE_SUFFIX_RE = re.compile(r"\s*--\s*@\d+(?:\.\d+)*\s*$")


def clean_case_title(title: Any) -> str:
    """剥离 behave Scenario Outline 展开时自动追加的 ` -- @<row>.<col>` 后缀。

    behave 对带 Examples 的 Scenario Outline，会在每个展开实例的 name 末尾追加
    ` -- @N.M`（N=example 表序号，M=列序号）。该后缀对缺陷报告无语义价值，且其中
    的 `@` 会让下游 generate_defect_reports 生成的目录名在 Windows 下无法克隆，
    故在读取 run.json 的 title 入口处统一剥离。
    """
    raw = str(title) if title is not None else ""
    return OUTLINE_SUFFIX_RE.sub("", raw).strip()


def extract_error_signature(case: dict, assertions: list[dict]) -> str:
    error = (case.get("error") or "").strip()
    failing_step = None
    failing_prev_step = None
    prev = None
    for st in assertions:
        if st.get("status") in (20, 21):
            failing_step = st.get("name", "")
            failing_prev_step = prev.get("name", "") if prev else ""
            break
        prev = st

    if TIMEOUT_RE.search(error) or (failing_step and "等待上报" in failing_step):
        m = re.search(r'msg_type[=\s]*"?([A-Za-z_][A-Za-z0-9_]+)"?', failing_prev_step or "")
        if m:
            return f"TIMEOUT_NO_MSG/{m.group(1)}"
        m = re.search(r'msg_type[=\s]*"?([A-Za-z_][A-Za-z0-9_]+)"?', error)
        if m:
            return f"TIMEOUT_NO_MSG/{m.group(1)}"
        return "TIMEOUT_NO_MSG/UNKNOWN"

    if PARSE_RE.search(error) or (failing_step and "协议解析" in failing_step):
        m = re.search(r'msg_type[=\s]*"?([A-Za-z_][A-Za-z0-9_]+)"?', failing_step or "")
        if m:
            return f"PROTOCOL_PARSE_ERR/{m.group(1)}"
        return "PROTOCOL_PARSE_ERR/UNKNOWN"

    if ASSERTION_RE.search(error) or (failing_step and "断言" in (failing_step + (failing_prev_step or ""))):
        return "ASSERTION_FAIL/" + (failing_step[:30] if failing_step else "UNKNOWN").replace(" ", "_")

    if "Exception" in error or "Error" in error:
        m = re.search(r"([A-Z][A-Za-z]+(?:Exception|Error))", error)
        if m:
            return f"RUNTIME_ERROR/{m.group(1)}"
    return "UNKNOWN"


def failure_family_key(failure: dict) -> str:
    text = evidence_text(failure).lower()
    signature = str(failure.get("error_signature") or "")
    if _has_device_info_disconnect_inconsistent(failure) or any(k in text for k in ("设备未连接", "not connected", "http 400", "强制断开")):
        return "test_env_device_link"
    if _has_param_query_no_reply(failure) or any(k in text for k in ("domain_name", "port", "n_set_getinfo", "param_query", "set_getinfo", "参数查询")):
        return "uncertain_param_query_timeout"
    if "bms" in text:
        return "uncertain_bms_timeout"
    if "TIMEOUT_NO_MSG" in signature or any(k in text for k in ("timeout", "no valid", "等待设备上报", "timeout_no_msg")):
        return "uncertain_downlink_timeout"
    if _has_log_extract_only_failure(failure):
        return "test_script_log_extract"
    if _has_payload_assertion_failure(failure):
        return "payload_field_assertion"
    return f"{signature.split('/')[0] or 'UNKNOWN'}::{failure.get('scenario_file', '')}"


def cluster_failures(failures: list[dict], next_def_seq: int) -> tuple[list[dict], dict[str, str]]:
    """Group failures for summary only; DEF numbering remains one failed/errored TC instance = one DEF.

    Clusters no longer reserve an umbrella DEF-ID and are not added to defects[].  A
    TC id may appear multiple times for parameterized examples, so numbering is
    assigned directly on each failure object instead of using tc_id as a map key.
    """
    year = datetime.now().strftime("%Y")
    groups: dict[str, list[dict]] = defaultdict(list)
    for f in failures:
        groups[failure_family_key(f)].append(f)

    clusters: list[dict] = []
    def_id_map: dict[str, str] = {}
    next_seq = next_def_seq
    cluster_idx = 0

    for idx, failure in enumerate(failures):
        def_id = f"def-{year}-{next_seq:04d}"
        failure["def_id"] = def_id
        def_id_map[f"{failure.get('tc_id') or ''}::{failure.get('tc_dir_name') or ''}::{idx}"] = def_id
        next_seq += 1

    for family_key, members in groups.items():
        if len(members) < 2:
            for m in members:
                m["cluster_id"] = None
            continue

        cluster_idx += 1
        cluster_id = f"CL-{cluster_idx}"
        child_ids = []
        for m in members:
            child_ids.append(m.get("def_id"))
            m["cluster_id"] = cluster_id
        msg_types = set()
        for m in members:
            sig = m["error_signature"]
            if "/" in sig:
                msg_types.add(sig.split("/", 1)[1])
        clusters.append({
            "cluster_id": cluster_id,
            "tc_ids": [m["tc_id"] for m in members],
            "common_signature_prefix": family_key,
            "classification_family": family_key,
            "scenario_file": ",".join(sorted({str(m.get("scenario_file") or "") for m in members if m.get("scenario_file")})),
            "involved_msg_types": sorted(msg_types),
            "umbrella_def_id_suggestion": None,
            "child_def_ids": child_ids,
            "member_count": len(members),
            "same_rule_family_reason": "按执行边界、payload 状态和责任分类证据族合并；不生成伞 DEF",
            "summary_only": True,
        })
    return clusters, def_id_map


def slice_console(console_log: Path, tc_id: str, max_lines: int = 30) -> dict:
    if not console_log.is_file():
        return {"available": False, "path": str(console_log).replace("\\", "/"), "slice": "", "reason": "console.log 不存在"}
    try:
        lines = console_log.read_text(encoding="utf-8", errors="ignore").splitlines()
    except OSError:
        return {"available": False, "path": str(console_log).replace("\\", "/"), "slice": "", "reason": "console.log 读取失败"}
    start_idx = -1
    for i, line in enumerate(lines):
        if tc_id in line and "@TC-" in line:
            start_idx = i
            break
    if start_idx < 0:
        for i, line in enumerate(lines):
            if tc_id in line:
                start_idx = max(0, i - 2)
                break
    if start_idx < 0:
        return {"available": False, "path": str(console_log).replace("\\", "/"), "slice": "", "reason": f"未找到 {tc_id} 对应控制台片段"}
    end_idx = len(lines)
    for j in range(start_idx + 1, len(lines)):
        if "@TC-" in lines[j] or lines[j].startswith("=" * 10):
            end_idx = j
            break
    end_idx = min(end_idx, start_idx + max_lines)
    return {"available": True, "path": str(console_log).replace("\\", "/"), "slice": "\n".join(lines[start_idx:end_idx]), "reason": "matched_tc_window"}


def slice_text_file(path: Path, max_lines: int = 80) -> dict:
    if not path.is_file():
        return {"available": False, "path": str(path).replace("\\", "/"), "slice": None, "error_lines": [], "reason": f"{path.name} 不存在"}
    try:
        lines = path.read_text(encoding="utf-8", errors="ignore").splitlines()
    except OSError:
        return {"available": False, "path": str(path).replace("\\", "/"), "slice": None, "error_lines": [], "reason": f"{path.name} 读取失败"}
    error_lines = [line for line in lines if re.search(r"fail|error|timeout|异常|失败|超时|断言", line, re.IGNORECASE)]
    return {
        "available": True,
        "path": str(path).replace("\\", "/"),
        "slice": "\n".join(lines[:max_lines]),
        "error_lines": error_lines[:20],
        "total_lines": len(lines),
    }


def _section_key(title: str) -> str | None:
    title_l = title.lower()
    for key, aliases in REPORT_SECTION_ALIASES.items():
        if any(alias.lower() in title_l for alias in aliases):
            return key
    return None


def _extract_report_sections(text: str) -> dict[str, str]:
    sections = {key: "" for key in REPORT_SECTION_ALIASES}
    current: str | None = None
    buf: list[str] = []
    for line in text.splitlines():
        if line.startswith("##"):
            if current and buf:
                sections[current] = "\n".join(buf).strip()
            current = _section_key(line)
            buf = []
            continue
        if current:
            buf.append(line)
    if current and buf:
        sections[current] = "\n".join(buf).strip()
    return sections


def _hint_any(text_l: str, terms: tuple[str, ...]) -> bool:
    return any(term.lower() in text_l for term in terms)


def _report_classification_hints(text: str) -> dict[str, bool]:
    text_l = text.lower()
    return {
        "mentions_app_code": _hint_any(text_l, (
            "app_code", "app_src", "应用侧", "app 侧", "代码", "命令分发", "业务响应触发",
            "mqtt 上报", "上报组包", "未触发上报", "设备未上报", "未产生输出",
            "n_set_getinfo 上报", "参数响应上行", "目标 msg_type 上报",
        )),
        "mentions_test_env": _hint_any(text_l, (
            "test_env", "http 400", "http 500", "设备未连接", "设备离线", "offline",
            "平台状态不一致", "下行未发出", "连接态异常",
        )),
        "mentions_test_script": _hint_any(text_l, (
            "test_script", "正则", "regex", "parser", "等待窗口", "脚本断言", "提取失败",
        )),
        "mentions_test_case": _hint_any(text_l, (
            "test_case", "需求不明确", "期望与需求不一致", "验收标准不清", "tc 期望", "前置条件错误",
        )),
        "mentions_device_online": _hint_any(text_l, ("设备在线", "device_info", "online", "前置条件")),
        "mentions_downlink_sent": _hint_any(text_l, (
            "downlink_sent", "downlink_result", "下行已发送", "下行已发出", "平台已下发",
            "mcp 已下发", "param_query", "n_set_get 已下发", "发送下行指令",
        )),
        "mentions_no_target_upload": _hint_any(text_l, (
            "未收到目标上报", "等待设备上报", "timeout", "超时", "no valid", "reply_msg_type",
            "reply_raw_hex", "logs=[]", "n_set_getinfo", "目标响应", "目标日志为空",
        )),
    }


def load_def_report_sections(report_path: Path, project_root: Path | None = None) -> dict:
    if not report_path.is_file():
        return {"available": False, "path": str(report_path).replace("\\", "/"), "reason": "report.md 不存在"}
    try:
        text = report_path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return {"available": False, "path": str(report_path).replace("\\", "/"), "reason": "report.md 读取失败"}
    sections = _extract_report_sections(text)
    relevant = "\n".join(sections.values()) or text
    out = {
        "available": True,
        "path": rel_to_project(report_path, project_root) if project_root else str(report_path).replace("\\", "/"),
        "summary": sections.get("summary") or "",
        "repro": sections.get("repro") or "",
        "initial_location": sections.get("initial_location") or "",
        "fix_suggestion": sections.get("initial_location") or "",
        "trace_feedback": sections.get("trace_feedback") or "",
    }
    out["classification_hints"] = _report_classification_hints(relevant)
    return out


def find_def_report_path(failure: dict, defect_reports_root: Path) -> Path | None:
    did = str(failure.get("def_id") or "").strip()
    if did:
        candidates = {did, did.lower(), did.upper()}
        matches = []
        for candidate in candidates:
            matches.extend(defect_reports_root.glob(f"**/{candidate}_*/report.md"))
        matches = sorted(set(matches))
        if matches:
            return matches[0]
    tc = str(failure.get("tc_id") or "").strip()
    if tc:
        for path in sorted(set(defect_reports_root.glob("**/def-*/report.md")) | set(defect_reports_root.glob("**/DEF-*/report.md"))):
            try:
                if tc in path.read_text(encoding="utf-8", errors="ignore"):
                    return path
            except OSError:
                continue
    return None


def attach_def_report_sections(failure: dict, defect_reports_root: Path, project_root: Path) -> None:
    report_path = find_def_report_path(failure, defect_reports_root)
    report = load_def_report_sections(report_path, project_root) if report_path else {
        "available": False,
        "path": "missing_report_path",
        "reason": "未找到匹配 def report.md",
    }
    failure["def_report"] = report
    evidence = failure.setdefault("evidence", {})
    evidence["def_report_sections"] = report


def slice_device_asr(asr_log: Path, started: str | None, finished: str | None, max_lines: int = 30) -> dict:
    path_text = str(asr_log).replace("\\", "/")
    if not asr_log.is_file():
        return {"available": False, "slice": None, "reason": "device_asr.log 不存在", "slice_strategy": "unavailable", "path": path_text}
    try:
        size = asr_log.stat().st_size
    except OSError:
        return {"available": False, "slice": None, "reason": "device_asr.log 不可读", "slice_strategy": "unavailable", "path": path_text}
    if size == 0:
        return {"available": False, "slice": None, "reason": "device_asr.log 为空（ASR listener 可能未启动）", "slice_strategy": "unavailable", "size_bytes": 0, "path": path_text}
    try:
        lines = asr_log.read_text(encoding="utf-8", errors="ignore").splitlines()
    except OSError:
        return {"available": False, "slice": None, "reason": "device_asr.log 读取失败", "slice_strategy": "unavailable", "path": path_text}
    return {
        "available": True,
        "path": path_text,
        "slice": "\n".join(lines[:max_lines]),
        "slice_strategy": "fallback_head",
        "reason": "case started/finished 时间窗暂不可精确匹配，使用文件头部切片",
        "total_lines": len(lines),
        "size_bytes": size,
        "started": started,
        "finished": finished,
    }


def slice_failure_device_asr(logs_dir: Path, tc_dir_name: str, run_asr: dict, started: str | None, finished: str | None, max_lines: int = 30) -> dict:
    """Return per-TC ASR slice first, then fall back to run-level ASR."""
    tc_asr = logs_dir / (tc_dir_name or "") / "device_asr.log"
    sliced = slice_device_asr(tc_asr, started, finished, max_lines=max_lines)
    if sliced.get("available"):
        sliced["scope"] = "tc"
        return sliced
    if run_asr.get("available"):
        fallback = dict(run_asr)
        fallback["scope"] = "run"
        fallback["tc_slice_status"] = sliced
        return fallback
    sliced["scope"] = "tc"
    return sliced


def aggregate_asr_status_from_failures(logs_dir: Path, failures: list[dict], run_asr: dict, max_lines: int = 30) -> dict:
    """Build batch ASR status from run-level log or failed TC slices."""
    if run_asr.get("available"):
        status = dict(run_asr)
        status["scope"] = "run"
        return status
    collected: list[str] = []
    paths: list[str] = []
    size_bytes = 0
    total_lines = 0
    for failure in failures:
        tc_dir_name = failure.get("tc_dir_name") or ""
        tc_asr = logs_dir / tc_dir_name / "device_asr.log"
        if not tc_asr.is_file():
            continue
        try:
            lines = tc_asr.read_text(encoding="utf-8", errors="ignore").splitlines()
            stat = tc_asr.stat()
        except OSError:
            continue
        if not lines and stat.st_size == 0:
            continue
        paths.append(str(tc_asr).replace("\\", "/"))
        size_bytes += stat.st_size
        total_lines += len(lines)
        if len(collected) < max_lines:
            collected.extend(lines[: max_lines - len(collected)])
    if paths:
        return {
            "available": True,
            "scope": "tc_aggregate",
            "path": paths[0],
            "paths": paths,
            "slice": "\n".join(collected),
            "slice_strategy": "failed_tc_device_asr_head",
            "reason": "run 级 device_asr.log 不存在，已聚合 failed TC 子目录 device_asr.log",
            "total_lines": total_lines,
            "size_bytes": size_bytes,
        }
    status = dict(run_asr)
    status.setdefault("scope", "unavailable")
    return status


def load_jsonl(path: Path) -> list[dict]:
    if not path.is_file():
        return []
    out: list[dict] = []
    try:
        with path.open(encoding="utf-8", errors="ignore") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    out.append(json.loads(line))
                except json.JSONDecodeError:
                    continue
    except OSError:
        return []
    return out


def load_json(path: Path) -> Any:
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8", errors="ignore"))
    except (OSError, json.JSONDecodeError):
        return None


STEP_RE = re.compile(r"^\s*(Given|When|Then|And|But)\s+(.+?)\s*$")
SCENARIO_RE = re.compile(r"^\s*Scenario(?: Outline)?:\s*(.+?)\s*$")


def _extract_scenario_steps(lines: list[str], scenario_idx: int) -> tuple[str, list[dict], int]:
    scenario_name = ""
    steps: list[dict] = []
    m = SCENARIO_RE.match(lines[scenario_idx]) if 0 <= scenario_idx < len(lines) else None
    if m:
        scenario_name = m.group(1).strip()
    end_line = len(lines)
    for k in range(scenario_idx + 1, len(lines)):
        stripped = lines[k].strip()
        if k > scenario_idx + 1 and (stripped.startswith("@") or SCENARIO_RE.match(lines[k])):
            end_line = k
            break
        sm = STEP_RE.match(lines[k])
        if sm:
            steps.append({"line": k + 1, "keyword": sm.group(1), "name": sm.group(2).strip()})
    return scenario_name, steps, end_line


def find_scenario_in_features(logs_dir: Path, project_tests_dir: Path, tc_id: str, tc_dir_name: str = "", title: str = "") -> dict:
    result = {"scenario_file": "", "scenario_line": 0, "scenario_name": "", "scenario_steps": [], "tags": []}
    candidates = list(logs_dir.glob("*.feature"))
    if project_tests_dir:
        candidates += list((project_tests_dir / "auto_test" / "features").glob("**/*.feature"))
    candidates += list((logs_dir.parent.parent / "features").glob("**/*.feature"))
    target_tag = f"@{tc_id}"
    title_norm = re.sub(r"\s+", "", title or "")
    dir_norm = re.sub(r"\s+", "", tc_dir_name or "")
    seen: set[Path] = set()
    fallback: dict | None = None
    for fp in candidates:
        if fp in seen or not fp.is_file():
            continue
        seen.add(fp)
        try:
            lines = fp.read_text(encoding="utf-8", errors="ignore").splitlines()
        except OSError:
            continue
        for i, line in enumerate(lines):
            if target_tag not in line:
                continue
            tags = re.findall(r"@(\S+)", line)
            scen_idx = -1
            for j in range(i, min(i + 8, len(lines))):
                if SCENARIO_RE.match(lines[j]):
                    scen_idx = j
                    break
            if scen_idx < 0:
                continue
            scenario_name, steps, _end = _extract_scenario_steps(lines, scen_idx)
            current = {
                "scenario_file": rel_to_project(fp, Path.cwd()) if fp.is_absolute() else str(fp).replace("\\", "/"),
                "scenario_line": scen_idx + 1,
                "scenario_name": scenario_name,
                "scenario_steps": steps,
                "tags": tags,
            }
            scen_norm = re.sub(r"\s+", "", scenario_name)
            if title_norm and title_norm in scen_norm:
                return current
            if dir_norm and scen_norm and scen_norm in dir_norm:
                return current
            if fallback is None:
                fallback = current
    return fallback or result


def extract_probe_keywords(api_calls: list[dict], assertions: list[dict], title: str) -> tuple[str | None, list[str]]:
    cmd_hex = None
    keywords: list[str] = []

    def add_kw(value: Any) -> None:
        if value is None:
            return
        if isinstance(value, (dict, list)):
            value = json.dumps(value, ensure_ascii=False)
        text = str(value).strip()
        if text and text not in keywords:
            keywords.append(text)

    def add_domain_keywords(text: str) -> None:
        low = text.lower()
        if any(x in low for x in ("tl_mqtt", "mqtt", "func-tsp", "tsp", "mqtt_config")):
            for kw in ("TSP", "MQTT", "tsp_mqtt"):
                add_kw(kw)
        if any(x in low for x in ("keepalive", "heart", "ping", "mqtt_config", "心跳", "保活")):
            for kw in ("keepalive", "heartbeat", "MQTT"):
                add_kw(kw)
        if any(x in low for x in ("disconnect", "reconnect", "断开", "重连")):
            for kw in ("disconnect", "reconnect", "MQTT"):
                add_kw(kw)
        if any(x in low for x in ("param_set", "set_getinfo", "domain", "server", "port", "域名", "端口", "参数", "回读")):
            for kw in ("SET_GETINFO", "param_set", "domain", "server_addr", "MQTT"):
                add_kw(kw)

    add_kw(title)
    add_domain_keywords(title)
    for call in api_calls:
        path = call.get("path") or ""
        service = call.get("service") or ""
        req = call.get("req", {}) or {}
        resp = call.get("resp", {}) or {}
        add_kw(service)
        add_kw(path)
        add_domain_keywords(f"{service} {path} {req} {resp}")
        if not cmd_hex and isinstance(req.get("cmd_hex"), str):
            ch = req["cmd_hex"]
            cmd_hex = ch if ch.lower().startswith("0x") else f"0x{ch}"
        if isinstance(req.get("msg_type"), str):
            add_kw(req["msg_type"])
        if isinstance(req.get("expected_msg_type"), str):
            add_kw(req["expected_msg_type"])
        if isinstance(req, dict):
            for key, value in req.items():
                add_kw(key)
                if isinstance(value, str):
                    add_kw(value)
                elif isinstance(value, list):
                    for item in value:
                        if isinstance(item, dict):
                            add_kw(item.get("name"))
                            add_kw(item.get("value"))
    for st in assertions:
        name = st.get("name") or ""
        add_kw(name)
        add_domain_keywords(name)
        err = st.get("error") or ""
        add_domain_keywords(err)
        if not cmd_hex:
            m = CMD_HEX_RE.search(name)
            if m:
                ch = m.group(1)
                cmd_hex = ch if ch.lower().startswith("0x") else f"0x{ch}"
        m = MSG_TYPE_RE.search(name)
        if m:
            add_kw(m.group(1))
    return cmd_hex, keywords


SYS_REQ_HEADING_RE = re.compile(r"^#{3,6}\s+(SYS-[A-Z]+-\d+)\s*(.*)$")
SYS_REQ_TOKEN_RE = re.compile(r"[A-Za-z0-9_+.-]+|[一-鿿]{2,}")


def load_sys_req_index(project_root: Path, sys_req_doc: str | None = None) -> list[dict]:
    """读取 SYS-REQ 文档，建立供 DEF 追溯兜底使用的轻量索引。"""
    docs: list[Path] = []
    if sys_req_doc:
        p = resolve_path(project_root, sys_req_doc)
        if p.is_file():
            docs.append(p)
    if not docs:
        docs = sorted((project_root / "project/specs/sys").glob("sys-req-*.md"))

    index: list[dict] = []
    # ── 本仓修复（conflict-fix-defect-contract / L1）──────────────────────────────
    # 源实现只在 doc 循环体内初始化 `current` / `body`，循环外却用 `if current:` 收尾 →
    # docs 为空（SYS-REQ 缺失：既未传 --sys-req-doc，回退 glob "project/specs/sys/sys-req-*.md"
    # 也无命中）或全部文档不可读（OSError→continue 早于初始化）时 UnboundLocalError →
    # 本步 rc=2 硬停，与 step.yaml / strategy.md 声明的「SYS-REQ 缺失只影响追溯列、不阻断」直接矛盾。
    # 最小修复 = 循环前初始化为「无 SYS-REQ 索引」态，其余逐字逻辑零改动。
    # ⚠ 源侧（ui-specv2 skills/common/defect-report/scripts/build_def_context.py）疑有同缺陷，供上游回流。
    current: dict | None = None
    body: list[str] = []
    for doc in docs:
        try:
            lines = doc.read_text(encoding="utf-8", errors="ignore").splitlines()
        except OSError:
            continue
        current = None
        body = []
        for line in lines:
            m = SYS_REQ_HEADING_RE.match(line.strip())
            if m:
                if current:
                    current["text"] = "\n".join(body).strip()
                    index.append(current)
                if m.group(1) == "SYS-END":
                    current = None
                    body = []
                    continue
                current = {
                    "id": m.group(1),
                    "title": m.group(2).strip(),
                    "artifact": rel_to_project(doc, project_root),
                }
                body = [line]
            elif current:
                body.append(line)
    if current:
        current["text"] = "\n".join(body).strip()
        index.append(current)
    return index


def _tokenize_req_match_text(text: str) -> set[str]:
    tokens = {t.lower() for t in SYS_REQ_TOKEN_RE.findall(text or "") if len(t.strip()) >= 2}
    aliases: set[str] = set()
    for token in tokens:
        aliases.add(token)
        if token == "心跳":
            aliases.update({"保活", "keepalive", "heartbeat", "pingreq", "ping", "120"})
        elif token == "保活":
            aliases.update({"心跳", "keepalive", "heartbeat", "pingreq", "ping", "120"})
        elif token in {"keepalive", "heartbeat", "pingreq", "ping"}:
            aliases.update({"心跳", "保活", "120"})
        elif token == "mqtt":
            aliases.add("mqtt")
    return aliases


def infer_sys_req_matches(failure: dict, sys_req_index: list[dict], limit: int = 3) -> list[dict]:
    """按 TC 标题、tag、断言和错误信息匹配 SYS-REQ，补齐 SYS 层追溯。"""
    if not sys_req_index:
        return []
    evidence = failure.get("evidence") or {}
    assertions = evidence.get("assertions") or []
    assertion_text = " ".join(str(st.get("name") or "") for st in assertions)
    probe_text = " ".join([
        str(failure.get("tc_id") or ""),
        str(failure.get("title") or ""),
        " ".join(failure.get("tags") or []),
        " ".join(failure.get("extracted_keywords") or []),
        str(failure.get("error") or ""),
        str(evidence.get("failing_step_name") or ""),
        assertion_text,
    ])
    probe_tokens = _tokenize_req_match_text(probe_text)
    if not probe_tokens:
        return []

    scored: list[dict] = []
    for req in sys_req_index:
        req_text = f"{req.get('id', '')} {req.get('title', '')} {req.get('text', '')}"
        req_tokens = _tokenize_req_match_text(req_text)
        overlap = probe_tokens & req_tokens
        score = float(len(overlap))
        title = str(req.get("title") or "")
        full = req_text.lower()
        if "mqtt" in probe_tokens and "mqtt" in full:
            score += 3.0
        if probe_tokens & {"心跳", "保活", "keepalive", "heartbeat", "pingreq", "ping"}:
            if any(term in full for term in ("心跳", "保活", "keep-alive", "keepalive", "pingreq", "pingresp")):
                score += 8.0
        if "120" in probe_tokens and "120" in full:
            score += 4.0
        if title and any(term in title for term in ("心跳", "保活")):
            score += 4.0
        if score <= 0:
            continue
        scored.append({
            "id": req.get("id"),
            "title": req.get("title"),
            "artifact": req.get("artifact"),
            "score": round(score, 3),
            "matched_terms": sorted(overlap)[:20],
        })
    scored.sort(key=lambda item: item.get("score") or 0.0, reverse=True)
    if not scored:
        return []
    top_score = float(scored[0].get("score") or 0.0)
    # 避免泛 MQTT 需求污染追溯：只保留高分项，或与最高分接近的候选。
    return [item for item in scored[:limit] if float(item.get("score") or 0.0) >= max(5.0, top_score - 3.0)]


def _summarize_data(data: Any) -> str:
    if data is None:
        return "null"
    if isinstance(data, bool):
        return str(data)
    if isinstance(data, (int, float, str)):
        s = str(data)
        return s[:80] + ("…" if len(s) > 80 else "")
    if isinstance(data, list):
        return f"[list len={len(data)}]"
    if isinstance(data, dict):
        keys = list(data.keys())[:5]
        suffix = "…" if len(data) > 5 else ""
        return "{" + ", ".join(keys) + suffix + "}"
    return type(data).__name__


def _find_failing_step(assertions: list[dict]) -> str | None:
    for st in assertions:
        if st.get("status") in (20, 21):
            return st.get("name")
    return None


def _scenario_execution_boundary(assertions: list[dict], scenario_steps: list[dict]) -> dict:
    failing_step = _find_failing_step(assertions)
    executed_names = [str(st.get("name") or "") for st in assertions if st.get("name")]
    pending_steps: list[dict] = []
    failure_phase = "unknown"
    first_failed_index = -1
    for idx, st in enumerate(assertions):
        if st.get("status") in (20, 21):
            first_failed_index = idx
            break
    if first_failed_index >= 0:
        keyword = ""
        if first_failed_index < len(scenario_steps):
            keyword = str(scenario_steps[first_failed_index].get("keyword") or "")
            pending_steps = scenario_steps[first_failed_index + 1:]
        name_l = str(failing_step or "").lower()
        if keyword == "Given":
            failure_phase = "precondition"
        elif keyword == "When" or any(x in name_l for x in ("断开", "发送", "设置", "请求", "disconnect", "cmd")):
            failure_phase = "action"
        elif keyword in {"Then", "And", "But"}:
            failure_phase = "assertion"
    return {
        "failing_step_name": failing_step,
        "first_failed_step_index": first_failed_index,
        "failure_phase": failure_phase,
        "executed_step_names": executed_names,
        "pending_scenario_steps": pending_steps,
        "scenario_completed": not pending_steps and first_failed_index < 0,
    }


def _api_response_text(call: dict) -> str:
    payload = {
        "message": call.get("resp_message"),
        "data": call.get("resp_data"),
        "success": call.get("resp_success"),
        "summary": call.get("resp_data_summary"),
    }
    if call.get("resp"):
        payload["raw"] = call.get("resp")
    text = json.dumps(payload, ensure_ascii=False).lower()
    if "\\u" in text:
        try:
            escaped = text.replace("\\\\u", "\\u")
            text += "\n" + escaped.encode("utf-8").decode("unicode_escape").lower()
        except UnicodeDecodeError:
            pass
    return text


def _has_device_info_disconnect_inconsistent(failure: dict) -> bool:
    calls = _api_calls(failure)
    saw_online = False
    saw_disconnect_not_connected = False
    assertions = (failure.get("evidence") or {}).get("assertions") or []
    for st in assertions:
        name = str(st.get("name") or "")
        if "设备在线" in name and st.get("status") not in (20, 21):
            saw_online = True
    for call in calls:
        path = str(call.get("path") or "").lower()
        data = call.get("resp_data") if isinstance(call.get("resp_data"), dict) else {}
        if not data:
            raw_data = ((call.get("resp") or {}).get("data") or {}) if isinstance((call.get("resp") or {}).get("data"), dict) else {}
            data = raw_data
        if "device_info" in path and (call.get("resp_success") is True or (call.get("resp") or {}).get("success") is True):
            # device_info 成功或前置在线断言通过，都只能证明平台目录/接口视角在线；后续还必须与 broker 断开接口交叉验证。
            saw_online = True
        if "disconnect_device" in path and ("设备未连接" in _api_response_text(call) or "not connected" in _api_response_text(call) or "not_connect" in _api_response_text(call)):
            saw_disconnect_not_connected = True
    return saw_online and saw_disconnect_not_connected


def _failure_stopped_before_business_verification(failure: dict) -> bool:
    boundary = (failure.get("evidence") or {}).get("execution_boundary") or {}
    pending = boundary.get("pending_scenario_steps") or []
    failing = str(boundary.get("failing_step_name") or "")
    if any("等待设备上报" in str(step.get("name") or "") or "发送下行指令" in str(step.get("name") or "") for step in pending):
        return True
    return "强制断开" in failing or "disconnect" in failing.lower()


def _normalize_tc_id(tc_id: str) -> str:
    """归一化 TC-ID 用于跨格式匹配。

    支持的输入格式：
      - SQT-TC-2026-001-TC-IF-BLE-001（feature tag 格式）
      - tlc25-2026-TC-IF-BLE-001（SQT-TC Meta 表格式）
      - TC-IF-BLE-001（裸尾段格式）

    统一输出：TC-IF-BLE-001（剥离 spec 前缀后的公共尾段）
    """
    import re
    # 剥掉 SQT-TC-YYYY-NNN- 或 tlc25-YYYY- 前缀
    m = re.search(r'(?:SQT-TC-\d{4}-\d{3}-|tlc25-\d{4}-)(.+)$', tc_id)
    if m:
        return m.group(1)
    # 若已经是 TC- 开头，直接返回
    if re.match(r'^TC-[A-Z0-9]+(-[A-Z0-9]+)*-\d+$', tc_id):
        return tc_id
    return tc_id


def _suggest_severity(f: dict, tc_meta_map: dict | None = None) -> None:
    """从 SQT-TC Meta 表读取上游原始值，分字段写入 failure dict（四字段各自归位，禁止跨域错位）。

    写入字段（两套独立 P 体系，禁止互相映射取值）：
      - tc_priority: P0/P1/P2/P3（测试用例优先级，§0.12.1，SQT-TC Meta 透传）
      - scope: smoke/regression/full（测试范围，§0.15 L1 范围轴，Gherkin tag 透传）
      - severity: Critical/Major/Minor/Trivial（缺陷严重度，§0.21，由 tc_priority 推导）
      - def_priority: P1-Immediate~P4-Low（缺陷优先级，§0.12.2，由 severity 推导）

    tc_priority / scope 来源：
      1. 主路径：SQT-TC Meta 表
      2. Fallback：feature tags
    severity / def_priority 由 derive_defect_fields(tc_priority) 推导（不透传、不跨域映射取值）。
    """
    tc_id = f.get("tc_id") or (f.get("tc_ids", [None])[0] if f.get("tc_ids") else None)
    tags = set(f.get("tags") or [])

    # ── tc_priority + scope：主路径 SQT-TC Meta 表 ──
    tp = ""
    scope = "regression"
    if tc_meta_map and tc_id:
        normalized = _normalize_tc_id(tc_id)
        if tc_id in tc_meta_map:
            meta = tc_meta_map[tc_id]
        elif normalized != tc_id:
            meta = None
            for key, val in tc_meta_map.items():
                if _normalize_tc_id(key) == normalized:
                    meta = val
                    break
        else:
            meta = None

        if meta:
            tp = meta.get("priority", "")
            scope = meta.get("scope_tag", "regression")

    # ── Fallback：feature tags（Meta 未命中或无 tc_id） ──
    if tp not in VALID_TEST_PRIORITIES:
        scope_fb, prio_fb = compute_severity_from_tags(tags, f.get("history_count", 0))
        tp = prio_fb
        if scope not in VALID_SCOPE_TAGS:
            scope = scope_fb

    f["tc_priority"] = tp                       # 测试用例优先级（P0~P3，透传）
    f["scope"] = scope                           # 测试范围（smoke/regression/full，透传）

    # ── severity + def_priority：缺陷自身字段，由 tc_priority 推导（独立 P 体系） ──
    severity, def_priority = derive_defect_fields(tp, tags)
    f["severity"] = severity                     # 缺陷严重度（Critical/Major/Minor/Trivial）
    f["def_priority"] = def_priority             # 缺陷优先级（P1-Immediate~P4-Low）


def parse_sqt_tc_meta(tc_dir: Path | str | None) -> dict[str, dict]:
    """解析 SQT-TC 文档的 Meta 表 + Gherkin 标签，构建 TC-ID → meta 映射。

    覆盖 func/*.md / if/*.md / nfr/*.md 三个子目录。
    每个 TC 由 **Meta（元数据层）** 表格 + **Logic（逻辑层）** Gherkin 标签组成。
    scope_tag 优先从 Gherkin 的 @smoke/@regression/@full 标签提取，
    若 Gherkin 不可用，从 Meta 字段推断。

    Args:
        tc_dir: project/specs/sqt-tc/ 目录路径

    Returns:
        {"tlc25-2026-TC-FUNC-TSP-001": {"tc_id": ..., "priority": "P0", "scope_tag": "smoke", ...}, ...}
    """
    if not tc_dir:
        return {}
    tc_path = Path(tc_dir)
    if not tc_path.is_dir():
        return {}

    meta_map: dict[str, dict] = {}
    # 扫描 func / if / nfr 三个子目录
    md_files: list[Path] = []
    for sub in ("func", "if", "nfr"):
        sub_dir = tc_path / sub
        if sub_dir.is_dir():
            md_files.extend(sorted(sub_dir.glob("*.md")))

    for md_file in md_files:
        try:
            text = md_file.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        lines = text.splitlines()
        # 第一遍：解析 Meta 表
        entries = _parse_meta_tables(lines, str(md_file))
        # 第二遍：从 Gherkin 标签补充 scope_tag
        _attach_gherkin_scopes(lines, entries)
        # 合并到全局 map
        for tc_id, entry in entries.items():
            if tc_id and "TC-" in tc_id:
                scope_tag = _infer_scope_tag(entry)
                entry["scope_tag"] = scope_tag
                entry["_source"] = str(md_file)
                meta_map[tc_id] = entry

    return meta_map


def _parse_meta_tables(lines: list[str], source: str) -> dict[str, dict]:
    """从 Markdown 行列表中解析所有 Meta 表（两列键值对格式）。

    返回 {tc_id: entry_dict, ...} 映射。一个文件可能包含多条 TC。
    Meta 表格式：
        | 字段 | 值 |
        |------|-----|
        | 用例ID | tlc25-2026-TC-FUNC-TSP-001 |
        | 优先级 | P0 |
        ...
    """
    FIELD_MAP = {
        "用例ID": "tc_id",
        "标题": "title",
        "需求追溯": "tr_id",
        "关联 TC-FUNC": "related_tc",
        "优先级": "priority",
        "测试方法": "test_method",
        "测试层级": "test_level",
        "Step 依赖": "step_dep",
        "测试意图": "test_intent",
        "测试观察角色": "observation_role",
        "主判定证据": "primary_evidence",
        "协议/接口依据": "protocol_ref",
        "环境依赖": "env_dep",
        "自动化覆盖等级": "automation_level",
        "能力缺口ID": "capability_gap_id",
    }

    entries: dict[str, dict] = {}
    in_meta = False
    current_entry: dict[str, str] = {}

    for line in lines:
        stripped = line.strip()
        if not stripped.startswith("|"):
            if in_meta and current_entry:
                tc_id = current_entry.get("tc_id", "")
                if tc_id:
                    entries[tc_id] = current_entry
                current_entry = {}
                in_meta = False
            continue

        cells = [c.strip() for c in stripped.strip("|").split("|")]

        # 表头行：| 字段 | 值 |
        if len(cells) >= 2 and cells[0] == "字段" and cells[1] == "值":
            if current_entry:
                tc_id = current_entry.get("tc_id", "")
                if tc_id:
                    entries[tc_id] = current_entry
            current_entry = {}
            in_meta = True
            continue

        # 跳过分隔行
        if in_meta and all(c.replace("-", "").replace(" ", "") == "" for c in cells):
            continue

        # 数据行
        if in_meta and len(cells) >= 2:
            field_key = FIELD_MAP.get(cells[0])
            if field_key:
                current_entry[field_key] = cells[1]
            else:
                current_entry[cells[0]] = cells[1]

    # 文件末尾的最后一个条目
    if in_meta and current_entry:
        tc_id = current_entry.get("tc_id", "")
        if tc_id:
            entries[tc_id] = current_entry

    return entries


def _attach_gherkin_scopes(lines: list[str], entries: dict[str, dict]) -> None:
    """从 Gherkin 代码块的 @smoke/@regression/@full 标签提取 scope_tag。

    解析策略：
      1. 找到每个 ```gherkin 代码块
      2. 提取其中的 @tlc25-*-TC-* 标签来关联 TC
      3. 同时提取 @smoke / @regression / @full 标签
      4. 将 scope_tag 写入对应 TC 的 entry["_gherkin_scope"]
    """
    scope_re = re.compile(r'@(smoke|regression|full)\b')
    tc_id_re = re.compile(r'@?(tlc25-\d{4}-TC-(?:FUNC|IF|NFR)-\w+-\d+)', re.IGNORECASE)

    in_gherkin = False
    gherkin_lines: list[str] = []
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("```gherkin") or stripped == "```gherkin":
            in_gherkin = True
            gherkin_lines = []
            continue
        if in_gherkin and stripped.startswith("```"):
            # Gherkin 块结束 → 解析收集的标签
            in_gherkin = False
            scope_match = None
            tc_ids: list[str] = []
            for gl in gherkin_lines:
                if scope_match is None:
                    scope_match = scope_re.search(gl)
                tc_matches = tc_id_re.findall(gl)
                tc_ids.extend(tc_matches)
            if scope_match and tc_ids:
                gherkin_scope = scope_match.group(1)
                for tid in tc_ids:
                    if tid in entries:
                        entries[tid]["_gherkin_scope"] = gherkin_scope
            gherkin_lines = []
            continue
        if in_gherkin:
            gherkin_lines.append(stripped)


def _infer_scope_tag(meta: dict) -> str:
    """从 TC Meta 字段推断 scope_tag（smoke / regression / full）。

    推断规则（优先级递减）：
      1. 若已从 Gherkin tags 提取到 scope_tag，直接使用（最高优先级）
      2. 测试意图 = functional_positive 且 优先级 = P0 → smoke
      3. 优先级 = P0 且 自动化覆盖等级 = full-auto → smoke
      4. 默认 → regression
    """
    # 若上游已从 Gherkin 标签提取，直接使用
    if meta.get("_gherkin_scope"):
        return meta["_gherkin_scope"]

    intent = meta.get("test_intent", "").lower()
    priority = meta.get("priority", "").upper()
    auto_level = meta.get("automation_level", "").lower()

    if "functional_positive" in intent and priority == "P0":
        return "smoke"
    if "protocol_connect_positive" in intent and priority == "P0":
        return "smoke"
    if "positive" in intent and priority == "P0":
        return "smoke"
    if "full-auto" in auto_level and priority == "P0":
        return "smoke"
    return "regression"


SCRIPT_DIR = Path(__file__).resolve().parent


def probe_modules_via_subprocess(
    source_root: Path,
    cmd_hex: str | None,
    keywords: list[str],
    top: int = 3,
    arch_doc: Path | None = None,
) -> list[dict]:
    helper = SCRIPT_DIR / "find_module_candidates.py"
    if not helper.is_file():
        return []
    cmd: list[str] = [sys.executable, str(helper), "--source-root", str(source_root), "--top", str(top)]
    if arch_doc:
        cmd += ["--arch-doc", str(arch_doc)]
    if cmd_hex:
        cmd += ["--cmd-hex", cmd_hex]
    if keywords:
        cmd += ["--keywords", ",".join(keywords)]
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=60)
    except (subprocess.SubprocessError, FileNotFoundError):
        return []
    if proc.returncode != 0:
        return []
    try:
        return json.loads(proc.stdout)
    except json.JSONDecodeError:
        return []


def select_primary_module(candidate_modules: list[dict]) -> dict:
    if candidate_modules:
        module = dict(candidate_modules[0])
        module.setdefault("module_path", infer_module_path_from_candidate(module))
        return module
    return {
        "module_id": "mod-unknown",
        "module_name": TBD,
        "arch_id": TBD,
        "parent": TBD,
        "baseline_action": TBD,
        "responsibility": TBD,
        "parent_req_ids": [],
        "module_path": TBD,
        "hit_terms": [],
        "score": 0.0,
        "confidence": "low",
    }


def infer_module_path_from_candidate(module: dict) -> str:
    path = str(module.get("module_path") or "").strip()
    if path:
        return path
    name = str(module.get("module_name") or "").strip()
    if name and name != TBD:
        return f"project/source/app_src/features/{name}/"
    return TBD


def infer_module_path(failure: dict, primary_module: dict, responsibility_class: str = "uncertain") -> str:
    return infer_module_path_from_candidate(primary_module)


def build_trace_chain(
    failure: dict,
    primary_module: dict,
    sys_req_matches: list[dict] | None = None,
) -> dict:
    req_ids = primary_module.get("parent_req_ids") or []
    swr_ids = [rid for rid in req_ids if isinstance(rid, str) and rid.startswith("SWR-")]
    sys_req_ids = [rid for rid in req_ids if isinstance(rid, str) and rid.startswith("SYS-")]
    sys_req_matches = sys_req_matches or []
    for match in sys_req_matches:
        mid = match.get("id")
        if isinstance(mid, str) and mid.startswith("SYS-") and mid not in sys_req_ids:
            sys_req_ids.append(mid)
    return {
        "def_id": failure.get("def_id") or TBD,
        "tc_id": failure.get("tc_id") or TBD,
        "sys_req_ids": sys_req_ids,
        "sys_req_matches": sys_req_matches,
        "swr_ids": swr_ids,
        "derived_requirements": req_ids,
        "module_id": primary_module.get("module_id") or "mod-unknown",
        "module_name": primary_module.get("module_name") or TBD,
        "module_path": infer_module_path_from_candidate(primary_module),
    }


def classify_trace_status(trace_chain: dict) -> tuple[str, str]:
    has_tc = bool(trace_chain.get("tc_id") and trace_chain.get("tc_id") != TBD)
    has_req = bool(trace_chain.get("sys_req_ids") or trace_chain.get("swr_ids") or trace_chain.get("derived_requirements"))
    has_module = bool(trace_chain.get("module_id") and trace_chain.get("module_id") != "mod-unknown")
    gaps = []
    if not has_req:
        gaps.append("未从 SW-ARCH parent_req_ids 获得明确需求 ID")
    if not has_module:
        gaps.append("未定位到 SW-ARCH 标准模块")
    if has_tc and has_req and has_module:
        return "complete", ""
    if has_tc and (has_req or has_module):
        return "partial", "；".join(gaps) if gaps else "部分追溯字段待人工确认"
    return "missing", "；".join(gaps) if gaps else "缺少可用追溯信息"


def evidence_text(failure: dict) -> str:
    evidence = failure.get("evidence") or {}
    report = failure.get("def_report") or evidence.get("def_report_sections") or {}
    parts = [
        str(failure.get("error") or ""),
        str(failure.get("error_signature") or ""),
        str(failure.get("title") or ""),
        str(failure.get("cmd_hex") or ""),
        " ".join(failure.get("extracted_keywords") or []),
        str(evidence.get("console_slice") or ""),
        str(evidence.get("failing_step_name") or ""),
        str((evidence.get("protocol_check") or {}).get("slice") or ""),
        " ".join((evidence.get("protocol_check") or {}).get("error_lines") or []),
        str(report.get("summary") or ""),
        str(report.get("repro") or ""),
        str(report.get("initial_location") or ""),
        str(report.get("fix_suggestion") or ""),
        str(report.get("trace_feedback") or ""),
    ]
    return "\n".join(parts)


def _api_calls(failure: dict) -> list[dict]:
    return (failure.get("evidence") or {}).get("api_calls") or []


def _is_device_asr_available(failure: dict) -> bool:
    asr = (failure.get("evidence") or {}).get("device_asr") or {}
    return asr.get("available") is True


def _is_protocol_check_available(failure: dict) -> bool:
    protocol = (failure.get("evidence") or {}).get("protocol_check") or {}
    if protocol.get("available") is True:
        return True
    if protocol.get("slice") or protocol.get("error_lines"):
        return True
    reason = str(protocol.get("reason") or "").lower()
    return bool(reason and "不存在" not in reason and "not found" not in reason and "未提供" not in reason)


def _has_failed_downlink_api(failure: dict) -> bool:
    """True only when the per-DEF API evidence proves the downlink/precondition failed.

    TL_MQTT /cmd may return resp_success=false when wait_reply times out even though
    downlink_result.success=true. That is not a test_env evidence gap; it is a
    no-target-payload case that must stay in protocol/uncertain until stronger
    device-side evidence exists.
    """
    for call in _api_calls(failure):
        path = str(call.get("path") or "").lower()
        req = call.get("req") or {}
        if not ("/cmd" in path or "param_query" in path or req.get("cmd_hex") or req.get("expected_msg_type")):
            continue
        http_status = call.get("http_status")
        if isinstance(http_status, int) and http_status >= 400:
            return True
        data = call.get("resp_data") if isinstance(call.get("resp_data"), dict) else {}
        downlink_result = data.get("downlink_result") if isinstance(data.get("downlink_result"), dict) else {}
        if downlink_result.get("success") is True or data.get("downlink_sent") is True:
            continue
        if downlink_result.get("success") is False:
            return True
        resp = call.get("resp") if isinstance(call.get("resp"), dict) else {}
        message = _api_response_text(call)
        if (call.get("resp_success") is False or resp.get("success") is False) and any(term in message for term in (
            "设备未连接", "device not connected", "device offline", "not online", "connect failed",
            "connection refused", "network unreachable", "service unavailable", "下行发送失败",
        )):
            return True
    return False


def _has_successful_device_online(failure: dict) -> bool:
    for call in _api_calls(failure):
        path = str(call.get("path") or "").lower()
        if "device_info" in path and call.get("resp_success") is True:
            return True
    return False


def _has_downlink_command(failure: dict) -> bool:
    for call in _api_calls(failure):
        path = str(call.get("path") or "").lower()
        req = call.get("req") or {}
        if "/cmd" in path and (req.get("cmd_hex") or failure.get("cmd_hex")):
            return True
        if any(endpoint in path for endpoint in ("direct_cmd", "param_query", "param_set", "send_battery_code", "send_public")):
            return call.get("resp_success") is True or bool(req)
    return False


def _has_wait_msg_expectation(failure: dict) -> bool:
    for call in _api_calls(failure):
        path = str(call.get("path") or "").lower()
        req = call.get("req") or {}
        if "wait_msg" in path and req.get("msg_type"):
            return True
        if req.get("expected_msg_type"):
            return True
    return False


def _has_payload_assertion_failure(failure: dict) -> bool:
    text_l = evidence_text(failure).lower()
    return bool(re.search(r"expected|actual|期望|实际|字段|value|range|不在 \[|缺少字段|missing field|正则|regex", text_l))


FIELD_ALIAS_EQUIVALENTS = {
    "gps_satellites": {"satellite_count"},
    "fw_4g_version": {"sw_4gver"},
}


def _extract_asserted_field_names(failure: dict) -> set[str]:
    fields: set[str] = set()
    evidence = failure.get("evidence") or {}
    for st in evidence.get("assertions") or []:
        if st.get("status") not in (20, 21):
            continue
        text = " ".join(str(st.get(k) or "") for k in ("name", "error"))
        for pattern in (
            r"不包含字段\s*['\"]([^'\"]+)['\"]",
            r"包含字段\s*['\"]([^'\"]+)['\"]",
            r"字段\s*['\"]([^'\"]+)['\"]\s*值",
            r"field\s*['\"]([^'\"]+)['\"]",
        ):
            for match in re.finditer(pattern, text, re.IGNORECASE):
                if match.group(1):
                    fields.add(match.group(1).strip())
    return fields


def _collect_payload_field_names(value: Any) -> set[str]:
    fields: set[str] = set()
    if isinstance(value, dict):
        for key, child in value.items():
            key_s = str(key).strip()
            if key_s:
                fields.add(key_s)
            if key_s.lower() in {"field", "field_name", "name", "key"} and isinstance(child, str):
                fields.add(child.strip())
            fields.update(_collect_payload_field_names(child))
    elif isinstance(value, list):
        for child in value:
            fields.update(_collect_payload_field_names(child))
    return {f for f in fields if f}


def _payload_field_names(failure: dict) -> set[str]:
    fields: set[str] = set()
    for call in _api_calls(failure):
        data = call.get("resp_data") if isinstance(call.get("resp_data"), dict) else {}
        fields.update(_collect_payload_field_names(data))
    return fields


def _has_test_script_field_alias_mismatch(failure: dict) -> bool:
    asserted = _extract_asserted_field_names(failure)
    if not asserted or not _has_target_payload_received(failure):
        return False
    payload_fields = _payload_field_names(failure)
    if not payload_fields:
        return False
    payload_l = {f.lower() for f in payload_fields}
    for field in asserted:
        field_l = field.lower()
        if field_l in payload_l:
            continue
        aliases = FIELD_ALIAS_EQUIVALENTS.get(field_l, set())
        if aliases and any(alias.lower() in payload_l for alias in aliases):
            return True
    return False


def _test_script_field_alias_reason(failure: dict) -> str:
    asserted = sorted(_extract_asserted_field_names(failure))
    payload_fields = sorted(_payload_field_names(failure))
    return (
        "已收到目标 payload，但失败点为字段存在/取值断言；"
        f"BDD 断言字段={asserted or ['unknown']}，TL_MQTT 解析字段包含={payload_fields[:20]}，"
        "命中业务字段别名不一致，责任归测试脚本/解析适配而非 app 代码"
    )


def _has_log_extract_only_failure(failure: dict) -> bool:
    text_l = evidence_text(failure).lower()
    script_terms = ("正则", "regex", "pattern", "未匹配", "提取失败", "extract", "mqtt_config", "asr 日志")
    return any(term in text_l for term in script_terms) and not (_has_downlink_command(failure) or _has_wait_msg_expectation(failure) or bool(failure.get("cmd_hex")))


def _has_param_query_no_reply(failure: dict) -> bool:
    saw_param_query = False
    saw_expected_getinfo = False
    no_reply = False
    empty_getinfo_logs = False
    for call in _api_calls(failure):
        path = str(call.get("path") or "").lower()
        req = call.get("req") or {}
        msg = _api_response_text(call)
        data = call.get("resp_data") if isinstance(call.get("resp_data"), dict) else {}
        if "param_query" in path:
            saw_param_query = True
            saw_expected_getinfo = req.get("expected_msg_type") == "N_SET_GETINFO" or "n_set_getinfo" in msg
            no_reply = (
                "data_null_reason" in msg and "timeout" in msg
            ) or data.get("reply_msg_type") is None or data.get("reply_raw_hex") is None
        if "/logs" in path and (req.get("msg_type") == "N_SET_GETINFO" or "n_set_getinfo" in msg):
            logs = data.get("logs") if isinstance(data, dict) else None
            empty_getinfo_logs = logs == [] or data.get("count") == 0
    return saw_param_query and saw_expected_getinfo and no_reply and empty_getinfo_logs


def _has_target_payload_received(failure: dict) -> bool:
    for call in _api_calls(failure):
        data = call.get("resp_data") if isinstance(call.get("resp_data"), dict) else {}
        if data.get("reply_msg_type") or data.get("reply_raw_hex"):
            return True
        if data.get("msg_type") and (data.get("raw_hex") or data.get("parse_success") is True or isinstance(data.get("fields"), dict)):
            return True
        logs = data.get("logs")
        if isinstance(logs, list) and len(logs) > 0:
            return True
    return False


def _has_platform_observed_device_output(failure: dict) -> bool:
    return _has_target_payload_received(failure)


def _has_device_side_receive_proven(failure: dict) -> bool:
    text_l = evidence_text(failure).lower()
    if any(term in text_l for term in (
        "收到下行", "设备收到", "mqtt recv", "mqtt receive", "rx topic", "进入命令分发",
        "命令分发", "device received", "recv downlink", "handle n_set_get", "dispatch cmd",
    )):
        return True
    asr = (failure.get("evidence") or {}).get("device_asr") or {}
    if asr.get("available") and any(term in str(asr.get("slice") or "").lower() for term in ("recv", "receive", "downlink", "tl_s/", "cmd")):
        return True
    return False


def _has_downlink_only_no_reply(failure: dict) -> bool:
    if not (_has_downlink_command(failure) or _has_wait_msg_expectation(failure) or bool(failure.get("cmd_hex"))):
        return False
    if _has_target_payload_received(failure):
        return False
    text_l = evidence_text(failure).lower()
    signature = str(failure.get("error_signature") or "")
    timeout_seen = "TIMEOUT_NO_MSG" in signature or any(term in text_l for term in ("timeout", "no valid", "等待设备上报", "data_null_reason", "未收到"))
    if timeout_seen:
        return True
    for call in _api_calls(failure):
        data = call.get("resp_data") if isinstance(call.get("resp_data"), dict) else {}
        logs = data.get("logs")
        if data.get("data_null_reason") == "timeout" or logs == []:
            return True
    return False


def _has_transport_failure(failure: dict) -> bool:
    text_l = evidence_text(failure).lower()
    transport_terms = (
        "device offline", "not online", "connection refused", "connect failed",
        "network unreachable", "mqtt offline", "service unavailable", "http_status 5",
        "设备离线", "设备未连接", "连接失败", "网络不可达", "工具异常", "服务不可用",
    )
    return any(term in text_l for term in transport_terms)


def _report_hints(failure: dict) -> dict[str, bool]:
    report = failure.get("def_report") or (failure.get("evidence") or {}).get("def_report_sections") or {}
    return report.get("classification_hints") or {}


def _has_successful_downlink_result(failure: dict) -> bool:
    for call in _api_calls(failure):
        path = str(call.get("path") or "").lower()
        req = call.get("req") or {}
        if not ("/cmd" in path or "param_query" in path or req.get("cmd_hex") or req.get("expected_msg_type")):
            continue
        data = call.get("resp_data") if isinstance(call.get("resp_data"), dict) else {}
        downlink_result = data.get("downlink_result") if isinstance(data.get("downlink_result"), dict) else {}
        if data.get("downlink_sent") is True or downlink_result.get("success") is True:
            return True
        if "param_query" in path and call.get("resp_success") is True:
            return True
    return False


def _has_http_error(failure: dict) -> bool:
    return any(isinstance(call.get("http_status"), int) and call.get("http_status") >= 400 for call in _api_calls(failure))


def _has_app_code_no_upload_evidence(failure: dict) -> bool:
    hints = _report_hints(failure)
    device_online = _has_successful_device_online(failure) or hints.get("mentions_device_online") is True
    downlink_sent = _has_downlink_command(failure) or _has_successful_downlink_result(failure) or hints.get("mentions_downlink_sent") is True
    no_target_upload = _has_downlink_only_no_reply(failure) or _has_param_query_no_reply(failure) or hints.get("mentions_no_target_upload") is True
    platform_ok = not (
        _has_failed_downlink_api(failure)
        or _has_transport_failure(failure)
        or _has_http_error(failure)
        or _has_device_info_disconnect_inconsistent(failure)
        or hints.get("mentions_test_env") is True
    )
    report_points_to_app = hints.get("mentions_app_code") is True
    return device_online and downlink_sent and no_target_upload and platform_ok and report_points_to_app


def _has_retest_blocking_evidence_gap(failure: dict) -> bool:
    """True when per-DEF evidence is missing or proves a transport/precondition failure."""
    calls = _api_calls(failure)
    if not calls:
        return True
    if _has_target_payload_received(failure) or _has_device_side_receive_proven(failure):
        return False
    return _has_failed_downlink_api(failure)


def classify_failure(failure: dict, trace_status: str) -> dict:
    """按证据优先级输出四类根因、置信度和判定依据。

    判定原则：timeout 不是 environment 的充分条件。若设备在线、下行命令已发出、
    且等待的是明确 msg_type/cmd_hex 对应上报，则属于协议交互闭环失败，优先归 protocol。
    """
    text = evidence_text(failure)
    text_l = text.lower()
    signature = str(failure.get("error_signature") or "")
    has_cmd = bool(failure.get("cmd_hex")) or _has_downlink_command(failure)
    has_wait_msg = _has_wait_msg_expectation(failure)
    device_online = _has_successful_device_online(failure)
    transport_failed = _has_transport_failure(failure)
    has_protocol_terms = any(term in text_l for term in (
        "protocol", "协议", "msg_type", "cmd_hex", "field", "crc", "payload", "tlv", "hex", "报文",
        "iot_ability", "status", "bms_tlvinfo", "bms_serialinfo", "gps", "tpms", "ota", "direct_cmd", "guarded",
    ))
    has_value_assert = _has_payload_assertion_failure(failure)
    has_spec_gap = any(term in text_l for term in (
        "spec mismatch", "需求冲突", "协议冲突", "不一致", "需求缺失", "验收标准不清", "ambiguous",
    ))

    target_payload_received = _has_target_payload_received(failure)
    device_side_receive_proven = _has_device_side_receive_proven(failure)
    platform_output_observed = _has_platform_observed_device_output(failure)
    downlink_only_no_reply = _has_downlink_only_no_reply(failure)
    boundary = (failure.get("evidence") or {}).get("execution_boundary") or {}
    signals = {
        "device_online_confirmed": device_online,
        "downlink_command_observed": _has_downlink_command(failure),
        "wait_msg_expectation_observed": has_wait_msg,
        "cmd_hex_present": bool(failure.get("cmd_hex")),
        "transport_failure_observed": transport_failed,
        "failed_downlink_api": _has_failed_downlink_api(failure),
        "device_asr_available": _is_device_asr_available(failure),
        "protocol_check_available": _is_protocol_check_available(failure),
        "evidence_gap_requires_retest": _has_retest_blocking_evidence_gap(failure),
        "device_info_disconnect_inconsistent": _has_device_info_disconnect_inconsistent(failure),
        "param_query_no_reply": _has_param_query_no_reply(failure),
        "target_payload_received": target_payload_received,
        "device_side_receive_proven": device_side_receive_proven,
        "platform_observed_device_output": platform_output_observed,
        "downlink_only_no_reply": downlink_only_no_reply,
        "app_code_no_upload_evidence": _has_app_code_no_upload_evidence(failure),
        "test_script_field_alias_mismatch": _has_test_script_field_alias_mismatch(failure),
        "stopped_before_business_verification": _failure_stopped_before_business_verification(failure),
        "failure_phase": boundary.get("failure_phase", "unknown"),
        "first_failed_step": boundary.get("failing_step_name"),
        "entered_business_verification": boundary.get("failure_phase") == "assertion",
        "protocol_source_required": (has_cmd or has_wait_msg or has_protocol_terms),
        "protocol_terms_observed": has_protocol_terms,
        "value_assertion_observed": has_value_assert,
        "spec_gap_observed": has_spec_gap,
        "trace_status": trace_status,
    }

    if _has_device_info_disconnect_inconsistent(failure):
        return {
            "target_root_cause": "测试环境问题",
            "confidence": "high",
            "reason": "feature 执行在强制断开步骤失败，device_info 显示在线但 disconnect_device/broker 返回设备未连接，未进入 30 秒重连和 STATUS 业务验证",
            "signals": signals,
            "recommended_next_action": "先校准 TL_MQTT 平台在线态、broker client_id、disconnect_device 默认 IMEI 与 last_seen/new message 时间差后复测；复测仍失败再转编码定位",
        }

    if _has_retest_blocking_evidence_gap(failure):
        return {
            "target_root_cause": "测试环境问题",
            "confidence": "high" if _has_failed_downlink_api(failure) else "medium",
            "reason": "auto-test 失败时 def 级证据链不完整或平台下行前置失败：缺少本 DEF 的 api_calls/assertions，或 API 证据证明下行未发出/设备未连接，无法支持代码归因",
            "signals": signals,
            "recommended_next_action": "先修复 auto-test 日志采集和平台下行证据链，补齐 device_asr.log、protocol_check.log、api_calls 失败原因后复测；复测仍能证明设备收到下行但不上报时再转 app_code",
        }

    if _has_test_script_field_alias_mismatch(failure):
        return {
            "target_root_cause": "协议/字段问题",
            "confidence": "high",
            "reason": _test_script_field_alias_reason(failure),
            "signals": {**signals, "test_script_field_alias_mismatch": True},
            "recommended_next_action": "发起 sqt_script_gen/test_script 修复：补充字段别名映射或脚本解析适配后复测，不进入 app-coding",
        }

    if _has_app_code_no_upload_evidence(failure):
        return {
            "target_root_cause": "协议/字段问题",
            "confidence": "high" if "app_src" in text_l else "medium",
            "reason": "设备在线且 MCP/平台下行已发出或成功，但目标 msg_type/N_SET_GETINFO 未上报；def report §5/trace feedback 指向 app 侧命令处理或上报链路未产生输出",
            "signals": signals,
            "recommended_next_action": "进入 app-coding：检查 MQTT 下行解析、命令分发、业务响应触发和目标 msg_type/N_SET_GETINFO 上报组包",
        }

    if _has_param_query_no_reply(failure):
        return {
            "target_root_cause": "协议/字段问题",
            "confidence": "high" if device_online else "medium",
            "reason": "TL_S/N_SET_GET 参数查询已下发，但 15s 内未收到 TL_A/N_SET_GETINFO，且报文日志为空；当前是协议交互闭环未形成，不是已收到响应后的字段缺失",
            "signals": signals,
            "recommended_next_action": "补设备侧 MQTT 收包、N_SET_GET 分发、配置读取和 N_SET_GETINFO 上报日志；确认设备收到但不回再转 app_code，确认未收到则查平台/broker/topic/连接态",
        }

    if downlink_only_no_reply and not _has_param_query_no_reply(failure):
        return {
            "target_root_cause": "协议/字段问题",
            "confidence": "high" if device_online else "medium",
            "reason": "平台已下发或已进入等待目标 msg_type，但未观测到 reply_msg_type/reply_raw_hex/目标日志；当前是协议交互闭环未形成，不是字段缺失或字段映射错误",
            "signals": signals,
            "recommended_next_action": "补设备侧 MQTT 收包、命令分发和目标上报日志；确认设备收到但不回再转 app_code，确认未收到则查平台/broker/topic/连接态",
        }

    if has_spec_gap:
        return {
            "target_root_cause": "需求/协议歧义",
            "confidence": "high",
            "reason": "证据出现需求/协议冲突、缺失或验收标准不清信号，应先澄清上游定义",
            "signals": signals,
            "recommended_next_action": "发起上游反馈，澄清需求/协议期望后再决定是否修改代码",
        }

    if transport_failed or (not device_online and "TIMEOUT" in signature and not has_cmd):
        return {
            "target_root_cause": "测试环境问题",
            "confidence": "medium" if transport_failed else "low",
            "reason": "失败证据指向设备在线/网络/服务可达性问题，未形成稳定协议闭环证据",
            "signals": signals,
            "recommended_next_action": "先复测环境、设备在线状态、网络和测试工具链，再进入代码修复",
        }

    if device_online and (has_cmd or has_wait_msg) and has_value_assert and target_payload_received:
        return {
            "target_root_cause": "协议/字段问题",
            "confidence": "high",
            "reason": "已收到目标 payload，且字段存在性、字段映射、状态或数值断言失败，进入协议字段/实现定位",
            "signals": signals,
            "recommended_next_action": "进入模块实现定位：检查协议字段映射、业务数据模型、状态刷新和 MQTT 上报组包",
        }

    if _has_log_extract_only_failure(failure):
        return {
            "target_root_cause": "业务逻辑问题",
            "confidence": "low",
            "reason": "失败集中在日志提取/正则/日志窗口，未形成明确协议 payload 或字段断言证据",
            "signals": signals,
            "recommended_next_action": "先修复或复核测试脚本提取规则；必要时补充日志可观测性证据后再转编码定位",
        }

    if signature.startswith("PROTOCOL_PARSE_ERR") or ("TIMEOUT_NO_MSG" in signature and has_cmd and has_wait_msg) or has_protocol_terms:
        confidence = "high" if device_online and has_cmd and has_wait_msg else "medium"
        next_action = "先闭合协议链路：确认命令字、msg_type、上下行时序和模块归属；补设备侧收包/上报证据后再决定是否进入模块实现定位"
        if target_payload_received or device_side_receive_proven:
            next_action = "进入模块实现定位：检查命令字、msg_type、上下行时序、响应触发和 MQTT 上报组包"
        return {
            "target_root_cause": "协议/字段问题",
            "confidence": confidence,
            "reason": "存在明确 cmd_hex/msg_type/协议期望，失败点是协议交互闭环或解析异常；责任归属需由 payload/设备侧证据决定",
            "signals": signals,
            "recommended_next_action": next_action,
        }

    if trace_status == "missing" or not (failure.get("trace_chain") or {}).get("derived_requirements"):
        return {
            "target_root_cause": "需求/协议歧义",
            "confidence": "medium",
            "reason": "缺少可用需求/协议追溯，无法证明测试期望来自已批准需求",
            "signals": signals,
            "recommended_next_action": "补齐需求/SWR/协议锚点，确认测试期望有效性",
        }

    if has_value_assert:
        root = "协议/字段问题" if target_payload_received else "业务逻辑问题"
        reason = "已收到目标 payload 后出现期望值与实际值不一致，进入协议字段或实现逻辑定位" if target_payload_received else "证据表现为期望值与实际值不一致，但尚未证明目标 payload 已形成，需先补证据再判定实现问题"
        return {
            "target_root_cause": root,
            "confidence": "medium",
            "reason": reason,
            "signals": signals,
            "recommended_next_action": "定位候选模块目录，检查条件判断、状态机和字段转换逻辑" if target_payload_received else "补 reply_raw_hex/目标日志/protocol_check 后复核是否为字段或实现逻辑问题",
        }

    return {
        "target_root_cause": "需求/协议歧义" if trace_status != "complete" else "业务逻辑问题",
        "confidence": "low",
        "reason": "未发现明确协议/环境/需求歧义证据，且缺少足够设备侧证据，需补充日志和协议锚点后复核分类",
        "signals": signals,
        "recommended_next_action": "补充日志和模块定位证据后复核分类",
    }


def classify_responsibility_class(failure: dict, target_root_cause: str, trace_status: str) -> dict:
    text = evidence_text(failure)
    text_l = text.lower()
    title = str(failure.get("title") or "")
    has_value_assert = _has_payload_assertion_failure(failure)
    target_payload_received = _has_target_payload_received(failure)
    device_side_receive_proven = _has_device_side_receive_proven(failure)
    platform_output_observed = _has_platform_observed_device_output(failure)
    downlink_only_no_reply = _has_downlink_only_no_reply(failure)
    app_evidence_ready = device_side_receive_proven or platform_output_observed
    failure_phase = ((failure.get("evidence") or {}).get("execution_boundary") or {}).get("failure_phase")
    has_script_signal = any(term in text_l for term in (
        "正则", "regex", "pattern", "未匹配", "提取失败", "extract", "parse json", "parser", "assertions.json", "after_ts",
    ))
    has_env_signal = _has_transport_failure(failure) or any(term in text_l for term in (
        "设备未连接", "device not connected", "device offline", "not online", "串口", "serial", "asr 日志缺失", "日志缺失",
        "http 400", "http 500", "service unavailable", "网络不可达", "连接失败",
    ))
    has_case_signal = any(term in text_l for term in (
        "需求冲突", "协议冲突", "验收标准不清", "期望无法", "expected mismatch", "spec mismatch", "ambiguous",
    ))

    if _has_device_info_disconnect_inconsistent(failure) or failure_phase == "precondition":
        return {"class": "测试环境", "confidence": "high", "reason": "feature 未执行到重连后下行和 STATUS 验证；device_info 在线态与 disconnect_device/broker 当前连接态冲突，优先按测试平台/连接池状态不一致复测"}
    if _has_retest_blocking_evidence_gap(failure):
        return {"class": "测试环境", "confidence": "high" if _has_failed_downlink_api(failure) else "medium", "reason": "def 级 api_calls/assertions 缺失，或 API 证据证明下行未发出/设备未连接；当前只能判为测试环境/证据链问题，需补本 DEF 证据后复测"}
    if _has_test_script_field_alias_mismatch(failure):
        return {"class": "测试脚本", "confidence": "high", "reason": _test_script_field_alias_reason(failure)}
    if _has_app_code_no_upload_evidence(failure):
        return {"class": "编码修复", "confidence": "high" if "app_src" in text_l else "medium", "reason": "设备在线且 MCP/平台下行已发出或成功，但目标 msg_type/N_SET_GETINFO 未上报；def report §5/trace feedback 指向 app 侧命令处理或上报链路，进入编码修复"}
    if _has_param_query_no_reply(failure):
        return {"class": "待确定", "confidence": "medium", "reason": "参数查询 TL_S/N_SET_GET 已下发但未收到 N_SET_GETINFO；缺少设备侧收包/分发/上报证据，保持 uncertain，禁止直接派发 app_code"}
    if downlink_only_no_reply:
        return {"class": "待确定", "confidence": "medium", "reason": "仅证明平台下行或等待目标 msg_type，未观测到 reply_msg_type/reply_raw_hex/目标日志；目标 payload 未形成，禁止按字段缺失或 app_code 处理"}
    if has_env_signal:
        return {"class": "测试环境", "confidence": "high" if _has_transport_failure(failure) else "medium", "reason": "证据指向设备在线、网络、平台接口、日志采集或外部依赖异常，应先按测试环境问题复测"}
    if has_case_signal or target_root_cause == "需求/协议歧义" or trace_status in {"partial", "missing"}:
        return {"class": "测试用例", "confidence": "medium", "reason": "测试期望、需求/协议依据或追溯链存在不确定性，应先反馈测试用例/需求口径"}
    if has_script_signal and not target_payload_received:
        return {"class": "测试脚本", "confidence": "medium", "reason": "失败集中在日志/字段提取、正则、parser 或等待窗口，且未形成目标 payload，优先按测试脚本问题处理"}
    if app_evidence_ready and (has_value_assert or target_root_cause in {"协议/字段问题", "业务逻辑问题"}):
        return {"class": "编码修复", "confidence": "high" if target_payload_received and has_value_assert else "medium", "reason": "已证明设备收到输入或平台收到设备输出，失败发生在设备处理/输出内容，可进入编码修复"}
    if "keepalive" in title.lower() or "心跳" in title:
        return {"class": "待确定", "confidence": "low", "reason": "当前证据可能是日志可观测性、脚本匹配或实现问题，需补充真实配置/日志证据后再分流"}
    return {"class": "待确定", "confidence": "low", "reason": "现有证据不足以区分测试资产、测试环境或编码实现问题，需要人工 triage"}


def classify_target_root_cause(failure: dict, trace_status: str) -> str:
    return classify_failure(failure, trace_status)["target_root_cause"]


def build_requirement_impact(failure: dict, target_root_cause: str, trace_status: str) -> dict:
    text_l = evidence_text(failure).lower()
    if any(term in text_l for term in ("stale", "spec mismatch", "需求冲突", "不一致", "过期", "冲突")):
        action = "stale"
        reason = "证据中出现需求/规格不一致或 stale 信号"
    elif target_root_cause == "需求/协议歧义":
        action = "review_required"
        reason = "根因分类为需求歧义，需要上游需求评审"
    elif target_root_cause == "协议/字段问题" and trace_status != "complete":
        action = "review_required"
        reason = "协议相关缺陷追溯链未完整闭合，需要确认需求/协议锚点"
    else:
        action = "none"
        reason = "未识别到需求 stale 或 review_required 信号"
    return {
        "action": action,
        "reason": reason,
        "upstream_stage": "swe_analysis" if action != "none" else "none",
        "feedback_candidate_required": action != "none",
        "feedback_command_hint": "/yxspec-feedback create ..." if action != "none" else "none",
    }


def build_ci_regression_seed(failure: dict, target_root_cause: str) -> tuple[str, str, list[str]]:
    tc_id = failure.get("tc_id") or ""
    asr = (failure.get("evidence") or {}).get("device_asr") or {}
    if target_root_cause == "测试环境问题" and not asr.get("available", False):
        return "not_required", "疑似环境/日志采集问题，需人工确认后再纳入 ci", [tc_id] if tc_id else []
    return "required", "自动化失败用例可复现，修复验证通过后应纳入 ci 回归候选", [tc_id] if tc_id else []


def closure_evidence_seed() -> dict:
    return {
        "fix_evidence": "tbd — 待缺陷修复阶段补充",
        "verification_evidence": "tbd — 待回归验证阶段补充",
        "close_condition": "失败 tc 重新执行通过，且关联 ci 回归集通过",
    }


def non_def_reason(status: str) -> str:
    status_l = (status or "").lower()
    if status_l in {"passed", "pass"}:
        return "用例通过，不生成 DEF"
    if status_l in {"skipped", "skip"}:
        return "用例跳过，未形成 failed/errored 缺陷实例"
    if status_l in {"untested", "undefined", "manual"}:
        return "未执行或手工用例状态，需单独评估，不进入自动 DEF 计数"
    return "状态不是 failed/errored，不纳入本批正式 DEF"


def build_non_def_cases(cases_all: list[dict]) -> list[dict]:
    out: list[dict] = []
    for case in cases_all:
        status = case.get("status") or "unknown"
        if status in VALID_FAILURE_STATUS:
            continue
        out.append({
            "tc_id": case.get("tc_id") or case.get("case_id") or "",
            "tc_dir_name": case.get("tc_dir_name") or case.get("log_dir") or "",
            "status": status,
            "title": clean_case_title(case.get("title")),
            "reason": non_def_reason(str(status)),
        })
    return out


def enrich_failure_for_feedback(failure: dict, sys_req_index: list[dict] | None = None) -> None:
    primary_module = select_primary_module(failure.get("candidate_modules") or [])
    sys_req_matches = infer_sys_req_matches(failure, sys_req_index or [])
    failure["primary_module"] = primary_module
    failure["sys_req_matches"] = sys_req_matches
    trace_chain = build_trace_chain(failure, primary_module, sys_req_matches)
    trace_status, trace_gap_reason = classify_trace_status(trace_chain)
    failure["trace_chain"] = trace_chain
    failure["trace_status"] = trace_status
    failure["trace_gap_reason"] = trace_gap_reason
    classification = classify_failure(failure, trace_status)
    root = classification["target_root_cause"]
    failure["target_root_cause"] = root
    failure["root_cause_confidence"] = classification["confidence"]
    failure["root_cause_reason"] = classification["reason"]
    failure["root_cause_signals"] = classification["signals"]
    failure["recommended_next_action"] = classification["recommended_next_action"]
    responsibility = classify_responsibility_class(failure, root, trace_status)
    failure["responsibility_class"] = responsibility["class"]
    failure["responsibility_confidence"] = responsibility["confidence"]
    failure["responsibility_reason"] = responsibility["reason"]
    failure["module_path"] = infer_module_path(failure, primary_module, responsibility["class"])
    trace_chain["module_path"] = failure["module_path"]
    failure["requirement_impact"] = build_requirement_impact(failure, root, trace_status)
    ci_required, _ci_reason, regression_tcs = build_ci_regression_seed(failure, root)
    failure["ci_regression_required"] = ci_required
    failure["regression_tcs"] = regression_tcs
    failure["closure_evidence"] = closure_evidence_seed()
    failure["module_responsibility"] = primary_module.get("responsibility") or TBD
    failure["derived_requirements"] = primary_module.get("parent_req_ids") or []
    failure.update(build_classification_evidence_fields(failure))
    # §11.5 标签分流：@known-fail 预期失败 / @manual 手动排除（不进阻塞修复/自动化分母）
    _tags = set(failure.get("tags") or [])
    failure["expected_failure"] = "known-fail" in _tags
    failure["manual_excluded"] = "manual" in _tags


# test_priority_rank / compute_severity_from_tags 定义于本文件顶部


def merge_candidate_modules(failures: list[dict]) -> list[dict]:
    acc: dict[str, dict] = {}
    for failure in failures:
        for module in failure.get("candidate_modules") or []:
            mid = module.get("module_id") or "mod-unknown"
            entry = acc.setdefault(mid, {**module, "hit_terms": [], "score": 0.0})
            entry["score"] += float(module.get("score") or 0.0)
            if module.get("module_path"):
                entry["module_path"] = module.get("module_path")
            for term in module.get("hit_terms") or []:
                if term not in entry["hit_terms"]:
                    entry["hit_terms"].append(term)
    results = list(acc.values())
    results.sort(key=lambda item: item.get("score") or 0.0, reverse=True)
    for item in results:
        item["score"] = round(float(item.get("score") or 0.0), 3)
        item["module_path"] = item.get("module_path") or infer_module_path_from_candidate(item)
        item["hit_terms"] = sorted(item.get("hit_terms") or [])
    return results


def combine_trace_status(statuses: list[str]) -> str:
    if not statuses:
        return "missing"
    if all(s == "complete" for s in statuses):
        return "complete"
    if any(s in ("complete", "partial") for s in statuses):
        return "partial"
    return "missing"


def choose_root(roots: list[str]) -> str:
    if not roots:
        return "requirement_ambiguous"
    counts = Counter(roots)
    for preferred in ("protocol", "requirement_ambiguous", "logic", "environment"):
        if counts.get(preferred):
            return preferred
    return roots[0]


def choose_impact(impacts: list[dict]) -> dict:
    actions = [impact.get("action") for impact in impacts if impact]
    if "stale" in actions:
        return {"action": "stale", "reason": "cluster 内至少一个缺陷要求需求 stale 标记", "feedback_candidate_required": True, "feedback_command_hint": "/yxspec-feedback create ..."}
    if "review_required" in actions:
        return {"action": "review_required", "reason": "cluster 内至少一个缺陷要求需求评审", "feedback_candidate_required": True, "feedback_command_hint": "/yxspec-feedback create ..."}
    return {"action": "none", "reason": "cluster 内未识别到需求影响", "feedback_candidate_required": False, "feedback_command_hint": "none"}


def enrich_clusters(clusters: list[dict], failures: list[dict]) -> None:
    """Clusters are summary-only hints. Per-DEF classification fields live on defects[]/failures[] only.
    cluster_failures() already writes the 5 consumed fields: cluster_id, tc_ids, common_signature_prefix,
    involved_msg_types, child_def_ids. No additional enrichment needed downstream."""
    pass


def build_classification_evidence_fields(failure: dict) -> dict:
    signals = failure.get("root_cause_signals") or {}
    return {
        "payload_status": "received" if signals.get("target_payload_received") else ("not_received" if signals.get("downlink_only_no_reply") else "unknown"),
        "device_proof_status": "device_receive_proven" if signals.get("device_side_receive_proven") else ("platform_output_observed" if signals.get("platform_observed_device_output") else "missing_device_side_evidence"),
        "classification_basis": build_def_log_classification_basis(failure),
    }


def _clean_inline(text: Any, limit: int = 160) -> str:
    raw = str(text or "").replace("\r", " ").replace("\n", " ").replace("|", "/")
    raw = re.sub(r"\s+", " ", raw).strip()
    return raw[:limit] + ("…" if len(raw) > limit else "")


def build_def_log_classification_basis(failure: dict) -> str:
    """Build concise per-DEF classification evidence from api_calls/assertions.

    The SQT-DR table must help triage quickly. Do not paste most of the log;
    summarize only: precondition result, key failed/timeout API result, skipped
    follow-up feature steps, and the routing conclusion.
    """
    ev = failure.get("evidence") or {}
    calls = ev.get("api_calls") or []
    assertions = ev.get("assertions") or []
    boundary = ev.get("execution_boundary") or {}
    signals = failure.get("root_cause_signals") or {}

    online_ok = any(
        "device_info" in str(c.get("path") or "").lower() and c.get("resp_success") is True
        for c in calls
    ) or any("设备在线" in str(st.get("name") or "") and st.get("status") not in (20, 21) for st in assertions)

    key_call = None
    for c in calls:
        path = str(c.get("path") or "").lower()
        if any(x in path for x in ("disconnect_device", "/cmd", "param_query", "wait_msg")):
            key_call = c
            if c.get("resp_success") is False:
                break

    wait_call = next((c for c in calls if "wait_msg" in str(c.get("path") or "").lower()), None)
    failed_assert = next((st for st in assertions if st.get("status") in (20, 21)), None)
    pending = [str(step.get("name") or "") for step in boundary.get("pending_scenario_steps") or [] if step.get("name")]

    parts: list[str] = []
    if online_ok:
        parts.append("获取设备信息/在线前置成功")
    elif calls or assertions:
        parts.append("未确认设备在线前置成功")
    else:
        parts.append("本 DEF 缺少 api_calls/assertions 结构化证据")

    if signals.get("device_info_disconnect_inconsistent"):
        parts.append("强制断开接口返回设备未连接/HTTP 400，断开动作未成功")
    elif signals.get("param_query_no_reply"):
        query_name = _extract_param_query_name(calls, assertions)
        parts.append(f"参数查询 {query_name or 'N_SET_GET'} 已下发，但未收到 N_SET_GETINFO 响应")
        if signals.get("app_code_no_upload_evidence"):
            parts.append("def report §5/trace feedback 指向 app 侧参数处理或 N_SET_GETINFO 上报链路未产生输出")
    elif signals.get("downlink_only_no_reply"):
        cmd_hex = _extract_cmd_hex_from_failure(failure, calls, assertions)
        msg_type = _extract_expected_msg_type(failure, calls, assertions)
        sent = _downlink_sent_summary(calls)
        parts.append(f"下行指令 {cmd_hex or 'cmd'} {sent}，但未收到 {msg_type or '目标 msg_type'} 上报")
        if signals.get("app_code_no_upload_evidence"):
            parts.append("def report §5/trace feedback 指向 app 侧命令处理或目标上报链路未产生输出")
    elif key_call:
        path = _clean_inline(key_call.get("path"), 60)
        success = key_call.get("resp_success")
        msg = _clean_inline(key_call.get("resp_message"), 80)
        parts.append(f"关键接口 {path} success={success}{('，' + msg) if msg else ''}")

    if wait_call and not signals.get("param_query_no_reply"):
        data = wait_call.get("resp_data") if isinstance(wait_call.get("resp_data"), dict) else {}
        msg_type = data.get("reply_msg_type") or _extract_expected_msg_type(failure, calls, assertions)
        parts.append(f"wait_msg 超时，reply_msg_type/reply_raw_hex 为空{('（目标 ' + str(msg_type) + '）') if msg_type else ''}")

    if failed_assert:
        parts.append(f"失败断言：{_clean_inline(failed_assert.get('name'), 80)}")

    if pending:
        parts.append("后续步骤未执行：" + "、".join(_clean_inline(p, 32) for p in pending[:3]))

    parts.append(_concise_route_conclusion(failure, signals))
    return "；".join(parts)


def _concise_route_conclusion(failure: dict, signals: dict) -> str:
    resp = failure.get("responsibility_class") or "uncertain"
    root = failure.get("target_root_cause") or "logic"
    if signals.get("device_info_disconnect_inconsistent"):
        reason = "先复测平台在线态与 broker 连接态"
    elif signals.get("app_code_no_upload_evidence"):
        reason = "report 指向 app 侧命令处理/上报链路未产生目标输出，进入代码定位"
    elif signals.get("param_query_no_reply"):
        reason = "需补设备侧参数查询收包/分发/N_SET_GETINFO上报证据"
    elif signals.get("downlink_only_no_reply"):
        reason = "需补设备侧收包/命令分发/目标上报证据"
    elif resp == "app_code":
        reason = "可进入代码定位"
    elif resp == "test_env":
        reason = "先环境复测或补齐平台前置证据"
    else:
        reason = "证据不足，先补证据再分流"
    return f"结论：{resp}/{root}，{reason}"


def _extract_cmd_hex_from_failure(failure: dict, calls: list[dict], assertions: list[dict]) -> str | None:
    if failure.get("cmd_hex"):
        return str(failure.get("cmd_hex"))
    for call in calls:
        req = call.get("req") if isinstance(call.get("req"), dict) else {}
        if req.get("cmd_hex"):
            return str(req.get("cmd_hex"))
    text = " ".join(str(st.get("name") or "") for st in assertions)
    m = CMD_HEX_RE.search(text)
    return m.group(1) if m else None


def _extract_expected_msg_type(failure: dict, calls: list[dict], assertions: list[dict]) -> str | None:
    for call in calls:
        req = call.get("req") if isinstance(call.get("req"), dict) else {}
        if req.get("expected_msg_type"):
            return str(req.get("expected_msg_type"))
        if req.get("msg_type"):
            return str(req.get("msg_type"))
        data = call.get("resp_data") if isinstance(call.get("resp_data"), dict) else {}
        if data.get("expected_msg_type"):
            return str(data.get("expected_msg_type"))
    text = " ".join([str(failure.get("error") or "")] + [str(st.get("name") or "") for st in assertions])
    m = MSG_TYPE_RE.search(text)
    if m:
        return m.group(1)
    m = re.search(r"no valid\s+([A-Za-z_][A-Za-z0-9_]*)", text)
    return m.group(1) if m else None


def _extract_param_query_name(calls: list[dict], assertions: list[dict]) -> str | None:
    for call in calls:
        if "param_query" not in str(call.get("path") or "").lower():
            continue
        req = call.get("req") if isinstance(call.get("req"), dict) else {}
        for key in ("name", "param", "param_name", "item", "field"):
            if req.get(key):
                return str(req.get(key))
        if req:
            for value in req.values():
                if isinstance(value, str) and value:
                    return value
    text = " ".join(str(st.get("name") or "") for st in assertions)
    m = re.search(r"[\"']([^\"']+)[\"']", text)
    return m.group(1) if m else None


def _downlink_sent_summary(calls: list[dict]) -> str:
    for call in calls:
        path = str(call.get("path") or "").lower()
        if "/cmd" not in path and "param_query" not in path:
            continue
        data = call.get("resp_data") if isinstance(call.get("resp_data"), dict) else {}
        downlink = data.get("downlink_result") if isinstance(data.get("downlink_result"), dict) else {}
        if data.get("downlink_sent") is True or downlink.get("success") is True:
            return "已下发成功"
        if call.get("resp_success") is False:
            return "下发接口返回失败"
    return "已触发"


def build_defects(failures: list[dict], clusters: list[dict]) -> list[dict]:
    """Build the canonical DEF table.

    Default contract: one failed/errored TC instance maps to exactly one DEF.
    Clusters are summary-only hints and must not create umbrella DEF records.
    """
    defects: list[dict] = []
    for failure in failures:
        evidence_fields = build_classification_evidence_fields(failure)
        defects.append({
            "def_id": failure.get("def_id"),
            "cluster_id": failure.get("cluster_id"),
            "tc_ids": [failure.get("tc_id")],
            "title": failure.get("title"),
            "status": "open",
            "severity": failure.get("severity"),
            "def_priority": failure.get("def_priority"),
            "candidate_modules": failure.get("candidate_modules") or [],
            "module_path": failure.get("module_path") or TBD,
            "responsibility_class": failure.get("responsibility_class") or "uncertain",
            "responsibility_confidence": failure.get("responsibility_confidence") or "low",
            "responsibility_reason": failure.get("responsibility_reason") or TBD,
            "trace_chain": failure.get("trace_chain") or {},
            "trace_status": failure.get("trace_status"),
            "trace_gap_reason": failure.get("trace_gap_reason"),
            "target_root_cause": failure.get("target_root_cause"),
            "requirement_impact": failure.get("requirement_impact"),
            "ci_regression_required": failure.get("ci_regression_required"),
            "regression_tcs": failure.get("regression_tcs") or [],
            "closure_evidence": failure.get("closure_evidence") or closure_evidence_seed(),
            "payload_status": evidence_fields["payload_status"],
            "device_proof_status": evidence_fields["device_proof_status"],
            "classification_basis": evidence_fields["classification_basis"],
            "evidence": failure.get("evidence") or {},
            "history": failure.get("history") or [],
            "expected_failure": failure.get("expected_failure", False),
            "manual_excluded": failure.get("manual_excluded", False),
            "tags": failure.get("tags") or [],
        })
    return defects


def build_batch_summary(failures: list[dict], clusters: list[dict], logs_dir: Path, run_info: dict, project_root: Path, asr_status: dict | None = None) -> dict:
    asr_status = asr_status or {}
    trace_counts = Counter(f.get("trace_status") for f in failures)
    root_counts = Counter(f.get("target_root_cause") for f in failures)
    impact_counts = Counter((f.get("requirement_impact") or {}).get("action") for f in failures)
    required_tc_ids = sorted({tc for f in failures if f.get("ci_regression_required") == "required" for tc in f.get("regression_tcs") or []})
    not_required_tc_ids = sorted({tc for f in failures if f.get("ci_regression_required") == "not_required" for tc in f.get("regression_tcs") or []})
    history_by_tc = {f.get("tc_id"): f.get("history") or [] for f in failures}
    responsibility_counts = Counter(f.get("responsibility_class") or "待确定" for f in failures)
    module_paths = sorted({p for f in failures for p in [f.get("module_path")] if p})
    return {
        "candidate_modules": merge_candidate_modules(failures),
        "module_paths": module_paths,
        "responsibility_distribution": {key: responsibility_counts.get(key, 0) for key in RESPONSIBILITY_VALUES},
        "evidence": {
            "run_json": rel_to_project(logs_dir / "run.json", project_root),
            "console_log": rel_to_project(logs_dir / "console.log", project_root),
            "console_log_status": slice_text_file(logs_dir / "console.log", max_lines=0),
            "device_asr_log": rel_to_project(Path(asr_status.get("path") or (logs_dir / "device_asr.log")), project_root),
            "device_asr_paths": [rel_to_project(Path(p), project_root) for p in (asr_status.get("paths") or [])],
            "failure_count": len(failures),
            "errored_count": sum(1 for f in failures if f.get("status") in ("errored", "error")),
            "failure_evidence_refs": [
                {
                    "tc_id": f.get("tc_id"),
                    "api_calls": rel_to_project(logs_dir / (f.get("tc_dir_name") or "") / "api_calls.jsonl", project_root),
                    "assertions": rel_to_project(logs_dir / (f.get("tc_dir_name") or "") / "assertions.json", project_root),
                    "protocol_check": rel_to_project(logs_dir / (f.get("tc_dir_name") or "") / "protocol_check.log", project_root),
                }
                for f in failures
            ],
        },
        "history": {
            "total_history_hits": sum(len(v) for v in history_by_tc.values()),
            "by_tc": history_by_tc,
        },
        "severity": max((f.get("severity") for f in failures), key=defect_severity_rank, default="Minor"),
        "def_priority": max((f.get("def_priority") for f in failures), key=defect_priority_rank, default="P3-Medium"),
        "trace_summary": {key: trace_counts.get(key, 0) for key in ("complete", "partial", "missing")},
        "target_root_cause_distribution": {key: root_counts.get(key, 0) for key in ROOT_CAUSE_VALUES},
        "requirement_impact_distribution": {key: impact_counts.get(key, 0) for key in IMPACT_VALUES},
        "ci_regression_plan": {
            "target_file": "project/specs/sqt-dr/sqt-dr-2026-001.md",
            "target_section": "## 6. ci 回归计划",
            "required_tc_ids": required_tc_ids,
            "not_required_tc_ids": not_required_tc_ids,
            "skipped_reason": None if required_tc_ids else "未发现可直接纳入 CI 的自动化失败用例",
        },
        "kpi_seed": {
            "def_total": len(failures),
            "trace_complete_count": trace_counts.get("complete", 0),
            "trace_partial_count": trace_counts.get("partial", 0),
            "trace_missing_count": trace_counts.get("missing", 0),
            "target_root_cause_filled_count": sum(1 for f in failures if f.get("target_root_cause") in ROOT_CAUSE_VALUES),
            "requirement_impact_filled_count": sum(1 for f in failures if (f.get("requirement_impact") or {}).get("action") in IMPACT_VALUES),
            "ci_regression_required_count": len(required_tc_ids),
            "closure_ready_count": 0,
            "clusters_count": len(clusters),
            "run_total": run_info.get("total"),
            "run_failed": run_info.get("failed"),
            "run_errored": run_info.get("errored"),
        },
    }


def build_context(args: argparse.Namespace) -> dict:
    project_root = Path(args.project_root).resolve()
    logs_dir = resolve_path(project_root, args.logs_dir)
    defect_reports_root = resolve_path(project_root, args.defect_reports_root)
    source_root = resolve_path(project_root, args.source_root)
    arch_doc = resolve_path(project_root, args.arch_doc)
    sys_req_index = load_sys_req_index(project_root, getattr(args, "sys_req_doc", None))
    tc_filter = parse_csv(args.tc)

    # ── 解析 SQT-TC Meta 表（优先级 P0/P1/P2/P3 权威来源） ──
    sqt_tc_dir = getattr(args, "sqt_tc_dir", None) or "project/specs/sqt-tc"
    tc_meta_map = parse_sqt_tc_meta(resolve_path(project_root, sqt_tc_dir))

    run_json_path = logs_dir / "run.json"
    run_data = load_json(run_json_path)
    if not run_data:
        print(f"ERROR: run.json 不存在或不可读: {run_json_path}", file=sys.stderr)
        sys.exit(1)

    cases_all = run_data.get("cases", []) or []
    imei = run_data.get("imei") or ""
    product_key = run_data.get("product_key") or ""
    for case in cases_all:
        tc_dir_name = case.get("tc_dir_name") or case.get("log_dir") or ""
        if not tc_dir_name:
            continue
        api_calls = load_jsonl(logs_dir / tc_dir_name / "api_calls.jsonl")
        for call in api_calls:
            req = call.get("req", {}) or {}
            resp = call.get("resp", {}) or {}
            data = resp.get("data") or {}
            if isinstance(data, dict):
                if not imei and data.get("imei"):
                    imei = data["imei"]
                if not product_key and data.get("product_key"):
                    product_key = data["product_key"]
            if isinstance(req, dict) and not imei and req.get("imei"):
                imei = req["imei"]
            if imei and product_key:
                break
        if imei and product_key:
            break

    run_info = {
        "run_id": run_data.get("run_id"),
        "started": run_data.get("started"),
        "finished": run_data.get("finished"),
        "duration": run_data.get("duration"),
        "imei": imei,
        "product_key": product_key,
        "total": run_data.get("total"),
        "passed": run_data.get("passed"),
        "failed": run_data.get("failed"),
        "errored": run_data.get("errored"),
        "skipped": run_data.get("skipped"),
    }

    version_info = extract_version(project_root)
    year = datetime.now().strftime("%Y")
    # next_def_seq 移到 failures 解析后分配（allocate 需 len(failures)，方案C fcntl 并发安全）
    run_asr_status = slice_device_asr(logs_dir / "device_asr.log", run_info["started"], run_info["finished"], max_lines=15)

    failures: list[dict] = []
    non_def_cases = build_non_def_cases(cases_all)
    console_log_path = logs_dir / "console.log"
    for case in cases_all:
        status = case.get("status")
        if status not in VALID_FAILURE_STATUS:
            continue
        tc_id = case.get("tc_id") or case.get("case_id") or ""
        if tc_filter and tc_id not in tc_filter:
            continue
        tc_dir_name = case.get("tc_dir_name") or case.get("log_dir") or ""
        tc_dir = logs_dir / tc_dir_name
        api_calls = load_jsonl(tc_dir / "api_calls.jsonl")
        assertions = load_json(tc_dir / "assertions.json") or []
        cmd_hex, kws = extract_probe_keywords(api_calls, assertions, clean_case_title(case.get("title")))
        candidates = probe_modules_via_subprocess(source_root, cmd_hex, kws, top=5, arch_doc=arch_doc)
        signature = extract_error_signature(case, assertions)
        history = scan_history(defect_reports_root, tc_id)
        scen = find_scenario_in_features(logs_dir, project_root / "project/tests", tc_id, tc_dir_name, clean_case_title(case.get("title")))
        console_info = slice_console(console_log_path, tc_id, max_lines=25)
        protocol_check = slice_text_file(tc_dir / "protocol_check.log", max_lines=80)
        execution_boundary = _scenario_execution_boundary(assertions, scen.get("scenario_steps") or [])
        compact_calls = []
        for call in api_calls:
            resp = call.get("resp") or {}
            compact_calls.append({
                "seq": call.get("seq"),
                "ts": call.get("ts"),
                "service": call.get("service"),
                "method": call.get("method"),
                "path": call.get("path"),
                "req": call.get("req"),
                "resp_success": resp.get("success"),
                "resp_message": resp.get("message"),
                "resp_data": resp.get("data") if isinstance(resp.get("data"), dict) else None,
                "resp_data_summary": _summarize_data(resp.get("data")),
                "latency_ms": call.get("latency_ms"),
                "http_status": call.get("http_status"),
            })
        failures.append({
            "tc_id": tc_id,
            "tc_dir_name": tc_dir_name,
            "status": status,
            "title": clean_case_title(case.get("title")),
            "duration": case.get("duration"),
            "error": case.get("error", ""),
            "scenario_file": scen["scenario_file"],
            "scenario_line": scen["scenario_line"],
            "scenario_name": scen.get("scenario_name", ""),
            "scenario_steps": scen.get("scenario_steps") or [],
            "tags": scen["tags"],
            "cmd_hex": cmd_hex,
            "extracted_keywords": kws,
            "evidence": {
                "console_slice": console_info.get("slice") or "",
                "console_log_status": console_info,
                "api_calls": compact_calls,
                "assertions": assertions,
                "failing_step_name": execution_boundary.get("failing_step_name"),
                "execution_boundary": execution_boundary,
                "protocol_check": protocol_check,
                "device_asr": slice_failure_device_asr(logs_dir, tc_dir_name, run_asr_status, run_info["started"], run_info["finished"], max_lines=30),
            },
            "history": history,
            "history_count": len(history),
            "candidate_modules": candidates,
            "error_signature": signature,
            "cluster_id": None,
        })

    # 分配 DEF-ID 号段（方案C）：--start-def-seq 优先（兼容旧预分配 F），否则 fcntl 锁内原子分配
    if int(getattr(args, "start_def_seq", 0) or 0):
        next_def_seq = int(args.start_def_seq)
    else:
        next_def_seq = allocate_def_seq(
            defect_reports_root, year, len(failures), run_info.get("run_id") or "unknown")

    clusters, def_id_map = cluster_failures(failures, next_def_seq)
    for failure in failures:
        # cluster_failures assigns def_id directly. Keep this fallback only for
        # compatibility with older callers; do not key by tc_id because
        # parameterized examples may repeat the same TC ID.
        failure["def_id"] = failure.get("def_id") or def_id_map.get(failure.get("tc_id", ""), "")
        attach_def_report_sections(failure, defect_reports_root, project_root)
        _suggest_severity(failure, tc_meta_map)
        enrich_failure_for_feedback(failure, sys_req_index)
    enrich_clusters(clusters, failures)
    asr_status = aggregate_asr_status_from_failures(logs_dir, failures, run_asr_status, max_lines=15)
    defects = build_defects(failures, clusters)
    batch = build_batch_summary(failures, clusters, logs_dir, run_info, project_root, asr_status)

    return {
        "generated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "run": run_info,
        "version": version_info,
        "asr_log_status": asr_status,
        "candidate_modules": batch["candidate_modules"],
        "evidence": batch["evidence"],
        "non_def_cases": non_def_cases,
        "failures": failures,
        "clusters": clusters,
        "defects": defects,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--logs-dir", required=True, help="auto_test/logs/<run_id>/ 目录")
    ap.add_argument("--project-root", default=".", help="项目根目录（含 project/ 子目录），默认 .")
    ap.add_argument("--defect-reports-root", default="project/tests/defect-reports", help="历史 defect-reports 根目录")
    ap.add_argument("--source-root", default="project/source/app_src", help="嵌入式源码根目录")
    ap.add_argument("--arch-doc", default="project/specs/sw-arch/sw-arch-tlc25-2026.md", help="SW-ARCH 文档路径，用于记录模块映射来源")
    ap.add_argument("--sys-req-doc", default="", help="SYS-REQ 文档路径，用于补齐 DEF → TC → SYS-REQ 追溯")
    ap.add_argument("--tc", default="", help="仅处理指定 TC，支持逗号分隔多个")
    ap.add_argument("--start-def-seq", type=int, default=0, help="覆盖 DEF 起始 SEQ；默认扫描历史报告自动递增")
    ap.add_argument("--sqt-tc-dir", default="project/specs/sqt-tc", help="SQT-TC 文档目录，用于读取 Meta 表优先级（P0/P1/P2/P3）")
    ap.add_argument("--sqt-tp-path", default="", help="SQT-TP 文档路径（可选，用于交叉验证优先级矩阵 §10）")
    ap.add_argument("--out", default="-", help="输出 JSON 文件路径（'-' 表 stdout）")
    ap.add_argument("--pretty", action="store_true", help="格式化 JSON 输出")
    args = ap.parse_args()

    try:
        ctx = build_context(args)
    except SystemExit:
        raise
    except Exception as e:  # noqa: BLE001
        print(f"ERROR: 构建上下文异常: {type(e).__name__}: {e}", file=sys.stderr)
        return 2

    payload = json.dumps(ctx, ensure_ascii=False, indent=2 if args.pretty else None)
    if args.out == "-":
        sys.stdout.write(payload + "\n")
    else:
        out_path = Path(args.out).resolve()
        out_path.write_text(payload + "\n", encoding="utf-8")
        print(
            f"def-ctx written: {out_path}  (failures={len(ctx['failures'])}, clusters={len(ctx['clusters'])}, defects={len(ctx['defects'])})",
            file=sys.stderr,
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
