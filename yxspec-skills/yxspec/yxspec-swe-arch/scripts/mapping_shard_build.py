#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mapping_shard_build.py — 将 SWR 按 ID 连续区间切分为映射分片 brief（swe-arch-mapping §3）。

分片键：SWR-ID 排序后的**连续区间**（SWR 按 SRS 主题顺序编号，连续区间天然保留协议/功能
locality，使 §C.6 协议内聚判定在片内自洽；mapping 无 FC 字段，故不按功能域切）。每片 brief
含该片 SWR 清单 + 全量 module_catalog 摘要（id/name/layer/module_action/duty/parent_module）
+ 映射规则摘要 + 可选 orchestrator_constraints（用户临场约束，作为 worker 映射裁决的最高优先级
依据），供 mapping Worker 从既有 catalog 选 primary（禁止新建 MOD-ID）。skipped SWR 不分配。

健康门：可选 --require-duty，当 catalog duty 空比例超过 DUTY_HEALTH_THRESHOLD 时返回 rc=13
（本脚本局部约定：0–12 已被 scan_arch ExitCode 冻结，FILE_NOT_FOUND=2 不可占用），提示数据源
缺 duty（应先修 build_module_catalog）勿降级主会话。默认不启用（绿地项目无基线时 duty 合法为空）。
"""
import argparse
import json
from pathlib import Path

# duty 空比例健康阈值：超过则判定数据源缺 duty（build_module_catalog 未拷基线 duty 的回归征兆）。
# 非硬规则——仅当编排器显式传 --require-duty（baseline-modules.json 解析成功且含模块、未降级时）才启用。
DUTY_HEALTH_THRESHOLD = 0.3


def _slim_catalog(catalog):
    """瘦身 catalog：只留 primary 选择所需字段，剥离 quality_decisions 等大字段。"""
    out = {}
    for mid, info in sorted(catalog.items()):
        out[mid] = {
            "name": info.get("name", ""),
            "layer": info.get("layer", ""),
            "module_action": info.get("module_action", ""),
            "duty": (info.get("duty") or "")[:200],
            "parent_module": info.get("parent_module"),
        }
    return out


def _contiguous_chunks(seq, n):
    """把有序序列切成 n 个连续、尺寸近均的片（保序，不交错）。返回非空片列表。"""
    if n <= 0 or not seq:
        return []
    k, m = divmod(len(seq), n)
    chunks = []
    start = 0
    for i in range(n):
        size = k + (1 if i < m else 0)
        if size == 0:
            break
        chunks.append(seq[start:start + size])
        start += size
    return chunks


def main():
    ap = argparse.ArgumentParser(description="SWR→映射分片 brief 生成（连续区间分片）")
    ap.add_argument("--mapping", required=True, help="mod-swr-mapping.json（skeleton，primary 待填）")
    ap.add_argument("--shards", type=int, default=5, help="分片数（默认 5）")
    ap.add_argument("--out-dir", required=True, help="brief 输出目录")
    ap.add_argument("--constraints-file",
                    help="用户临场约束 JSON 文件（字符串数组），注入每片 brief 的 orchestrator_constraints")
    ap.add_argument("--require-duty", action="store_true",
                    help="启用 duty 健康门：catalog duty 空比例超阈值时 rc=13（仅 baseline 存在时由编排器传入）")
    args = ap.parse_args()

    payload = json.loads(Path(args.mapping).read_text(encoding="utf-8"))
    modules = payload.get("modules", {})
    catalog = payload.get("module_catalog", {})
    slim = _slim_catalog(catalog)
    rules = (payload.get("_meta", {}) or {}).get("rules", [])

    # duty 健康统计
    n_cat = len(slim)
    n_empty_duty = sum(1 for info in slim.values() if not (info.get("duty") or "").strip())
    duty_stat = "duty_empty=%d/%d" % (n_empty_duty, n_cat) if n_cat else "duty_empty=0/0"

    if args.require_duty and n_cat and (n_empty_duty / n_cat) > DUTY_HEALTH_THRESHOLD:
        print("mapping_shard_build: ⚠ duty 健康门未过（%s，超阈值 %.0f%%）。"
              "catalog duty 大面积为空通常是 build_module_catalog 未拷基线 duty 的回归，"
              "请先修数据源而非降级主会话。" % (duty_stat, DUTY_HEALTH_THRESHOLD * 100))
        return 13  # 局部约定：duty 健康门未过（避开 ExitCode 冻结区间 0–12）

    # 约束注入（文件缺失或解析失败则静默跳过，不阻断分片）
    constraints = []
    if args.constraints_file:
        cpath = Path(args.constraints_file)
        if cpath.exists():
            try:
                loaded = json.loads(cpath.read_text(encoding="utf-8"))
                if isinstance(loaded, list):
                    constraints = [str(c) for c in loaded]
            except Exception as e:
                print("mapping_shard_build: ⚠ --constraints-file 解析失败(%s)，跳过约束注入" % e)

    swr_ids = sorted([sid for sid, m in modules.items() if not (m or {}).get("skipped")])
    n = max(1, args.shards)
    chunks = _contiguous_chunks(swr_ids, n)

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    written = []
    for i, chunk in enumerate(chunks):
        brief = {
            "shard_id": "shard-%02d" % (i + 1),
            "swrs": [{"swr_id": sid, "title": (modules[sid] or {}).get("title", "")} for sid in chunk],
            "module_catalog": slim,
            "mapping_rules_digest": rules,
        }
        if constraints:
            brief["orchestrator_constraints"] = constraints
        fp = out_dir / ("map-brief-%02d.json" % (i + 1))
        fp.write_text(json.dumps(brief, ensure_ascii=False, indent=2), encoding="utf-8")
        written.append((fp.name, len(chunk)))
    print("mapping_shard_build: %d SWR → %d 片（每片 %s，%s，constraints=%d）→ %s" % (
        len(swr_ids), len(written), [c for _, c in written], duty_stat, len(constraints), args.out_dir))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
