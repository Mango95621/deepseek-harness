#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""yxspec-product-migrate 转换器（LD-037 自包含，纯 stdlib；仅 clarify_partitions 迁入时依赖 PyYAML）。

职责（三件）：
  1. project/config/yxspec.json（yxspec-config/v1）→ project/product/product.yaml（yxspec-product/v2）
     ——模板驱动：骨架与格式注释来自包内 templates/product-template.yaml，值来自 yxspec.json。
  2. project/config/anchor-templates/ → project/product/anchor-templates/ 整目录复制（同名覆盖并报告差异，不删除多余文件）。
  3. project/product/ 不存在时自动新建。

源文件纪律：不删除、不修改 project/config/yxspec.json（编译验证技能 等仍读其 .platform 等键）；
未迁移键在 summary 如实列出，由调用方（agent）向用户报告。

字段映射（yxspec.json → product.yaml）：
  spec_id                    → spec_id（必填，缺失 rc=1）
  naming_version             → naming_version（缺省 lowercase-paths/v1）
  product_scope.product      → product_scope.product（必填，缺失 rc=1）
  product_scope.in_scope     → product_scope.in_scope（缺省 []）
  product_scope.out_of_scope → product_scope.out_of_scope（缺省 []）
  anchor_template            → overrides.product.anchor_template（路径段 config/anchor-templates
                               重写为 product/anchor-templates；裸文件名补 project/ 前缀）
  anchor_template_dir        → 锚点模板复制源目录（缺省 project/config/anchor-templates；不写入产物）
  clarify_partitions（可选）  → clq_priority_rules（有源且 PyYAML 可用时整节迁入，否则留空桩+告警）
  residue_tokens（可选）      → residue_tokens（无源出 [] 空桩）

退出码：0 = 成功（含告警）；1 = 致命（配置/模板缺失、必填键缺失、模板结构错误、写入失败）。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import shutil
import sys
from pathlib import Path

SCHEMA_OUT = "yxspec-product/v2"
DEFAULT_CONFIG_REL = "project/config/yxspec.json"
DEFAULT_ANCHOR_SRC_REL = "project/config/anchor-templates"
ANCHOR_DST_REL = "project/product/anchor-templates"
PRODUCT_YAML_REL = "project/product/product.yaml"
LEGACY_DIR_TOKEN = "config/anchor-templates"
NEW_DIR_TOKEN = "product/anchor-templates"

TEMPLATE_PATH = Path(__file__).resolve().parent.parent / "templates" / "product-template.yaml"

CONSUMED_TOP = {
    "schema", "spec_id", "naming_version", "anchor_template", "anchor_template_dir",
    "product_scope", "clarify_partitions", "residue_tokens",
}
SCOPE_CONSUMED = {"product", "in_scope", "out_of_scope"}

PLAIN_SAFE_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.\-/]*$")

# 无 clarify_partitions 源时的空表降级桩（与模板注释的降级语义一致）
DEFAULT_CLQ_BODY = """clq_priority_rules:
  version: 1

  # ⚠ 迁移桩：旧 yxspec.json 无 clarify_partitions 节 → 空表降级。分区语义见上方注释；
  # 产品维护人按本产品 project/inputs/raw/ 实际分区组织重写本节：
  #   customer_partitions（顶层目录名精确匹配）/ audience_rules（全路径子串→受众）/
  #   interface_partitions / safety_partitions / requirement_partitions
  customer_partitions: []
  audience_rules: []
  interface_partitions: []
  safety_partitions: []
  requirement_partitions: []
"""


def yaml_scalar(v: str) -> str:
    """标量序列化：路径/ID 等安全串用 plain 风格，其余用 JSON 双引号（JSON 串是合法 YAML 双引号标量）。"""
    if PLAIN_SAFE_RE.match(v):
        return v
    return json.dumps(v, ensure_ascii=False)


def find_repo_root(start: Path) -> Path:
    cur = start.resolve()
    for cand in (cur, *cur.parents):
        if (cand / "project").is_dir():
            return cand
    return cur


