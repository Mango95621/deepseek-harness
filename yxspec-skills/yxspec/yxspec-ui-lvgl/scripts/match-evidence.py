#!/usr/bin/env python3
"""run.py — evidence（ui-lvgl 控件关联打分，源 scripts/match_elements.py 逻辑迁移）

把 trigger-map 的每条触发源条目，在上游还原产出的 v1 对照表 / dynamic-elements /
ui 树中找候选控件，按 rules/binding-rules.md §2 打三路证据分，分三级：
``auto`` / ``auto_low`` / ``needs_clarify``。

**脚本的确定性边界**：只做**可机械判定的证据打分与分级**，不替用户拍板。
``needs_clarify`` 的条目由 clarify 策略渲染澄清卡投递澄清通道。

**半停止回收**（迁移新增，源 SKILL.md 2.2「未回填的条目 status 保持」+ 澄清卡「填写约定」的机械实现）：
``--answers-dir`` 指向已回填的澄清卡目录（下一次 run 的输入），按卡上 ``選:`` 行以**人工指定为准**覆写：
留空=接受推荐候选 / 组件名=绑定该控件 / ``none``=确认不绑控件 / ``defer``=仍待澄清。逐条幂等。

CLI::

    python3 run.py --spec-config <yxspec.json> --ui-dir <dir> --pages-dir <dir> \\
        --parsed-ui-ue <dir> --answers-dir <dir> [--threshold auto_low] [--page <page>] \\
        [--score-semantic 2] [--score-coord 1] [--score-dynamic 1] \\
        [--auto-score 3] [--auto-low-score 2] [--coord-tolerance 4] [--keep 5] [--write] [--json]

``--write`` 才回写 trigger-map（默认只报告，便于先行审阅打分结果）。

退出码：
  0  打分完成（存在 needs_clarify 亦为 0——那是待澄清状态，非错误）
  1  输入缺失/损坏
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / "ops"))
import synonyms as S  # noqa: E402  中英同义词单源（禁止本文件另存副本）

EXIT_OK = 0
EXIT_INPUT = 1

TRIGGER_MAP_NAME = "ui-trigger-map-{spec}.json"

# kind ↔ binding_class 相容表（rules/binding-rules.md §3）
KIND_COMPAT: dict[str, set[str]] = {
    "value_refresh": {"value_refresh"},
    "state_light": {"state_light"},
    "page_switch": {"page_switch"},
    "unknown": set(),  # 不相容任何类 → 不计分
}

# 澄清卡答案行（澄清卡 tpl「填写约定」：選: 空=接受推荐 / 選: <组件名> / 選: none / 選: defer）
_CARD_HEAD_RE = re.compile(r"^#{3,4}\s+SWR\s+(\S+)")
_ANSWER_RE = re.compile(r"^\s*[-*]?\s*[選选]\s*[:：]\s*(.*)$")


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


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


def parse_answers(answers_dir: Path) -> dict[str, str]:
    """扫澄清卡目录 → {swr_id: 答案原文}（后写优先；'none'/'defer'/组件名/空串=接受推荐）。"""
    out: dict[str, str] = {}
    if not answers_dir.is_dir():
        return out
    for f in sorted(answers_dir.glob("*.md")):
        try:
            text = f.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        cur: str | None = None
        for line in text.splitlines():
            hm = _CARD_HEAD_RE.match(line.strip())
            if hm:
                cur = hm.group(1)
                continue
            am = _ANSWER_RE.match(line)
            if am and cur:
                out[cur] = am.group(1).strip().strip("`").strip()
    return out


def semantic_score(presentation: str, comp_name: str, comp_desc: str) -> tuple[int, str]:
    """语义匹配（主证据）。返回 (命中 1/0, 证据说明)——权重由 config.score_semantic 施加。"""
    p_concepts = S.concepts(presentation)
    c_concepts = S.concepts(f"{comp_name} {comp_desc}")
    shared = p_concepts & c_concepts
    if shared:
        names = S.concept_names(shared)
        return 1, f"语义命中概念 {names}"
    # 无同义词组命中时退化为字面包含（如组件名直接含需求关键词）
    p_tokens = [t for t in re.findall(r"[一-龥]{2,}|[a-z]{3,}",
                                      S.norm(presentation)) if len(t) >= 2]
    c_text = S.norm(f"{comp_name} {comp_desc}")
    hits = [t for t in p_tokens if t in c_text]
    if hits:
        return 1, f"语义字面命中 {hits[:3]}"
    return 0, "语义未命中"


def coord_score(comp_xy: tuple[int, int] | None,
                ui_xy: tuple[int, int] | None,
                tol: int) -> tuple[int, str]:
    """坐标佐证。ui 树不可用时返回 (0, 降级说明)——不臆造坐标。"""
    if comp_xy is None:
        return 0, "坐标不可用（v1 对照表坐标缺失）"
    if ui_xy is None:
        return 0, "坐标佐证不可用（parsed_ui_ue ui 树缺失/不可解析，该路不计分）"
    if abs(comp_xy[0] - ui_xy[0]) <= tol and abs(comp_xy[1] - ui_xy[1]) <= tol:
        return 1, f"坐标吻合 {comp_xy}≈{ui_xy}（±{tol}px）"
    return 0, f"坐标不符 组件{comp_xy} vs ui树{ui_xy}"


def dynamic_score(comp_name: str, binding_class: str,
                  dyn_index: dict) -> tuple[int, str]:
    """动态登记。kind 与 binding_class 相容才计分。"""
    rec = dyn_index.get(comp_name)
    if not rec:
        return 0, "无动态登记"
    if not rec.get("dynamic"):
        return 0, "登记为静态元素"
    kind = rec.get("kind") or "unknown"
    if binding_class in KIND_COMPAT.get(kind, set()):
        return 1, f"动态登记 kind={kind} 与 {binding_class} 相容"
    return 0, f"动态登记 kind={kind} 与 {binding_class} 不相容"


# ── v1 对照表解析 ────────────────────────────────────────────────────────
ROW_RE = re.compile(r"^\|\s*(\d+)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|"
                    r"\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*$")


def parse_mapping_v1(path: Path) -> list[dict]:
    """解析 v1 对照表第一张表（z/组件名/素材名/坐标/尺寸/说明）。"""
    rows: list[dict] = []
    if not path.is_file():
        return rows
    for line in path.read_text(encoding="utf-8").splitlines():
        m = ROW_RE.match(line.strip())
        if not m:
            continue
        z, comp, asset, xy, wh, desc = (g.strip() for g in m.groups())
        if comp in ("组件名",) or set(comp) <= {"-"}:
            continue
        xy_nums = [int(x) for x in re.findall(r"\d+", xy)]
        comp_xy = (xy_nums[0], xy_nums[1]) if len(xy_nums) >= 2 else None
        rows.append({
            "z": int(z), "component": comp, "asset": asset,
            "xy": comp_xy, "wh": wh, "desc": desc,
        })
    return rows


def load_dynamic_index(path: Path) -> dict:
    """dynamic-elements.json → {component: record}。"""
    if not path.is_file():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}
    return {e.get("component", ""): e for e in (data.get("elements") or [])
            if isinstance(e, dict)}


def load_ui_coords(root: Path, parsed_ui_ue_rel: str) -> dict:
    """尝试从 parsed_ui_ue ui 树读取元素坐标 → {元素名: (x, y)}。

    ui 树格式未知/不可解析时返回 {}（坐标证据路整体降级，见 coord_score）。
    本函数刻意保守：宁可返回空让该路不计分，也不猜格式造出假坐标。
    """
    coords: dict[str, tuple[int, int]] = {}
    ui_root = root / parsed_ui_ue_rel
    if not ui_root.is_dir():
        return coords
    for f in sorted(ui_root.rglob("ui/*.md")):
        try:
            text = f.read_text(encoding="utf-8")
        except OSError:
            continue
        # 只在明确写了 x/y 数值的行上取值，避免把任意数字当坐标
        for m in re.finditer(r"([\w一-龥]+)[^\n]*?\bx\s*[=:]\s*(\d+)[^\n]*?\by\s*[=:]\s*(\d+)",
                             text, re.IGNORECASE):
            coords.setdefault(m.group(1), (int(m.group(2)), int(m.group(3))))
    return coords


def match_page(entries: list[dict], page: str, mapping_rows: list[dict],
               dyn_index: dict, ui_coords: dict, cfg, answers: dict) -> tuple[list[dict], list[dict]]:
    """对一页做匹配。返回 (已定级条目, 待澄清条目)。"""
    graded: list[dict] = []
    clarify: list[dict] = []
    for e in entries:
        if page not in (e.get("target_pages") or []):
            continue
        candidates: list[dict] = []
        for row in mapping_rows:
            if row["component"].startswith("img_") and e["binding_class"] != "state_light":
                # 非状态类元素不应绑到贴图素材本体（背景/装饰），但仍参与打分以暴露证据
                pass
            s_sem, ev_sem = semantic_score(e.get("ui_presentation", ""),
                                           row["component"], row.get("desc", ""))
            if s_sem == 0:
                continue  # 语义完全未命中 → 不进候选（避免噪声候选撑爆澄清卡）
            s_coord, ev_coord = coord_score(row.get("xy"),
                                            ui_coords.get(row["component"]),
                                            cfg.coord_tolerance)
            s_dyn, ev_dyn = dynamic_score(row["component"], e["binding_class"], dyn_index)
            score = (s_sem * cfg.score_semantic + s_coord * cfg.score_coord
                     + s_dyn * cfg.score_dynamic)
            candidates.append({
                "component": row["component"],
                "asset": row["asset"],
                "xy": row.get("xy"),
                "widget_type": "image",
                "score": score,
                "grade": grade_of(score, cfg),
                "evidence": [ev_sem, ev_coord, ev_dyn],
            })
        candidates.sort(key=lambda c: (-c["score"], c["component"]))
        best = candidates[0]["score"] if candidates else 0
        top = [c for c in candidates if c["score"] == best] if candidates else []

        item = dict(e)
        item["candidate_elements"] = candidates[:cfg.keep]
        item["match_page"] = page

        # ── 半停止回收：人工答案优先（有卡即以卡为准，不再重新分级） ──
        ans = answers.get(e.get("swr_id", ""))
        if ans is not None:
            item["match_grade"] = "manual"
            item["answer_raw"] = ans
            low = ans.strip().lower()
            if low == "none":
                item["status"] = "ui_local"
                item["matched_component"] = ""
                item["match_note"] = "人工确认不绑定任何控件（選: none）"
                graded.append(item)
                continue
            if low == "defer":
                item["match_note"] = "人工推迟决策（選: defer）——下次仍出澄清卡"
                item["recommended"] = (top[0]["component"] if len(top) == 1
                                       else (candidates[0]["component"] if candidates else ""))
                clarify.append(item)
                graded.append(item)
                continue
            if not ans:
                if len(top) == 1:
                    item["matched_component"] = top[0]["component"]
                    item["status"] = "matched"
                    item["match_note"] = "接受推荐候选（選: 留空）"
                else:
                    item["match_note"] = "留空但无唯一推荐候选（同分多候选/无候选）——仍待澄清"
                    item["recommended"] = (candidates[0]["component"] if candidates else "")
                    clarify.append(item)
                graded.append(item)
                continue
            item["matched_component"] = ans
            item["status"] = "matched"
            item["match_note"] = f"人工指定控件（選: {ans}）"
            graded.append(item)
            continue

        if not candidates:
            item["match_note"] = "无候选控件（语义未命中任何 v1 对照表元素）"
            clarify.append(item)
            graded.append(item)
            continue
        if len(top) > 1:
            # 同分多候选 → 强制澄清（rules §2）
            item["match_note"] = f"同分多候选（{len(top)} 个并列 {best} 分）"
            item["recommended"] = top[0]["component"]
            clarify.append(item)
            graded.append(item)
            continue
        g = grade_of(best, cfg)
        item["match_grade"] = g
        item["matched_component"] = top[0]["component"]
        if g == "needs_clarify":
            clarify.append(item)
        elif cfg.threshold == "auto" and g == "auto_low":
            # 阈值收紧为 auto：auto_low 也走澄清
            item["match_note"] = "阈值 auto：auto_low 升级为澄清"
            clarify.append(item)
        else:
            item["status"] = "matched"
        graded.append(item)
    return graded, clarify


def grade_of(score: int, cfg) -> str:
    """总分 → 分级（rules/binding-rules.md §2，阈值经 config 拨）。"""
    if score >= cfg.auto_score:
        return "auto"
    if score >= cfg.auto_low_score:
        return "auto_low"
    return "needs_clarify"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="ui-lvgl 控件关联打分（确定性，Q2）")
    ap.add_argument("--spec-config", required=True, help="产品配置（spec_id 唯一来源）")
    ap.add_argument("--ui-dir", required=True, help="trigger-map 落点目录（本步回写）")
    ap.add_argument("--pages-dir", required=True, help="上游还原产物根（pages/*/）")
    ap.add_argument("--parsed-ui-ue", required=True, help="parsed_ui_ue 根（坐标证据路；缺失则该路不计分）")
    ap.add_argument("--answers-dir", required=True, help="已回填澄清卡目录（半停止回收段输入）")
    ap.add_argument("--page", default=None, help="只处理指定页（默认全部页）")
    ap.add_argument("--trigger-map", default=None, help="trigger-map 路径覆盖")
    ap.add_argument("--threshold", default="auto_low", choices=["auto", "auto_low"])
    ap.add_argument("--score-semantic", type=int, default=2)
    ap.add_argument("--score-coord", type=int, default=1)
    ap.add_argument("--score-dynamic", type=int, default=1)
    ap.add_argument("--auto-score", type=int, default=3)
    ap.add_argument("--auto-low-score", type=int, default=2)
    ap.add_argument("--coord-tolerance", type=int, default=4)
    ap.add_argument("--keep", type=int, default=5)
    ap.add_argument("--mapping-v1-name", default="ui-ue-mapping-v1.md")
    ap.add_argument("--dynamic-elements-name", default="dynamic-elements.json")
    ap.add_argument("--write", action="store_true", help="回写 trigger-map（默认只报告）")
    ap.add_argument("--root", default=".", help="工作区根（默认 cwd = 仓根）")
    ap.add_argument("--spec-id", default=None)
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)

    root = Path(args.root).resolve()
    spec = args.spec_id or read_spec_id(root / args.spec_config)
    if not spec:
        _emit({"ok": False, "error": {"code": "SPEC_ID_UNAVAILABLE",
                                      "message": f"spec_id 不可得：{root / args.spec_config}"}}, args.json)
        return EXIT_INPUT

    tm_path = Path(args.trigger_map) if args.trigger_map \
        else root / args.ui_dir / TRIGGER_MAP_NAME.format(spec=spec)
    if not tm_path.is_file():
        _emit({"ok": False, "error": {
            "code": "TRIGGER_MAP_NOT_FOUND",
            "message": f"trigger-map 不存在：{tm_path}（先执行 extract-triggers）"}},
            args.json)
        return EXIT_INPUT

    tm = json.loads(tm_path.read_text(encoding="utf-8"))
    # ui_local 与 page_switch 不绑定控件：前者走旁路登记，后者走页切换矩阵（终绑步），
    # 二者都不参与控件匹配，避免生成无意义的澄清项。
    entries = [e for e in (tm.get("entries") or [])
               if e.get("binding_class") not in ("ui_local", "page_switch")]
    pages_dir = root / args.pages_dir
    all_pages = sorted({p for entry in entries for p in (entry.get("target_pages") or [])})
    if args.page:
        all_pages = [args.page] if args.page in all_pages else []
    if not all_pages:
        _emit({"ok": False, "error": {
            "code": "NO_TARGET_PAGES",
            "message": "trigger-map 中无 target_pages（SW-SRS 需求来源缺 parsed_ui_ue ui/ 链接）"}},
            args.json)
        return EXIT_INPUT

    answers = parse_answers(root / args.answers_dir)
    ui_coords = load_ui_coords(root, args.parsed_ui_ue)
    processed: list[dict] = []
    clarify_all: list[dict] = []
    page_summary: dict[str, dict] = {}
    for page in all_pages:
        pdir = pages_dir / page
        rows = parse_mapping_v1(pdir / args.mapping_v1_name)
        dyn = load_dynamic_index(pdir / args.dynamic_elements_name)
        graded, clarify = match_page(entries, page, rows, dyn, ui_coords, args, answers)
        processed.extend(graded)
        clarify_all.extend(clarify)
        page_summary[page] = {
            "v1_elements": len(rows),
            "dynamic_elements": sum(1 for v in dyn.values() if v.get("dynamic")),
            "graded": len(graded),
            "needs_clarify": len(clarify),
            "auto": sum(1 for g in graded if g.get("match_grade") == "auto"),
            "auto_low": sum(1 for g in graded if g.get("match_grade") == "auto_low"),
            "manual": sum(1 for g in graded if g.get("match_grade") == "manual"),
        }

    # 回写：只更新被处理页的条目，其余原样保留
    if args.write:
        processed_by_id = {(p["swr_id"], p["trigger"]): p for p in processed}
        new_entries = []
        for e in (tm.get("entries") or []):
            key = (e.get("swr_id"), e.get("trigger"))
            new_entries.append(processed_by_id.get(key, e))
        tm["entries"] = new_entries
        tm["match_run"] = {
            "generated_at": _now(),
            "threshold": args.threshold,
            "pages": all_pages,
            "ui_coords_available": bool(ui_coords),
            "answers_dir": str(root / args.answers_dir),
            "answers_applied": len(answers),
        }
        tm_path.write_text(json.dumps(tm, ensure_ascii=False, indent=2) + "\n",
                           encoding="utf-8")

    payload = {
        "ok": True,
        "out": str(tm_path),
        "wrote": bool(args.write),
        "threshold": args.threshold,
        "ui_coords_available": bool(ui_coords),
        "answers_dir": str(root / args.answers_dir),
        "answers_applied": len(answers),
        "page_summary": page_summary,
        "total_graded": len(processed),
        "total_needs_clarify": len(clarify_all),
        "clarify_items": [
            {"swr_id": c["swr_id"], "trigger": c.get("trigger"),
             "binding_class": c.get("binding_class"), "page": c.get("match_page"),
             "ui_presentation": c.get("ui_presentation"),
             "match_note": c.get("match_note"),
             "recommended": c.get("recommended", ""),
             "candidates": [{"component": x["component"], "score": x["score"],
                             "evidence": x["evidence"]}
                            for x in (c.get("candidate_elements") or [])[:args.keep]]}
            for c in clarify_all
        ],
    }
    _emit(payload, args.json)
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
