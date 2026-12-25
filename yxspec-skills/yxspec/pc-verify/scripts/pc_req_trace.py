#!/usr/bin/env python3
"""pc_req_trace.py — 需求↔场景↔像素三向追溯（guide §A A.3/步骤8）

把“构建产物→需求→场景→visual_spec→基线/快照→diff”的链路压成一份可读的追溯表，
供 review 判断每条像素断言是否真的有可测载体、是否缺基线（坑 #22/#27 主题×状态漏）。

读取（全部只读、零项目特异性，参数由调用方注入）：
  --req-dir  需求目录（如 project/specs/prd/ 或 sw-srs/，抽 REQ-ID/PRD-ID/SWR-ID）
  --scene-dir 场景目录（项目场景 yaml/xml 所在；抽 scene 名）
  --spec pc_visual_check 用的 visual_spec（guide A.2）
  --snapshot-dir / --baseline-dir  与 pc_visual_check 相同来源

输出 JSON/Markdown 的三向追溯表：
  requirement id → scenes（引用它的场景）→ visual_spec id → snapshot → 存在/缺失

退出码:
  0  追溯链无断裂（每条 visual spec 都有 requirement 来源 + 基线/快照载体）
  1  存在断裂（三向缺一环，如 visual_spec 无对应 requirement，或 snapshot/baseline 缺失）
  2  输入缺失/脚本错误

guide 原则：工具只做“读 + 汇表”，不判定需求语义；断裂项交给 review/triage 人工裁决。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

# 共享 spec 加载（与 pc_visual_check 同源解析，消除双源漂移）
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import spec_loader  # noqa: E402

__version__ = "1.0.0"

_REQ_ID_RE = re.compile(r"\b((?:REQ|PRD|SWR)-[A-Z0-9-]+)\b", re.IGNORECASE)


def _reconfigure_stdout() -> None:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


def _scan_files(dir_: Path, exts=(".md", ".yaml", ".yml", ".json", ".txt")) -> list[Path]:
    if not dir_.is_dir():
        return []
    out = []
    for f in dir_.rglob("*"):
        if f.is_file() and f.suffix.lower() in exts:
            out.append(f)
    return out


def _extract_requirements(dir_: Path) -> dict[str, list[str]]:
    """req_id → 来源文件清单。"""
    reqs: dict[str, list[str]] = {}
    for f in _scan_files(dir_):
        try:
            text = f.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        for m in _REQ_ID_RE.finditer(text):
            reqs.setdefault(m.group(1).upper(), []).append(str(f))
    return reqs


def _extract_scenes(dir_: Path) -> dict[str, list[str]]:
    """scene 名 → 来源文件。场景名通常是文件名去后缀，或 yaml 里的 name/scene 键。"""
    scenes: dict[str, list[str]] = {}
    for f in _scan_files(dir_):
        name = f.stem
        scenes.setdefault(name, []).append(str(f))
        try:
            text = f.read_text(encoding="utf-8", errors="replace")
            for m in re.finditer(r"^\s*(?:name|scene)\s*:\s*([\w.\-]+)", text, re.M):
                scenes.setdefault(m.group(1), []).append(str(f))
        except OSError:
            continue
    return scenes


def _load_visual_spec(spec_path: Path) -> list[dict]:
    # 统一走 spec_loader（与 pc_visual_check 同源解析，消除双源漂移）
    doc = spec_loader.parse_spec(spec_path)
    if isinstance(doc, dict):
        doc = doc.get("specs", []) or doc.get("visual_specs", []) or []
    return doc if isinstance(doc, list) else [doc]


def _find_snapshot(dir_: Path, scene: str):
    """找 <scene> 对应的 sim 截图。文件名约定（guide §A.3 步骤 5）：
    `<exe_name>__<scene>__<n>.ppm`。`__<scene>__` 边界防止前缀 scene 重叠（idt vs idt_capfail）。
    """
    if not dir_.is_dir():
        return None
    pat = f"*__{scene}__*.ppm"
    hits = list(dir_.glob(pat))
    return hits[0] if hits else None


def build_trace(reqs, scenes, specs, snap_dir: Path, base_dir: Path) -> dict:
    rows = []
    for sp in specs:
        sid = sp.get("id", "?")
        scene = sp.get("scene", "?")
        # visual_spec 里的 requirement 来源（显式字段或回退：无）
        req_id = sp.get("requirement") or sp.get("req_id") or sp.get("derived_from") or None
        snap = _find_snapshot(snap_dir, scene)
        base = _find_baseline(base_dir, scene)
        req_ok = True if not req_id else req_id.upper() in reqs
        scene_ok = scene in scenes
        carrier_ok = (snap is not None) or (base is not None)
        # 三向追溯的前提是"每条视觉断言都有可追溯的需求来源"。req_id 为空
        # 时旧实现令 req_ok=True，把"未声明来源"等同于"已闭合"——断链反被
        # 判为通过。现在显式记为 missing_requirement 并计入 broken。
        missing_req = req_id is None
        broken = not (req_ok and scene_ok and carrier_ok) or missing_req
        rows.append({
            "visual_spec": sid,
            "scene": scene,
            "requirement": req_id,
            "missing_requirement": missing_req,
            "req_in_dir": bool(req_id and req_id.upper() in reqs),
            "scene_in_dir": scene_ok,
            "snapshot": str(snap) if snap else None,
            "baseline": str(base) if base else None,
            "broken": broken,
        })
    return {"rows": rows, "broken_count": sum(1 for r in rows if r["broken"])}


def main(argv=None) -> int:
    _reconfigure_stdout()
    ap = argparse.ArgumentParser(description="需求↔场景↔像素三向追溯（guide §A）")
    ap.add_argument("--req-dir", default="project/specs/prd", help="需求文档目录")
    ap.add_argument("--scene-dir", default="project/scenarios", help="场景目录")
    ap.add_argument("--spec", required=True, help="visual_spec（guide A.2）")
    ap.add_argument("--snapshot-dir", default="pc_verify_out/snap")
    ap.add_argument("--baseline-dir", default="project/visual/baseline")
    ap.add_argument("--out", default=None, help="结果 JSON 路径")
    ap.add_argument("--md", default=None, help="可读追溯表 .md 路径")
    args = ap.parse_args(argv)

    spec_path = Path(args.spec)
    if not spec_path.is_file():
        print("[pc_req_trace] 缺少 visual_spec: " + str(spec_path), file=sys.stderr)
        return 2
    reqs = _extract_requirements(Path(args.req_dir))
    scenes = _extract_scenes(Path(args.scene_dir))
    specs = _load_visual_spec(spec_path)
    if not specs:
        print("[pc_req_trace] visual_spec 无条目", file=sys.stderr)
        return 2

    trace = build_trace(reqs, scenes, specs, Path(args.snapshot_dir), Path(args.baseline_dir))
    total = len(trace["rows"])
    broken = trace["broken_count"]
    payload = {
        "tool": "pc_req_trace", "version": __version__,
        "req_dir": args.req_dir, "scene_dir": args.scene_dir,
        "requirements": sorted(reqs.keys()), "scenes": sorted(scenes.keys()),
        "total_specs": total, "broken_count": broken,
        "rows": trace["rows"],
    }
    if args.out:
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        Path(args.out).write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    if args.md:
        Path(args.md).parent.mkdir(parents=True, exist_ok=True)
        lines = ["# 需求↔场景↔像素三向追溯", "", "| visual_spec | scene | requirement | req_in_dir | snapshot | baseline |", "|---|---|---|---|---|---|"]
        for r in trace["rows"]:
            lines.append(f"| {r['visual_spec']} | {r['scene']} | {r['requirement'] or ''} | {r['req_in_dir']} | {r['snapshot'] or '✗'} | {r['baseline'] or '✗'} |")
        Path(args.md).write_text("\n".join(lines) + "\n", encoding="utf-8")
    else:
        print(json.dumps(payload, ensure_ascii=False, indent=2))

    print(f"[pc_req_trace] {total} 条 visual spec，{broken} 条三向断裂（缺 requirement 来源/场景/基线）")
    return 1 if broken else 0


def _find_baseline(dir_: Path, scene: str):
    """找 <scene> 对应的基线。文件名约定（guide §A.3 步骤 2）：`<exe_name>__<scene>__<n>.ppm`。
    `__<scene>__` 边界防止前缀 scene 重叠。
    """
    if not dir_.is_dir():
        return None
    pat = f"*__{scene}__*.ppm"
    hits = list(dir_.glob(pat))
    return hits[0] if hits else None


if __name__ == "__main__":
    sys.exit(main())
