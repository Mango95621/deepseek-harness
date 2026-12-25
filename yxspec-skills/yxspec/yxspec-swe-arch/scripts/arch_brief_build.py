#!/usr/bin/env python3
"""arch_brief_build.py — impl-judge Worker brief 预写

硬要求（原 inline 硬要求保留）：
  - srs_window_file 必须真实生成（按 SWR 条目边界切片：命中锚点起、下一条目边界止，超出安全上限截断），
    禁止只写路径字符串
  - 切片空 → 该模块降级 impl_status=unknown + UF(srs_window_empty) + 跳过 spawn（ARCH-B7 零阻塞）

调用：
  python3 arch_brief_build.py \
    --module-id MOD-NNN --module-name <名> --module-type <protocol|mixed|plain_logic|> \
    --swr-ids SWR-FUN-0001,SWR-FUN-0002 \
    --candidates-file project/inputs/extracted/swe-arch/swr-impl-candidates.json \
    --srs-file project/specs/sw-srs/sw-srs-<spec>.md \
    --stored-impl-json project/inputs/extracted/swe-arch/mod-swr-mapping.json \
    [--spawn-dir project/inputs/extracted/swe-arch/.spawn]

退出码：
  0  brief + 窗口已写（窗口非空）
  3  窗口为空（全部 SWR 未命中）→ 已落 UF 标记，编排器据此跳过该模块 spawn
  2  参数/SRS 缺失
"""
import argparse
import glob
import json
import os
import re
import sys
from pathlib import Path

WINDOW = 10                        # 基准窗口尺度（安全上限按倍数派生，见 ENTRY_CAP_LINES）
ENTRY_CAP_LINES = 4 * WINDOW       # 条目安全上限：极端超长条目最多切到 hit+40 行
ENTRY_BOUNDARY_RE = re.compile(r'^(?:<a id="|#### )')   # 条目边界：锚点行 / 标题行
SPAWN_DIR = "project/inputs/extracted/swe-arch/.spawn"


def _entry_span(lines: list[str], hit: int, swr: str) -> tuple[int, int]:
    """从命中行（1-based）向后扩到下一条目边界，返回 (start, end) 1-based（end 为切片右开下标）。

    条目布局（全文件统一）：`<a id="…SWR-xxxx"></a>` 锚点 → `#### …SWR-xxxx` 标题 → ~20 行字段块
    （功能描述/…/上层追溯）。本条目自身的标题行也命中边界正则（含本 SWR-ID），须跳过；只有**不引用本
    SWR-ID** 的锚点/标题才是下一条目边界。边界未找到（文件尾/异常布局）→ 取安全上限 ENTRY_CAP_LINES。
    """
    rx_own = re.compile(re.escape(swr), re.IGNORECASE)
    start = hit
    end = min(len(lines), hit + ENTRY_CAP_LINES)
    for j in range(hit, end):          # j 为 0-based：lines[j] = 命中行的下一行起
        if ENTRY_BOUNDARY_RE.match(lines[j]) and not rx_own.search(lines[j]):
            end = j
            break
    return start, end


def locate_swrs(srs_text: str, swr_ids: list[str]) -> list[tuple[str, int, int, str]]:
    """返回 [(swr_id, start, end, slice_text)]，未命中的 slice_text 为缺失注释、start=0/end=0。"""
    lines = srs_text.splitlines()
    out = []
    for swr in swr_ids:
        # 注意：f-string 插值用 {swr}（非 $swr）；$ 在正则为行尾锚点，写成 $swr 会永不命中
        eswr = re.escape(swr)
        rx = re.compile(rf"^#### .*{eswr}|<a id=\".*{eswr}\"", re.IGNORECASE)
        hit = next((i for i, ln in enumerate(lines, start=1) if rx.search(ln)), 0)
        if hit == 0:
            out.append((swr, 0, 0, f"<!-- srs_window missing {swr} (grep 未命中，worker 按从严判） -->"))
            continue
        # 命中行是条目锚点（位于 `#### …SWR-xxxx` 标题之前）：固定 ±WINDOW 会把上一条目的尾部字段块
        # 切进来、并截掉本条目自己的字段块（实测 FUN-0004 窗口含 FUN-0003 的安全要求/接口依赖/…）。
        # 改按条目边界切片：本条目起于锚点、止于下一条目边界。
        start, end = _entry_span(lines, hit, swr)
        sl = "\n".join(lines[start - 1:end])
        out.append((swr, start, end, f"<!-- {swr} (SRS line {start}~{end}) -->\n{sl}"))
    return out


