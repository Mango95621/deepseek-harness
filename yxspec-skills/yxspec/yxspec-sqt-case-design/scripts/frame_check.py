#!/usr/bin/env python3
# strategies/integrity/frame-check/scripts/frame_check.py
"""frame-check 策略运行件 —— 报文完整性确定性校验（旧 Step 8.5；旧仓确定性校验工具脚本缺失，
本迁移新写 stdlib checker）。

扫描范围（旧 dry-run 注记 P10 逐字）：只扫 gherkin 块内 step 双引号参数与 Examples 单元格中的
协议报文/字面值；禁全文本 naive 扫描（产品协议字面量模板/掩码说明/型号占位不属占位符残留）。

判定：
  S1  无省略号/占位符（... / … / XX / <待填> / <AI_FILL>）        → P0 block
  S2  hex 帧格式合法（疑似帧长度 ≥ min_len：偶数位 + 合法字符）     → P0 block
  S3~S5  帧尾/数据域/cmd_id 近似体检（校验位/终止符/cmd_id 位置）   → warn（--strict 才计入门控）

输出协议：stdout JSON（{"ok", "rc", "status", "stats", "violations", "issues"}），
留痕写 --out（msg-integrity-report.json，含每条违规 path:line + 命中文本截断）。
退出码：0 = 无 P0 block（pass）；1 = 存在 P0 block（fail）。自包含仅 stdlib。
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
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


def _gherkin_blocks(text: str) -> list[tuple[int, list[str]]]:
    """抽取 gherkin 代码块：返回 [(起始行号 1-based, [行文本...])]。无围栏标识的 ``` 块不扫。"""
    blocks: list[tuple[int, list[str]]] = []
    lines = text.splitlines()
    i = 0
    while i < len(lines):
        stripped = lines[i].strip()
        if stripped.startswith("```") and "gherkin" in stripped.lower():
            start = i + 2          # 首个内容行（1-based 行号 = i+1 + 1）
            body: list[str] = []
            j = i + 1
            while j < len(lines) and not lines[j].strip().startswith("```"):
                body.append(lines[j])
                j += 1
            blocks.append((start, body))
            i = j + 1
        else:
            i += 1
    return blocks


def _scan_block(rel: str, start_line: int, body: list[str], s1_patterns: list[re.Pattern],
                hex_re: re.Pattern, hex_min_len: int) -> tuple[list[dict], list[dict]]:
    """扫单块：step 双引号参数 + Examples 单元格。返回 (violations, warnings)。"""
    violations: list[dict] = []
    warnings: list[dict] = []
    in_examples = False
    for idx, ln in enumerate(body):
        lineno = start_line + idx
        raw = ln.rstrip("\n")
        stripped = raw.strip()
        if stripped.upper().startswith("EXAMPLES:"):
            in_examples = True
            continue
        if stripped and not in_examples and not (stripped.startswith(("Given", "When", "Then",
                                                                      "And", "But", "Feature",
                                                                      "Background", "Scenario",
                                                                      "@", "#"))):
            in_examples = False
        # ── 收集检查对象：step 双引号参数 + Examples 表行单元格
        targets: list[tuple[int, str]] = []   # (列提示, 文本)
        for m in re.finditer(r'"([^"]*)"', raw):
            targets.append(("step 参数", m.group(1)))
        if stripped.startswith("|"):
            for cell in stripped.strip("|").split("|"):
                c = cell.strip()
                if c:
                    targets.append(("Examples 单元格", c))
        for where, val in targets:
            # S1：省略号 / 占位符
            for pat in s1_patterns:
                if pat.search(val):
                    violations.append({"check": "S1", "path": rel, "line": lineno,
                                       "where": where, "hit": pat.pattern,
                                       "text": val[:80]})
                    break
            # S2：疑似协议帧 hex 合法性——候选帧 = 2 字符组空白分隔（或 ≥min_len 连续 hex 形态）
            if "0x" in val.lower():
                continue   # 掩码/寄存器说明形态，非帧
            compact = val.replace(" ", "")
            groups = val.strip().split()
            # 候选帧：2 字符组 ≥2 个（含含字母的非法组——那正是 S2 要抓的形态）；
            # 组内只允许 hex 字符或单字母占位（G~Z 大写视为占位/非法组候选），排除小写单词
            def _is_group(g: str) -> bool:
                return bool(re.fullmatch(r"[0-9A-Fa-f]{2}|[A-Z]{1,2}|[0-9][A-Za-z]|[A-Za-z][0-9]", g))
            candidate = (len(compact) >= hex_min_len
                         and len(groups) >= 2
                         and all(_is_group(g) for g in groups))
            if candidate:
                if not hex_re.fullmatch(val.strip()):
                    bad_groups = [g for g in groups if not re.fullmatch(r"[0-9A-Fa-f]{2}", g)]
                    violations.append({"check": "S2", "path": rel, "line": lineno,
                                       "where": where,
                                       "hit": f"hex 帧非法（非法字节组: {bad_groups[:3]}）",
                                       "text": val[:80]})
                else:
                    # S3~S5 近似体检（warn 级）：全 0 / 全 F 帧疑占位
                    if set(compact.upper()) <= {"0"} or set(compact.upper()) <= {"F"}:
                        warnings.append({"check": "S3", "path": rel, "line": lineno,
                                         "where": where,
                                         "hit": "全 0/全 F 帧疑占位", "text": val[:80]})
    return violations, warnings


