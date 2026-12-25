#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""verify 策略（implement: verify）—— V1~V39（约 50 项）确定性校验 → verify-{spec_id}.md。

迁移自旧 verifier.py（旧 Step 9）。Orchestrator 不信任 worker 摘要与 merge 自评——
独立审计裁决定稿资格：fail == 0 才允许收口提交（旧反例黑名单 #1/#5）。
显示层接口闭环（V40/V41）由 display-api-closure 策略承接（同步在 verify 步正文接线）。

校验族（编号有历史断层）：
  结构与完整性  V1/V1b/V2/V3/V4/V5（触发源字段整体缺失降级 warn）
  追溯与覆盖    V7/V8a/V8b/V9/V19/V20/V22(warn)/V27（核心协议文档 ≥90% 覆盖）
  反臆造与证据  V14/V15/V18/V21/V28
  章节与归类    V10(info)/V12/V13/V16/V17/V25/V26
  输出健康      V23/V24
  章节真实性    V29（无 doc_anchor_index 时降级 warn skip）
  跳转治理/跨域 V30~V34；文档全名 V35
  UI+UE+协议 三源挂钩 V36（[UI-LOCAL] 条目不计 fail，清单输出至报告尾部）
  触发源闭环    V38（token 可解析，无 protocols JSON 降级 warn skip）/
                V39（信号反向覆盖，无 signal-binding.json 降级 warn skip）

失败分诊（→ review/verify 步 strategy.md 的 --goto 设计内回退）：
  V1~V5 / V13 / V14 / V16 / V17 / V23 / V24 / V25 / V30 / V32 / V33 → 回 merge 步修
  V7 / V19 / V20 / V21 / V26 / V27 / V29 / V34 / V35 → 定位对应域，回 worker-spawn 重派
  V36 / V38 → 回 worker-spawn（补三链/触发链；V38 回读协议原文取 token 原文改 partial）
  V39 → 补消费 SWR 回 worker-spawn；确不使用则填 signal-binding.json unused_reason（config 侧）

输出协议：stdout JSON（{"ok", "stats", "issues", "route"}，UTF-8；route = 失败项聚合出的
回退目标建议 {merge: [...], worker_spawn: [...]}）；
退出码：0 = PASS（fail==0）；1 = FAIL；2 = 仅 warn（放行，按 issues 提示复核）。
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
# 布局兼容：cell 打包形态 = 策略脚本旁有 vendored ops/；标准包平铺形态 = 依赖与
# 本脚本同目录（scripts/）。ops/ 不存在时回退脚本自身目录，保证包内直跑可用。
if not _OPS.is_dir():
    _OPS = Path(__file__).resolve().parent
sys.path.insert(0, str(_OPS))

import swr_io  # noqa: E402  (vendored, sibling)

# 失败分诊路由表（旧命令 §6 失败处置收敛为机器可读的回退目标；按 V 编号前缀匹配）
# V15 反臆造 / V18 证据链接：内容级缺陷（SWR body 与 需求来源），旧表 V13~V18 归「回 merge 或重 spawn」，
# 本表按策略正文口径（结构/链接类回 merge、覆盖/证据/臆造类回 worker）落到 worker_spawn。
# V36/V38 三源挂钩与触发源 token 均为 worker 产出内容级缺陷 → worker_spawn；
# V39 分母在 signal-binding.json（config 侧），补 SWR 走 worker_spawn、unused_reason 走配置。
ROUTE_TO_MERGE = {"V1", "V1b", "V2", "V3", "V4", "V5", "V13", "V14", "V16", "V17",
                  "V23", "V24", "V25", "V30", "V32", "V33"}
ROUTE_TO_WORKER = {"V7", "V15", "V18", "V19", "V20", "V21", "V26", "V27", "V29",
                   "V34", "V35", "V36", "V38", "V39", "V43", "V44", "V45"}


