#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# strategies/score/engine/run.py
"""engine 策略（provides: scorecard）—— 八维加权评分卡（旧 Step 6）。

逐被审 TR 文件调用同 cell 的确定性评分引擎 `score_tr_engine.compute()`（无 LLM、同输入必同输出），
把各文件评分卡按文件分节拼成一张集中评分卡（与「多文件/全量审查只出一份集中报告」口径一致），
落盘 scorecard.md 并 `--json` 吐每文件总分/分档/已评维度数（供报告与台账抄数）。

facts 解析：每个被审文件取 `<facts-dir>/<file-stem><facts-suffix>`（源 `<tr_file>.facts.json` 存档口径，
路径改造为运行态三分区内的 inputs/ 落点）；缺 facts 文件 → 该文件按机械模式评分（引擎原生降级，
卡头标注「仅 X/8 维已评分」），不阻塞。

rc 语义：0=ok；2=scope 内无被审文件。自包含仅 stdlib；路径参数 required=True 零 DEFAULT；
UTF-8 输出；--json 吐计数。
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")

sys.path.insert(0, str(Path(__file__).resolve().parent))
import score_tr_engine  # noqa: E402


def emit(obj: dict, as_json: bool, rc: int = 0) -> int:
    print(json.dumps(obj, ensure_ascii=False, indent=2 if as_json else None, default=str))
    return rc


def run(scope_path: str, facts_dir: str, facts_suffix: str, out: str,
        json_out: bool) -> int:
    scope = json.loads(Path(scope_path).read_text(encoding="utf-8"))
    targets = [t for t in (scope.get("targets") or []) if t.get("path")]
    if not targets:
        return emit({"ok": False, "error": "no_targets_in_scope",
                     "scope": scope_path}, json_out, rc=2)

    fdir = Path(facts_dir)
    parts = [
        "# TR 八维加权评分卡（集中）",
        "",
        f"> 覆盖 {len(targets)} 个被审文件；逐文件评分由确定性引擎完成（无 LLM、同输入必同输出）。",
        "> **评分管健康画像，门控管放行**——任一 Blocking 门控不过即 rejected，即使总分 ≥90。",
        "",
        "| 文件 | TR 数 | 八维总分 | 分档 | 已评维度 | 语义事实 |",
        "|---|---|---|---|---|---|",
    ]
    per_file = []
    for t in targets:
        tr_file = str(t["path"])
        stem = Path(tr_file).stem
        facts_path = fdir / f"{stem}{facts_suffix}"
        card, summary = score_tr_engine.compute(
            tr_file, str(facts_path) if facts_path.exists() else None)
        per_file.append(summary)
        parts.append(
            f"| {Path(tr_file).name} | {summary['tr_count']} | {summary['total']} | "
            f"{summary['band']} | {summary['scored_dims']}/8 | "
            f"{'是' if summary['semantic_facts'] else '否（机械模式）'} |")
        parts += ["", "---", "", card, ""]

    totals = [s["total"] for s in per_file if s["total"] is not None]
    avg = round(sum(totals) / len(totals), 1) if totals else None
    parts += ["", "## 集中汇总", "",
              f"- 被审文件 {len(per_file)} 个；八维总分均值 **{avg}**"
              f"（{len(totals)}/{len(per_file)} 个文件可评分）",
              f"- 机械模式文件（缺 facts）："
              f"{sum(1 for s in per_file if not s['semantic_facts'])} 个",
              ""]

    out_path = Path(out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text("\n".join(parts), encoding="utf-8")
    return emit({
        "ok": True, "scorecard": str(out_path.as_posix()),
        "files": len(per_file), "scored_files": len(totals), "avg_total": avg,
        "per_file": [{"file": s["tr_file"], "tr_count": s["tr_count"],
                      "total": s["total"], "band": s["band"],
                      "scored_dims": s["scored_dims"],
                      "semantic_facts": s["semantic_facts"]} for s in per_file],
    }, json_out)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="score-engine")
    p.add_argument("--scope", required=True, help="审查范围清单 scope.json（被审文件清单）")
    p.add_argument("--facts-dir", required=True, help="语义事实目录（item-review 产出）")
    p.add_argument("--facts-suffix", required=True, help="语义事实文件后缀（config.facts_suffix）")
    p.add_argument("--out", required=True, help="集中评分卡 scorecard.md 落点")
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    return run(a.scope, a.facts_dir, a.facts_suffix, a.out, a.json)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
