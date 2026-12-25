#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""gen_rte_stub.py — ASW_RTE.h 契约 stub 生成（MBD-SWE 阶段2）。

MBD 模块的编译期契约 = ASW_RTE.h（对齐 GD32A508_BCM 实证）：
  - 全 extern 全局信号变量（<模块>_<类型简述>_<语义>）
  - 周期任务原型 Task_<模块>_<周期>ms()
  - 契约冻结即 RTE 冻结：freeze 阶段产出 stub（含 GENERATED-STUB 标记行），
    生成代码落地后以生成版替换（受保护 → 幂等跳过，--force 才覆盖）

**「勿覆盖生成版」判据（2026-09-14 重写，UF-20260914-006 / L5-c）**：
  旧实现是 `STUB_MARK not in text` —— **全文子串**匹配，任何一处提及该字面量都会
  翻转闩（09-11 首版溯源注释块写「已移除原 GENERATED-STUB 标记」即因此**实际未受保护**，
  且构建照样绿）。现改为：
    ① 有**显式收尾标记行** `/* FINALIZED-GENERATED: <date> */` ⇒ 受保护（新语义）；
    ② 否则沿用旧语义，但子串 → **行级**匹配：含 `RTW_HEADER_` 且**无 stub 标记行**
       ⇒ 视为已由生成代码替换（**向后兼容**：无新标记的既有生成版仍返回 skipped_generated）。
  ⇒ 保护从此不再依赖「谁都没提过那个字面量」这一无人守护的约定。

`--force` 覆盖前会**备份** `<file>.bak.<YYYYMMDD-HHmmss>` 并打印路径与将丢失行数
（L5-d）：覆盖是整文件替换，且**已真实吃掉过一次手写收尾注释块**（09-14 的 74cbb7e）。

数据源：rte_contract.json（schema yxspec.rte-contract/v1）。目录一律显式传参，
默认只用本仓相对路径，禁止硬编码本机路径。

用法:
  python3 gen_rte_stub.py --rte-contract <json> --out-dir <dir> [--spec-id] [--force] [--json]
  python3 gen_rte_stub.py --finalize --out-dir <dir> [--json]     # 就地声明收尾（不改内容）
  rc=0 written|unchanged|skipped_generated|finalized|finalize_unchanged；rc=2 契约缺失/损坏/空。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from datetime import datetime
from pathlib import Path
from typing import Optional

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
_SHARED = os.path.abspath(os.path.join(_SCRIPT_DIR, "helpers"))
if _SHARED not in sys.path:
    sys.path.insert(0, _SHARED)
from atomic_write import atomic_write_text  # noqa: E402

STUB_MARK = "GENERATED-STUB"
FINALIZED_MARK = "FINALIZED-GENERATED"
HEADER_NAME = "ASW_RTE.h"
RTW_TYPES_INCLUDE = "rtwtypes.h"

# 标记行的**行级前缀**形态（UF-20260914-006 / L5-c(a)）：必须是独立成行、以标记名开头
# 且带冒号的注释行。`^[ \t]*/\*\s*<MARK>\s*:` —— 「提一句」不匹配，「标记行」才匹配。
_STUB_LINE_RE = re.compile(r"^[ \t]*/\*\s*" + re.escape(STUB_MARK) + r"\s*:", re.M)
_FINAL_LINE_RE = re.compile(r"^[ \t]*/\*\s*" + re.escape(FINALIZED_MARK) + r"\s*:", re.M)


def is_generated_version(text: str) -> bool:
    """当前文件内容是否应被视为「生成版」（常规调用不得覆盖）。

    判据见模块 docstring（L5-c）：显式收尾标记行 ⇒ 受保护；否则「含 `RTW_HEADER_`
    且无 stub 标记**行**」。**向后兼容**：无新标记的既有生成版仍返回 True。
    """
    if _FINAL_LINE_RE.search(text):
        return True
    return "RTW_HEADER_" in text and not _STUB_LINE_RE.search(text)

_CTYPE_MAP = {
    "boolean": "boolean_T", "boolean_T": "boolean_T", "bool": "boolean_T",
    "uint8": "uint8_T", "uint8_T": "uint8_T", "uint8_t": "uint8_T",
    "uint16": "uint16_T", "uint16_T": "uint16_T", "uint16_t": "uint16_T",
    "uint32": "uint32_T", "uint32_T": "uint32_T", "uint32_t": "uint32_T",
    "uint64": "uint64_T", "uint64_T": "uint64_T", "uint64_t": "uint64_T",
    "int8": "int8_T", "int8_T": "int8_T", "int8_t": "int8_T",
    "int16": "int16_T", "int16_T": "int16_T", "int16_t": "int16_T",
    "int32": "int32_T", "int32_T": "int32_T", "int32_t": "int32_T",
    "int64": "int64_T", "int64_T": "int64_T", "int64_t": "int64_T",
    "real32": "real32_T", "real32_T": "real32_T", "float": "real32_T",
    "real": "real_T", "real_T": "real_T", "double": "real_T",
}