def main() -> int:
    ap = argparse.ArgumentParser(description="impl-judge Worker brief 预写")
    ap.add_argument("--module-id", required=True)
    ap.add_argument("--module-name", required=True)
    ap.add_argument("--module-type", default="", help="protocol|mixed|plain_logic|空")
    ap.add_argument("--swr-ids", required=True, help="逗号分隔的 needs_ai_review SWR 列表")
    ap.add_argument("--candidates-file", required=True)
    ap.add_argument("--srs-file", default="", help="SW-SRS 单文件；空则自动取最新 sw-srs-*.md")
    ap.add_argument("--stored-impl-json", default="project/inputs/extracted/swe-arch/mod-swr-mapping.json")
    ap.add_argument("--spawn-dir", default=SPAWN_DIR)
    args = ap.parse_args()

    # SI-19：SW-SRS 主文档为裸 spec_id 命名（{spec_id}.md）；排除 verify-/tbd-/id-map-/review-
    # 等伴生文件，避免"最新文件"误取报告类产物（`--srs-file` 显式给出时以显式值为准）
    # 双轨（V2.20）：SW-SRS 落 sw-srs/<track>/，按 swe-arch 轨标优先收敛到本轨，缺轨标回退单层布局
    _track = ""
    if os.path.exists("project/runtime/swe-arch/track_current"):
        with open("project/runtime/swe-arch/track_current", encoding="utf-8") as _tf:
            _track = _tf.read().strip()
    _srs_glob = (f"project/specs/sw-srs/{_track}/*.md"
                 if _track and glob.glob(f"project/specs/sw-srs/{_track}/*.md")
                 else "project/specs/sw-srs/*.md")
    _srs_candidates = [p for p in glob.glob(_srs_glob)
                       if not os.path.basename(p).startswith(
                           ("verify-", "tbd-", "id-map-", "review-", "uiue-"))]
    srs_file = args.srs_file or (sorted(_srs_candidates)[-1] if _srs_candidates else "")
    if not srs_file or not Path(srs_file).is_file():
        print(f"✗ 未找到 SW-SRS：{srs_file}", file=sys.stderr)
        return 2
    srs_text = Path(srs_file).read_text(encoding="utf-8")

    swr_ids = [s.strip() for s in args.swr_ids.split(",") if s.strip()]
    if not swr_ids:
        print("✗ swr-ids 为空", file=sys.stderr)
        return 2

    spawn = Path(args.spawn_dir)
    spawn.mkdir(parents=True, exist_ok=True)
    mod = args.module_id
    window_file = spawn / f"srs-window-{mod}.md"
    brief_file = spawn / f"brief-{mod}.json"

    located = locate_swrs(srs_text, swr_ids)
    parts = []
    for swr, _s, _e, body in located:
        parts.append(body)
    window_file.write_text("\n".join(parts) + "\n", encoding="utf-8")

    if not window_file.stat().st_size or all("srs_window missing" in b for _, _, _, b in located):
        # 切片空（全部未命中）→ ARCH-B7 零阻塞：UF 标记 + 跳过 spawn
        uf = spawn / f"uf-arch-b11-{mod}.json"
        uf.write_text(json.dumps({"module": mod, "type": "srs_window_empty"}, ensure_ascii=False), encoding="utf-8")
        print(f"⚠ srs-window-{mod}.md 切片为空（该模块 SWR 全部 grep 未命中），降级："
              f"impl_status=unknown + UF(srs_window_empty) + 跳过该模块 spawn")
        return 3

    # stored_impl：从 mapping 取该模块已存判定（增量比对用）
    stored_impl: dict = {}
    if Path(args.stored_impl_json).is_file():
        try:
            mp = json.loads(Path(args.stored_impl_json).read_text(encoding="utf-8"))
            stored_impl = mp.get("modules", {}).get(mod, {}).get("stored_impl", {}) or {}
        except Exception:  # noqa: BLE001
            stored_impl = {}

    brief = {
        "module_id": mod,
        "module_name": args.module_name,
        "module_type": args.module_type,
        "swr_ids": swr_ids,
        "candidates_file": args.candidates_file,
        "srs_window_file": str(window_file).replace("\\", "/"),
        "stored_impl": stored_impl,
        "output_file": str(spawn / f"impl-judge-{mod}.json").replace("\\", "/"),
    }
    brief_file.write_text(json.dumps(brief, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"✓ brief={brief_file}  window={window_file} ({sum(1 for _ in window_file.read_text(encoding='utf-8').splitlines())} 行)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
