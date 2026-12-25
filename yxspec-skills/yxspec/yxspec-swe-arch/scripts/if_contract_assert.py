#!/usr/bin/env python3
"""if_contract_assert.py — SWE.3 Gate Check 契约语义完整性断言

断言：
  - contract.freeze.confirmed is True
  - contract.modules 非空
  - contract.cross_module_contract 存在
任一失败 → exit 1（门槛阻断，建议先完成 swe-arch 架构设计流程）。

退出码：0 通过；1 断言失败；2 文件缺失/损坏。
"""
import argparse
import json
import sys
from pathlib import Path

DEFAULT = "project/inputs/extracted/swe-arch/sw-arch-if-contract.json"


def main() -> int:
    ap = argparse.ArgumentParser(description="SWE.3 契约语义完整性断言")
    ap.add_argument("--contract", default=DEFAULT, help=f"sw-arch-if-contract.json 路径（默认 {DEFAULT}）")
    args = ap.parse_args()

    p = Path(args.contract)
    if not p.is_file():
        print(f"FAIL:missing {p}", file=sys.stderr)
        return 2
    try:
        d = json.loads(p.read_text(encoding="utf-8"))
    except Exception as e:  # noqa: BLE001
        print(f"FAIL:cmd=contract-assert 读取失败 {e}", file=sys.stderr)
        return 2

    errors = []
    if d.get("freeze", {}).get("confirmed") is not True:
        errors.append("freeze.confirmed != True")
    if not d.get("modules"):
        errors.append("modules 为空")
    if not d.get("cross_module_contract"):
        errors.append("cross_module_contract 缺失")
    if errors:
        print(f"FAIL:cmd=contract-assert rc=1 {errors}", file=sys.stderr)
        return 1
    print("✓ contract-assert pass")
    return 0


if __name__ == "__main__":
    sys.exit(main())