def _guard(fname: str) -> str:
    return re.sub(r"\W", "_", fname) + "_"


def _ctype(raw) -> str:
    return _CTYPE_MAP.get(str(raw), str(raw))


def _dims(dims) -> str:
    if not dims:
        return ""
    if isinstance(dims, (int, str)):
        return f"[{dims}]"
    return "".join(f"[{d}]" for d in dims)


def parse_rte_contract(json_text: str) -> list:
    """rte_contract.json → [{module, signals, tasks}]（纯函数，容错缺字段）。"""
    d = json.loads(json_text)
    mods = d.get("modules") if isinstance(d, dict) else None
    if not isinstance(mods, list):
        raise ValueError("rte_contract.json 缺 modules 列表")
    out = []
    for m in mods:
        if not isinstance(m, dict) or not m.get("module"):
            continue
        signals = [{
            "name": str(s["name"]),
            "ctype": _ctype(s.get("ctype") or "boolean_T"),
            "dims": s.get("dims") or [],
        } for s in (m.get("signals") or []) if isinstance(s, dict) and s.get("name")]
        tasks = [{"period_ms": t.get("period_ms") if isinstance(t, dict) else t}
                 for t in (m.get("tasks") or []) if t]
        out.append({"module": str(m["module"]), "signals": signals, "tasks": tasks})
    return out


def render_rte_header(modules: list, spec_id: str = "") -> str:
    lines = []
    lines.append(f"#ifndef RTW_HEADER_{_guard(HEADER_NAME)}")
    lines.append(f"#define RTW_HEADER_{_guard(HEADER_NAME)}")
    lines.append("")
    if spec_id:
        lines.append(f"/* spec_id: {spec_id} */")
    lines.append(f'#include "{RTW_TYPES_INCLUDE}"')
    lines.append("")
    lines.append(f"/* {STUB_MARK}: 契约冻结版（swe-coding-do-freeze 产出），"
                 f"生成代码落地后以生成版替换，勿手改 */")
    for mod in sorted(modules, key=lambda m: m["module"]):
        for s in sorted(mod["signals"], key=lambda s: s["name"]):
            lines.append(f'extern {s["ctype"]} {s["name"]}{_dims(s["dims"])};')
    for mod in sorted(modules, key=lambda m: m["module"]):
        for t in sorted(mod["tasks"], key=lambda t: t["period_ms"]):
            lines.append(f"extern void Task_{mod['module']}_{t['period_ms']}ms(void);")
    lines.append("")
    lines.append(f"#endif /* RTW_HEADER_{_guard(HEADER_NAME)} */")
    return "\n".join(lines) + "\n"


def _backup_existing(p: Path, existing: str, content: str) -> tuple:
    """`--force` 覆盖前备份（L5-d）。返回 (备份路径, 将丢失行数)。

    「将丢失行数」= 原文件中在新内容里**找不到**的行数（去空白后逐行比对）——把
    「这次覆盖会吃掉多少原有内容」量化出来，手写注释块被吃掉时尤其需要这个数。
    """
    new_lines = {l.strip() for l in content.splitlines()}
    lost = sum(1 for l in existing.splitlines() if l.strip() and l.strip() not in new_lines)
    ts = datetime.now().strftime("%Y%m%d-%H%M%S")
    bak = p.with_name(p.name + f".bak.{ts}")
    bak.write_text(existing, encoding="utf-8")
    return bak, lost


def finalize_rte_stub(out_path: str) -> tuple:
    """**就地**声明收尾（`--finalize`）：在既有头文件中插入收尾标记行，**不改其余任何字节**。

    刻意**不重新渲染内容**——生成器不认识手写溯源注释块，重渲染会用模板取代它
    （L5-d 记的 74cbb7e 就是这么吃掉一块的）。返回 (status, 备份路径, 丢失行数)；
    status ∈ {finalized, finalize_unchanged}。
    """
    p = Path(out_path)
    if not p.is_file():
        raise FileNotFoundError(f"待收尾的头文件不存在：{p}（本开关只声明终态，不生成内容）")
    existing = p.read_text(encoding="utf-8")
    if _FINAL_LINE_RE.search(existing):
        return "finalize_unchanged", None, 0
    marker = f"/* {FINALIZED_MARK}: {datetime.now().strftime('%Y-%m-%d')} */"
    lines = existing.splitlines()
    # 插在 include 段之后（保证在任何生成物之上、guard 之下），保持其余行原样
    idx = 0
    for i, l in enumerate(lines[:12]):
        if l.strip().startswith('#include "'):
            idx = i + 1
    lines.insert(idx, marker)
    atomic_write_text(str(p), "\n".join(lines) + "\n")
    return "finalized", None, 0


