#!/usr/bin/env python3
"""defect-context 步入口 —— 证据抽取与分类定稿（wrapper，自包含仅 stdlib）。

串联：源 run_defect_report.py 的「参数解析 + Step 0.5」两半收编进本步（Step 0.6 归 defect-report-gen 步，
Step 0.6.4/0.6.6 归 defect-enhance 步），核心仍是源 scripts/build_def_context.py（逐字同件）——
本 wrapper 只做四件机械事：

  ① 收敛参数（config 出厂默认经 {{%strategy.config.*}} 传入，运行期显式覆盖）；
  ② 解析本轮 run：`--run-id` 给定则用 `<logs-root>/<run-id>`，否则取 `<logs-root>/` 下最新一轮
     （run_id 命名 `YYYY-MM-DD_HHMMSS`，字典序即时序）；
  ③ 解析文档：SW-ARCH / SYS-REQ 取配置目录下最新一篇（**文件存在才透传**——不存在时不给
     `--arch-doc/--sys-req-doc`，让 builder 走「文档不可用 → 内置兜底 + 如实降级」，绝不指向不存在的文件）；
  ④ 前置校验（logs 目录存在 / run.json 存在）+ 调 builder + 把 def-ctx.json 定稿副本落 io.outputs。

rc 语义（源 Step 0 / Step 0.5 逐字）：必要文件缺失（logs 目录 / run.json）→ 1；
解析异常（builder 内部抛错）→ 2；成功 → 0。`--json` 吐计数供台账。

兼容入参（**源逐字保留的兼容面**）：源 SKILL.md 参数表里 `--result` / `--log` / `--env` / `--version`
已声明为 no-op 兼容参数（原话「ignored because run.json is authoritative」）。本命令入参改为 io/路径式
之后，上游 sqt-auto-test 的旧调用面写的仍是 `defect-report --run-id=<RUN_ID> --batch --env=<ENV 默认 HIL>
[--version=<VER>]`（源调用面逐字）——为让该形态仍能 argparse 解析（rc≠2），本步保留
`--run-id`（**真语义**：定位 `<logs-root>/<run-id>/`，缺省取最新一轮）+ `--batch` / `--env`（缺省 HIL）/
`--version` 三个**同名 no-op 别名**，并把源同样声明为 no-op 的 `--result` / `--log` 也显式登记
（显式声明是必须的：argparse 默认 `allow_abbrev` 会把 `--log` 缩写成 `--logs-root`，让旧调用面的
no-op 参数变成真参数）；一律不参与校验与判定、不改任何产物路径、不进产物语义——
run.json 永远是唯一权威（`--batch` 为本命令默认形态、`--env`/`--version` 与 run.json 不一致时以
run.json 为准；兼容参数是否出现只影响 stderr 一行 INFO，不影响 stdout/产物）。
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent


def newest_child_dir(root: Path) -> Path | None:
    if not root.is_dir():
        return None
    dirs = [p for p in root.iterdir() if p.is_dir()]
    return max(dirs, key=lambda p: p.name) if dirs else None


def newest_file(dir_: Path, pattern: str) -> Path | None:
    if not dir_.is_dir():
        return None
    hits = sorted(dir_.glob(pattern))
    return hits[-1] if hits else None


def emit(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=False, indent=2))


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--logs-root", required=True, help="auto_test logs 根（其下为 <run_id>/）")
    ap.add_argument("--run-id", default="", help="本轮 run_id；空 = 取 logs 根下最新一轮")
    # ── 源逐字保留的兼容面（no-op 别名；见模块 docstring「兼容入参」）─────────────────────────────
    # 旧调用面 = sqt-auto-test 的 gen-defect-reports 步（宿主 skill 形态）：`--run-id=<RUN_ID> --batch
    # --env=<ENV 默认 HIL> [--version=<VER>]`。此处只保证 argparse 可解析，不做任何判定/产物语义；
    # run.json 仍为唯一权威（源对 --result/--log/--env/--version 的声明逐字：「ignored because run.json
    # is authoritative」）。
    ap.add_argument("--batch", action="store_true",
                    help="[兼容 no-op] 源批量模式旗标；本命令默认即全量批次（全部 failed/errored），忽略")
    ap.add_argument("--env", default="HIL",
                    help="[兼容 no-op] 源环境名（源缺省 HIL）；run.json 为唯一权威，忽略")
    ap.add_argument("--version", default="",
                    help="[兼容 no-op] 源版本串；run.json/def-ctx 的 version 节为唯一权威，忽略")
    ap.add_argument("--result", default="",
                    help="[兼容 no-op] 源结果文件名；run.json 为唯一权威，忽略（显式声明以阻断 argparse 前缀缩写歧义）")
    ap.add_argument("--log", default="",
                    help="[兼容 no-op] 源 console.log 文件名；run.json 为唯一权威，忽略（**必须显式声明**：否则 --log 会被 argparse allow_abbrev 缩写成 --logs-root，把旧调用面的 no-op 参数变成真参数）")
    ap.add_argument("--defect-reports-root", required=True, help="缺陷报告批次根（历史 DEF 扫描 + 落点）")
    ap.add_argument("--out", required=True, help="def-ctx.json 定稿副本路径（io.outputs.report_context）")
    ap.add_argument("--source-root", required=True, help="嵌入式源码根（模块候选定位）")
    ap.add_argument("--arch-doc-dir", required=True, help="SW-ARCH 所在目录")
    ap.add_argument("--arch-doc-glob", required=True, help="SW-ARCH 文件名模式")
    ap.add_argument("--sys-req-doc-dir", required=True, help="SYS-REQ 所在目录")
    ap.add_argument("--sys-req-doc-glob", required=True, help="SYS-REQ 文件名模式")
    ap.add_argument("--sqt-tc-dir", required=True, help="SQT-TC 目录（tc_priority/scope 主路径）")
    ap.add_argument("--sqt-tp-path", default=None, help="SQT-TP 路径（可选；不给=不做交叉验证）")
    ap.add_argument("--module-map-override", default=None, help="项目侧模块映射覆盖表（可选）")
    ap.add_argument("--start-def-seq", type=int, default=0, help="DEF 起始 SEQ 覆盖；0=自动扫描")
    ap.add_argument("--tc", default="", help="单/多 TC 过滤（逗号分隔）；空=全部 failed/errored")
    ap.add_argument("--json", action="store_true", help="stdout 吐计数 JSON")
    args, _unknown = ap.parse_known_args()

    # 兼容面只留一行 stderr INFO（非阻断、不进产物、不改 rc）：判定与产物一律以 run.json + 上方
    # io/路径参数为准。--env 默认值与显式 --env HIL 不可区分，故按原始 argv 探测「是否显式给出」。
    _argv = sys.argv[1:]
    compat = [f"--env={args.env or 'HIL'}"] if any(
        a == "--env" or a.startswith("--env=") for a in _argv) else []
    for flag, on in (("--batch", args.batch), ("--result", bool(args.result)),
                     ("--log", bool(args.log))):
        if on:
            compat.append(flag)
    if args.version:
        compat.append(f"--version={args.version}")
    if compat:
        print(f"[INFO] 兼容参数（no-op，run.json 为唯一权威）已忽略：{' '.join(compat)}",
              file=sys.stderr)

    logs_root = Path(args.logs_root)
    logs_dir = (logs_root / args.run_id) if args.run_id else newest_child_dir(logs_root)
    if logs_dir is None or not logs_dir.is_dir():
        print(f"[ERR] logs 目录不存在：{logs_root}/{args.run_id or '<最新一轮>'}；"
              f"请先执行 /yxspec:sqt-auto-test 产出本轮日志", file=sys.stderr)
        return 1
    run_json = logs_dir / "run.json"
    if not run_json.is_file():
        print(f"[ERR] run.json 缺失：{run_json}（视为运行器异常，不得静默产出）", file=sys.stderr)
        return 1

    arch_doc = newest_file(Path(args.arch_doc_dir), args.arch_doc_glob)
    sys_req_doc = newest_file(Path(args.sys_req_doc_dir), args.sys_req_doc_glob)
    sqt_tc_dir = Path(args.sqt_tc_dir)
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    modules_override = Path(args.module_map_override) if args.module_map_override else None
    if modules_override is not None and not modules_override.is_file():
        print(f"[WARN] 模块映射覆盖表不存在，按内置兜底表处理：{modules_override}", file=sys.stderr)

    tmp_handle = tempfile.NamedTemporaryFile(prefix="def-ctx-", suffix=".json", delete=False)
    tmp_handle.close()
    tmp_ctx = Path(tmp_handle.name)

    cmd = [
        sys.executable, str(SCRIPT_DIR / "build_def_context.py"),
        "--logs-dir", str(logs_dir),
        "--project-root", ".",
        "--defect-reports-root", str(Path(args.defect_reports_root)),
        "--source-root", str(Path(args.source_root)),
        "--out", str(tmp_ctx),
        "--pretty",
    ]
    if arch_doc is not None:
        cmd += ["--arch-doc", str(arch_doc)]
    if sys_req_doc is not None:
        cmd += ["--sys-req-doc", str(sys_req_doc)]
    if sqt_tc_dir.is_dir():
        cmd += ["--sqt-tc-dir", str(sqt_tc_dir)]
    if args.sqt_tp_path:
        cmd += ["--sqt-tp-path", args.sqt_tp_path]
    if args.start_def_seq:
        cmd += ["--start-def-seq", str(args.start_def_seq)]
    if args.tc:
        cmd += ["--tc", args.tc]

    print("+ " + " ".join(cmd))
    proc = subprocess.run(cmd, cwd=".", text=True, encoding="utf-8", errors="replace")
    if proc.returncode != 0:
        tmp_ctx.unlink(missing_ok=True)
        print(f"[ERR] build_def_context.py rc={proc.returncode}"
              f"（1=必要文件缺失 / 2=解析异常；不得静默产出）", file=sys.stderr)
        return 2 if proc.returncode != 1 else 1

    ctx = json.loads(tmp_ctx.read_text(encoding="utf-8"))
    tmp_ctx.unlink(missing_ok=True)

    # 交接字段（命令内 io，非下游契约）：把**实际解析到的** logs 目录记进 def-ctx，
    # 供下游 defect-report-gen 步做日志归档（run_id 与磁盘目录名可能不同形——源 run_defect_report.py
    # 的 wrapper 是直接持有 logs_dir 变量，v5 拆步后必须显式交接，否则归档源会猜错）。
    ctx["logs_dir"] = str(logs_dir).replace("\\", "/")
    out_path.write_text(json.dumps(ctx, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    run = ctx.get("run") or {}
    failures = ctx.get("failures") or []
    defects = ctx.get("defects") or []
    clusters = ctx.get("clusters") or []
    non_def = ctx.get("non_def_cases") or []
    if len(defects) < int(run.get("failed") or 0) + int(run.get("errored") or 0):
        print(f"[ERR] DEF 数下限契约失败：run.json failed+errored="
              f"{int(run.get('failed') or 0) + int(run.get('errored') or 0)} > defects={len(defects)}",
              file=sys.stderr)
        return 2

    payload = {
        "ok": True, "step": "defect-context", "rc": 0,
        "logs_dir": str(logs_dir),
        "run_id": run.get("run_id"), "imei": run.get("imei"),
        "total": run.get("total"), "passed": run.get("passed"),
        "failed": run.get("failed"), "errored": run.get("errored"), "skipped": run.get("skipped"),
        "failures": len(failures), "defects": len(defects),
        "clusters": len(clusters), "non_def_cases": len(non_def),
        "arch_doc": str(arch_doc) if arch_doc else "",
        "sys_req_doc": str(sys_req_doc) if sys_req_doc else "",
        "context": str(out_path),
    }
    if args.json:
        emit(payload)
    else:
        print(f"def-ctx.json: {out_path}  defects={len(defects)} failures={len(failures)} "
              f"clusters={len(clusters)} non_def={len(non_def)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
