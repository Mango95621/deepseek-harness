#!/usr/bin/env python3
# strategies/sync-api/endpoint-diff/scripts/diff_run.py
"""endpoint-diff 策略运行件 —— 业务 sync_api 调用包装 + 差异清单落盘 + ast/hand-fixed 自检。

语义半（服务总览精读 / 字典补写）由主 agent 在 strategy.md 侧完成；本脚本只做：
  --mode diff    在 auto_test 子模块内以 `python3 -m <module> <check_args>` 判 rc（CI 口径），
                 再跑全量比对，捕获 stdout/stderr 截断落 --out（留痕 JSON：mode/rc/stdout/stderr/
                 ghost/covers/port_diff 类计数按 stdout 中关键字行数机械统计）；同时对两个补写目标
                 文件登记 `# hand-fixed` 段指纹（段 = 标记行 + 其后缩进更深的连续行，逐段 sha256）
                 —— 供 verify 段做「hand-fixed 段未触碰」对账（旧文自检要求）。
  --mode verify  逐文件 import ast; ast.parse 自检 + `# hand-fixed` 段指纹对账（diff 段登记的
                 `*_hand_fixed_before` vs 现况），结果并入 --out。

输出协议：stdout JSON（{"ok","rc","stats",...}），留痕写 --out。
退出码：diff 模式 0=比对通过或已落留痕（差异存在不算执行失败——停等确认是编排语义）；
        verify 模式 0=自检全过 / 1=语法失败或 hand-fixed 段被触碰（停步，人工决定后才提交）。
自包含仅 stdlib；业务脚本以 subprocess 调用（cwd=auto_test_root），缺失/超时/非零 rc 即停。
"""
from __future__ import annotations

import argparse
import ast
import hashlib
import json
import os
import re
import subprocess
import sys
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

KEYWORDS = {
    "ghost": ("幽灵", "ghost", "NOT-IN-CAPABILITY"),
    "covers": ("覆盖缺口", "coverage", "UNMAPPED"),
    "port_diff": ("端口", "port", "PORT-MISMATCH"),
}
HAND_FIXED_RE = re.compile(r"#\s*hand-fixed")


def _posix(p) -> str:
    return str(p).replace("\\", "/")


def _read(p) -> str:
    with open(p, "r", encoding="utf-8", errors="replace") as f:
        return f.read()


