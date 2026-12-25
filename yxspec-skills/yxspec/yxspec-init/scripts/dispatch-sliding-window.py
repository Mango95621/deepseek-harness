#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""dispatch/sliding-window run.py —— per-bucket worker brief 生成（自包含）。

读 bucket_plan 取桶元信息，渲染 brief 模板（桶数据面 + product_scope + 排除清单 + 桶外引用摘要），
写入 --out；worker 的输出 JSON 路径 = --out 同目录的 bucket_ambiguity_<id>.json（写进 brief）。

依赖（xref_scan / yxspec_common）vendored 在本 cell scripts/ops/ 下——运行件随策略自包含，
渲染产物零 core 运行时依赖（M46b：原 {{%framework.shared}} 框架工具注入退役）。
"""
from __future__ import annotations

import argparse
import json
import yaml
import re
import sys
from pathlib import Path

_OPS = Path(__file__).resolve().parent / "ops"   # 本 scripts/ 树内的 ops/（仓内/打包同构：树整体迁移）
sys.path.insert(0, str(_OPS))

import xref_scan  # noqa: E402
from yxspec_common import now, emit  # noqa: E402

DEFAULT_PARSED = "project/inputs/parsed"
DEFAULT_BUCKET_PLAN = "project/inputs/bucket_plan.json"
DEFAULT_CONFIG = "project/config/yxspec.json"
DEFAULT_CONFIG_DIR = "project/config"


# ---------------------------------------------------------------------------
# 配置读取与渲染助手
# ---------------------------------------------------------------------------

def _load_project_config(config_path: str | Path | None = None) -> dict:
    p = Path(config_path or DEFAULT_CONFIG)
    if not p.exists():
        return {}
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}


def _render_product_scope(config: dict) -> str:
    """product_scope → brief 的识别边界节；缺失返回空串。"""
    scope = config.get("product_scope") or {}
    if not scope:
        return ""
    lines = ["## 产品责任范围（识别边界）", ""]
    if scope.get("product"):
        lines.append(f'**产品定位**：{scope["product"]}')
        lines.append("")
    if scope.get("in_scope"):
        lines.append("**本产品负责（in_scope）**——仅在此范围内的模糊/矛盾/缺失才属需求歧义：")
        for it in scope["in_scope"]:
            lines.append(f"- {it}")
        lines.append("")
    if scope.get("out_of_scope"):
        lines.append("**职责范围外（out_of_scope）**——即便 TBD/缺失也**禁止上报**为歧义：")
        for it in scope["out_of_scope"]:
            lines.append(f"- {it}")
        lines.append("")
    lines.append(f'> **范围外不报**：{scope.get("note", "out_of_scope 列举项即便 TBD/缺失，也不属于本产品需求歧义，禁止上报。")}')
    return "\n".join(lines)


def _render_exclusion_rules(config_dir: str | Path | None = None,
                            framework_path: str | Path | None = None) -> str:
    """加载 ambiguity-exclusions.yaml（框架默认经调用者 assets 注入 + 项目 config-dir 覆盖）。

    覆盖语义（源为准）：项目文件带 `rules` 键（**含空列表 = 显式清空排除清单**）即覆盖框架默认；
    仅缺 `rules` 键的其它内容不视为覆盖。
    """
    try:
        import yaml
    except ImportError:
        return ""
    framework = Path(framework_path) if framework_path else None
    framework_rules = []
    if framework and framework.exists():
        try:
            framework_rules = (yaml.safe_load(framework.read_text(encoding="utf-8")) or {}).get("rules") or []
        except Exception:
            framework_rules = []
    rules = None
    if config_dir:
        proj = Path(config_dir) / "ambiguity-exclusions.yaml"
        if proj.exists():
            try:
                d = yaml.safe_load(proj.read_text(encoding="utf-8")) or {}
                if isinstance(d.get("rules"), list):
                    rules = d["rules"]      # 项目显式覆盖（[] = 清空排除清单）
            except Exception:
                pass
    if rules is None:
        rules = framework_rules
    if not rules:
        return ""
    lines = ["## 不视为歧义的类别（排除清单）", ""]
    for r in rules:
        desc = r.get("description", "")
        cat = r.get("category", r.get("id", ""))
        lines.append(f"- **{cat}**：{desc}")
    return "\n".join(lines)


def _render_xref_context(target: dict, parsed_root: str | Path,
                         knowledge: dict) -> str:
    """桶外被引用文档摘要（仅当切桶后引用双方被拆散时）。"""
    xrefs = target.get("cross_bucket_refs") or []
    if not xrefs:
        return ""
    lines = ["## 桶外被引用文档摘要", "",
             '> 本桶文档引用了以下**桶外**文档。判定"引用了不存在的章节/定义不全"类歧义前，'
             '**必须先核对这里的摘要**；摘要已能说明被引用内容的，不得上报。', ""]
    seen = set()
    for ref in xrefs:
        to = ref.get("to", "")
        if not to or to in seen:
            continue
        seen.add(to)
        summary = xref_scan.summarize_doc(parsed_root, to, knowledge)
        hint = ref.get("hint", "")
        lines.append(f"### 被引用：`{to}`" + (f"（引用线索：{hint}）" if hint else ""))
        lines.append("")
        lines.append(summary if summary else "_（无可提取摘要）_")
        lines.append("")
    return "\n".join(lines).rstrip()


def _fallback_brief_template():
    return (
        "# Bucket Brief — {bucket_id}\n\n"
        "- 类型：{kind}\n- 分区：{partition}\n- 文件数：{file_count}\n- 体量：{total_kb} KB\n\n"
        "{product_scope}\n\n{exclusions}\n\n{xref_context}\n\n"
        "## 文件清单\n\n| 源文件（相对 raw/） | 副本（相对项目根） |\n|---|---|\n{file_table}\n\n"
        "## 输出\n\n请将识别到的歧义项以 JSON 形式写入 `{output_json}`。\n"
    )


# ---------------------------------------------------------------------------
# brief 生成
# ---------------------------------------------------------------------------

def cmd_brief(args):
    bp = Path(args.bucket_plan or DEFAULT_BUCKET_PLAN)
    if not bp.exists():
        return emit({"ok": False, "error": "bucket_plan_missing"}, args.json, rc=2)
    plan = json.loads(bp.read_text(encoding="utf-8"))
    target = next((b for b in plan["buckets"] if b["bucket_id"] == args.bucket_id), None)
    if not target:
        return emit({"ok": False, "error": f"bucket_not_found: {args.bucket_id}"}, args.json, rc=2)

    tpl_path = Path(args.brief_tpl) if getattr(args, "brief_tpl", None) else None
    tpl = tpl_path.read_text(encoding="utf-8") if tpl_path and tpl_path.exists() else _fallback_brief_template()

    file_table_rows = []
    for rel in target["files"]:
        parsed_rel = rel
        if target["kind"] == "convert":
            parsed_rel = re.sub(r"\.(xlsx|xls|docx|doc|pdf|pptx|ppt)$", ".md", rel, flags=re.IGNORECASE)
        file_table_rows.append(f"| `{rel}` | `project/inputs/parsed/{parsed_rel}` |")

    config = _load_project_config(args.config)
    product_scope = _render_product_scope(config)
    exclusions = _render_exclusion_rules(args.config_dir, framework_path=getattr(args, "exclusions", None))
    knowledge = xref_scan._load_knowledge_index(Path.cwd())
    xref_context = _render_xref_context(target, args.parsed, knowledge)

    out = Path(args.out or f"brief-{target['bucket_id'].lower()}.md")
    amb = out.parent / f"bucket_ambiguity_{target['bucket_id'].lower()}.json"

    content = tpl.format(
        bucket_id=target["bucket_id"], kind=target["kind"], partition=target["partition"],
        file_count=len(target["files"]), total_kb=f"{target['total_size'] / 1024:.1f}",
        file_table="\n".join(file_table_rows),
        output_json=str(amb),
        generated_at=now(), product_scope=product_scope,
        exclusions=exclusions, xref_context=xref_context,
    )
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(content, encoding="utf-8")
    return emit({
        "ok": True, "brief": str(out), "bucket_id": target["bucket_id"],
        "file_count": len(target["files"]), "has_product_scope": bool(product_scope),
        "cross_bucket_refs": len(target.get("cross_bucket_refs") or []),
    }, args.json)


def main(argv=None) -> int:
    for s in (sys.stdout, sys.stderr):
        if hasattr(s, "reconfigure"):
            s.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(prog="run.py", description="per-bucket worker brief 生成（dispatch 自包含运行件）")
    ap.add_argument("--bucket-id", required=True)
    ap.add_argument("--out", help="brief 输出路径（缺省 brief-<id>.md；worker 输出 JSON 取同目录）")
    ap.add_argument("--brief-tpl", help="worker brief 模板路径（本 cell assets 注入）")
    ap.add_argument("--exclusions", help="ambiguity-exclusions.yaml 框架默认路径（本 cell assets 注入）")
    ap.add_argument("--bucket-plan", default=DEFAULT_BUCKET_PLAN)
    ap.add_argument("--config", default=DEFAULT_CONFIG)
    ap.add_argument("--config-dir", default=DEFAULT_CONFIG_DIR)
    ap.add_argument("--parsed", default=DEFAULT_PARSED)
    ap.add_argument("--json", action="store_true")
    return cmd_brief(ap.parse_args(argv))


if __name__ == "__main__":
    sys.exit(main())
