#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""dispatch 策略（implement: dispatch）—— worker role prompt 批量生成 → worker_prompts.json（N 域 N 条）。

迁移自旧 pipeline.py 的 gen-worker-prompts 子命令（旧 Step 7 的确定性半步）。派发本身
（subagent 调起 / 并发 / 回收）是 agent 行为，承载于本策略 strategy.md 的注入制派发话术；
本 run.py 只做确定性备料：逐域渲染 role prompt（实例参数 + 本域约束 + pre-clarify 注入段），
落盘数组 [{shard_id, domain_name, prompt}]，供主 agent 按需逐条 Read——禁止把全部 prompt
预读进上下文（单次派发只取当前域一条）。

输出协议：stdout JSON（{"ok", "stats", "issues"}，UTF-8）；
退出码：0 = PASS；1 = FAIL（config/索引装载失败 / 无域）。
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
sys.path.insert(0, str(_OPS))

import swr_io  # noqa: E402  (vendored, sibling)


def _load(name: str):
    spec = importlib.util.spec_from_file_location(name, _OPS / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-analysis worker prompts（旧 gen-worker-prompts）")
    ap.add_argument("--config", required=True, help="swe-swr-config.yaml 路径（= 本步 io.inputs.config）")
    ap.add_argument("--prd-index", required=True, help="prd_index.json 路径（= 本步 io.inputs.prd_index）")
    ap.add_argument("--out", required=True, help="worker_prompts.json 输出路径（= io.outputs.worker_prompts）")
    args = ap.parse_args()

    result: dict = {"ok": False, "stats": {}, "issues": []}
    try:
        cfg = swr_io.load_config(Path(args.config))
    except (OSError, ValueError) as exc:
        result["issues"].append(f"config 装载失败: {exc}")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1
    try:
        prd_index = json.loads(Path(args.prd_index).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        result["issues"].append(f"prd_index 装载失败: {exc}（先跑 parse-prd 步）")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1
    domains = cfg.get("domains") or []
    if not domains:
        result["issues"].append("config 无 domains——无 worker prompt 可生成")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1

    swr_io.auto_attach_pre_clarify(cfg)
    cfg["prd_file"] = str(swr_io.resolve_prd_path(cfg))
    pat = prd_index.get("prd_id_pattern") or swr_io.DEFAULT_PRD_ID_PATTERN
    worker_prompt = _load("worker_prompt")
    prompts = worker_prompt.build_all_prompts(cfg, pat)

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(prompts, ensure_ascii=False, indent=2), encoding="utf-8")
    result["ok"] = True
    result["stats"] = {
        "out": str(out),
        "prompts": len(prompts),
        "shard_ids": [p["shard_id"] for p in prompts],
        "pre_clarify_attached": bool(cfg.get("_pre_clarify_present")),
        "template": str(worker_prompt._TEMPLATE_PATH),
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
