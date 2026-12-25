#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""gen-config 策略（implement: split-tracks）—— 母版 config + 轨道映射 → MCU/MPU 双轨 config。

职责边界（与 from-prd 策略的关系）：
  - from-prd：PRD → 母版 config（全部功能域超集，无 track 字段）+ 母版 prd_index.json
  - 本策略：母版 + project/config/swe-track-map.json → 每轨一个子目录
    <out-root>/<track>/swe-swr-config.yaml（域过滤 + 轨文档绑定 + 轨约束注入）与
    <out-root>/<track>/prd_index.json（母版字节副本——同一 PRD 只解析一次，02 步新鲜度照常命中）

轨命名空间：轨 config 写入 ``track: <名>`` 字段（不写 spec_id——宪法派生禁硬编码），
swr_io.load_config 装载时给 spec_id 追加 ``-<track>`` 后缀，SWR 正式编号与产物文件名
（sw-srs-<裸 spec_id>-<track>.md / verify-<...>.md / id-map / tbd）随之分轨互不串扰。

轨映射 schema（project/config/swe-track-map.json）：
{
  "schema": "swe-track-map/v1",
  "tracks": ["mcu", "mpu"],
  "domain_targets": {"<PRD §3.2.x 域名（或 domain-id）>": "mcu|mpu|both"},  # 未命中 → default_target
  "default_target": "both",
  "shared_docs": [{"name","purpose","parsed_path","raw_path","critical"}],  # 注入所有轨的每域 docs[]
  "track_docs":  {"mcu": [...], "mpu": [...]},                              # 各轨独有注入
  "constraint_append": {"mcu": "...", "mpu": "..."}                         # 追加到每域 constraint_focus 尾部
}

目录展开：doc 条目 parsed_path/raw_path 指向目录时展开为其下 *.md（排序），逐文件一条（name 取文件名词干）。
去重：按已解析存在路径比对，域 docs 中已含同路径（parsed 或 raw 任一命中）则不重复注入。

输出协议：stdout JSON（{"ok", "stats", "issues"}，UTF-8）；rc 0=PASS / 1=FAIL
（selfcheck：每轨 domains 非空 + 注入文档路径可解析 + prd_index 副本落盘）。

本 cell 零非 stdlib 依赖：swr_io/config_gen 以 importlib 按 __file__ 装载（与 config-from-prd.py 同构）。
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import shutil
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

_SELF = Path(__file__).resolve().parent
_OPS = _SELF / "ops" if (_SELF / "ops").is_dir() else _SELF  # ops/ 缺席 → 回退同目录平铺 vendored
sys.path.insert(0, str(_OPS))          # vendored ops（swr_io/config_gen 同目录平铺导入）

import swr_io  # noqa: E402  (vendored, sibling)

TRACK_SCOPE_HINT = {
    "mcu": "MCU（协处理器，CORTEX-M0/M3：硬件资源扩展——串口/CAN/AD/传感器/按键采集、电源时序、喂狗、升级、UDS）",
    "mpu": "MPU（主处理器，应用业务运转与集中控制、显示及声音驱动、音视频解码）",
}

# V2.19：轨别职责边界（写入每域 constraint_focus 首段，供 worker 判定越侧；配套原则 28）
TRACK_BOUNDARY = {
    "mcu": "本轨职责边界：CAN 物理收发/过滤/透传、GPIO/AD/按键采集、电源时序与唤醒、喂狗、RTC、升级协同、UDS 协议引擎与安全算法、核间协议端；不承载 UI 界面/媒体/音频/无线与电话业务/USB 文件与升级源/用户数据/PRD 商业指标。",
    "mpu": "本轨职责边界：应用业务、UI 显示与交互、音视频与音频输出、无线（WiFi/蓝牙）与电话业务、USB 媒体与升级源、用户数据与界面配置；不承载 CAN 引脚/过滤/TP 多包、电源唤醒与休眠、UDS 协议与安全算法、硬件 IO 采集、VIN 持久化、PRD 商业指标。",
}
OTHER_TRACK_LABEL = {"mcu": "MPU", "mpu": "MCU"}


