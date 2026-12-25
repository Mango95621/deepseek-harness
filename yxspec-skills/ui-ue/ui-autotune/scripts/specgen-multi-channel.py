#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — multi-channel（ui-autotune 规格与 fix-map 就绪，specgen）

源内容权威：`scripts/engine/ui_pos_spec.py`（源 scripts/autotune-engine/ui_pos_spec.py 逐字节副本）
与 `scripts/engine/ui_pos_detect.py`（--discover 通道）。本脚本**只做通道归一 + 调引擎 + 复述结论**，
不含任何位置测量/规范化算法（算法唯一权威在引擎脚本内，见 references/autotune-engine.md）。

通道（源 SKILL.md「用法」的规格类调用 + Worker Step 2；一次只走一个）：
  export-spec  --positions-md FILE   UE 位置笔记表格 → spec.json
  normalize    --spec-in FILE        手写 spec 校验/规范化 → spec.json（源 --json）
  validate     --validate-file FILE  仅校验（源 --validate）
  scan-code    --code-file FILE      .c 坐标宏 → fixmap.candidates.yaml（候选供人工确认，不自动应用）
  discover     --shot FILE           全屏亮区扫描反推候选位置 → discovered.json
  （五通道全空 = 闭环调用）             复核 --spec-file 存在且 schema 合法（源 Gate Check 第 2 项）

CLI::

    python3 run.py --root <dir> --out-dir <dir> --runtime-dir <dir> --spec-file <spec.json> \\
        --fixmap-file <fixmap.yaml> --fixmap-candidates <c.yaml> --discovered <d.json> \\
        [--positions-md <md>] [--spec-in <json>] [--validate-file <json>] [--code-file <c>] \\
        [--shot <ppm>] [--top 30] [--json]

退出码：
  0  通道成功（产物落盘 / 闭环调用复核通过）
  2  硬阻塞停步：通道冲突、输入不存在、或无通道且 spec 未就绪
  3  引擎执行失败（spec schema 非法 / 引擎脚本缺失——源引擎以此非零退出）
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

EXIT_OK = 0
EXIT_BLOCK = 2
EXIT_ENGINE = 3

ENGINE_DIR = Path(__file__).resolve().parent / "engine"


def _emit(payload: dict, as_json: bool) -> None:
    if as_json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))


def _engine(script: str, eargs: list[str]) -> tuple[int, str, str]:
    """调引擎脚本（源逐字节副本）；返回 (rc, stdout, stderr)。"""
    path = ENGINE_DIR / script
    if not path.is_file():
        return EXIT_ENGINE, "", f"引擎脚本缺失: {path}（本 cell scripts/engine/，随 cell 自包含）"
    proc = subprocess.run(
        [sys.executable, str(path), *eargs],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
    )
    return proc.returncode, proc.stdout or "", proc.stderr or ""


def _load_json(path: Path) -> dict:
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def _check_spec(spec_file: Path, as_json: bool) -> tuple[int, dict]:
    """闭环调用复核：spec 存在且 schema 合法（源 Gate Check 第 2 项 = ui_pos_spec.py --validate）。"""
    if not spec_file.is_file():
        msg = (f"spec 未就绪: {spec_file}——先用规格通道生成"
               "（export-spec / normalize / discover / 手写 spec 规范化）")
        sys.stderr.write(f"[spec-prep] {msg}\n")
        _emit({"ok": False, "channel": "loop", "error": msg}, as_json)
        return EXIT_BLOCK, {}
    rc, out, err = _engine("ui_pos_spec.py", ["--validate", str(spec_file)])
    if rc != 0:
        sys.stderr.write(f"[spec-prep] spec schema 校验失败（rc={rc}）:\n{err or out}\n")
        _emit({"ok": False, "channel": "loop", "error": (err or out).strip()}, as_json)
        return EXIT_ENGINE, {}
    spec = _load_json(spec_file)
    elements = spec.get("elements") or []
    counts = {"elements": len(elements),
              "optional": sum(1 for e in elements if e.get("optional")),
              "fixmap_declared": bool(spec.get("fixmap"))}
    _emit({"ok": True, "channel": "loop", "spec": str(spec_file), "counts": counts,
           "engine": (out or "").strip()}, as_json)
    return EXIT_OK, counts