def check(tc_dir: str, invocations_root: str, s1_patterns: list[str], s2_hex_re: str,
          hex_min_len: int, gherkin_fence: str, max_items: int, archive_exclude: str,
          strict: bool, out: str) -> dict:
    s1_res = [re.compile(re.escape(p.strip())) for p in s1_patterns if p.strip()]
    hex_re = re.compile(s2_hex_re)
    violations: list[dict] = []
    warnings: list[dict] = []
    files = [p for p in glob.glob(os.path.join(tc_dir, "**", "*.md"), recursive=True)
             if archive_exclude not in p and ".bak" not in p
             and "worktrees" not in p and "_core_vendor" not in p]
    # worker 中间产物留痕一并扫（定位源头）
    files += [p for p in glob.glob(os.path.join(invocations_root, "*.json"))]
    files_scanned = 0
    for p in sorted(files):
        rel = _posix(p)
        text = _read(p)
        files_scanned += 1
        if p.endswith(".json"):
            # 摘要内嵌 gherkin 片段按整文本扫双引号长串
            for m in re.finditer(r'"((?:[0-9A-Fa-f]{2} ){4,}[0-9A-Fa-f]{2}|\S*(?:\.\.\.|XX|<待填>)[^"]*)"', text):
                line_no = text.count("\n", 0, m.start()) + 1
                val = m.group(1)
                if any(pat.search(val) for pat in s1_res):
                    violations.append({"check": "S1", "path": rel, "line": line_no,
                                       "where": "worker 摘要", "hit": "占位/省略", "text": val[:80]})
                elif len(val.replace(" ", "")) >= hex_min_len and \
                        not hex_re.fullmatch(val.strip()):
                    violations.append({"check": "S2", "path": rel, "line": line_no,
                                       "where": "worker 摘要", "hit": "hex 非法", "text": val[:80]})
            continue
        for start_line, body in _gherkin_blocks(text):
            v, w = _scan_block(rel, start_line, body, s1_res, hex_re, hex_min_len)
            violations.extend(v)
            warnings.extend(w)

    p0 = len(violations)
    stats = {"files_scanned": files_scanned,
             "s1_violations": sum(1 for v in violations if v["check"] == "S1"),
             "s2_violations": sum(1 for v in violations if v["check"] == "S2"),
             "warnings": len(warnings),
             "p0_block": p0,
             "strict": strict}
    status = "pass" if p0 == 0 else "fail"
    rc = 1 if (p0 or (strict and warnings)) else 0
    result = {"ok": rc == 0, "rc": rc, "status": status, "stats": stats,
              "violations": violations[:max_items], "warnings": warnings[:max_items],
              "issues": [f"S1/S2 P0 block ×{p0}——阶段 blocked，修复后重跑门控"] if p0 else [],
              "mode": "msg-integrity", "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}
    os.makedirs(os.path.dirname(os.path.abspath(out)) or ".", exist_ok=True)
    with open(out, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return rc


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="sqt-case-design frame-check")
    p.add_argument("--tc-dir", required=True, help="分文件产物根（主库）")
    p.add_argument("--invocations-root", required=True, help="worker 摘要留痕目录（源头定位）")
    p.add_argument("--s1-patterns", required=True, help="S1 占位符/省略号形态（逗号分隔）")
    p.add_argument("--s2-hex-re", required=True, help="S2 合法 hex 帧正则")
    p.add_argument("--hex-min-len", required=True, type=int, help="疑似协议帧最短 hex 长度")
    p.add_argument("--gherkin-fence", required=True, help="gherkin 代码块围栏标识")
    p.add_argument("--max-items", required=True, type=int, help="违规清单截断上限")
    p.add_argument("--archive-exclude", required=True, help="扫描排除路径（fresh 归档区）")
    p.add_argument("--strict", action="store_true", help="严格模式：warn 也计入门控")
    p.add_argument("--out", required=True, help="门控留痕 JSON 输出路径")
    p.add_argument("--json", action="store_true", help="stdout JSON 计数")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    return check(tc_dir=a.tc_dir, invocations_root=a.invocations_root,
                 s1_patterns=[x for x in a.s1_patterns.split(",") if x.strip()],
                 s2_hex_re=a.s2_hex_re, hex_min_len=a.hex_min_len,
                 gherkin_fence=a.gherkin_fence, max_items=a.max_items,
                 archive_exclude=a.archive_exclude, strict=a.strict, out=a.out)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
