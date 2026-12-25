#!/usr/bin/env python3
"""arch_impl_writeback.py — impl-judge 输出安全加载守护

作用：安全加载单个模块的 impl-judge JSON（worker 产出），校验为合法 JSON 对象。
  - 合法 → 原样打印到 stdout（供编排器/LLM 回写 mod-swr-mapping.json 消费），exit 0
  - 非法（掺围栏/文字/损坏）→ 前 200 字符记 stderr + exit 5
    （exit 5 触发任务 6 rc=5 动作映射表的「重 spawn」路径，与原 inline sys.exit(5) 同语义）

退出码：
  0  合法 JSON，已打印到 stdout（回写模式：≥1 条写入）
  5  非合法 JSON（IMPL_STATUS_MISSING 重跑路径触发码）
  2  文件缺失
  6  回写 0 条（输出非空但无一命中 mapping modules——SWR-ID 形态/键名不一致，
     停步对账；重 spawn 无法修复键形不一致，不走 rc=5 重跑路径）
"""
import argparse
import json
import re
import sys
from pathlib import Path

# SWR 键判定：短形态 SWR-xxxx 与 canonical SW-SRS-<spec>-SWR-<CAT>-NNNN 均命中
_SWR_KEY_RE = re.compile(r"(?:^|-)SWR-")


def main() -> int:
    ap = argparse.ArgumentParser(description="impl-judge 输出安全加载守护 + 可选回写")
    ap.add_argument("--output-file", required=True, help="worker 产出的 impl-judge-MOD-NNN.json 路径")
    ap.add_argument("--mapping", help="mod-swr-mapping.json 路径；提供则把 impl 字段回写并保存，否则仅校验+打印（向后兼容）")
    args = ap.parse_args()

    p = Path(args.output_file)
    if not p.is_file():
        print(f"✗ impl-judge 输出缺失：{p}", file=sys.stderr)
        return 2

    try:
        with p.open(encoding="utf-8") as f:
            result = json.load(f)
    except Exception as e:  # noqa: BLE001
        bad_preview = p.open(encoding="utf-8", errors="replace").read(200)
        print(f"✗ impl-judge 输出非合法 JSON：{e}\n前 200 字符:\n{bad_preview}", file=sys.stderr)
        # sys.exit(5) 触发任务 6 rc=5 自动重跑（仍传 brief_file），总预算 1 轮。
        return 5

    if not isinstance(result, dict):
        print(f"✗ impl-judge 输出非 JSON 对象：{type(result).__name__}", file=sys.stderr)
        return 5

    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8")
        except Exception:  # noqa: BLE001
            pass

    # 回写模式：把 worker 判定回写到 mod-swr-mapping.json（跳过 self_check/notes 等非 SWR key）
    if args.mapping:
        mp = Path(args.mapping)
        if not mp.is_file():
            print(f"✗ mapping 文件缺失：{mp}", file=sys.stderr)
            return 2
        with mp.open(encoding="utf-8") as f:
            mapping = json.load(f)
        mods = mapping.get("modules", {})
        fields = ("impl_status", "impl_confidence", "impl_evidence",
                  "impl_analyzed_at", "impl_srs_version", "impl_stale")
        updated, skipped, missed = 0, [], []
        for sid, verdict in result.items():
            if not (isinstance(sid, str) and _SWR_KEY_RE.search(sid)):
                skipped.append(str(sid))
                continue
            if sid in mods and isinstance(verdict, dict):
                for k in fields:
                    if k in verdict:
                        mods[sid][k] = verdict[k]
                updated += 1
            else:
                missed.append(str(sid))
        if updated == 0:
            print(
                f"✗ 回写 0 条：输出含 {len(result)} 个 key 但无一命中 mapping modules"
                f"（非SWR key: {skipped}；SWR 形态未命中: {missed}）"
                "——SWR-ID 形态/键名与 mapping 不一致，停步对账",
                file=sys.stderr,
            )
            return 6
        with mp.open("w", encoding="utf-8") as f:
            json.dump(mapping, f, ensure_ascii=False, indent=2)
        print(f"✓ 回写 {updated} 条 SWR impl 判定到 {mp.name}（跳过非SWR key: {skipped}）")
        return 0

    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