def rewrite_anchor_path(val: str) -> str:
    v = val.replace("\\", "/").strip()
    if LEGACY_DIR_TOKEN in v:
        return v.replace(LEGACY_DIR_TOKEN, NEW_DIR_TOKEN)
    if "/" not in v:  # 裸文件名形态（template.json 约定：模板文件名也合法）
        return f"project/{NEW_DIR_TOKEN}/{v}"
    if v.startswith("anchor-templates/"):
        return "project/" + v
    return v


def build_clq_body(cfg: dict, warnings: list[str]) -> str:
    src = cfg.get("clarify_partitions")
    if not isinstance(src, dict) or not src:
        return DEFAULT_CLQ_BODY
    try:
        import yaml  # noqa: PLC0415（仅此路径需要）
    except ImportError:
        warnings.append("yxspec.json 含 clarify_partitions 但环境缺 PyYAML——clq_priority_rules 留空桩，请手工迁入")
        return DEFAULT_CLQ_BODY
    merged = {"version": 1}
    merged.update(src)
    dumped = yaml.safe_dump(merged, allow_unicode=True, sort_keys=False, default_flow_style=False)
    indented = "\n".join(("  " + ln if ln.strip() else ln) for ln in dumped.rstrip("\n").split("\n"))
    return "clq_priority_rules:\n  # 由 yxspec.json clarify_partitions 节自动迁入（/yxspec-product-migrate）\n" + indented


def render(tpl_text: str, values: dict[str, str], list_items: dict[str, list], clq_body: str) -> str:
    out: list[str] = []
    for line in tpl_text.split("\n"):
        st = line.strip()
        if st in ("{{IN_SCOPE_ITEMS}}", "{{OUT_SCOPE_ITEMS}}"):
            items = list_items[st]
            if items:
                out.extend(f"    - {yaml_scalar(str(i))}" for i in items)
            else:
                prev = out[-1].rstrip() if out else ""
                m = re.match(r"^(\s*(?:in_scope|out_of_scope):)$", prev)
                if not m:
                    raise SystemExit("[FATAL] 模板结构错误：列表标记前一行不是 in_scope:/out_of_scope:")
                out[-1] = m.group(1) + " []"
            continue
        if st == "{{CLQ_RULES_BODY}}":
            out.extend(clq_body.rstrip("\n").split("\n"))
            continue
        for marker, val in values.items():
            line = line.replace(marker, val)
        out.append(line)
    text = "\n".join(out)
    if not text.endswith("\n"):
        text += "\n"
    leftover = set(re.findall(r"\{\{[A-Z][A-Z_]*\}\}", text))
    if leftover:
        raise SystemExit(f"[FATAL] 模板标记未填充：{sorted(leftover)}")
    return text


def copy_anchor_templates(src_dir: Path, dst_dir: Path, dry: bool, report: list[str], warnings: list[str]) -> None:
    if not src_dir.is_dir():
        warnings.append(f"锚点模板源目录缺失，跳过复制（目标目录现状保持）：{src_dir.as_posix()}")
        return
    src_files = sorted(p for p in src_dir.rglob("*") if p.is_file())
    dst_files = {p.relative_to(dst_dir).as_posix() for p in dst_dir.rglob("*") if p.is_file()} if dst_dir.is_dir() else set()
    for f in src_files:
        rel = f.relative_to(src_dir).as_posix()
        tgt = dst_dir / rel
        if tgt.exists() and tgt.read_bytes() == f.read_bytes():
            report.append(f"[SAME]           {rel}")
            continue
        tag = "[OVERWRITE-DIFF]" if tgt.exists() else "[NEW]"
        old_size = tgt.stat().st_size if tgt.exists() else 0
        if not dry:
            tgt.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(f, tgt)
        tail = f"（覆盖 {old_size}B → {f.stat().st_size}B）" if tgt.exists() else f"（{f.stat().st_size}B）"
        report.append(f"{tag} {rel} {tail}")
    for rel in sorted(dst_files - {p.relative_to(src_dir).as_posix() for p in src_files}):
        report.append(f"[EXTRA-KEPT]     {rel}（目标独有，未删除——请人工核对是否废弃）")


