#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""check_port_bridge.py — 模型端口符号桥接校验（F1-G3，fail-closed）。

职责：断言 rte_contract v2 每信号的 storage_class 契约与生成代码实际导出的
符号形态一致。杀掉 P0 类事故：建模未配存储类 → ERT 落 ExtU/ExtY 结构体 →
wrapper 仍读写裸全局 → 编译通过但数据通路断裂（结构体成员不是外部符号，
链接器不报错，行为静默失效）。

判定规则（契约=权威）：
  storage_class == ImportedExtern / ExportedGlobal
      → <model>.h 或 <model>.c 必须存在裸全局定义/声明：`<ctype> <model_port>;`
        （extern 声明在 .h、定义在 .c，两处任一命中即认）
  storage_class == Default
      → <model>.h 必须存在 `ExtU_<model>_T` / `ExtY_<model>_T` 结构体，
        且成员含 model_port 名
  storage_class 缺失（旧契约）→ rc=2（先重跑 gen_rte_contract）

ctype 归一：契约 uint8_t ↔ ERT uint8_T（_T 后缀差异忽略，宽度匹配即可）。
输出：逐信号推导 JSON（--out），供校核报告/集成记录引用。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path
from typing import Optional

if getattr(sys, "frozen", False) or __package__ in (None, ""):
    _SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
    if _SCRIPT_DIR not in sys.path:
        sys.path.insert(0, _SCRIPT_DIR)

# ctype 归一：宽度 + 有无符号相等即视为同一类型（uint8_t == uint8_T == INT8U 不在此列，
# wrapper 侧 INT8U 由 编码规则 类型表负责，本校验只管 ERT 输出面）
_CTYPE_NORM = {
    "uint8_t": "u8", "uint8_T": "u8",
    "uint16_t": "u16", "uint16_T": "u16",
    "uint32_t": "u32", "uint32_T": "u32",
    "int8_t": "s8", "int8_T": "s8",
    "int16_t": "s16", "int16_T": "s16",
    "int32_t": "s32", "int32_T": "s32",
    "boolean_t": "bool", "boolean_T": "bool", "bool": "bool",
}


def norm_ctype(t: str) -> str:
    return _CTYPE_NORM.get(str(t).strip(), str(t).strip().lower())


def load_contract(path: str) -> dict:
    with open(path, encoding="utf-8") as f:
        d = json.load(f)
    schema = str(d.get("schema") or "")
    if not schema.startswith("yxspec.rte-contract/v"):
        raise ValueError(f"契约 schema 非法: {schema}（本工具消费 rte-contract/v2+）")
    major = int(schema.rsplit("/v", 1)[1].split(".")[0])
    if major < 2:
        raise ValueError(f"契约 schema={schema} 无 storage_class 字段（F1-G1 起才有）——先重跑 gen_rte_contract")
    return d


def collect_generated_symbols(gen_root: str, module: str, model: str) -> dict:
    """从生成代码 .h/.c 提取实际符号形态：
    returns {"bare_global": {name: ctype}, "struct_members": {ExtU: [..], ExtY: [..]}}
    """
    gdir = Path(gen_root) / module
    src = ""
    for fn in (f"{model}.h", f"{model}.c", f"{model}_private.h"):
        p = gdir / fn
        if p.is_file():
            src += p.read_text(encoding="utf-8", errors="replace") + "\n"
    out = {"bare_global": {}, "struct_members": {"ExtU": [], "ExtY": []}}
    # 先收集结构体 typedef 块体（成员行要从裸全局判定中排除——
    # 结构体成员 `uint32_T CanRouteEvt;` 形态与裸全局声明相同，但作用域不同）
    struct_bodies = []
    for kind in ("ExtU", "ExtY"):
        m = re.search(
            r"typedef struct\s*\{([^}]*)\}\s*" + kind + r"[A-Za-z0-9_]*_T;",
            src, re.S)
        if m:
            struct_bodies.append(m.group(1))
            for mm in re.finditer(
                    r"(?:uint\d+_T|int\d+_T|boolean_T)\s+(\w+)\s*;", m.group(1)):
                out["struct_members"][kind].append(mm.group(1))
    # 裸全局：`extern? <ctype> <name>;`，排除结构体块体内的行
    def in_struct_body(decl_span_text: str) -> bool:
        for body in struct_bodies:
            if decl_span_text.strip() in body:
                return True
        return False
    for m in re.finditer(
            r"(?:extern\s+)?(uint\d+_T|int\d+_T|boolean_T)\s+(\w+)\s*;", src):
        if in_struct_body(m.group(0)):
            continue
        out["bare_global"][m.group(2)] = m.group(1)
    return out