def main() -> int:
    ap = argparse.ArgumentParser(description="ui-autotune 规格与 fix-map 就绪（specgen）")
    ap.add_argument("--root", required=True, help="工程根（spec/fix-map 相对路径基准）")
    ap.add_argument("--out-dir", required=True, help="流程产物落点目录")
    ap.add_argument("--runtime-dir", required=True, help="本轮通道登记留痕目录")
    ap.add_argument("--spec-file", required=True, help="规格正件 spec.json")
    ap.add_argument("--fixmap-file", required=True, help="fix-map 落点（人工确认后）")
    ap.add_argument("--fixmap-candidates", required=True, help="坐标宏候选落点")
    ap.add_argument("--discovered", required=True, help="截图反推候选落点")
    ap.add_argument("--positions-md", default="", help="通道 export-spec：UE 位置笔记（空=未选）")
    ap.add_argument("--spec-in", default="", help="通道 normalize：手写 spec（空=未选）")
    ap.add_argument("--validate-file", default="", help="通道 validate：待校 spec（空=未选）")
    ap.add_argument("--code-file", default="", help="通道 scan-code：坐标宏源文件（空=未选）")
    ap.add_argument("--shot", default="", help="通道 discover：截图（空=未选）")
    ap.add_argument("--top", type=int, default=30, help="discover 最多候选数")
    ap.add_argument("--json", action="store_true", help="以 JSON 打印计数（台账数据源）")
    args = ap.parse_args()

    out_dir = Path(args.out_dir)
    runtime_dir = Path(args.runtime_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    runtime_dir.mkdir(parents=True, exist_ok=True)
    spec_file = Path(args.spec_file)

    selected = [(name, val) for name, val in
                (("export-spec", args.positions_md), ("normalize", args.spec_in),
                 ("validate", args.validate_file), ("scan-code", args.code_file),
                 ("discover", args.shot)) if val]
    if len(selected) > 1:
        chans = " / ".join(n for n, _ in selected)
        sys.stderr.write(f"[spec-prep] 通道互斥：本次同时给出 {chans}——一次只走一个规格通道\n")
        _emit({"ok": False, "error": f"通道互斥: {chans}"}, args.json)
        return EXIT_BLOCK

    channel = selected[0][0] if selected else "loop"
    source = selected[0][1] if selected else ""
    products: dict[str, str] = {}
    counts: dict[str, object] = {}
    out = ""

    if channel == "loop":
        rc, counts = _check_spec(spec_file, args.json)
        if rc != EXIT_OK:
            return rc
    else:
        if not Path(source).is_file():
            msg = f"输入不存在: {source}（通道 {channel}）"
            sys.stderr.write(f"[spec-prep] {msg}\n")
            _emit({"ok": False, "channel": channel, "error": msg}, args.json)
            return EXIT_BLOCK
        if channel == "export-spec":
            rc, out, err = _engine("ui_pos_spec.py", ["--positions-md", source, "--out", str(spec_file)])
            products["spec"] = str(spec_file)
        elif channel == "normalize":
            rc, out, err = _engine("ui_pos_spec.py", ["--json", source, "--out", str(spec_file)])
            products["spec"] = str(spec_file)
        elif channel == "validate":
            rc, out, err = _engine("ui_pos_spec.py", ["--validate", source])
        elif channel == "scan-code":
            cand = Path(args.fixmap_candidates)
            rc, out, err = _engine("ui_pos_spec.py", ["--scan-code", source, "--out", str(cand)])
            products["fixmap_candidates"] = str(cand)
        else:  # discover
            disc = Path(args.discovered)
            rc, out, err = _engine("ui_pos_detect.py", ["--discover", source, "--top", str(args.top),
                                                        "--out", str(disc)])
            products["discovered"] = str(disc)
        if rc != 0:
            sys.stderr.write(f"[spec-prep] 引擎执行失败（通道 {channel}, rc={rc}）:\n{err or out}\n")
            _emit({"ok": False, "channel": channel, "rc": rc, "error": (err or out).strip()}, args.json)
            return EXIT_ENGINE

    # ── 计数抄自：产物件（台账/决策字段的数据源；run.py 的 --json = metrics 来源）────────
    if channel in ("export-spec", "normalize") and spec_file.is_file():
        elements = _load_json(spec_file).get("elements") or []
        counts = {"elements": len(elements),
                  "optional": sum(1 for e in elements if e.get("optional"))}
    elif channel == "scan-code" and Path(args.fixmap_candidates).is_file():
        text = Path(args.fixmap_candidates).read_text(encoding="utf-8")
        counts = {"candidate_macro_pairs":
                  sum(1 for ln in text.splitlines() if ln.startswith("# ") and "=" in ln)}
    elif channel == "discover" and Path(args.discovered).is_file():
        counts = {"candidates": len(_load_json(Path(args.discovered)).get("discovered") or [])}

    # ── 本轮通道登记（留痕；闭环步不依赖它——缺失即按自身调用参数自足判定）──────────────
    reg = {"stage": "ui-autotune", "step": "spec-prep", "channel": channel, "source": source,
           "products": products, "counts": counts, "spec_file": str(spec_file),
           "fixmap_file": args.fixmap_file}
    (runtime_dir / "spec-prep.json").write_text(
        json.dumps(reg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    _emit({"ok": True, "channel": channel, "source": source, "products": products,
           "counts": counts, "engine": (out or "").strip()}, args.json)
    if not args.json:
        print(f"[spec-prep] 通道 {channel} 完成；产物: {products or '（无，仅校验）'}")
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
