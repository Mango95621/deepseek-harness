#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""diagnose_reset.py — minimal viable 复位诊断脚本

读取 search_log.py --check-reset 输出的 reset JSON（fw_start_count / usb_reenums / asserts 字段），
提取涉及的源文件，对工程目录下的 .c 文件做行级正则扫描，识别 5 类高危模式：

  1. stack_overflow  (HIGH)   - 局部大数组（维度 >= 1000）
  2. isr_blocking    (HIGH)   - ISR 函数内调用阻塞 API
  3. long_lock       (MEDIUM) - FreeRTOS 信号量永久等待
  4. recursion       (MEDIUM) - 函数体内直接自递归调用
  5. non_hal_malloc  (LOW)    - 非 HAL/drv 路径使用 malloc/calloc

输出双产物：
  - JSON 报告（verify command 编排器消费，含 reset_context + risky_patterns）
  - Markdown 报告（人读，含证据、定位、修复建议）

退出码：
  0 - 扫描成功（不论 risky_patterns 是否为空）
  1 - reset_json 解析失败
  2 - project-path 不存在或非目录
  3 - scope 子目录不存在

详见同 skill SKILL.md 与 yxspec/docs/superpowers/plans/2026-05-25-diagnose-reset-and-cleanup.md
"""

import argparse
import json
import os
import re
import sys
from pathlib import Path

# Windows 兜底：强制 stdout 走 UTF-8
if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass


# ---------- 风险模式正则 ----------

# 局部数组维度 >= 1000；排除 static / extern / typedef
RE_LARGE_LOCAL_ARRAY = re.compile(
    r"^\s*(?!static\b|extern\b|typedef\b)"
    r"(?:const\s+)?[A-Za-z_]\w*\s+\w+\s*\[\s*(\d{4,})\s*\]\s*[=;{]"
)

# ISR 函数名识别（用于先定位 ISR 函数体）
RE_ISR_FUNC_DEF = re.compile(
    r"^\s*(?:static\s+|void\s+)?(?:void\s+)?"
    r"(\w*(?:_irq_handler|_isr|_ISR|IRQHandler|_IRQn_handler))\s*\("
)

# ISR 内禁用的阻塞 API
RE_ISR_BLOCKING_CALL = re.compile(
    r"\b(osDelay|vTaskDelay|HAL_Delay|sleep|usleep|nanosleep|"
    r"xSemaphoreTake|pthread_mutex_lock|pthread_cond_wait)\s*\("
)

# FreeRTOS 信号量永久等待
RE_LONG_LOCK = re.compile(r"xSemaphoreTake\s*\([^,]+,\s*portMAX_DELAY\s*\)")

# 函数定义（粗略，用于递归检测）
RE_FUNC_DEF = re.compile(
    r"^\s*(?:static\s+|inline\s+)*"
    r"(?:const\s+)?[A-Za-z_][\w\*]*\s+\**(\w+)\s*\([^;]*\)\s*\{?\s*$"
)

# malloc / calloc
RE_MALLOC = re.compile(r"\b(malloc|calloc|realloc)\s*\(")

# 日志行中 file:xxx.c 引用提取（assert 行常见格式）
RE_LOG_FILE_REF = re.compile(r"file\s*[:=]\s*([A-Za-z_][\w./\-]*\.c)\b", re.IGNORECASE)

# 日志应用格式 [级别-file.c:NNNN] 中的 .c 文件名提取（device_trace cmlog / LogviewCmd 均兼容）
RE_CMLOG_FILE_REF = re.compile(r"\[(?:[A-Z]-)?([A-Za-z_][\w]*\.c):\d+\]")


# ---------- 高危模式扫描 ----------

def scan_file(file_path):
    """对单个 .c 文件做 5 类高危模式扫描，返回 risky_patterns 列表项。"""
    findings = []
    try:
        lines = file_path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return findings

    # ---- 第一遍：识别 ISR 函数体范围 + 普通函数定义 ----
    isr_ranges = []  # [(start_line, end_line)]
    func_defs = {}   # {func_name: [start_line, end_line]}
    cur_func = None
    cur_isr = False
    cur_start = None
    brace_depth = 0
    for idx, line in enumerate(lines, 1):
        if cur_func is None:
            m_isr = RE_ISR_FUNC_DEF.match(line)
            m_fn = RE_FUNC_DEF.match(line)
            if m_isr:
                cur_func = m_isr.group(1)
                cur_isr = True
                cur_start = idx
                brace_depth = line.count("{") - line.count("}")
                if brace_depth <= 0 and "{" in line:
                    brace_depth = max(brace_depth, 1)
            elif m_fn and "{" in line:
                cur_func = m_fn.group(1)
                cur_isr = False
                cur_start = idx
                brace_depth = line.count("{") - line.count("}")
                if brace_depth <= 0:
                    brace_depth = 1
        else:
            brace_depth += line.count("{") - line.count("}")
            if brace_depth <= 0:
                if cur_isr:
                    isr_ranges.append((cur_start, idx))
                func_defs.setdefault(cur_func, []).append((cur_start, idx))
                cur_func = None
                cur_isr = False
                cur_start = None
                brace_depth = 0

    # ---- 第二遍：逐行扫描 5 类模式 ----
    rel = str(file_path).replace("\\", "/")
    is_hal_layer = any(p in rel.lower() for p in ("/hal/", "/drv/", "/driver/", "/al/"))

    for idx, line in enumerate(lines, 1):
        snippet = line.strip()[:80]

        # 1. stack_overflow
        m = RE_LARGE_LOCAL_ARRAY.match(line)
        if m:
            size = int(m.group(1))
            findings.append({
                "confidence": "HIGH",
                "file": rel,
                "line": idx,
                "code": snippet,
                "category": "stack_overflow",
                "description": f"局部大数组（维度 {size}）",
                "fix_hint": "改为 static 静态分配或全局缓冲区，避免栈溢出",
            })

        # 2. isr_blocking — 仅在 ISR 函数体范围内匹配
        if any(s <= idx <= e for s, e in isr_ranges):
            m = RE_ISR_BLOCKING_CALL.search(line)
            if m:
                findings.append({
                    "confidence": "HIGH",
                    "file": rel,
                    "line": idx,
                    "code": snippet,
                    "category": "isr_blocking",
                    "description": f"ISR 上下文调用阻塞 API: {m.group(1)}",
                    "fix_hint": "ISR 必须立即返回；用消息队列/事件标志通知任务处理",
                })

        # 3. long_lock
        if RE_LONG_LOCK.search(line):
            findings.append({
                "confidence": "MEDIUM",
                "file": rel,
                "line": idx,
                "code": snippet,
                "category": "long_lock",
                "description": "FreeRTOS 信号量永久等待（portMAX_DELAY）",
                "fix_hint": "改用有限超时（如 pdMS_TO_TICKS(1000)），失败时记 ERR 日志",
            })

        # 5. non_hal_malloc — HAL 路径豁免
        if not is_hal_layer:
            m = RE_MALLOC.search(line)
            if m:
                findings.append({
                    "confidence": "LOW",
                    "file": rel,
                    "line": idx,
                    "code": snippet,
                    "category": "non_hal_malloc",
                    "description": f"非 HAL 层调用 {m.group(1)}",
                    "fix_hint": "嵌入式优先静态分配；动态分配应限制在 HAL/驱动层并配套回收路径",
                })

    # 4. recursion — 用 func_defs 与函数体内调用对照
    for fn_name, ranges in func_defs.items():
        for (s, e) in ranges:
            body = "\n".join(lines[s:e])
            # 函数定义行不算调用
            call_re = re.compile(r"\b" + re.escape(fn_name) + r"\s*\(")
            for m in call_re.finditer(body):
                offset = body[:m.start()].count("\n")
                call_line = s + 1 + offset
                if call_line <= s or call_line >= e:
                    continue
                findings.append({
                    "confidence": "MEDIUM",
                    "file": rel,
                    "line": call_line,
                    "code": lines[call_line - 1].strip()[:80],
                    "category": "recursion",
                    "description": f"函数 {fn_name} 体内自递归调用",
                    "fix_hint": "栈深度受限的嵌入式环境慎用递归；优先改写为循环 / 显式栈",
                })
                break  # 每个函数定义只报一次

    return findings


# ---------- involved_files 提取 ----------

def extract_involved_files(reset_data, log_file_path):
    """从 reset JSON 的 fw_start_first / usb_reenums / asserts 文本与可选 log-file 中正则提取 file:xxx.c 引用。"""
    files = set()

    # 1. 从 fw_start_first 提取（业务语义，最权威的复位证据）
    fw_first = reset_data.get("fw_start_first")
    if fw_first and isinstance(fw_first, dict):
        txt = fw_first.get("line", "")
        # 应用日志格式 [级别-file.c:NNNN]（device_trace cmlog / LogviewCmd 均兼容）
        for m in RE_CMLOG_FILE_REF.finditer(txt):
            files.add(m.group(1))
        # 兼容 assert 行格式 file:xxx.c
        for m in RE_LOG_FILE_REF.finditer(txt):
            files.add(m.group(1))

    # 2. 从 usb_reenums[] 提取（USB 重连行）
    for r in reset_data.get("usb_reenums", []):
        txt = r.get("line", "") if isinstance(r, dict) else ""
        for m in RE_LOG_FILE_REF.finditer(txt):
            files.add(m.group(1))

    # 3. 从原始 log-file 兜底提取（assert 类强信号行）
    if log_file_path and Path(log_file_path).exists():
        try:
            with open(log_file_path, "r", encoding="utf-8", errors="replace") as f:
                for line in f:
                    if "assert" in line.lower() or "Assert" in line:
                        for m in RE_LOG_FILE_REF.finditer(line):
                            files.add(m.group(1))
        except OSError:
            pass

    return sorted(files)


# ---------- 报告渲染 ----------

def render_markdown(result, scope, scanned_count):
    out = []
    rc = result["reset_context"]
    out.append("# 复位诊断报告")
    out.append("")
    out.append("## 1. 复位证据")
    out.append("")
    out.append(f"- reconnect_count: {rc['reconnect_count']}")
    out.append(f"- usb_reenum_count: {rc['usb_reenum_count']}")
    out.append(f"- stale_count: {rc['stale_count']}")
    out.append(f"- assert_count: {rc['assert_count']}")
    out.append(f"- fw_start_count: {rc.get('fw_start_count', 0)}  # fw main start 出现次数")
    out.append(f"- fw_restarts: {rc.get('fw_restarts', 0)}  # >=1 即为复位")
    if rc["involved_files"]:
        out.append("- involved_files:")
        for f in rc["involved_files"]:
            out.append(f"  - `{f}`")
    else:
        out.append("- involved_files: (空 — 未能从日志提取 file: 引用)")
    out.append("")

    out.append(f"## 2. 高危模式扫描 — scope: `{scope}`，共扫 {scanned_count} 个 .c 文件")
    out.append("")
    risks = result["risky_patterns"]
    if not risks:
        out.append("无命中。")
    else:
        out.append(f"共命中 {len(risks)} 项（HIGH={sum(1 for r in risks if r['confidence']=='HIGH')}, "
                   f"MEDIUM={sum(1 for r in risks if r['confidence']=='MEDIUM')}, "
                   f"LOW={sum(1 for r in risks if r['confidence']=='LOW')}）。")
        out.append("")
        out.append("| 置信度 | 类别 | 文件:行 | 代码 | 描述 | 修复建议 |")
        out.append("|--------|------|---------|------|------|---------|")
        for r in risks:
            code_esc = r["code"].replace("|", r"\|")
            out.append(f"| {r['confidence']} | {r['category']} | `{r['file']}:{r['line']}` | "
                       f"`{code_esc}` | {r['description']} | {r['fix_hint']} |")
    out.append("")
    out.append("---")
    out.append("")
    out.append("> 本报告由 `diagnose_reset.py` minimal viable 版本生成，基于行级正则；"
               "可能存在误报，结合上下文判断。")
    return "\n".join(out)


# ---------- 主流程 ----------

def main():
    ap = argparse.ArgumentParser(description="复位证据 + 源码风险模式静态扫描")
    ap.add_argument("--input", required=True, help="search_log.py --check-reset 输出 JSON（含 fw_start_count / usb_reenums / asserts 字段）")
    ap.add_argument("--log-file", help="原始日志文件路径（可选，扫 assert 行 file: 引用）")
    ap.add_argument("--project-path", required=True, help="工程根目录")
    ap.add_argument("--output", required=True, help="Markdown 人读报告输出路径")
    ap.add_argument("--json-output", required=True, help="JSON 机读报告输出路径")
    ap.add_argument("--scope", default="project/source/app_src",
                    help="扫描子目录（相对 project-path，默认 project/source/app_src）")
    args = ap.parse_args()

    # 校验 project-path
    proj_root = Path(args.project_path)
    if not proj_root.is_dir():
        sys.stderr.write(f"[diagnose_reset] project-path 不存在或非目录: {args.project_path}\n")
        sys.exit(2)

    # 读 reset JSON
    try:
        with open(args.input, "r", encoding="utf-8") as f:
            reset_data = json.load(f)
    except (OSError, json.JSONDecodeError) as e:
        sys.stderr.write(f"[diagnose_reset] reset_json 解析失败: {e}\n")
        sys.exit(1)

    # scope 目录
    scope_dir = proj_root / args.scope
    if not scope_dir.is_dir():
        # scope 不存在时优雅退化：仍输出空 risky_patterns，让 verify command 不阻塞
        sys.stderr.write(f"[diagnose_reset] scope 不存在: {scope_dir}，使用空扫描结果\n")
        scope_files = []
        scope_exists = False
    else:
        scope_files = list(scope_dir.rglob("*.c"))
        scope_exists = True

    # involved_files 提取
    involved = extract_involved_files(reset_data, args.log_file)

    # 风险模式扫描
    risky = []
    for cf in scope_files:
        risky.extend(scan_file(cf))

    # 排序：HIGH > MEDIUM > LOW；同级按 file:line
    conf_order = {"HIGH": 0, "MEDIUM": 1, "LOW": 2}
    risky.sort(key=lambda r: (conf_order.get(r["confidence"], 9), r["file"], r["line"]))

    result = {
        "reset_context": {
            "reconnect_count": int(reset_data.get("reconnect_count", 0)),
            "usb_reenum_count": int(reset_data.get("usb_reenum_count", 0)),
            "stale_count": int(reset_data.get("stale_count", 0)),
            "assert_count": int(reset_data.get("assert_count", 0)),
            "fw_start_count": int(reset_data.get("fw_start_count", 0)),
            "fw_restarts": int(reset_data.get("fw_restarts", 0)),
            "involved_files": involved,
        },
        "risky_patterns": risky,
        "call_chain": [],
    }

    # 写 JSON
    Path(args.json_output).parent.mkdir(parents=True, exist_ok=True)
    with open(args.json_output, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)

    # 写 Markdown
    md = render_markdown(result, args.scope, len(scope_files))
    Path(args.output).parent.mkdir(parents=True, exist_ok=True)
    with open(args.output, "w", encoding="utf-8") as f:
        f.write(md)

    # stdout 简报（方便 bash 取摘要）
    print(f"[diagnose_reset] involved_files={len(involved)} risky_patterns={len(risky)} "
          f"(HIGH={sum(1 for r in risky if r['confidence']=='HIGH')}, "
          f"MEDIUM={sum(1 for r in risky if r['confidence']=='MEDIUM')}, "
          f"LOW={sum(1 for r in risky if r['confidence']=='LOW')}) "
          f"scope_files={len(scope_files)}")

    if not scope_exists:
        sys.exit(3)
    sys.exit(0)


if __name__ == "__main__":
    main()
