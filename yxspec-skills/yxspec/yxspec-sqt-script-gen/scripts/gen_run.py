#!/usr/bin/env python3
# strategies/gen/record-loop/scripts/gen_run.py
"""record-loop 策略运行件 —— dry-run/服务/录制循环/confirm/lint 调用包装（stdlib only）。

子命令（每段把 rc/计数追加进 --out 留痕 JSON）：
  undefined  behave --dry-run features/<feature> 抽 Undefined step 清单（前置 [D1]）
  start      探 health；未在则 python3 -m <server_module> 后台启动 + 等 boot-wait 再探；POST start
  record     POST record 一条 {"tool_name","tool_params","step_raw","scenario"}
  preview    POST preview（conflicts/endpoint_violations 落留痕；编排语义：落盘即停等确认，rc 恒 0）
  confirm    POST confirm 写入 + behave --dry-run 后置（[D5]）+ api_endpoint_lint --check（[D6]）
             + hand-fixed 保护计数（[D4]）；任一后置不过 → 退出码 1（停步）

端口/路由/模块名等魔法值全部走 CLI 参数（config 注入），本脚本零内联。
自包含仅 stdlib；HTTP 用 urllib.request，behave/lint 用 subprocess（cwd=auto_test_root）。
"""
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")


def _posix(p) -> str:
    return str(p).replace("\\", "/")


def _base(host: str, port: int) -> str:
    return f"http://{host}:{port}"


def _post_json(url: str, payload: dict | None = None, timeout: int = 60) -> tuple[int, str]:
    body = json.dumps(payload or {}).encode("utf-8")
    req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.status, resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")
    except (urllib.error.URLError, OSError, TimeoutError) as e:
        return 0, f"HTTP 调用失败: {e}"


def _get(url: str, timeout: int = 15) -> tuple[int, str]:
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            return resp.status, resp.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode("utf-8", "replace")
    except (urllib.error.URLError, OSError, TimeoutError) as e:
        return 0, f"HTTP 调用失败: {e}"


def _load_out(out: str) -> dict:
    p = Path(out)
    if p.is_file():
        try:
            return json.loads(p.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}
    return {}


def _save_out(out: str, payload: dict) -> None:
    Path(out).parent.mkdir(parents=True, exist_ok=True)
    Path(out).write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


def _behave_undefined(auto_root: str, feature: str, hint: str, timeout: int) -> tuple[int, list[str], str]:
    """behave --dry-run 抽 Undefined step 行；返回 (rc, 行清单, 输出尾)。"""
    target = f"features/{feature}" if not feature.startswith("features/") else feature
    try:
        proc = subprocess.run(["behave", "--dry-run", target], cwd=auto_root,
                              capture_output=True, text=True, encoding="utf-8",
                              errors="replace", timeout=timeout)
    except FileNotFoundError:
        return 127, [], "behave 不可执行（冷启动依赖：需 behave 环境）"
    except subprocess.TimeoutExpired:
        return 124, [], f"behave 超时（>{timeout}s）"
    text = (proc.stdout or "") + "\n" + (proc.stderr or "")
    lines = [ln.strip() for ln in text.splitlines() if hint in ln]
    return proc.returncode, lines, "\n".join(text.splitlines()[-15:])


def _lint(auto_root: str, module: str, lint_args: str, timeout: int) -> tuple[int, str]:
    try:
        proc = subprocess.run([sys.executable, "-m", module, *lint_args.split()], cwd=auto_root,
                              capture_output=True, text=True, encoding="utf-8",
                              errors="replace", timeout=timeout)
        return proc.returncode, ((proc.stdout or "") + (proc.stderr or ""))[-400:]
    except FileNotFoundError:
        return 127, f"业务脚本缺失（禁止替代实现）: {module}"
    except subprocess.TimeoutExpired:
        return 124, f"lint 超时（>{timeout}s）"