def write_rte_stub(out_path: str, content: str, force: bool = False) -> tuple:
    """写 RTE.h stub（幂等/防覆盖）。返回 (status, 备份路径|None, 丢失行数)。

    status ∈ written|unchanged|skipped_generated —— **字符串取值与旧版一致**，
    仅返回值由裸字符串改为三元组（新增备份留痕所需）。
    """
    p = Path(out_path)
    if p.is_file():
        existing = p.read_text(encoding="utf-8")
        if existing == content:
            return "unchanged", None, 0
        if is_generated_version(existing) and not force:
            return "skipped_generated", None, 0
        if force:
            # L5-d：整文件替换前备份 + 打印路径与将丢失行数
            bak, lost = _backup_existing(p, existing, content)
            print(f"[gen_rte_stub] WARN: --force 覆盖 {p.name} —— 原内容已备份到 {bak}"
                  f"（其中 {lost} 行不在新内容里）；.bak 属未跟踪文件，勿提交",
                  file=sys.stderr)
            atomic_write_text(str(p), content)
            return "written", str(bak), lost
    atomic_write_text(str(p), content)
    return "written", None, 0


def main(argv: Optional[list] = None) -> int:
    ap = argparse.ArgumentParser(description="ASW_RTE.h 契约 stub 生成（MBD 模块编译期契约）")
    ap.add_argument("--rte-contract", help="rte_contract.json 路径（生成模式必填）")
    ap.add_argument("--out-dir", default="project/source/app_src/rte",
                    help="输出目录（默认本仓约定 project/source/app_src/rte）")
    ap.add_argument("--spec-id", default="", help="spec_id（写入头部注释，可选）")
    grp = ap.add_mutually_exclusive_group()
    grp.add_argument("--force", action="store_true",
                     help="覆盖生成代码版（默认跳过）；覆盖前备份 .bak.<ts> 并打印将丢失行数")
    grp.add_argument("--finalize", action="store_true",
                     help="就地声明收尾：在既有头文件插入 /* FINALIZED-GENERATED: <date> */ 标记行，"
                          "**不重新渲染内容**（保护手写注释块）；此后常规调用一律 skipped_generated")
    ap.add_argument("--json", action="store_true", help="JSON 输出")
    args = ap.parse_args(argv)

    out_path = os.path.join(args.out_dir, HEADER_NAME)

    # ---- --finalize：只声明终态，不生成/不重渲染 ----
    if args.finalize:
        try:
            status, backup, lost = finalize_rte_stub(out_path)
        except (OSError, FileNotFoundError) as e:
            print(f"[gen_rte_stub] ERROR: 收尾失败：{e}", file=sys.stderr)
            return 2
        result = {"status": status, "path": out_path, "backup": backup, "lost_lines": lost}
        if args.json:
            print(json.dumps(result, ensure_ascii=False, indent=2))
        else:
            print(f"[gen_rte_stub] {status}: {out_path}"
                  + ("（已含收尾标记，无改动）" if status == "finalize_unchanged"
                     else "（已插入收尾标记行，其余内容未动）"))
        return 0

    if not args.rte_contract:
        print("[gen_rte_stub] ERROR: 生成模式必须给 --rte-contract（或改用 --finalize）",
              file=sys.stderr)
        return 2
    try:
        with open(args.rte_contract, encoding="utf-8") as f:
            modules = parse_rte_contract(f.read())
    except (OSError, ValueError, json.JSONDecodeError) as e:
        print(f"[gen_rte_stub] ERROR: 读取/解析 rte_contract 失败：{e}", file=sys.stderr)
        return 2
    if not modules:
        print("[gen_rte_stub] ERROR: rte_contract.json 无有效模块（modules 为空）", file=sys.stderr)
        return 2

    content = render_rte_header(modules, spec_id=args.spec_id)
    try:
        status, backup, lost = write_rte_stub(out_path, content, force=args.force)
    except OSError as e:
        print(f"[gen_rte_stub] ERROR: 写入失败：{e}", file=sys.stderr)
        return 2

    result = {"status": status, "path": out_path, "backup": backup, "lost_lines": lost,
              "modules": [m["module"] for m in modules],
              "signals": sum(len(m["signals"]) for m in modules),
              "tasks": sum(len(m["tasks"]) for m in modules)}
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        extra = f" | 备份 {backup}（丢失 {lost} 行）" if backup else ""
        print(f"[gen_rte_stub] {status}: {out_path}"
              f"（{len(result['modules'])} 模块 / {result['signals']} 信号 / {result['tasks']} 任务）"
              f"{extra}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
