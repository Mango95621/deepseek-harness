#!/usr/bin/env python3
"""run.py — stale-report（本命令产物过期检测，源 scripts/stale_check.py 逻辑迁移）

上游任一源变更后，本命令产物即失效。本脚本用 sha256 指纹做机械判定（源 docstring 对账表逐字保留）：

  | 上游变更                  | 受影响产物                              | 应重跑                    |
  |---------------------------|-----------------------------------------|---------------------------|
  | sw-srs / id-map           | trigger-map、v2 对照表                  | extract-triggers → bind   |
  | signal-binding            | trigger-map、v2 对照表                  | extract-triggers → bind   |
  | registry                  | v2 对照表、registry-diff                | bind                      |
  | **msg_ids.h**（主锚点） | v2 对照表、registry-diff                | bind                      |
  | 上游还原产物重放           | pages/*/ui-ue-mapping-v1.md、v2 对照表   | match-controls → bind     |

退出码（**报告级**：本步不因 rc≠0 停步——过期由重跑对应步刷新，阻断即死锁）：
  0  全部新鲜
  2  存在过期产物（JSON 给出重跑指引）
  1  trigger-map 不存在（尚未执行过本命令——首跑，正常放行）
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from datetime import datetime
from pathlib import Path

EXIT_OK = 0
EXIT_INPUT = 1
EXIT_STALE = 2

SRS_NAME = "sw-srs-{spec}.md"
ID_MAP_NAME = "id-map-{spec}.json"
REGISTRY_NAME = "sw-contract-registry-{spec}.json"
TRIGGER_MAP_NAME = "ui-trigger-map-{spec}.json"


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _sha256(path: Path) -> str:
    if not path.is_file():
        return ""
    return hashlib.sha256(path.read_bytes()).hexdigest()[:16]


def _emit(payload: dict, as_json: bool) -> None:
    if as_json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))


def read_spec_id(spec_config: Path) -> str:
    """spec_id 唯一来源 = 产品配置（project/config/yxspec.json 顶层 spec_id）。"""
    try:
        text = spec_config.read_text(encoding="utf-8")
    except OSError:
        return ""
    m = re.search(r'"spec_id"\s*:\s*"([^"]+)"', text)
    return m.group(1).strip() if m else ""


def parse_v2_fingerprints(path: Path) -> dict:
    """从 v2 对照表头解析上游指纹行（源 stale_check.parse_v2_fingerprints 逐字迁移）。"""
    out: dict = {}
    if not path.is_file():
        return out
    text = path.read_text(encoding="utf-8")
    m = re.search(r"sw-srs\s*`([0-9a-f]+)`\s*/\s*signal-binding\s*`([0-9a-f]+)`"
                  r"\s*/\s*registry\s*`([0-9a-f]+)`(?:\s*/\s*msg_ids\s*`([0-9a-f]+)`)?",
                  text)
    if m:
        out = {"sw_srs": m.group(1), "signal_binding": m.group(2),
               "registry": m.group(3)}
        if m.group(4):
            out["msg_ids"] = m.group(4)
    return out


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="ui-lvgl 产物过期检测（sha256 对账）")
    ap.add_argument("--spec-config", required=True, help="产品配置（spec_id 唯一来源）")
    ap.add_argument("--srs-dir", required=True)
    ap.add_argument("--signal-binding", required=True)
    ap.add_argument("--registry-dir", required=True)
    ap.add_argument("--msg-ids", required=True)
    ap.add_argument("--ui-dir", required=True)
    ap.add_argument("--snapshot", required=True, help="对账快照落盘路径（project/traceability/…）")
    ap.add_argument("--root", default=".", help="工作区根（默认 cwd = 仓根）")
    ap.add_argument("--spec-id", default=None)
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)

    root = Path(args.root).resolve()
    spec = args.spec_id or read_spec_id(root / args.spec_config)
    if not spec:
        print(f"[ui-lvgl/freshness] spec_id 不可得：{root / args.spec_config}", file=sys.stderr)
        return EXIT_INPUT

    ui_dir = root / args.ui_dir
    tm_path = ui_dir / TRIGGER_MAP_NAME.format(spec=spec)

    if not tm_path.is_file():
        payload = {"schema": "yxspec.ui-lvgl-freshness/v1", "ok": True, "first_run": True,
                   "checked_at": _now(), "spec_id": spec,
                   "hint": f"trigger-map 不存在：{tm_path}（尚未执行过本命令——首跑，放行）"}
        _write_snapshot(root / args.snapshot, payload)
        _emit(payload, args.json)
        return EXIT_INPUT

    tm = json.loads(tm_path.read_text(encoding="utf-8"))
    rec = tm.get("sources") or {}

    current = {
        "sw_srs": _sha256(root / args.srs_dir / SRS_NAME.format(spec=spec)),
        "signal_binding": _sha256(root / args.signal_binding),
        "id_map": _sha256(root / args.srs_dir / ID_MAP_NAME.format(spec=spec)),
        "registry": _sha256(root / args.registry_dir / REGISTRY_NAME.format(spec=spec)),
        # 消息 ID 头是终绑步的主绑定锚点；它变了则 v2 全部需重绑
        "msg_ids": _sha256(root / args.msg_ids),
    }

    stale: list[dict] = []

    # ① trigger-map 自身
    for key, cur in current.items():
        if key in ("registry", "msg_ids"):
            continue  # 二者都不影响 trigger-map（只依赖 SWE.1 侧输入）
        old = rec.get(f"{key}_sha256", "")[:16]
        if not old:
            continue  # 记录缺失（如 id-map 当时不存在）→ 不判过期，避免噪声
        if cur and old != cur:
            stale.append({
                "artifact": str(tm_path), "kind": "trigger-map",
                "upstream": key, "recorded": old, "current": cur,
                "action": "重跑 extract-triggers（triggers/extract）→ match-controls → bind-registry",
            })

    # ② v2 对照表
    for v2 in sorted(ui_dir.glob("ui-ue-mapping-*.md")):
        if v2.name.endswith("-v1.md"):
            continue
        fps = parse_v2_fingerprints(v2)
        for key, cur in current.items():
            old = fps.get(key, "")
            if old and cur and old != cur:
                action = ("重跑 bind-registry（binding/registry-anchor）"
                          if key in ("registry", "msg_ids")
                          else "重跑 extract-triggers → match-controls → bind-registry")
                stale.append({
                    "artifact": str(v2), "kind": "ui-ue-mapping-v2",
                    "upstream": key, "recorded": old, "current": cur,
                    "action": action,
                })

    payload = {
        "schema": "yxspec.ui-lvgl-freshness/v1",
        "ok": not stale,
        "exit": EXIT_STALE if stale else EXIT_OK,
        "first_run": False,
        "checked_at": _now(),
        "spec_id": spec,
        "recorded": {k: v for k, v in rec.items() if k.endswith("_sha256")},
        "current": current,
        "stale_count": len(stale),
        "stale": stale,
        "hint": ("上游已变更 → 按各条 action 重跑；重跑后指纹自动刷新（本步不拦）"
                 if stale else "全部新鲜"),
    }
    _write_snapshot(root / args.snapshot, payload)
    _emit(payload, args.json)
    if stale and not args.json:
        print("[ui-lvgl/freshness] 存在过期产物：", file=sys.stderr)
        for s in stale:
            print(f"  - {Path(s['artifact']).name}: 上游 {s['upstream']} "
                  f"{s['recorded']}→{s['current']}；{s['action']}", file=sys.stderr)
    return EXIT_STALE if stale else EXIT_OK


def _write_snapshot(path: Path, payload: dict) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    except OSError as exc:
        print(f"[ui-lvgl/freshness] 快照写入失败：{exc}", file=sys.stderr)


if __name__ == "__main__":
    sys.exit(main())