def make_backup(existing: Path) -> str:
    m = re.search(r"(?m)^spec_id:\s*(\S+)", existing.read_text(encoding="utf-8"))
    sid = re.sub(r"[^A-Za-z0-9_.\-]", "_", m.group(1)) if m else "unknown"
    bak = existing.with_name(f"product.yaml.bak-{sid}")
    i = 1
    while bak.exists():
        bak = existing.with_name(f"product.yaml.bak-{sid}-{i}")
        i += 1
    shutil.copyfile(existing, bak)
    return bak.name


def validate_written(text: str, spec_id: str, n_in: int, n_out: int, warnings: list[str]) -> None:
    try:
        import yaml  # noqa: PLC0415
    except ImportError:
        warnings.append("环境缺 PyYAML——跳过产物回读校验（内容由模板保证结构，建议补装后人工复核）")
        return
    data = yaml.safe_load(text)
    if not isinstance(data, dict) or data.get("schema") != SCHEMA_OUT:
        warnings.append("回读校验：schema 不符合 yxspec-product/v2")
        return
    if data.get("spec_id") != spec_id:
        warnings.append(f"回读校验：spec_id 不一致（{data.get('spec_id')!r} != {spec_id!r}）")
    got_in = len((data.get("product_scope") or {}).get("in_scope") or [])
    got_out = len((data.get("product_scope") or {}).get("out_of_scope") or [])
    if got_in != n_in or got_out != n_out:
        warnings.append(f"回读校验：范围条数不一致（in {got_in}/{n_in}，out {got_out}/{n_out}）")