def _finish(out: str, payload: dict, issues: list[str]) -> int:
    payload["issues"] = issues
    payload["ok"] = not issues
    payload["rc"] = 1 if issues else 0
    payload["updated_at"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    _save_out(out, payload)
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0 if not issues else 1


def main(argv=None) -> int:
    p = argparse.ArgumentParser(prog="sqt-script-gen record-loop")
    sub = p.add_subparsers(dest="cmd", required=True)

    def common(sp):
        sp.add_argument("--out", required=True, help="留痕 JSON（全程追加）")
        sp.add_argument("--json", action="store_true")

    d = sub.add_parser("undefined")
    d.add_argument("--auto-test-root", required=True)
    d.add_argument("--features-dir", required=True)
    d.add_argument("--feature", required=True, help="目标 feature（相对 features/ 的路径）")
    d.add_argument("--hint", required=True, help="dry-run 输出中 undefined 行标记")
    d.add_argument("--timeout", required=True, type=int)
    common(d)

    s = sub.add_parser("start")
    s.add_argument("--host", required=True)
    s.add_argument("--port", required=True, type=int)
    s.add_argument("--health-path", required=True)
    s.add_argument("--api-start", required=True)
    s.add_argument("--server-module", required=True)
    s.add_argument("--auto-test-root", required=True)
    s.add_argument("--boot-wait", required=True, type=float)
    s.add_argument("--scenario", required=True)
    s.add_argument("--timeout", required=True, type=int)
    common(s)

    r = sub.add_parser("record")
    r.add_argument("--host", required=True)
    r.add_argument("--port", required=True, type=int)
    r.add_argument("--api-record", required=True)
    r.add_argument("--payload", required=True, help="录制体 JSON 字符串")
    r.add_argument("--timeout", required=True, type=int)
    common(r)

    pv = sub.add_parser("preview")
    pv.add_argument("--host", required=True)
    pv.add_argument("--port", required=True, type=int)
    pv.add_argument("--api-preview", required=True)
    pv.add_argument("--timeout", required=True, type=int)
    common(pv)

    c = sub.add_parser("confirm")
    c.add_argument("--host", required=True)
    c.add_argument("--port", required=True, type=int)
    c.add_argument("--api-confirm", required=True)
    c.add_argument("--target-file", required=True, help="写入目标（features/steps/<fc>_steps.py）")
    c.add_argument("--auto-test-root", required=True)
    c.add_argument("--features-dir", required=True)
    c.add_argument("--feature", required=True)
    c.add_argument("--hint", required=True)
    c.add_argument("--lint-module", required=True)
    c.add_argument("--lint-args", required=True)
    c.add_argument("--timeout", required=True, type=int)
    common(c)

    a = p.parse_args(argv)
    payload = _load_out(a.out)
    issues: list[str] = []

    if a.cmd == "undefined":
        rc, lines, tail = _behave_undefined(a.auto_test_root, a.feature, a.hint, a.timeout)
        payload["dry_run_before"] = {"rc": rc, "undefined": lines, "count": len(lines), "tail": tail}
        if rc == 127:
            issues.append(tail)
        return _finish(a.out, payload, issues)

    if a.cmd == "start":
        base = _base(a.host, a.port)
        hc, _ = _get(base + a.health_path, timeout=a.timeout)
        started = False
        if hc != 200:
            try:
                subprocess.Popen([sys.executable, "-m", a.server_module], cwd=a.auto_test_root,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                started = True
            except OSError as e:
                issues.append(f"服务启动失败: {e}")
            time.sleep(a.boot_wait)
            hc, hb = _get(base + a.health_path, timeout=a.timeout)
            if hc != 200:
                issues.append(f"服务健康检查未通过（{base}{a.health_path} rc={hc}）: {hb[:200]}")
        payload["server"] = {"base": base, "health_rc": hc, "spawned": started}
        if issues:
            return _finish(a.out, payload, issues)
        sc, sb = _post_json(base + a.api_start, {"scenario": a.scenario}, timeout=a.timeout)
        payload["session_start"] = {"rc": sc, "body": sb[:400]}
        if sc != 200:
            issues.append(f"start 失败 rc={sc}: {sb[:200]}")
        return _finish(a.out, payload, issues)

    if a.cmd == "record":
        try:
            body = json.loads(a.payload)
        except ValueError:
            return _finish(a.out, payload, [f"record payload 非法 JSON: {a.payload[:120]}"])
        rc, text = _post_json(_base(a.host, a.port) + a.api_record, body, timeout=a.timeout)
        recs = payload.get("records") if isinstance(payload.get("records"), list) else []
        recs.append({"rc": rc, "tool_name": body.get("tool_name"), "step_raw": body.get("step_raw"),
                     "body": text[:300]})
        payload["records"] = recs
        payload["records_count"] = len(recs)
        if rc != 200:
            issues.append(f"record 失败 rc={rc}: {text[:200]}")
        return _finish(a.out, payload, issues)

    if a.cmd == "preview":
        rc, text = _post_json(_base(a.host, a.port) + a.api_preview, {}, timeout=a.timeout)
        parsed = {}
        try:
            parsed = json.loads(text)
        except ValueError:
            pass
        data = parsed.get("data") if isinstance(parsed, dict) else {}
        conflicts = data.get("conflicts") if isinstance(data, dict) else None
        violations = data.get("endpoint_violations") if isinstance(data, dict) else None
        payload["preview"] = {"rc": rc, "conflicts": conflicts or [], "endpoint_violations": violations or [],
                              "body_head": text[:1500]}
        # 编排语义：preview 结果落盘即停等用户确认——此处不做成功/失败裁决，rc 恒 0
        payload["awaiting_confirmation"] = True
        return _finish(a.out, payload, [])

    if a.cmd == "confirm":
        base = _base(a.host, a.port)
        rc, text = _post_json(base + a.api_confirm, {"target_file": a.target_file}, timeout=a.timeout)
        payload["confirm"] = {"rc": rc, "target_file": a.target_file, "body": text[:400]}
        if rc != 200:
            issues.append(f"confirm 失败 rc={rc}: {text[:200]}")
        # [D5] dry-run 后置
        rc2, lines, tail = _behave_undefined(a.auto_test_root, a.feature, a.hint, a.timeout)
        payload["dry_run_after"] = {"rc": rc2, "count": len(lines), "undefined": lines, "tail": tail}
        if len(lines) != 0:
            issues.append(f"[D5] confirm 后仍有 {len(lines)} 条 undefined：不视为完成")
        # [D6] 端点合规后置
        rc3, ltail = _lint(a.auto_test_root, a.lint_module, a.lint_args, a.timeout)
        payload["endpoint_lint"] = {"rc": rc3, "tail": ltail}
        if rc3 != 0:
            issues.append(f"[D6] api_endpoint_lint rc={rc3}（幽灵端点/能力文档白名单不符）: {ltail[:200]}")
        # [D4] hand-fixed 保护计数（机械：目标文件 hand-fixed 标记数登记）
        tgt = Path(a.auto_test_root) / a.target_file
        if tgt.is_file():
            ttext = tgt.read_text(encoding="utf-8", errors="replace")
            payload["hand_fixed_marks"] = len(re.findall(r"#\s*hand-fixed", ttext))
        return _finish(a.out, payload, issues)

    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