def _load(name: str):
    spec = importlib.util.spec_from_file_location(name, _OPS / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def _route(failed: list[str]) -> dict:
    route: dict[str, list[str]] = {}
    for name in failed:
        key = name.split()[0]
        target = ("merge" if key in ROUTE_TO_MERGE
                  else "worker_spawn" if key in ROUTE_TO_WORKER else None)
        if target:
            route.setdefault(target, []).append(key)
    return route


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-analysis verify（旧 verify 子命令，V1~V39）")
    ap.add_argument("--config", required=True, help="swe-swr-config.yaml 路径（= 本步 io.inputs.config）")
    ap.add_argument("--prd-index", required=True, help="prd_index.json 路径（= 本步 io.inputs.prd_index）")
    ap.add_argument("--output", required=True,
                    help="SW-SRS 主文档路径，或落该文档的目录（= 本步 io.inputs.srs；"
                         "artifact.srs 声明为目录——主文档名含动态裸 spec_id）")
    ap.add_argument("--signal-binding", default=None,
                    help="信号绑定表路径（V39 分母；默认 project/config/signal-binding.json，"
                         "由 gen-signal-binding 策略产出；缺失则 V38/V39 降级 skip 不阻断）")
    ap.add_argument("--uiue-matrix", default=None,
                    help="UIUE 挂接矩阵（V43~V45 分母；默认 = config 同目录 uiue_link_matrix.json，"
                         "由 uiue-link 步产出；缺失则 V43~V45 降级 warn skip 不阻断）")
    args = ap.parse_args()

    result: dict = {"ok": False, "stats": {}, "issues": [], "route": {}}
    srs = Path(args.output)
    if srs.is_dir():
        # merge 步的 artifact.srs 是目录（sw-srs-{裸 spec_id}.md 为动态名）——按目录解析主文档
        cands = sorted(srs.glob("sw-srs-*.md"))
        if len(cands) != 1:
            result["issues"].append(
                f"SW-SRS 目录需恰好 1 份 sw-srs-*.md: {srs}（实得 {len(cands)} 份；先跑 merge 步）")
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 1
        srs = cands[0]
    if not srs.exists():
        result["issues"].append(f"SW-SRS 不存在: {srs}（先跑 merge 步）")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1
    try:
        cfg = swr_io.load_config(Path(args.config))
        prd_path = swr_io.resolve_prd_path(cfg)
        prd_index = json.loads(Path(args.prd_index).read_text(encoding="utf-8"))
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        result["issues"].append(f"输入装载失败: {exc}")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1
    if not prd_path.exists():
        result["issues"].append(f"PRD 不存在: {prd_path}")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1

    verifier = _load("verifier")
    binding_path = (Path(args.signal_binding) if args.signal_binding
                    else Path("project/config/signal-binding.json"))
    res = verifier.verify(srs, prd_path, cfg["spec_id"],
                          prd_index.get("prd_id_pattern") or swr_io.DEFAULT_PRD_ID_PATTERN,
                          config_obj=cfg, signal_binding_path=binding_path,
                          uiue_matrix_path=(Path(args.uiue_matrix) if args.uiue_matrix
                                            else Path(args.config).parent / "uiue_link_matrix.json"))
    summary = res["summary"]
    failed = [r["name"] for r in res["results"] if not r["pass"]]
    warned = [r["name"] for r in res["results"] if not r["pass"] and r["severity"] == "warn"]

    result["stats"] = {
        "report": res["report"],
        "total_checks": summary["total_checks"],
        "pass": summary["pass"],
        "fail": summary["fail"],
        "warn": summary["warn"],
        "swr_total": summary["swr_total"],
        "prd_coverage": summary["prd_coverage"],
        "prd_forward_coverage": summary["prd_forward_coverage"],
        "orphan_swrs": summary["orphan_swrs"],
        "tbd_count": summary["tbd_count"],
        "failed_checks": failed,
        "warned_checks": warned,
        "ui_local_count": summary.get("ui_local_count", 0),
        "trigger_tokens": summary.get("trigger_tokens", 0),
        "signal_uncovered": summary.get("signal_uncovered", 0),
        "uxu_total": summary.get("uxu_total", 0),
        "uxu_carried": summary.get("uxu_carried", 0),
        "uxu_not_carried": summary.get("uxu_not_carried", 0),
        "chain_tbd": summary.get("chain_tbd", 0),
    }
    result["route"] = _route(failed)
    for r in res["results"]:
        if not r["pass"]:
            result["issues"].append(f"{r['name']}: {r['msg']}")
    result["ok"] = summary["fail"] == 0
    print(json.dumps(result, ensure_ascii=False, indent=2))
    if summary["fail"] == 0:
        return 0
    return 2 if not result["route"] and warned else 1


if __name__ == "__main__":
    sys.exit(main())