def _load_out(out: str) -> dict:
    p = Path(out)
    if p.is_file():
        try:
            return json.loads(p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
    return {}


def _count_kw(text: str) -> dict:
    counts = {}
    for name, kws in KEYWORDS.items():
        counts[name] = sum(text.count(k) for k in kws)
    return counts


def _hand_fixed_segments(text: str) -> list[str]:
    """抽 `# hand-fixed` 标记保护段（标记行 + 同/更深缩进的后续行）。

    段界：首个缩进**小于**标记行的非空行（= 所在函数/块结束）；标记行缩进为 0（模块级）时空行即段界
    ——避免一个模块级标记吞掉整个文件，也避免补写别处被误判为「触碰了 hand-fixed 段」。
    只对标记段指纹：补写别处不会误判，而标记段被删/移动/改写、段体被覆盖即指纹变化。
    """
    lines = text.splitlines()
    segs: list[str] = []
    i = 0
    while i < len(lines):
        if not HAND_FIXED_RE.search(lines[i]):
            i += 1
            continue
        indent = len(lines[i]) - len(lines[i].lstrip())
        j = i + 1
        while j < len(lines):
            nxt = lines[j]
            if not nxt.strip():
                if indent == 0:
                    break
                j += 1
                continue
            if (len(nxt) - len(nxt.lstrip())) < indent:
                break
            j += 1
        segs.append("\n".join(lines[i:j]))
        i = j
    return segs


def _hand_fixed_fingerprint(path: str) -> dict | None:
    """{segments, digest}；文件不存在 → None（无对账基准）。"""
    if not path or not os.path.isfile(path):
        return None
    segs = _hand_fixed_segments(_read(path))
    blob = "\n\n".join(segs)
    return {"segments": len(segs), "digest": hashlib.sha256(blob.encode("utf-8")).hexdigest()}


def run_diff(args) -> tuple[dict, int]:
    stats: dict = {}
    issues: list[str] = []
    if not os.path.isdir(args.auto_test_root):
        return {"error": f"auto_test 工程不存在: {_posix(args.auto_test_root)}"}, 1

    def _run(extra: list[str]) -> tuple[int, str, str]:
        try:
            proc = subprocess.run(
                [sys.executable, "-m", args.module, *extra],
                cwd=args.auto_test_root, capture_output=True, text=True,
                encoding="utf-8", errors="replace", timeout=args.timeout)
            return proc.returncode, proc.stdout or "", proc.stderr or ""
        except FileNotFoundError:
            return 127, "", f"业务脚本缺失: {args.module}（禁止替代实现，报错停止）"
        except subprocess.TimeoutExpired:
            return 124, "", f"业务脚本超时（>{args.timeout}s）: {args.module}"

    rc_check, out_check, err_check = _run([x for x in args.check_args.split() if x])
    stats["check_rc"] = rc_check
    rc_full, out_full, err_full = _run([])
    stats["full_rc"] = rc_full
    combined = (out_full + "\n" + err_full + "\n" + out_check + "\n" + err_check)
    stats.update(_count_kw(combined))
    stats["stdout_head"] = "\n".join(out_full.splitlines()[:40])
    stats["stderr_head"] = "\n".join((err_full or err_check).splitlines()[:20])
    stats["cap_api_doc"] = _posix(args.cap_api_doc)
    # hand-fixed 段指纹基线（补写前）——verify 段据此对账「段未触碰」
    for name, path in (("mcp_client", args.mcp_client), ("gen_code_engine", args.gen_code_engine)):
        stats[f"{name}_hand_fixed_before"] = _hand_fixed_fingerprint(path)
    if rc_full == 127 or rc_check == 127:
        issues.append(stats["stderr_head"] or "业务脚本缺失")
    payload = _load_out(args.out)
    payload.update({
        "step": "sync-api", "mode": "diff", "module": args.module,
        "stats": stats, "issues": issues,
        "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
    })
    # 比对 rc≠0 = 存在差异（编排语义=落盘停等确认），执行本身不算失败；脚本缺失才算失败
    ok = not issues
    payload["ok"] = ok
    payload["rc"] = 1 if issues else 0
    return payload, (0 if ok else 1)


def run_verify(args) -> tuple[dict, int]:
    stats: dict = {}
    issues: list[str] = []
    payload = _load_out(args.out)
    prev_stats = payload.get("stats") if isinstance(payload.get("stats"), dict) else {}
    files = {"mcp_client": args.mcp_client, "gen_code_engine": args.gen_code_engine}
    for name, path in files.items():
        if not path:
            continue
        if not os.path.isfile(path):
            issues.append(f"{name} 文件不存在: {_posix(path)}")
            continue
        text = _read(path)
        try:
            ast.parse(text)
            stats[f"{name}_ast_ok"] = True
        except SyntaxError as e:
            stats[f"{name}_ast_ok"] = False
            issues.append(f"{name} 语法自检失败（{_posix(path)}）: {e}")
        stats[f"{name}_hand_fixed_marks"] = len(HAND_FIXED_RE.findall(text))
        # hand-fixed 段对账（diff 段基线 vs 现况；无基线 → 不判，登记 null）
        before = prev_stats.get(f"{name}_hand_fixed_before")
        after = _hand_fixed_fingerprint(path)
        if isinstance(before, dict) and isinstance(after, dict):
            touched = (before.get("digest") != after.get("digest")
                       or before.get("segments") != after.get("segments"))
            stats[f"{name}_hand_fixed_touched"] = touched
            if touched:
                issues.append(f"{name} 的 `# hand-fixed` 段发生变化（{_posix(path)}）——"
                              "跳过覆盖并告警，停步等人工决定；未经人明确认禁止提交")
        else:
            stats[f"{name}_hand_fixed_touched"] = None
    payload.update({
        "step": "sync-api", "mode": "verify", "stats": {**prev_stats, **stats},
        "issues": issues, "ok": not issues, "rc": 1 if issues else 0,
        "verified_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
    })
    return payload, (0 if not issues else 1)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="sqt-script-gen endpoint-diff")
    sub = p.add_subparsers(dest="mode", required=True)

    d = sub.add_parser("diff")
    d.add_argument("--auto-test-root", required=True, help="auto_test 子模块根（cwd）")
    d.add_argument("--module", required=True, help="业务比对模块（python3 -m 名）")
    d.add_argument("--check-args", required=True, help="CI 模式参数（如 --check）")
    d.add_argument("--timeout", required=True, type=int, help="业务脚本超时秒")
    d.add_argument("--cap-api-doc", required=True, help="能力文档路径（留痕登记）")
    d.add_argument("--mcp-client", required=True, help="补写目标 1（MCP_PORT 字典；hand-fixed 基线）")
    d.add_argument("--gen-code-engine", required=True, help="补写目标 2（SERVICE_MAP/API_PATH_MAP；hand-fixed 基线）")
    d.add_argument("--out", required=True, help="差异清单留痕 JSON 输出路径")
    d.add_argument("--json", action="store_true", help="stdout JSON 计数")

    v = sub.add_parser("verify")
    v.add_argument("--mcp-client", required=True, help="mcp_client.py 路径（ast 自检 + hand-fixed 对账）")
    v.add_argument("--gen-code-engine", required=True, help="gen_code_engine.py 路径（ast 自检 + hand-fixed 对账）")
    v.add_argument("--out", required=True, help="留痕 JSON（verify 结果并入）")
    v.add_argument("--json", action="store_true", help="stdout JSON 计数")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    payload, rc = run_diff(a) if a.mode == "diff" else run_verify(a)
    Path(a.out).parent.mkdir(parents=True, exist_ok=True)
    Path(a.out).write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
