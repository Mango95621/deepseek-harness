#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""config-inject-implicit 策略（gen-config 步可选后续）— 产品级隐性需求注入轨 config。

隐性软件需求定义（暂定方案）：由 swe-analysis 产出的正向 SW-SRS 与逆向软件需求
（project/design/srs-mcu、project/design/srs-mpu）比对得出的隐性软件需求，汇编为
产品级隐性需求文档，统一放 project/inputs/baselines/，命名与模板约定（模板与产品
PRD 需求保持一致）：
  MCU 轨：project/inputs/baselines/mcu-implicit-prd.md
  MPU 轨：project/inputs/baselines/mpu-implicit-prd.md

两条注入链（并存、各自幂等）：
  1. **constraint_files 追加**：SW-SRS §3.1「项目级约束」引用链（merger 消费）+
     validate-config 存在性校验（config_validate.py）。
  2. **各域 docs[] 追加**：Worker 派生需求时对照吸收本域相关条目（brief §2 文档
     索引带出），文档名统一 `implicit-prd/` 前缀消歧；critical=false（V27 仅 warn）。

容错（隐性需求文档未产出属正常路径）：track 缺失（母版 config 不挂，隐性需求按轨
注入）/ 文档不存在 → injected=0 降级跳过，零阻塞——禁止因缺失停步（机制为文档
产出后重跑 gen-config 时自动生效）。

读写经 swr_io.load_yaml_subset ↔ config_gen.render_config_yaml round-trip（不引入
PyYAML，与 config-inject-ue 同构）；注入顺序约束：永远在 from-prd/split-tracks 之后
（重跑顺序：from-prd → split-tracks → inject-ue → inject-implicit）。

输出协议：stdout JSON（UTF-8）；退出码 0 = 完成（含 0 注入）；2 = config 缺失/不可读。
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

_SELF = Path(__file__).resolve().parent
_OPS = _SELF / "ops" if (_SELF / "ops").is_dir() else _SELF  # ops/ 缺席 → 回退同目录平铺 vendored
sys.path.insert(0, str(_OPS) if _OPS.is_dir() else str(Path(__file__).resolve().parent))

import swr_io  # noqa: E402  (vendored, sibling)


def _load(name: str):
    """按 __file__ 装载随包 op（ops/ cell 布局优先，回退 scripts/ 平铺布局）。"""
    base = _OPS if _OPS.is_dir() else Path(__file__).resolve().parent
    spec = importlib.util.spec_from_file_location(name, base / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def main() -> int:
    ap = argparse.ArgumentParser(
        description="swe-analysis config-inject-implicit（产品级隐性需求注入轨 config）")
    ap.add_argument("--config", required=True, help="swe-swr-config.yaml 路径（轨 config）")
    ap.add_argument("--implicit-root", default="project/inputs/baselines",
                    help="隐性需求文档目录（默认 project/inputs/baselines）")
    args = ap.parse_args()

    cfg = Path(args.config)
    if not cfg.exists():
        print(json.dumps({"ok": False, "error": f"config_missing: {cfg}"},
                         ensure_ascii=False, indent=2))
        return 2
    try:
        data = swr_io.load_yaml_subset(cfg)
    except (OSError, ValueError) as e:
        print(json.dumps({"ok": False, "error": f"config_load_failed: {e}"},
                         ensure_ascii=False, indent=2))
        return 2

    track = str(data.get("track") or "").strip()
    implicit_path = Path(args.implicit_root) / f"{track}-implicit-prd.md" if track else None
    out: dict = {"ok": True, "config": cfg.as_posix(), "track": track or None,
                 "implicit_path": implicit_path.as_posix() if implicit_path else None,
                 "implicit_present": False,
                 "constraint_injected": 0, "docs_injected": 0,
                 "domains_total": len(data.get("domains") or []),
                 "skip_reason": None}
    if not track:
        # 母版（全功能域超集，仅 gen-config 步消费）不挂隐性需求——隐性需求按轨注入，
        # 母版注入也会被 split-tracks 覆盖，属无效写。
        out["skip_reason"] = "no_track（母版 config 不挂隐性需求，隐性需求按轨注入）"
        print(json.dumps(out, ensure_ascii=False, indent=2))
        return 0
    if not implicit_path.exists():
        out["skip_reason"] = ("implicit_prd_missing（产品级隐性需求文档未产出，降级跳过零阻塞；"
                              "文档产出后重跑 gen-config 自动生效）")
        print(json.dumps(out, ensure_ascii=False, indent=2))
        return 0
    out["implicit_present"] = True
    rel = implicit_path.as_posix()

    # 链 1：constraint_files 追加（去重；SW-SRS §3.1 引用链 + validate 存在性校验）
    cf = data.get("constraint_files")
    if not isinstance(cf, list):
        cf = []
    if rel not in cf:
        cf.append(rel)
        out["constraint_injected"] = 1
    data["constraint_files"] = cf

    # 链 2：各域 docs[] 追加（去重键 = (域, parsed_path)，与 config-inject-ue 同口径；幂等）
    name = f"implicit-prd/{track}"
    purpose = ("产品级隐性软件需求（正向 SW-SRS 与逆向 SRS 比对产出）：Worker 派生本域需求时"
               "对照吸收与本域相关条目——隐性需求已覆盖的不得漏派（SWR 需求来源标注本文档），"
               "与本域无关条目跳过")
    for dom in data.get("domains") or []:
        if not isinstance(dom, dict):
            continue
        docs = dom.setdefault("docs", [])
        if any(isinstance(d, dict) and d.get("parsed_path") == rel for d in docs):
            continue
        docs.append({"name": name, "purpose": purpose,
                     "parsed_path": rel, "raw_path": None, "critical": False})
        out["docs_injected"] += 1

    if out["constraint_injected"] or out["docs_injected"]:
        config_gen = _load("config_gen")
        cfg.write_text(config_gen.render_config_yaml(data), encoding="utf-8")

    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