def _load(name: str):
    """按 __file__ 装载随 cell 的 vendored op（不依赖运行 cwd / PYTHONPATH）。"""
    spec = importlib.util.spec_from_file_location(name, _OPS / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def _doc_keys(doc: dict) -> set[str]:
    """doc 条目的已解析存在路径集合（parsed/raw 任一），做注入去重键。"""
    keys: set[str] = set()
    for k in ("parsed_path", "raw_path"):
        v = str(doc.get(k) or "").strip()
        if v:
            real = swr_io.resolve_doc_path(v)
            keys.add(str(real) if real else v)
    return keys


def _expand_doc_entry(doc: dict) -> list[dict]:
    """目录型 doc 条目展开为其下 *.md 逐文件条目（排序；name 取词干；其余字段继承）。"""
    out: list[dict] = []
    for field in ("parsed_path", "raw_path"):
        v = str(doc.get(field) or "").strip()
        if not v:
            continue
        real = swr_io.resolve_doc_path(v)
        if real is not None and real.is_dir():
            for md in sorted(real.glob("*.md")):
                item = dict(doc)
                item["name"] = md.stem
                item[field] = md.as_posix()
                other = "raw_path" if field == "parsed_path" else "parsed_path"
                item[other] = None
                out.append(item)
            return out
    out.append(dict(doc))
    return out


def build_track_config(base: dict, track: str, tmap: dict) -> tuple[dict, list[str]]:
    """母版 config → 单轨 config dict。返回 (track_cfg, issues)。"""
    issues: list[str] = []
    targets = tmap.get("domain_targets") or {}
    default_target = str(tmap.get("default_target") or "both")
    kept: list[dict] = []
    for dom in base.get("domains") or []:
        key_name = str(dom.get("name") or "").strip()
        key_id = str(dom.get("id") or "").strip().lower()
        target = targets.get(key_name, targets.get(key_id, default_target))
        if target in (track, "both"):
            kept.append(dict(dom))
    if not kept:
        issues.append(f"轨 {track} 过滤后 domains 为空（检查 domain_targets 映射与 PRD 域名逐字一致性）")
        return {}, issues

    inject: list[dict] = []
    for doc in (tmap.get("shared_docs") or []) + (tmap.get("track_docs") or {}).get(track, []):
        inject.extend(_expand_doc_entry(doc))

    scope = TRACK_SCOPE_HINT.get(track, f"轨 {track}")
    tail = str((tmap.get("constraint_append") or {}).get(track) or "").strip()
    for dom in kept:
        exist: set[str] = set()
        for doc in dom.get("docs") or []:
            exist |= _doc_keys(doc)
        for doc in inject:
            if _doc_keys(doc) & exist:
                continue
            dom.setdefault("docs", []).append(dict(doc))
            exist |= _doc_keys(doc)
        cf = str(dom.get("constraint_focus") or "").strip()
        boundary = TRACK_BOUNDARY.get(track, "")
        other = OTHER_TRACK_LABEL.get(track, "对侧")
        head = (f"【双轨 Scope · {track}】本域在本轨只派生 {scope} 侧软件需求；{boundary}"
                f"对侧需求由另一轨文档承载，禁止越侧派生。越侧条目不删除（原则 28）：标题追加 "
                f"` [跨轨归属 {other} 轨承载，本轨无需实现]`，约束条件写「【跨轨裁决】本条职责归{other}轨 "
                f"SW-SRS-…-{other.lower()}-SWR-<ID> 承载」。")
        dom["constraint_focus"] = "\n".join(x for x in (head, cf, tail) if x)

    cfg = dict(base)
    cfg["track"] = track
    cfg["domains"] = kept
    return cfg, issues


def selfcheck_track(cfg: dict, prd_index_path: Path) -> list[str]:
    """单轨 selfcheck：domains 非空 + docs 路径可解析 + prd_index 副本在场。"""
    errors: list[str] = []
    if not cfg.get("domains"):
        return [f"轨 {cfg.get('track')}: domains 为空"]
    missing: list[str] = []
    for dom in cfg["domains"]:
        for doc in dom.get("docs") or []:
            for k in ("parsed_path", "raw_path"):
                v = str(doc.get(k) or "").strip()
                if v and swr_io.resolve_doc_path(v) is None:
                    missing.append(f"{dom.get('id')}/{doc.get('name')}: {v}")
    if missing:
        errors.append(f"轨 {cfg.get('track')}: docs 路径不可解析 {len(missing)} 个: {missing[:5]}")
    if not prd_index_path.exists():
        errors.append(f"轨 {cfg.get('track')}: prd_index 副本缺失 {prd_index_path}")
    return errors


def main() -> int:
    ap = argparse.ArgumentParser(description="swe-analysis gen-config 双轨拆分（母版 config + track-map → 每轨子目录）")
    ap.add_argument("--base-config", required=True, help="母版 swe-swr-config（from-prd 产物，全部域超集）")
    ap.add_argument("--base-prd-index", required=True, help="母版 prd_index.json（字节副本到每轨）")
    ap.add_argument("--track-map", required=True, help="轨道映射 project/config/swe-track-map.json")
    ap.add_argument("--out-root", required=True, help="输出根（每轨子目录 <out-root>/<track>/ 落 config + prd_index）")
    args = ap.parse_args()

    result: dict = {"ok": False, "stats": {}, "issues": []}
    base_path, idx_path, map_path = (Path(args.base_config), Path(args.base_prd_index), Path(args.track_map))
    for p, label in ((base_path, "母版 config"), (idx_path, "母版 prd_index"), (map_path, "轨映射")):
        if not p.exists():
            result["issues"].append(f"{label} 不存在: {p}")
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 1

    try:
        tmap = json.loads(map_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as e:
        result["issues"].append(f"轨映射解析失败: {e}")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1
    tracks = [str(t).strip() for t in (tmap.get("tracks") or []) if str(t).strip()]
    if not tracks:
        result["issues"].append("轨映射 tracks 为空")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1

    base = swr_io.load_yaml_subset(base_path)
    if not base.get("domains"):
        result["issues"].append("母版 config 无 domains（先跑 from-prd 策略）")
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 1

    out_root = Path(args.out_root)
    stem_base = swr_io.derive_spec_id().lower().removeprefix("sw-srs-")
    per_track_domains: dict[str, int] = {}
    per_track_ids: dict[str, int] = {}
    for track in tracks:
        cfg, issues = build_track_config(base, track, tmap)
        result["issues"].extend(issues)
        if not cfg:
            continue
        tdir = out_root / track
        tdir.mkdir(parents=True, exist_ok=True)
        (tdir / "swe-swr-config.yaml").write_text(_load("config_gen").render_config_yaml(cfg), encoding="utf-8")
        shutil.copyfile(idx_path, tdir / "prd_index.json")
        result["issues"].extend(selfcheck_track(cfg, tdir / "prd_index.json"))
        per_track_domains[track] = len(cfg["domains"])
        per_track_ids[track] = sum(len(d.get("prd_ids") or []) for d in cfg["domains"])
        result["stats"][f"{track}_srs_stem"] = f"sw-srs-{stem_base}-{track}"

    result["stats"].update({
        "tracks": tracks,
        "domains_per_track": per_track_domains,
        "prd_ids_per_track": per_track_ids,
        "out_root": str(out_root),
    })
    result["ok"] = not result["issues"]
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
