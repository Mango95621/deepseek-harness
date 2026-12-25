#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""index-types/aggregate run.py —— index-types 步门禁 + 共享类型三区渲染（仅 stdlib）。

收编旧 .claude/scripts/gate_arch_if.py 的 --gate index-types 判定；渲染逻辑收编旧
render_shared_types.py（jinja2，非 stdlib）为 stdlib 字段替换同构实现（模板
sw-shared-types.md.tpl 的三段 {% for %}{% if origin == ... %} 结构逐段渲染）。

  --mode entry          前置门禁：存在任意 sw-if-*-if-mod-*.md。rc=0 放行；rc=2 阻断（停步回 ifmod 步）。
  --mode shared-types   classify JSON → sw-shared-types.md（旧 render_shared_types.py 语义：
                        spec_id/project_name/author/major/minor/datetime + default_dsc_header 兜底；
                        三区按 origin ∈ if_signature/dsc_table/message_bus_table 分段）。
                        模板节标题/表格结构与旧件逐字一致；rc=0 成功，rc=2 输入缺失。

零 DEFAULT 路径参数（required=True）；UTF-8 输出；--json 吐计数（三区计数）。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime
from pathlib import Path

_IF_MOD_GLOB = "sw-if-*-if-mod-*.md"


def _load_json(p: Path):
    return json.loads(p.read_text(encoding="utf-8"))


def _emit(payload: dict, as_json: bool) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8")
        except Exception:  # noqa: BLE001
            pass
    if as_json:
        print(json.dumps(payload, ensure_ascii=False))
    return 0


def _esc(v) -> str:
    """模板插值的最小转义：None→空串，list→逗号连接（jinja2 join(', ') 同构）。"""
    if v is None:
        return ""
    if isinstance(v, (list, tuple)):
        return ", ".join(str(x) for x in v)
    return str(v)


def _d(item: dict, *keys, default=""):
    for k in keys:
        if item.get(k):
            return item[k]
    return default


