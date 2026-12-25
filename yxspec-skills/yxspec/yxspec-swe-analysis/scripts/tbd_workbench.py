#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""tbd_workbench.py — TBD 澄清工作面（旧 pipeline.py extract-tbd / apply-tbd 子命令迁移）。

源语义逐条保留：

- ``extract_tbd`` —— 从既有 SW-SRS 反向抽取 TBD 条目并 (重)渲染独立工作面
  ``tbd-{裸 spec_id}.md``；``update_srs=True`` 时同时把主文档 §7 收薄为指针（与 merge 后格式一致）。
- ``apply_tbd`` —— 读工作面里 ``status=resolved`` 的行，按「最终字段内容」整行替换回 SW-SRS
  对应字段；``pending`` / ``wontfix`` 原样保留；字段行/SWR 锚点定位失败逐条进 errors。

两函数都不改主文档结构（字段级定点回写），失败以 counts + errors 返回（不抛），供 run.py 组 JSON。
本文件自包含（stdlib + 同目录 partial_io/merger/swr_io），不 import core。
"""
from __future__ import annotations

import re
from pathlib import Path

from swr_io import load_config
import merger


def _parse_swrs_from_srs(srs_text: str, spec_id: str) -> list[dict]:
    """反向解析 SW-SRS markdown → [{formal_id, body}]（供 merger 的 TBD helper 消费）。

    SW-SRS 在场但中间态 swrs 已丢弃时（merge 之后手改过主文档、或工作面丢失）用。
    """
    swrs: list[dict] = []
    pat = re.compile(
        rf'<a id="({re.escape(spec_id)}-SWR-[A-Z]+-\d+)"></a>'
        r'(.*?)(?=<a id="' + re.escape(spec_id) + r'-SWR-|## \d|\n# 第|\Z)',
        re.DOTALL,
    )
    for m in pat.finditer(srs_text):
        swrs.append({"formal_id": m.group(1), "body": m.group(2)})
    return swrs


def extract_tbd(config_path: Path, output: Path, out: Path | None = None,
                update_srs: bool = False) -> dict:
    """反向抽取 TBD → (重)渲染工作面；可选把主文档 §7 收薄为指针。"""
    cfg = load_config(Path(config_path))
    spec_id = cfg["spec_id"]
    srs_path = Path(output)
    srs_text = srs_path.read_text(encoding="utf-8")
    swrs = _parse_swrs_from_srs(srs_text, spec_id)
    tbd_text = merger.render_tbd_file(spec_id, swrs, srs_path.name)
    out_path = Path(out) if out else \
        srs_path.parent / f"tbd-{merger.sibling_stem(spec_id)}.md"
    out_path.write_text(tbd_text, encoding="utf-8")
    rows = merger.collect_tbd_rows(swrs)
    result = {
        "tbd_output": str(out_path),
        "swr_total": len(swrs),
        "tbd_count": len(rows),
        "srs_section7_updated": False,
    }
    if update_srs:
        sec7_re = re.compile(
            r"# 第7章：开放问题（TBD-UNRESOLVED）.*?(?=\n# 第8章)",
            re.DOTALL,
        )
        tbd_filename = out_path.name
        if rows:
            new_sec7 = (
                "# 第7章：开放问题（TBD-UNRESOLVED）\n"
                "\n"
                f"本文档共 **{len(rows)} 处** `[TBD-UNRESOLVED]` 标记，"
                f"详见独立澄清工作面：[`{tbd_filename}`](./{tbd_filename})。\n"
                "\n"
                "> 工作流：人工在 tbd 文件「最终字段内容」列填入澄清结果，"
                "将「状态」改为 `resolved`，然后运行 "
                "`python3 <merge 步策略 run.py> --mode apply-tbd "
                f"--tbd {tbd_filename} --output {srs_path.name}` "
                "将澄清结果回写到 SWR 对应字段位置。\n"
                "\n"
                "---\n"
                "\n"
            )
        else:
            new_sec7 = (
                "# 第7章：开放问题（TBD-UNRESOLVED）\n"
                "\n"
                "_（本文档无 TBD-UNRESOLVED 标记）_\n"
                "\n"
                "---\n"
                "\n"
            )
        new_srs, n = sec7_re.subn(new_sec7, srs_text, count=1)
        if n == 1:
            srs_path.write_text(new_srs, encoding="utf-8")
            result["srs_section7_updated"] = True
        else:
            result["srs_section7_updated"] = False
            result["update_srs_warning"] = "§7 chapter not found or pattern mismatch"
    return result


# 工作面表格行模式（源同款）：
#   | N | [SWR-ID](./...) | field | current | suggestion | final | status |
_TBD_ROW_RE = re.compile(
    r"^\|\s*(\d+)\s*"
    r"\|\s*\[([A-Za-z0-9-]+)\]\([^)]+\)\s*"
    r"\|\s*([^|]+?)\s*"
    r"\|\s*([^|]+?)\s*"
    r"\|\s*([^|]*?)\s*"
    r"\|\s*([^|]*?)\s*"
    r"\|\s*(pending|resolved|wontfix)\s*\|"
    r"\s*$",
    re.MULTILINE,
)


def apply_tbd(tbd: Path, output: Path) -> dict:
    """把工作面中 status=resolved 的行回写 SW-SRS（整行替换字段行）。"""
    tbd_path = Path(tbd)
    srs_path = Path(output)
    if not tbd_path.exists():
        return {"pass": False, "errors": [f"tbd file not found: {tbd_path}"]}
    if not srs_path.exists():
        return {"pass": False, "errors": [f"output SW-SRS not found: {srs_path}"]}
    tbd_text = tbd_path.read_text(encoding="utf-8")
    srs_text = srs_path.read_text(encoding="utf-8")

    applied: list[str] = []
    skipped_pending = 0
    skipped_wontfix = 0
    skipped_empty_final = 0
    errors: list[str] = []

    for m in _TBD_ROW_RE.finditer(tbd_text):
        idx, swr_id, field, current, _sugg, final_val, status = (
            m.group(1), m.group(2), m.group(3).strip(),
            m.group(4).strip(), m.group(5).strip(),
            m.group(6).strip(), m.group(7).strip(),
        )
        if status == "pending":
            skipped_pending += 1
            continue
        if status == "wontfix":
            skipped_wontfix += 1
            continue
        # status == 'resolved' —— 「最终字段内容」必须非空
        if not final_val or final_val.startswith("_（"):
            skipped_empty_final += 1
            errors.append(f"row {idx} ({swr_id}/{field}): status=resolved but 最终字段内容 empty")
            continue
        anchor = f'<a id="{swr_id}"></a>'
        idx_pos = srs_text.find(anchor)
        if idx_pos < 0:
            errors.append(f"row {idx}: SWR anchor not found: {swr_id}")
            continue
        end = srs_text.find("<a id=\"", idx_pos + len(anchor))
        if end < 0:
            end = srs_text.find("\n# ", idx_pos)
        if end < 0:
            end = len(srs_text)
        block = srs_text[idx_pos:end]
        # V2.20：按「当前内容」原文精确定位目标行（工作面把 `|` 规范为 `/`，比对同口径）。
        # 旧实现只替换字段首行——当前内容是交互链等续行、或同 SWR 同字段多行 TBD 时，
        # 会把续行结论写到首行 / 后一行覆盖前一行回写结果，破坏主文档。
        def _norm(s: str) -> str:
            return re.sub(r"\s+", " ", s.replace("|", "/")).strip()
        want = _norm(current)
        pos, hit = 0, None
        for line in block.split("\n"):
            if _norm(line) == want:
                hit = (pos, pos + len(line))
                break
            pos += len(line) + 1
        if hit is None and want.startswith(f"- **{field}**"):
            field_pat = re.compile(
                rf"^- \*\*{re.escape(field)}\*\*\s*[:：][^\n]*", re.MULTILINE)
            fm = field_pat.search(block)
            if fm and _norm(fm.group(0)) == want:
                hit = (fm.start(), fm.end())
        if hit is None:
            errors.append(f"row {idx}: 当前内容在 {swr_id} 中未找到（行已被改动或非本 SWR）：{current[:60]}")
            continue
        indent = re.match(r"[ \t]*", block[hit[0]:hit[1]]).group(0)  # 续行保留原缩进
        new_block = block[:hit[0]] + indent + final_val.lstrip() + block[hit[1]:]
        srs_text = srs_text[:idx_pos] + new_block + srs_text[end:]
        applied.append(f"{swr_id}/{field}")

    if applied:
        srs_path.write_text(srs_text, encoding="utf-8")

    return {
        "pass": len(errors) == 0,
        "applied": len(applied),
        "applied_examples": applied[:5],
        "skipped_pending": skipped_pending,
        "skipped_wontfix": skipped_wontfix,
        "skipped_empty_final": skipped_empty_final,
        "errors": errors,
    }