def adjudicate_module(module: dict, gen_root: str, symbols: dict) -> dict:
    rows = []
    for s in module.get("signals") or []:
        name = s.get("name") or ""
        sc = s.get("storage_class") or ""
        port = s.get("model_port") or name
        ctype = s.get("ctype") or ""
        row = {"signal": name, "storage_class": sc, "model_port": port,
               "verdict": "pass", "evidence": ""}
        if not sc:
            row["verdict"] = "missing_contract"
            row["evidence"] = "契约缺 storage_class（重跑 gen_rte_contract）"
        elif sc == "Default":
            kind = "ExtU" if s.get("direction") == "IN" else "ExtY"
            hit = port in symbols["struct_members"].get(kind, [])
            row["evidence"] = f"{kind} 结构体成员含 {port}: {hit}"
            if not hit:
                row["verdict"] = "missing"
        else:
            # ImportedExtern / ExportedGlobal → 裸全局
            decl = symbols["bare_global"].get(port)
            hit = decl is not None and norm_ctype(decl) == norm_ctype(ctype)
            row["evidence"] = (f"裸全局 {port}[{decl or '缺失'}] "
                               f"期望 {ctype}: {hit}")
            if decl is None:
                row["verdict"] = "missing"
            elif not hit:
                row["verdict"] = "ctype_mismatch"
        rows.append(row)
    return {"module": module.get("module"), "module_id": module.get("module_id"),
            "rows": rows, "fail": [r for r in rows if r["verdict"] != "pass"]}


def main(argv: Optional[list] = None) -> int:
    ap = argparse.ArgumentParser(description="模型端口符号桥接校验（F1-G3）")
    ap.add_argument("--rte-contract", required=True)
    ap.add_argument("--gen-root", default="project/source/app_src/mbd_gen")
    ap.add_argument("--out", default="project/tasks/mbd-dev/.spawn/port-bridge-derivation.json")
    args = ap.parse_args(argv)

    try:
        rtc = load_contract(args.rte_contract)
    except (OSError, ValueError, json.JSONDecodeError) as e:
        print(f"[check_port_bridge] BLOCK: {e}", file=sys.stderr)
        return 2

    derivation = {"schema": "yxspec.mbd-port-bridge/v1", "modules": [], "fail_count": 0}
    for mod in rtc.get("modules") or []:
        mn = mod.get("module") or ""
        model = None
        manifest_p = Path(args.gen_root) / mn / "mbd_codegen_manifest.json"
        if manifest_p.is_file():
            try:
                model = json.loads(manifest_p.read_text(encoding="utf-8")).get("model", "").removesuffix(".slx")
            except (OSError, ValueError, json.JSONDecodeError):
                model = None
        if not model:
            print(f"[check_port_bridge] BLOCK: {mn} 缺 manifest/模型名", file=sys.stderr)
            return 2
        symbols = collect_generated_symbols(args.gen_root, mn, model)
        result = adjudicate_module(mod, args.gen_root, symbols)
        derivation["modules"].append(result)
        derivation["fail_count"] += len(result["fail"])

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(derivation, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"[check_port_bridge] {len(derivation['modules'])} modules / "
          f"fail={derivation['fail_count']} → {args.out}")
    return 2 if derivation["fail_count"] else 0


if __name__ == "__main__":
    sys.exit(main())
