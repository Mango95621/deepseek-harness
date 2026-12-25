#!/usr/bin/env python3
# strategies/manifest/scan/run.py
"""scan 策略（provides: manifest）—— 递归扫 raw/ 生成 manifest.json（行为）。

策略 cell 自包含：本文件就是该能力实现（取代 step 的 run.py）。纯行为函数，不硬编码路径/默认值
（--raw/--out 由 strategy.md 经 {{run}} 传入）。
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

# M19 self-vendor：策略 cell 自包含，从本 cell 的 assets/ 加载算法 helper（非 share/）。
_ASSETS = Path(__file__).resolve().parent.parent / "assets"
sys.path.insert(0, str(Path(__file__).resolve().parent))  # scripts/（模块随行）
sys.path.insert(0, str(_ASSETS))

from yxspec_common import emit  # noqa: E402
import manifest_io  # noqa: E402


def _apply_kind_extensions(product_config: str | None) -> dict:
    """A1：读产品配置的 init_file_kinds，按**追加**语义扩展四分类扩展名集（进程内生效）。

    config 键（可选）：init_file_kinds{native:[...], convert:[...], attachment:[...], audio:[...]}
    追加而非替换——项目扩展新格式（.rst/.csv）时不丢框架默认格式。
    配置文件缺失/不可解析/无该键 → 保持框架默认集（自足降级，不阻塞）。
    """
    if not product_config:
        return {}
    import yaml
    from pathlib import Path as _P
    p = _P(product_config)
    if not p.exists():
        return {}
    try:
        cfg = yaml.safe_load(p.read_text(encoding="utf-8")) or {}
    except Exception:
        return {}
    spec = cfg.get("init_file_kinds") or {}
    if not isinstance(spec, dict) or not spec:
        return {}
    applied = {}
    for kind in ("native", "convert", "attachment", "audio"):
        exts = spec.get(kind)
        if not exts:
            continue
        norm = {str(e).lower() if str(e).startswith(".") else f".{str(e).lower()}"
                for e in exts}
        getattr(manifest_io, f"{kind.upper()}_EXTS").update(norm)
        applied[kind] = sorted(norm)
    return applied


def _norm_ignore_paths(raw_list: list[str] | None) -> list[str]:
    """归一 --ignore-path 入参（可重复）：去空白/首尾斜杠，滤空。"""
    return [p.strip().strip("/") for p in (raw_list or []) if p and p.strip().strip("/")]


def run(raw: str, out: str, json_out: bool, product_config: str | None = None,
        ignore_paths: list[str] | None = None) -> int:
    raw_root = Path(raw)
    if not raw_root.is_dir():
        return emit({"ok": False, "error": f"raw_root_not_found: {raw_root}"}, json_out, rc=2)
    kind_ext_overrides = _apply_kind_extensions(product_config)
    ignore_paths = _norm_ignore_paths(ignore_paths)
    entries = manifest_io.scan_raw(raw_root, ignore_paths=ignore_paths)
    if not entries:
        # 原 gate-check 步的「至少一个支持文件」判定沉到实现 rc 语义：空清单不允许继续
        return emit({"ok": False, "error": f"no_supported_files: {raw_root}"}, json_out, rc=3)
    out_path = Path(out)
    manifest_io.save_manifest(entries, out_path, raw_root=str(raw_root),
                              ignore_paths=ignore_paths)
    return emit({
        "ok": True, "manifest": str(out_path), "entry_count": len(entries),
        "kinds": {k: sum(1 for e in entries if e["kind"] == k)
                  for k in ("native", "convert", "attachment", "audio", "unknown")},
        "kind_ext_overrides": kind_ext_overrides,
        "ignored_paths": ignore_paths,
    }, json_out)


def build_parser():
    p = argparse.ArgumentParser(prog="scan")
    p.add_argument("--raw", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--product-config", default=None,
                   help="产品配置（A1 init_file_kinds 覆盖来源）；缺省=无覆盖")
    p.add_argument("--ignore-path", action="append", default=[],
                   help="本次运行忽略的 raw_root 相对前缀（可重复，如 01_原始客户输入/uiue；"
                        "单次生效，不写入持久配置，不带参数即恢复全量）")
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    return run(args.raw, args.out, args.json, args.product_config, args.ignore_path)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
