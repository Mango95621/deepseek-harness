#!/usr/bin/env python3
# strategies/sync-capability/catalogue-refresh/scripts/cap_run.py
"""catalogue-refresh 策略运行件 —— extract→dry→write→check 四调用包装 + 三段 rc 留痕。

  --phase extract  python3 -m <--extract-module>                （AST 重抽，先于 render）
  --phase dry      python3 -m <--render-module> --dry
  --phase write    python3 -m <--render-module>
  --phase check    python3 -m <--render-module> --check

模块名不内联：两个 `--*-module` 必填，由 strategy.md 从 strategy.yaml config 注入。
每段 rc/stdout/stderr 截断追加进 --out（留痕 JSON 的 phases.<phase> 节点）；业务脚本缺失/超时
→ 该段 rc=127/124 并 ok=false（停步，禁止替代实现）。write/check 段 rc≠0 → 退出码 1（停步）；
extract/dry 段 rc≠0 同样 1。自包含仅 stdlib，业务脚本 subprocess 调用（cwd=auto_test_root）。
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

PHASE_ARGS = {
    "extract": ["-m", "EXTRACT_MODULE"],
    "dry": ["-m", "RENDER_MODULE", "--dry"],
    "write": ["-m", "RENDER_MODULE"],
    "check": ["-m", "RENDER_MODULE", "--check"],
}


def _posix(p) -> str:
    return str(p).replace("\\", "/")


def _load_out(out: str) -> dict:
    p = Path(out)
    if p.is_file():
        try:
            return json.loads(p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
    return {}


def run(args) -> tuple[dict, int]:
    payload = _load_out(args.out)
    phases = payload.get("phases") if isinstance(payload.get("phases"), dict) else {}
    issues: list[str] = []

    tmpl = PHASE_ARGS[args.phase]
    argv: list[str] = []
    for t in tmpl:
        if t == "EXTRACT_MODULE":
            argv += ["-m", args.extract_module]
        elif t == "RENDER_MODULE":
            argv += ["-m", args.render_module]
        else:
            argv.append(t)

    rec: dict = {"argv": "python3 " + " ".join(argv)}
    try:
        proc = subprocess.run([sys.executable, *argv], cwd=args.auto_test_root,
                              capture_output=True, text=True, encoding="utf-8",
                              errors="replace", timeout=args.timeout)
        rec["rc"] = proc.returncode
        rec["stdout_head"] = "\n".join((proc.stdout or "").splitlines()[:40])
        rec["stderr_head"] = "\n".join((proc.stderr or "").splitlines()[:20])
        if proc.returncode != 0:
            issues.append(f"{args.phase} rc={proc.returncode}: {rec['stderr_head'][:200]}")
    except FileNotFoundError:
        rec["rc"] = 127
        issues.append(f"业务脚本缺失（禁止替代实现）: {rec['argv']}")
    except subprocess.TimeoutExpired:
        rec["rc"] = 124
        issues.append(f"业务脚本超时（>{args.timeout}s）: {rec['argv']}")

    phases[args.phase] = rec
    # write/check 段 rc=0 时登记写入完成计数（机械从 stdout 抓 step/域计数行，抓不到置 null）
    stats = payload.get("stats") if isinstance(payload.get("stats"), dict) else {}
    if args.phase in ("dry", "write"):
        text = rec.get("stdout_head") or ""
        import re as _re
        for key, pat in (("steps", r"(\d+)\s*step"), ("domains", r"(\d+)\s*域")):
            m = _re.search(pat, text)
            stats[f"{args.phase}_{key}"] = int(m.group(1)) if m else None
    payload.update({
        "step": "sync-capability", "phase": args.phase, "phases": phases, "stats": stats,
        "issues": issues, "ok": not issues, "rc": 1 if issues else 0,
        "updated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
    })
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return payload, (0 if not issues else 1)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="sqt-script-gen catalogue-refresh")
    p.add_argument("--phase", required=True, choices=sorted(PHASE_ARGS), help="执行段")
    p.add_argument("--auto-test-root", required=True, help="auto_test 子模块根（cwd）")
    p.add_argument("--extract-module", required=True, help="extract 模块名（python3 -m 名，config 注入）")
    p.add_argument("--render-module", required=True, help="render 模块名（python3 -m 名，config 注入）")
    p.add_argument("--timeout", required=True, type=int, help="业务脚本超时秒")
    p.add_argument("--out", required=True, help="留痕 JSON 输出路径（三段 rc 追加）")
    p.add_argument("--json", action="store_true", help="stdout JSON 计数")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    _, rc = run(a)
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
