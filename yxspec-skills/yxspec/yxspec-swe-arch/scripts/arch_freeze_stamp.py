#!/usr/bin/env python3
"""arch_freeze_stamp.py — 冻结状态盖章 + confirmed_at 落盘

消除原流程「confirmed_at 只写文件未捕获到 shell 变量、跨 bash 块丢失」的脆弱点：
本脚本把 confirmed_at 写入 preview YAML 的同时回显到 stdout（编排器可直接捕获或留档）。

模式：
  --kind mapping   写 freeze_status / confirmed_at / confirmed_scope(4项)  ← 任务 8 主体冻结
  --kind contract  写 contract_freeze_status / contract_confirmed_at        ← 任务 9 契约冻结

前置断言（ISSUE-02/06：断言失败不写任何状态字段，且无 --force 绕过口；确需强盖走变更管理）：
  --kind mapping   先 scan_arch.py mapping-validate --require-arch-complete rc=0，
                   再 preview 须含「模块质量决策初判表」章节（标题 + 10 行内表头分隔行），后盖章
  --kind contract  先 mapping-validate 基础校验 rc=0，再 cross_module_contract.dependencies 非空，后盖章

用法：
  python3 arch_freeze_stamp.py --preview <preview.md> --kind mapping [--at "YYYY-MM-DD HH:mm:SS"]
                       [--mapping <mod-swr-mapping.json>]
  → stdout 打印 confirmed_at（供任务 10.4 --confirmed-at 使用）
  mapping 路径缺省从 preview 同目录 mod-swr-mapping.json 推导。

退出码：0 成功；2 preview/mapping 缺失、前置断言失败或参数错。
"""
import argparse
import json
import re
import subprocess
import sys
from datetime import datetime
from pathlib import Path

MAPPING_SCOPE = ["module_catalog", "module_action", "swr_primary_mapping", "quality_decisions"]
HERE = Path(__file__).resolve().parent


def now_str() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def refuse(msg: str) -> int:
    print(f"✗ freeze refused: {msg}", file=sys.stderr)
    return 2


def run_mapping_validate(mapping: Path, require_arch_complete: bool):
    """调包内 scan_arch.py mapping-validate，返回 (rc, violations)。stdout 已是纯 JSON。"""
    cmd = [sys.executable, str(HERE / "scan_arch.py"),
           "mapping-validate", "--mapping", str(mapping)]
    if require_arch_complete:
        cmd.append("--require-arch-complete")
    p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8")
    violations = -1
    try:
        d = json.loads(p.stdout)
        violations = int(d.get("summary", {}).get("violations", -1))
    except Exception:  # noqa: BLE001 — 输出不可解析时以 rc 为准，violations 置 -1
        pass
    return p.returncode, violations


def preview_has_qd_table(text: str) -> bool:
    """preview 必含「模块质量决策初判表」章节：标题行 + 其后 10 行内出现表头分隔行（防空表）。"""
    lines = text.splitlines()
    for i, line in enumerate(lines):
        if re.match(r"^#+\s*模块质量决策初判表", line):
            for l in lines[i + 1:i + 11]:
                if re.search(r"\|\s*-{3,}", l):
                    return True
            return False
    return False


def ensure_block(text: str, block: str) -> str:
    """幂等：若已含该 key 的块则整块替换（key 行 + 后续连续的缩进行与同块姊妹键行），否则追加到末尾。"""
    import re
    first_key = block.splitlines()[0].split(":")[0]
    # 仅当 key 作为行首 YAML key 存在时才替换（避免装饰文本中的子串误判致静默丢弃）
    if re.search(rf"^\**\s*{re.escape(first_key)}\s*\*{{0,2}}\s*:", text, re.M):
        sibs = "|".join(re.escape(ln.split(":")[0].strip()) for ln in block.splitlines() if ":" in ln)
        # 旧块边界 = 连续的缩进行 / 同块姊妹键行（[ \t] 防 \s 把空行当缩进行吞掉；
        # 姊妹键取新块键闭集，防吞相邻他块——mapping 块末尾无空行紧跟 contract 块）
        unit = rf"(?:[ \t][^\n]*|(?:{sibs})\s*:[^\n]*)\n"
        pat = re.compile(rf"^{re.escape(first_key)}\s*:[^\n]*\n(?:{unit})*", re.M)
        return pat.sub(block.rstrip() + "\n\n", text, count=1)
    sep = "" if text.endswith("\n") else "\n"
    return text + sep + block.rstrip() + "\n"


def main() -> int:
    ap = argparse.ArgumentParser(description="冻结状态盖章")
    ap.add_argument("--preview", required=True, help="sw-arch-framework-preview.md 路径")
    ap.add_argument("--kind", required=True, choices=["mapping", "contract"])
    ap.add_argument("--at", default="", help="已知的 confirmed_at；空则取当前时间")
    ap.add_argument("--mapping", default="",
                    help="mod-swr-mapping.json 路径；缺省从 preview 同目录推导")
    args = ap.parse_args()

    p = Path(args.preview)
    if not p.is_file():
        print(f"✗ preview 缺失：{p}", file=sys.stderr)
        return 2

    mapping = Path(args.mapping) if args.mapping else (p.parent / "mod-swr-mapping.json")
    if not mapping.is_file():
        return refuse(f"mapping not found: {mapping}（盖章前置校验无法执行）")

    # --- 前置门禁断言（全部通过才允许写状态字段；断言失败不触碰 preview）---
    if args.kind == "mapping":
        rc, violations = run_mapping_validate(mapping, require_arch_complete=True)
        if rc != 0:
            return refuse(
                f"require-arch-complete failed ({violations} violations) — "
                f"先修复 mapping 后再冻结")
        text = p.read_text(encoding="utf-8")
        if not preview_has_qd_table(text):
            return refuse("preview missing quality-decisions table（模块质量决策初判表章节缺失或空表）")
    else:  # contract
        rc, violations = run_mapping_validate(mapping, require_arch_complete=False)
        if rc != 0:
            return refuse(
                f"mapping-validate failed ({violations} violations) — 契约冻结前 mapping 须自洽")
        try:
            payload = json.loads(mapping.read_text(encoding="utf-8"))
        except Exception as e:  # noqa: BLE001
            return refuse(f"mapping JSON 解析失败: {e}")
        cmc = payload.get("cross_module_contract")
        if not isinstance(cmc, dict) or not cmc.get("dependencies"):
            return refuse("cross_module_contract.dependencies 缺失或为空 — 先完成任务 9 契约分析")
        text = p.read_text(encoding="utf-8")

    confirmed_at = args.at.strip() or now_str()
    # ARCH-B10 零阻塞：confirmed_at 为空兜底（本脚本已用 now_str() 保证非空，此分支防御）
    if not confirmed_at:
        confirmed_at = now_str()

    if args.kind == "mapping":
        scope_lines = "\n".join(f"  - {s}" for s in MAPPING_SCOPE)
        block = f"freeze_status: confirmed\nconfirmed_at: {confirmed_at}\nconfirmed_scope:\n{scope_lines}\n"
    else:
        block = f"contract_freeze_status: confirmed\ncontract_confirmed_at: {confirmed_at}\n"

    new_text = ensure_block(text, block)
    p.write_text(new_text, encoding="utf-8")
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8")
        except Exception:  # noqa: BLE001
            pass
    print(confirmed_at)
    return 0


if __name__ == "__main__":
    sys.exit(main())
