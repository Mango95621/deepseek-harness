#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — qa-one-to-one（uiue-parse A3.6 容器拓扑自检 + 搬迁清单）

源：SKILL.md §8（结构拓扑规约整节：`qa_N` 的 N ≠ 域号 / 一个域 = 一个 `qa_` / 备注 ≤ near_px /
`qa_` 不重叠不重名 / A3 新增自检五项 / 非 1:1 出搬迁清单交设计侧 / 搬迁工具与只读模式坑 /
「顺序 ① 扫拓扑 → ② 生成搬迁清单 → ③ dry-run → ④ --apply」）+ node-flow §三 A3.6 + §5 故障两行。

    python3 run.py --topology <topology.json> --moves <moves.json> --cdp-port 9333 [--apply] --json

① 跑同 cell 的只读探针 `mg_topo_check.js --out <topology.json>`（源件逐字节搬运，唯一改动 =
   把硬编码 `.claude/tmp/topology.json` 改为必填 `--out`，见该文件头注）；
② 从探针输出确定性派生搬迁清单（源把生成器写作未随包的 `<生成搬迁清单>.py`，本步补齐：
   `qb_` 的几何宿主 `qa_` 与祖先 `qa_` 不一致 → 迁到几何宿主；重名/重叠只报告不自动处置）；
③ `--apply` 时调 `mg_topo_fix.js --apply`（需插件可写模式，改父后回算 x/y）。

rc=0 → 探针成功（1:1 与否随 JSON 报告，**不阻断**下游：本规约只服务 UE 编排可读性，不是命名器前提）；
rc=2 → 探针失败/CDP 不可达（未打开文件页）；
rc=3 → `--apply` 失败（多为只读模式 `mg.mode === 'snippetgen'`）。
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from datetime import datetime
from pathlib import Path

EXIT_OK = 0
EXIT_PROBE = 2
EXIT_APPLY = 3


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _run(cmd: list[str]) -> tuple[int, str]:
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=1800)
    except (OSError, subprocess.SubprocessError) as e:
        return 127, f"{type(e).__name__}: {e}"
    out = (r.stdout or "") + (r.stderr or "")
    sys.stdout.write(r.stdout or "")
    sys.stderr.write(r.stderr or "")
    return r.returncode, out


def build_moves(topo: dict) -> list[dict]:
    """域→宿主 qa_ 映射：仅「位置↔祖先不一致」且几何宿主唯一可判的 qb_ 才可机械搬迁。"""
    moves = []
    for q in topo.get("qb") or []:
        geo = q.get("geometricQa") or []
        anc = q.get("ancestorQa")
        if len(geo) == 1 and geo[0] != anc:
            moves.append({"qb": q.get("name"), "qbId": q.get("id"),
                          "fromQa": anc, "toQa": geo[0],
                          "reason": "orphan" if not anc else "position_mismatch"})
    return moves


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="uiue-parse A3.6 拓扑自检 + 搬迁清单")
    ap.add_argument("--topology", required=True, help="topology.json 输出")
    ap.add_argument("--moves", required=True, help="搬迁清单输出（仅非 1:1 时生成）")
    ap.add_argument("--cdp-port", required=True, type=int, help="CDP 调试端口")
    ap.add_argument("--apply", action="store_true", help="执行搬迁（需插件可写模式 + 用户授权）")
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args(argv)

    here = Path(__file__).resolve().parent
    probe, fixer = here / "mg_topo_check.js", here / "mg_topo_fix.js"
    for p in (probe, fixer):
        if not p.is_file():
            print(f"[topology] 工具缺失: {p}", file=sys.stderr)
            return EXIT_PROBE

    rc, _ = _run(["node", str(probe), "--out", a.topology, "--cdp", str(a.cdp_port)])
    if rc != 0:
        print(f"[topology] 探针失败 rc={rc}（CDP {a.cdp_port} 不可达 / 无 /file/ 页 / mg 未定义）",
              file=sys.stderr)
        return EXIT_PROBE
    try:
        topo = json.loads(Path(a.topology).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        print(f"[topology] topology.json 不可解析: {e}", file=sys.stderr)
        return EXIT_PROBE

    stats = topo.get("stats") or {}
    domains_qa = int(stats.get("qa") or 0)
    moves = build_moves(topo)
    one_to_one = not moves and not stats.get("orphanQb") and not stats.get("qaOverlaps") \
        and not stats.get("dupQaNames")
    moves_p = Path(a.moves)
    if moves:
        moves_p.parent.mkdir(parents=True, exist_ok=True)
        moves_p.write_text(json.dumps({"moves": moves, "generated_at": _now()},
                                      ensure_ascii=False, indent=1), encoding="utf-8")

    applied = None
    if a.apply:
        if not moves:
            applied = "no-moves"
        else:
            arc, _o = _run(["node", str(fixer), "--moves", str(moves_p),
                            "--cdp", str(a.cdp_port), "--apply"])
            applied = "ok" if arc == 0 else f"failed rc={arc}"
            if arc != 0:
                payload = {"ok": False, "rc": EXIT_APPLY, "counts": stats,
                           "apply": applied, "moves": len(moves),
                           "hint": "插件处于只读模式（mg.mode === 'snippetgen'）？"
                                   "关掉 DevMode / 代码片段面板并运行有编辑权限的插件后重试"}
                print(json.dumps(payload, ensure_ascii=False, indent=1) if a.json else payload)
                return EXIT_APPLY

    payload = {
        "ok": True, "rc": EXIT_OK,
        "counts": {"qa": domains_qa, "qb": stats.get("qb"), "orphanQb": stats.get("orphanQb"),
                   "mismatchQb": stats.get("mismatchQb"), "qaOverlaps": stats.get("qaOverlaps"),
                   "dupQaNames": stats.get("dupQaNames"), "moves": len(moves)},
        "one_to_one": bool(one_to_one),
        "moves_file": str(moves_p) if moves else "",
        "apply": applied,
        "checked_at": _now(),
    }
    if a.json:
        print(json.dumps(payload, ensure_ascii=False, indent=1))
    else:
        print(f"[topology] qa_ {domains_qa} / qb_ {stats.get('qb')} / 迁移条目 {len(moves)} / "
              f"1:1={one_to_one}")
    if moves:
        print(f"[topology] 非 1:1：搬迁清单已落 {moves_p}（{len(moves)} 条）——交设计侧决定是否 "
              f"`--apply`（需可写模式 + 用户授权）；本步不阻断导出", file=sys.stderr)
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