def _render_shared_types(a) -> int:
    classify_p = Path(a.classify_json)
    tpl_p = Path(a.template)
    if not classify_p.is_file():
        print(f"[index-types] FAIL:missing {classify_p.as_posix()}", file=sys.stderr)
        return 2
    if not tpl_p.is_file():
        print(f"[index-types] FAIL:missing {tpl_p.as_posix()}", file=sys.stderr)
        return 2
    c = _load_json(classify_p)
    tpl = tpl_p.read_text(encoding="utf-8")
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")

    scalar = {
        "spec_id": c.get("spec_id", ""),
        "project_name": a.project_name or c.get("project_name") or c.get("spec_id", ""),
        "author": c.get("author", "yxspec"),
        "major": c.get("major", "1"),
        "minor": c.get("minor", "0"),
        "datetime": now,
        "default_dsc_header": a.default_dsc_header or "待 swe-coding-plan 编码契约定义（新增类型）",
    }
    out = tpl
    # 标量插值：裸 `{{ k }}` 与 jinja 带默认过滤器的 `{{ k | default(fallback, true) }}` 两种形态都替换
    # （jinja2 default(fallback, true) 的兜底语义由 scalar 已按同序兜底，值一致）。
    out = out.replace("{{ project_name | default(spec_id, true) }}", _esc(scalar["project_name"]))
    for k, v in scalar.items():
        out = out.replace("{{ %s }}" % k, _esc(v))

    new_defs = c.get("new_definitions") or []
    existing = c.get("existing_shared_types") or []
    gaps = c.get("upstream_gaps") or []

    def _rows(items: list, origin: str, row_tpl: str, cells) -> str:
        """渲染 §1.x 表行：origin 过滤 → cells(item) 取元组 → row_tpl % 元组（空区仅表头）。"""
        buf = []
        for it in items:
            if origin and (it.get("origin") or "") != origin:
                continue
            buf.append(row_tpl % cells(it))
        return "".join(buf)

    # 三节区整段重写：§1（1.1~1.3）与 §2/§3 按模板节标题切片后替换整个区间，
    # 模板里残留的 jinja for/if 行不进产物（空区保留表头行，与 jinja2 渲染一致）。
    i1 = out.index("## 1.")
    i2 = out.index("## 2.")
    i3 = out.index("## 3.")
    m = re.search(r"\n---\s*\n", out[i3:])
    i3end = i3 + m.start() + 1 if m else len(out)   # 尾部 --- 分隔线保留
    sec1 = (
        "## 1. 需新增的公共定义清单 / New Public Definitions [definition_status=new]\n\n"
        "> 来源 classify JSON 的 `new_definitions[]`：源码 `project/source/app_src/**/*.h` 中未检索到定义的项。\n\n"
        "### 1.1 接口签名引入的新类型 / New Types from IF Signatures\n\n"
        "| 类型名 | 类别 | 引用模块 | 来源 API | 建议定义头文件 |\n"
        "|--------|------|---------|---------|---------------|\n"
        + _rows(new_defs, "if_signature",
                "| `%s` | %s | %s | %s | %s |\n",
                lambda it: (_esc(it.get("name", "")), _esc(it.get("kind", "")),
                            _esc(_d(it, "ref_modules")), _esc(_d(it, "derived_from")),
                            _esc(it.get("suggested_header") or scalar["default_dsc_header"])))
        + "\n### 1.2 跨模块共享数据块（DSC）/ Shared DSC Data Blocks\n\n"
        "| DSC 数据项 | 类型 | 写方模块 | 读方模块 | 建议定义位置 | 说明 |\n"
        "|-----------|------|---------|---------|-------------|------|\n"
        + _rows(new_defs, "dsc_table",
                "| `%s` | %s | %s | %s | %s | %s：%s |\n",
                lambda it: (_esc(_d(it, "type_name", "name")), _esc(it.get("kind", "")),
                            _esc(_d(it, "publisher_modules")), _esc(_d(it, "subscriber_modules")),
                            _esc(it.get("suggested_header") or scalar["default_dsc_header"]),
                            _esc(it.get("name", "")), _esc(it.get("description") or "")))
        + "\n### 1.3 消息总线 payload（如上游已提供 message_bus）/ Message Bus Payloads\n\n"
        "| payload 类型 | 消息 ID | 发布方 | 订阅方 | 建议定义位置 |\n"
        "|-------------|---------|--------|--------|-------------|\n"
        + _rows(new_defs, "message_bus_table",
                "| `%s` | %s | %s | %s | %s |\n",
                lambda it: (_esc(it.get("name", "")), _esc(it.get("message_id") or "—"),
                            _esc(_d(it, "ref_modules")), _esc(_d(it, "ref_modules")),
                            _esc(it.get("suggested_header") or scalar["default_dsc_header"])))
    )
    r_2 = "| 类型名 | 类别 | 定义位置 | 使用方模块 |\n|--------|------|---------|-----------|\n"
    for it in existing:
        r_2 += ("| `%s` | %s | `%s` | %s |\n" % (
            _esc(_d(it, "type_name", "name")), _esc(it.get("kind", "")),
            _esc(it.get("definition_at") or "—"), _esc(_d(it, "ref_modules"))))
    sec2 = (
        "## 2. 已存在共享类型索引 / Existing Shared Type Index [definition_status=existing]\n\n"
        "> 来源 classify JSON 的 `existing_shared_types[]`：源码已定义，仅索引不重复定义。\n\n"
        + r_2
    )
    sec3 = (
        "## 3. 上游数据缺口 / Upstream Gaps\n\n"
        "> 来源 classify JSON 的 `upstream_gaps[]`：上游 SW-ARCH 缺失的共享定义来源。\n\n"
        "| 缺口项 | 状态 | 说明 |\n|--------|------|------|\n"
        + "".join("| `%s` | %s | %s |\n" % (
            _esc(_d(g, "item", "name") or "—"), _esc(g.get("status") or "—"),
            _esc(g.get("reason") or "")) for g in gaps)
    )
    out = out[:i1] + sec1 + "\n" + sec2 + "\n" + sec3 + out[i3end:]

    out_p = Path(a.out)
    out_p.parent.mkdir(parents=True, exist_ok=True)
    out_p.write_text(out, encoding="utf-8")
    return _emit({"ok": True, "mode": "shared-types", "out": str(out_p), "chars": len(out),
                  "new": len(new_defs), "existing": len(existing), "upstream_gaps": len(gaps)},
                 a.json)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="index-types-run", description=__doc__)
    ap.add_argument("--mode", required=True, choices=["entry", "shared-types"])
    ap.add_argument("--if-dir", required=True, help="IF-MOD/IF-INDEX 目录（--mode entry 必填；= <cell.config.if_dir>）")
    ap.add_argument("--classify-json", default=None,
                    help="classify JSON（--mode shared-types 必填；= <cell.config.classify_json>）")
    ap.add_argument("--template", default=None,
                    help="渲染模板（--mode shared-types 必填；= <cell.config.classify_template>）")
    ap.add_argument("--out", default=None, help="sw-shared-types.md 输出（--mode shared-types 必填）")
    ap.add_argument("--project-name", default=None, help="项目名称（覆盖 classify 兜底）")
    ap.add_argument("--default-dsc-header", default=None, help="DSC 建议定义头兜底文本")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)

    if args.mode == "shared-types":
        for req, val in (("classify-json", args.classify_json), ("template", args.template),
                         ("out", args.out)):
            if not val:
                print(f"[index-types] 用法错误：--mode shared-types 需要 --{req}", file=sys.stderr)
                return 2
        return _render_shared_types(args)

    # mode=entry —— 旧 gate_arch_if --gate index-types 判定
    if_dir = Path(args.if_dir)
    mods = sorted(if_dir.glob(_IF_MOD_GLOB)) if if_dir.is_dir() else []
    if not mods:
        print(f"[index-types] BLOCK：{if_dir.as_posix()}/{_IF_MOD_GLOB} 无任何 IF-MOD（先执行 ifmod 步）",
              file=sys.stderr)
        return 2
    return _emit({"ok": True, "mode": "entry", "if_mod_count": len(mods)}, args.json)


if __name__ == "__main__":
    sys.exit(main())
