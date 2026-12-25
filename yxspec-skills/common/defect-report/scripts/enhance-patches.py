#!/usr/bin/env python3
"""defect-enhance 步入口 —— 增强补丁 生成 → 应用 → 校验 → 过程文件清零（wrapper，自包含仅 stdlib）。

三段都是源脚本逐字同件（scripts/generate_enhancement_patches.py、apply_enhancement_patches.py、
verify_defect_enhancement.py）；本 wrapper 只做四件机械事：

  ① 定位批次目录：`--batch-dir` 给定则用；否则按 `--batch-summary-glob` 取最新一份
     `defect-summary-*.md`，其父目录即批次（`<imei>_<ts>/`——批次名含数字前缀，字典序即时序）；
  ② 生成补丁（确定性脚本；`--shard-size` ≤ 单片 DEF 数）；
  ③ 逐片应用（`--patch-file` 可重复显式指定；未指定则按批次内 `enhancement-patches-*.json` 名序逐片）；
  ④ 校验定稿（`--require-enhanced`，逐 DEF 两锚点 + summary 五锚点）→ 清理 `enhancement*.json`
     与私有增强脚本（`--forbid-process-artifacts` 同口径的本地复算）→ 写 enhance-status.json。

**唯一允许的人工介入**：编辑某个 shard JSON 里的 replacement 后再 `--patch-file` 重跑本步
（不得绕过生成器从头手写全部 patch）。生成器 rc≠0 时按源降级表：`--gen-failure-policy degrade`（默认）
产出 status(failed) 后 rc=0 交下游；`stop` 则 rc≠0 停步。
校验失败 rc≠0 停步——必须修增强内容或回退锚点修改，不得带病进入下游闭环。
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
PROCESS_PATTERNS = ("enhancement*.json", "*enhance*.py", "*enhancement*.py",
                    "temp*enhance*", "temp*enhancement*")


def newest_batch(summary_glob: str) -> Path | None:
    hits = sorted(Path(".").glob(summary_glob))
    return hits[-1].parent if hits else None


def process_artifacts(batch_dir: Path) -> list[Path]:
    found: set[Path] = set()
    for pattern in PROCESS_PATTERNS:
        found.update(p for p in batch_dir.rglob(pattern) if p.is_file())
    return sorted(found)


def shards(batch_dir: Path) -> list[Path]:
    return sorted(batch_dir.glob("enhancement-patches-*.json"))


def call(cmd: list[str]) -> int:
    print("+ " + " ".join(cmd))
    return subprocess.run(cmd, cwd=".", text=True, encoding="utf-8", errors="replace").returncode


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--batch-dir", default=None, help="批次目录（可选）；不给 = 按 --batch-summary-glob 取最新批次")
    ap.add_argument("--batch-summary-glob", required=True, help="批次定位 glob（如 project/tests/defect-reports/*/defect-summary-*.md）")
    ap.add_argument("--shard-size", type=int, default=10, help="单片最多 DEF 数（源常量 SHARD_SIZE=10）")
    ap.add_argument("--patch-file", action="append", default=[], help="显式指定补丁分片（可重复）；缺省=批次内全部")
    ap.add_argument("--gen-failure-policy", choices=("degrade", "stop"), default="degrade",
                    help="生成器 rc≠0 时的处置：degrade=标注后继续（源表）/ stop=停步")
    ap.add_argument("--out", required=True, help="enhance-status.json 路径（io.outputs.enhance_status）")
    ap.add_argument("--context", default="", help="def-ctx.json 落点（批次内；用于定稿副本回拷）")
    ap.add_argument("--json", action="store_true", help="stdout 吐计数 JSON")
    args, _unknown = ap.parse_known_args()

    batch_dir = Path(args.batch_dir) if args.batch_dir else newest_batch(args.batch_summary_glob)
    if batch_dir is None or not batch_dir.is_dir():
        print(f"[ERR] 未定位到缺陷批次目录（glob: {args.batch_summary_glob}）；"
              f"先完成 defect-report-gen 步", file=sys.stderr)
        return 1
    ctx_path = batch_dir / "def-ctx.json"
    if not ctx_path.is_file():
        print(f"[ERR] 批次内 def-ctx.json 缺失：{ctx_path}", file=sys.stderr)
        return 1

    status = {
        "step": "defect-enhance", "batch_dir": str(batch_dir),
        "gen_rc": 0, "shards": 0, "applied": 0, "apply_failed": [],
        "verify_ok": False, "cleanup_deleted": 0, "cleanup_remaining": 0,
        "degraded": False, "notes": [],
    }

    gen_cmd = [sys.executable, str(SCRIPT_DIR / "generate_enhancement_patches.py"),
               "--batch-dir", str(batch_dir), "--shard-size", str(args.shard_size)]
    gen_rc = call(gen_cmd)
    status["gen_rc"] = gen_rc
    found = shards(batch_dir)
    if gen_rc != 0 or not found:
        status["degraded"] = True
        status["notes"].append("AI增强: failed — 脚本异常" if gen_rc != 0 else "AI增强: failed — 未产出分片")
        if gen_rc != 0 and args.gen_failure_policy == "stop":
            print("[ERR] generate_enhancement_patches.py rc≠0（--gen-failure-policy=stop）", file=sys.stderr)
            return gen_rc
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        Path(args.out).write_text(json.dumps(status, ensure_ascii=False, indent=2), encoding="utf-8")
        print("[WARN] 增强降级：产出中已标注 " + status["notes"][-1] + "；仍允许进入下游", file=sys.stderr)
        return 0

    patch_files = [Path(p) for p in args.patch_file] if args.patch_file else found
    status["shards"] = len(patch_files)
    for patch in patch_files:
        if not patch.is_file():
            status["apply_failed"].append(str(patch))
            continue
        rc = call([sys.executable, str(SCRIPT_DIR / "apply_enhancement_patches.py"),
                   "--batch-dir", str(batch_dir), "--patch-file", str(patch)])
        if rc == 0:
            status["applied"] += 1
        else:
            status["apply_failed"].append(str(patch))

    verify_rc = call([sys.executable, str(SCRIPT_DIR / "verify_defect_enhancement.py"),
                      "--batch-dir", str(batch_dir), "--require-enhanced"])
    status["verify_ok"] = verify_rc == 0
    if verify_rc != 0:
        status["notes"].append("增强校验失败：修复增强内容或回退锚点修改后重跑本步，不得带病进入下游闭环")
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        Path(args.out).write_text(json.dumps(status, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"[ERR] verify_defect_enhancement.py rc={verify_rc}；停步上报", file=sys.stderr)
        return verify_rc or 1

    deleted = 0
    for path in process_artifacts(batch_dir):
        try:
            path.unlink()
            deleted += 1
        except OSError:
            pass
    remaining = process_artifacts(batch_dir)
    status["cleanup_deleted"] = deleted
    status["cleanup_remaining"] = len(remaining)
    if remaining:
        status["notes"].append("过程文件残留：" + ", ".join(str(p) for p in remaining[:5]))
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        Path(args.out).write_text(json.dumps(status, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"[ERR] enhanced 过程文件残留 {len(remaining)} 个；正式交付禁止保留", file=sys.stderr)
        return 1

    if args.context and ctx_path.resolve() != Path(args.context).resolve():
        Path(args.context).parent.mkdir(parents=True, exist_ok=True)
        Path(args.context).write_text(ctx_path.read_text(encoding="utf-8"), encoding="utf-8")

    status["ok"] = True
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(status, ensure_ascii=False, indent=2), encoding="utf-8")
    payload = {**status, "rc": 0}
    if args.json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    else:
        print(f"enhanced batch={batch_dir} shards={status['shards']} applied={status['applied']} "
              f"cleanup_deleted={deleted} remaining=0")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