def main() -> int:
    for s in (sys.stdout, sys.stderr):
        if hasattr(s, "reconfigure"):
            s.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(description="yxspec.json → product.yaml 迁移转换器（/yxspec-product-migrate）")
    ap.add_argument("--root", default=None, help="工作区根（缺省自 cwd 上溯找含 project/ 的目录）")
    ap.add_argument("--config", default=DEFAULT_CONFIG_REL, help="源配置相对路径（缺省 project/config/yxspec.json）")
    ap.add_argument("--anchor-src", default=None, help="锚点模板源目录相对路径（缺省取 yxspec.json anchor_template_dir 或默认）")
    ap.add_argument("--dry-run", action="store_true", help="只预览不落盘（不写 product.yaml、不复制模板）")
    ap.add_argument("--backup", action="store_true", help="覆盖已存在的 product.yaml 前先备份为 product.yaml.bak-<旧spec_id>")
    args = ap.parse_args()

    root = find_repo_root(Path(args.root) if args.root else Path.cwd())
    warnings: list[str] = []
    report: list[str] = []

    config_path = root / args.config
    if not config_path.is_file():
        print(f"[FATAL] 源配置缺失：{config_path.as_posix()}")
        return 1
    try:
        cfg = json.loads(config_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        print(f"[FATAL] 源配置不可读/不可解析：{config_path.as_posix()}（{e}）")
        return 1
    if not isinstance(cfg, dict):
        print("[FATAL] 源配置顶层不是对象")
        return 1

    spec_id = cfg.get("spec_id")
    scope = cfg.get("product_scope") if isinstance(cfg.get("product_scope"), dict) else {}
    missing = [k for k, v in (("spec_id", spec_id), ("product_scope.product", scope.get("product"))) if not v]
    if missing:
        print(f"[FATAL] yxspec.json 必填键缺失：{missing}（迁移中止——身份键不允许空值降级）")
        return 1

    in_scope = scope.get("in_scope") or []
    out_scope = scope.get("out_of_scope") or []
    for name, val in (("in_scope", in_scope), ("out_of_scope", out_scope)):
        if not isinstance(val, list):
            warnings.append(f"product_scope.{name} 不是列表——按 [] 处理")
    in_scope = [str(i) for i in in_scope if i] if isinstance(in_scope, list) else []
    out_scope = [str(i) for i in out_scope if i] if isinstance(out_scope, list) else []

    anchor_raw = str(cfg.get("anchor_template") or "")
    anchor_new = rewrite_anchor_path(anchor_raw) if anchor_raw else ""
    if not anchor_raw:
        warnings.append("yxspec.json 无 anchor_template 键——overrides.product.anchor_template 置空（PRD 链会 rc=1 ANCHOR_TEMPLATE_UNSET）")

    residue = [str(t) for t in cfg.get("residue_tokens") or [] if t]

    if not TEMPLATE_PATH.is_file():
        print(f"[FATAL] 模板缺失：{TEMPLATE_PATH.as_posix()}")
        return 1
    values = {
        "{{SPEC_ID}}": yaml_scalar(str(spec_id)),
        "{{NAMING_VERSION}}": yaml_scalar(str(cfg.get("naming_version") or "lowercase-paths/v1")),
        "{{RESIDUE_TOKENS}}": json.dumps(residue, ensure_ascii=False),
        "{{PRODUCT_DESC}}": yaml_scalar(str(scope.get("product", ""))),
        "{{ANCHOR_TEMPLATE}}": yaml_scalar(anchor_new) if anchor_new else '""',
    }
    list_items = {"{{IN_SCOPE_ITEMS}}": in_scope, "{{OUT_SCOPE_ITEMS}}": out_scope}
    content = render(TEMPLATE_PATH.read_text(encoding="utf-8"), values, list_items, build_clq_body(cfg, warnings))

    product_yaml = root / PRODUCT_YAML_REL
    dst_dir = root / ANCHOR_DST_REL
    src_dir = root / (args.anchor_src or str(cfg.get("anchor_template_dir") or DEFAULT_ANCHOR_SRC_REL)).replace("\\", "/")

    # ── 锚点模板复制 ──
    copy_anchor_templates(src_dir, dst_dir, args.dry_run, report, warnings)

    # ── product.yaml 落盘 ──
    action, bak_name = "新建", None
    if product_yaml.exists():
        if product_yaml.read_text(encoding="utf-8") == content:
            action = "无变化（幂等重跑）"
        else:
            action = "覆盖"
            if args.backup and not args.dry_run:
                bak_name = make_backup(product_yaml)
    if not args.dry_run:
        product_yaml.parent.mkdir(parents=True, exist_ok=True)
        product_yaml.write_text(content, encoding="utf-8", newline="\n")

    # ── 迁移后存在性检查 ──
    if anchor_new and not (root / anchor_new).is_file():
        warnings.append(f"重写后的 anchor_template 指向的文件不存在：{anchor_new}（模板缺失或仍在旧目录——请补模板后重跑）")

    validate_written(content, str(spec_id), len(in_scope), len(out_scope), warnings)

    # ── summary ──
    print("=" * 62)
    print(f"product.yaml : {product_yaml.as_posix()}（{action}{'，备份 ' + bak_name if bak_name else ''}）")
    print(f"spec_id      : {spec_id}")
    print(f"范围条目     : in_scope {len(in_scope)} 条 / out_of_scope {len(out_scope)} 条")
    print(f"anchor_template: {anchor_raw or '（无）'}")
    print(f"           →  {anchor_new or '（空）'}")
    print(f"residue_tokens: {len(residue)} 项" if residue else "residue_tokens: 空桩（TODO：产品维护人补填）")
    print("clq_priority_rules: " + ("迁入 clarify_partitions" if isinstance(cfg.get("clarify_partitions"), dict) and cfg.get("clarify_partitions") else "空桩（TODO：按 raw 分区重写）"))
    if report:
        print("-" * 62)
        print("锚点模板复制（src=%s）：" % src_dir.as_posix())
        for ln in report:
            print("  " + ln)
    unmapped_top = sorted(k for k in cfg if k not in CONSUMED_TOP)
    unmapped_scope = sorted(k for k in scope if k not in SCOPE_CONSUMED)
    print("-" * 62)
    print("未迁移键（留驻 yxspec.json，未被本工具消费——如需迁入 overrides.product 请人工评估）：")
    print("  顶层       : " + (", ".join(unmapped_top) if unmapped_top else "（无）"))
    print("  product_scope 内: " + (", ".join(unmapped_scope) if unmapped_scope else "（无）"))
    if warnings:
        print("-" * 62)
        print("告警：")
        for w in warnings:
            print("  ⚠ " + w)
    print("=" * 62)
    print("源 yxspec.json 未删除未修改。" + ("（DRY-RUN：以上均未落盘）" if args.dry_run else ""))
    return 0


if __name__ == "__main__":
    sys.exit(main())
