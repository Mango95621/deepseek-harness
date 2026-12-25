#!/usr/bin/env python3
"""arch_clq_gate.py — SWE.2 Gate Check: CLQ blocking 扫描

作用：扫描 clq_index.json，任何 severity==blocking 且 status 未关闭的条目 → exit 1 阻断。
未关闭集合 = {'answered','closed','resolved','dismissed'} 之外的所有状态。

退出码：
  0  无未关闭的 blocking CLQ
  1  存在未关闭的 blocking CLQ（门槛阻断）
  2  clq_index.json 缺失或 JSON 损坏（调用方按 ARCH-B 处理）
"""
import argparse
import json
import sys
from pathlib import Path

CLOSED = ("answered", "closed", "resolved", "dismissed")
DEFAULT = "project/inputs/clarify/clq_index.json"


def main() -> int:
    ap = argparse.ArgumentParser(description="CLQ blocking 扫描门禁")
    ap.add_argument("--clq-index", default=DEFAULT, help=f"clq_index.json 路径（默认 {DEFAULT}）")
    args = ap.parse_args()

    p = Path(args.clq_index)
    if not p.is_file():
        print(f"✗ clq_index.json 缺失：{p}", file=sys.stderr)
        return 2
    try:
        with p.open(encoding="utf-8") as f:
            data = json.load(f)
    except Exception as e:  # noqa: BLE001
        print(f"✗ clq_index.json 解析失败：{e}", file=sys.stderr)
        return 2

    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8")
        except Exception:  # noqa: BLE001
            pass

    blocking_open = [
        it for it in data.get("items", [])
        if it.get("severity") == "blocking"
        and it.get("status") not in CLOSED
    ]
    if blocking_open:
        print("✗ 以下 CLQ 为 blocking 且未关闭：")
        for it in blocking_open:
            desc = (it.get("description") or "")[:80]
            print(f"  - {it.get('clq_id')}: {desc} [status={it.get('status')}]")
        return 1
    print("✓ 无未关闭的 blocking CLQ")
    return 0


if __name__ == "__main__":
    sys.exit(main())
