#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""gen_ui_lvgl_handoff.py — 上游交接件生成（下游 `ui-lvgl` 硬门⑤⑥ 的两件产物）

产（每页一份，落下游消费方声明的 pages 根）：
  <pages-dir>/<page>/ui-ue-mapping-v1.md      v1 对照表（组件名 / 素材名 / 坐标尺寸 / 语义说明）
  <pages-dir>/<page>/dynamic-elements.json    {schema, page, elements:[{component, asset, dynamic, kind, note}]}

用法:
  python gen_ui_lvgl_handoff.py --page <页面名> --mapping-table <资源命名对照表.md> \
      --ui-dir <v4 语料树根> --pages-dir <ui-lvgl 的 pages 根> \
      [--cutout-src <切图包目录>] [--note-glob "00-*_切图注释.md"] \
      [--mapping-v1-name ui-ue-mapping-v1.md] [--dynamic-name dynamic-elements.json] \
      [--schema yxspec.ui-dynamic-elements/v1] [--v4-manifest <显式 manifest.json>] \
      [--report <报告.json>]

数据来源（三源，字段一律取自源件，禁编造）：
  1) **《资源命名对照表.md》**（本策略 `table` 子命令的产物）—— 行集与**命名权威**：
     `| z | 组件名 | 素材名 | 坐标 | 尺寸 | 说明 |` 六列（与下游解析器同形）；v1 表的行与它逐行一致。
  2) **v4 语料 manifest**（`<ui-dir>/**/<page>/manifest.json`，build-doc・rebuild/v4 的产物）——
     语义/动态性**佐证**：元素的 `sem` / `dyn` / `base` / `src_layer`。按「元素名 → ASCII 安全化名（bulk_v4
     口径）→ 坐标(x,y,w,h)」三级匹配；三级都不中即如实记 `v4_unmatched`，不猜。
  3) **切图注释 `00-*_切图注释.md`**（切图包内）—— 语义/动态性的**首选来源**（源 §1.2 口径：元素含义、
     动态性：点亮/闪烁/数值刷新）：按元素名在注释全文里取同段文本。

动态性 → `kind` 映射（值域取消费方 `ui-lvgl` 的 `rules/binding-rules.md` §3 相容表）：
  含「静态」                        → `dynamic=false, kind=unknown`（明确静态，不登记成动态）
  含 换页/切页/切换页面/表盘页/挡位  → `page_switch`
  含 数值刷新/刷新/读数/伸缩/百分比/里程/速度/时间/SOC/电量/填充 → `value_refresh`
  含 点亮/闪烁/状态/显隐/显示/出现/消失/条件满足 → `state_light`
  其余但含「动态」                  → `dynamic=true, kind=unknown`（有动态性但类别判不出 → 消费方该路不计分）
  三级来源全无关键词                → `dynamic=false, kind=unknown`（不编造动态性）
来源优先级：切图注释 ＞ v4 manifest 的 `dyn` ＞ 对照表「说明」列；先判出结论者生效（切图注释说静态就按静态）。

rc=0 两件产物落盘；rc=1 落盘但计数不符（对照表行数 ≠ 该页 v4 manifest 元素数）；rc=2 输入不可读。
"""
import argparse
import glob
import json
import os
import re
import sys
from datetime import datetime

EXIT_OK, EXIT_FAIL, EXIT_INPUT = 0, 1, 2

# v1 对照表行解析：与下游 `ui-lvgl` 消费端同形的六列（z 必为数字，故表头/分隔行天然不被匹配）
ROW_RE = re.compile(r"^\|\s*(\d+)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|"
                    r"\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*$")

KIND_PAGE = re.compile(r"换页|切页|页面切换|页面跳转|切换页面|切表盘页|切车速表盘页|挡位|档位")
KIND_VALUE = re.compile(r"数值刷新|刷新|读数|伸缩|百分比|里程|速度|时间|SOC|电量|填充")
KIND_LIGHT = re.compile(r"点亮|闪烁|状态|显隐|显示|出现|消失|条件满足")


def _cell(s, limit=300):
    """单元格安全化：竖线/换行会破坏 markdown 表结构。"""
    t = re.sub(r"[\r\n]+", " ", str(s or "")).replace("|", "/").strip()
    return t[:limit] if len(t) > limit else t


def classify(text):
    """动态性文本 → (kind, dynamic)；无动态/静态线索（判不出）返回 None（让下一来源接手）。"""
    s = (text or "").strip()
    if not s:
        return None
    if "静态" in s:
        return ("unknown", False)
    if KIND_PAGE.search(s):
        return ("page_switch", True)
    if KIND_VALUE.search(s):
        return ("value_refresh", True)
    if KIND_LIGHT.search(s):
        return ("state_light", True)
    if "动态" in s:
        return ("unknown", True)
    return None


def parse_mapping_table(path):
    """解析《资源命名对照表.md》的第一张六列表 → 行集（命名权威）。"""
    rows = []
    for line in open(path, encoding="utf-8").read().splitlines():
        m = ROW_RE.match(line.strip())
        if not m:
            continue
        z, comp, asset, xy, wh, desc = (g.strip() for g in m.groups())
        if comp in ("组件名",) or set(comp) <= {"-"}:
            continue
        rows.append({"z": int(z), "component": comp, "asset": asset, "xy": xy,
                     "wh": wh, "desc": desc})
    rows.sort(key=lambda r: r["z"])
    return rows


def ascii_safe(name):
    """bulk_v4.py 的名称安全化口径（ASCII 化 + 去重折叠）；用于「元素名 → v4 名」的二级匹配。"""
    nm = re.sub(r"[^0-9A-Za-z_]", "_", str(name or "el"))
    nm = re.sub(r"_+", "_", nm).strip("_")
    return nm or "el"


def find_v4_manifest(ui_dir, page):
    """在 v4 语料树里按屏目录名找 manifest.json → (path|None, 全部命中列表)。"""
    if not ui_dir or not os.path.isdir(ui_dir):
        return None, []
    hits = sorted(p for p in glob.glob(os.path.join(ui_dir, "**", "manifest.json"), recursive=True)
                  if os.path.basename(os.path.dirname(p)) == page)
    if not hits:
        return None, []
    return hits[0], hits


def load_v4_index(manifest_path):
    """v4 manifest → {name: element} + {ascii 名: element} + [(x,y,w,h, element)]（坐标三级匹配用）。"""
    if not manifest_path or not os.path.isfile(manifest_path):
        return {}, {}, []
    try:
        man = json.load(open(manifest_path, encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return {}, {}, []
    by_name, by_ascii, by_box = {}, {}, []
    for e in (man.get("elements") or []):
        if not isinstance(e, dict):
            continue
        nm = str(e.get("name") or "")
        if nm:
            by_name.setdefault(nm, e)
            by_ascii.setdefault(ascii_safe(nm), e)
        try:
            by_box.append((int(e.get("x", 0)), int(e.get("y", 0)),
                           int(e.get("w", 0)), int(e.get("h", 0)), e))
        except (TypeError, ValueError):
            continue
    return by_name, by_ascii, by_box


def match_v4(comp, layer, by_name, by_ascii, by_box, xy, wh):
    """三级匹配：元素名 → ASCII 安全化名 → 坐标(+尺寸)。返回 (element|None, 命中口径)。"""
    if layer and layer in by_name:
        return by_name[layer], "name"
    key = ascii_safe(layer)
    if key in by_ascii:
        return by_ascii[key], "ascii"
    nums = [int(x) for x in re.findall(r"\d+", xy or "")]
    if len(nums) >= 2:
        wn = [int(x) for x in re.findall(r"\d+", wh or "")]
        for x, y, w, h, e in by_box:
            if abs(x - nums[0]) <= 3 and abs(y - nums[1]) <= 3 and \
               (len(wn) < 2 or (abs(w - wn[0]) <= 2 and abs(h - wn[1]) <= 2)):
                return e, "coord"
    return None, "none"


def load_cutout_notes(cutout_src, note_glob):
    """切图注释全文（`00-*_切图注释.md`，可多份）拼成一段；无则空串。"""
    if not cutout_src or not os.path.isdir(cutout_src):
        return "", []
    files = sorted(glob.glob(os.path.join(cutout_src, note_glob)))
    texts = []
    for f in files:
        try:
            texts.append(open(f, encoding="utf-8", errors="replace").read())
        except OSError:
            continue
    return "\n".join(texts), files


def note_for(name, text):
    """按元素名在切图注释里取该元素的文本：命中行（若该行只是元素名/标签，再带回下一行）。

    注释形态不固定（`- 名：语义，动态性：点亮` / `### 名\\n动态性：数值刷新`），故只取「命中行
    （+ 紧随其后的续行）」——**不取上一行**，否则会把上一个元素的注解带进来（串行污染）。
    """
    if not name or not text:
        return ""
    lines = text.splitlines()
    low = str(name).lower()
    for i, line in enumerate(lines):
        if low in line.lower():
            seg = [line.strip()]
            bare = line.strip().lstrip("-*# ").rstrip("：: ").strip().lower() == low
            if bare and i + 1 < len(lines) and lines[i + 1].strip():
                seg.append(lines[i + 1].strip())      # 元素名单独成行 → 动态性在下一行
            return _cell(" ".join(s for s in seg if s))
    return ""


def merge_parts(*parts):
    """按序去重合并：后出现者若是前面某段的子串则丢弃（避免「整屏底图」与「整屏底图（不透明）」重复堆叠）。"""
    kept = []
    for p in parts:
        p = _cell(p)
        if not p or p == "—":
            continue
        if any(p in k or k in p for k in kept):
            continue
        kept.append(p)
    return "；".join(kept)


def build_rows(args, mapping_rows, by_name, by_ascii, by_box, notes_text):
    """逐行合成 v1 行 + 动态登记条目（字段全部取自源件）。"""
    out_rows, out_dyn = [], []
    stat = {"note": 0, "v4_dyn": 0, "table_desc": 0, "none": 0,
            "match_name": 0, "match_ascii": 0, "match_coord": 0, "v4_unmatched": 0}
    for r in mapping_rows:
        layer = re.sub(r"^img_", "", r["component"] or "")
        note = note_for(layer, notes_text) or note_for(r["component"], notes_text)
        el, how = match_v4(r["component"], layer, by_name, by_ascii, by_box, r["xy"], r["wh"])
        stat["match_" + how] = stat.get("match_" + how, 0) + 1
        if el is None:
            stat["v4_unmatched"] += 1
        v4_dyn = str((el or {}).get("dyn") or "")
        v4_sem = str((el or {}).get("sem") or "")
        desc = merge_parts(note, v4_dyn, v4_sem, r["desc"]) or "—"
        kind, dynamic, src_used = "unknown", False, "none"
        for text, tag in ((note, "note"), (v4_dyn, "v4_dyn"), (r["desc"], "table_desc")):
            c = classify(text)
            if c:
                kind, dynamic, src_used = c[0], c[1], tag
                break
        stat[src_used] = stat.get(src_used, 0) + 1
        out_rows.append({"z": r["z"], "component": r["component"], "asset": r["asset"],
                         "xy": r["xy"], "wh": r["wh"], "desc": desc})
        out_dyn.append({"component": r["component"], "asset": r["asset"],
                        "dynamic": bool(dynamic), "kind": kind,
                        "note": (_cell(note) or _cell(v4_dyn) or _cell(r["desc"]) or "—"),
                        "_z": r["z"], "_source": src_used})
    return out_rows, out_dyn, stat


def write_mapping_v1(path, page, rows, schema_note):
    lines = [
        f"# UI-UE 对照表 v1（{page}）", "",
        "> 上游还原产物（`mastergo-to-lvgl` 的 mapping-table 步生成，**禁手写**）：下游 `ui-lvgl` 的",
        "> phase-2 候选控件来源。列定义（消费方解析口径）：`z | 组件名 | 素材名 | 坐标(x,y) | 尺寸(w×h) | 语义说明`。",
        "> 组件名/素材名与《资源命名对照表.md》逐行一致；语义说明取自切图注释 / v4 语料 manifest，缺失即如实标注。",
        "",
        "| z | 组件名 | 素材名 | 坐标(x,y) | 尺寸(w×h) | 语义说明 |",
        "| --- | --- | --- | --- | --- | --- |",
    ]
    for r in rows:
        lines.append(f"| {r['z']} | {r['component']} | {r['asset']} | {r['xy']} | {r['wh']} | {r['desc']} |")
    lines += ["", f"共 {len(rows)} 层（按 z 序，低→高）。动态元素登记见同目录 `{schema_note}`。", ""]
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    open(path, "w", encoding="utf-8", newline="\n").write("\n".join(lines))


def write_dynamic(path, page, schema, dyn):
    elements = [{k: v for k, v in e.items() if not k.startswith("_")} for e in dyn]
    payload = {"schema": schema, "page": page, "elements": elements}
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    open(path, "w", encoding="utf-8", newline="\n").write(
        json.dumps(payload, ensure_ascii=False, indent=1) + "\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--page", required=True, help="页面名（页目录名 + json 的 page 字段）")
    ap.add_argument("--mapping-table", required=True, help="《资源命名对照表.md》（行集与命名权威）")
    ap.add_argument("--ui-dir", default="", help="v4 语料树根（project/inputs/parsed_ui_ue/ui-v4）")
    ap.add_argument("--v4-manifest", default="", help="显式指定该页 v4 manifest.json（消除同名屏歧义）")
    ap.add_argument("--cutout-src", default="", help="切图包目录（切图注释所在）")
    ap.add_argument("--note-glob", default="00-*_切图注释.md", help="切图注释文件名 glob")
    ap.add_argument("--pages-dir", required=True, help="下游 pages 根（project/specs/ui-lvgl/pages）")
    ap.add_argument("--mapping-v1-name", default="ui-ue-mapping-v1.md")
    ap.add_argument("--dynamic-name", default="dynamic-elements.json")
    ap.add_argument("--schema", default="yxspec.ui-dynamic-elements/v1")
    ap.add_argument("--report", default="")
    args = ap.parse_args()

    if not args.page or "/" in args.page or "\\" in args.page:
        print(json.dumps({"ok": False, "error": f"--page 非法（禁空/禁路径分隔符）: {args.page!r}"},
                         ensure_ascii=False))
        return EXIT_INPUT
    if not os.path.isfile(args.mapping_table):
        print(json.dumps({"ok": False, "error": f"mapping_table_not_found: {args.mapping_table}"},
                         ensure_ascii=False))
        return EXIT_INPUT

    mapping_rows = parse_mapping_table(args.mapping_table)
    if not mapping_rows:
        print(json.dumps({"ok": False, "error": f"mapping_table_has_no_layer_rows: {args.mapping_table}"
                          "（先跑本策略 table 子命令生成对照表）"}, ensure_ascii=False))
        return EXIT_INPUT

    if args.v4_manifest:
        v4_path, v4_hits = (args.v4_manifest if os.path.isfile(args.v4_manifest) else None), []
    else:
        v4_path, v4_hits = find_v4_manifest(args.ui_dir, args.page)
    by_name, by_ascii, by_box = load_v4_index(v4_path)
    n_v4 = len(by_box)
    notes_text, note_files = load_cutout_notes(args.cutout_src, args.note_glob)

    rows, dyn, stat = build_rows(args, mapping_rows, by_name, by_ascii, by_box, notes_text)

    page_dir = os.path.join(args.pages_dir, args.page)
    v1_path = os.path.join(page_dir, args.mapping_v1_name)
    dyn_path = os.path.join(page_dir, args.dynamic_name)
    write_mapping_v1(v1_path, args.page, rows, args.dynamic_name)
    write_dynamic(dyn_path, args.page, args.schema, dyn)

    rc = EXIT_OK
    notes = []
    if v4_path is None:
        notes.append("v4 语料 manifest 未找到（ui_dir 未给/该页不在 v4 树）——语义/动态性仅取切图注释与对照表说明")
    if len(v4_hits) > 1:
        notes.append(f"v4 树内同名屏 {len(v4_hits)} 处，取 {v4_hits[0]}（用 --v4-manifest 可显式指定）")
    if n_v4 and len(rows) != n_v4:
        rc = EXIT_FAIL
        notes.append(f"层数不符：对照表 {len(rows)} 行 vs 该页 v4 manifest {n_v4} 元素"
                     "（对照表按切图包生成、v4 按解析语料重建，两者不同批时必然不等——人工裁决，不静默）")

    kinds = {}
    for e in dyn:
        kinds[e["kind"]] = kinds.get(e["kind"], 0) + 1
    report = {
        "schema": "yxspec.mastergo-ui-lvgl-handoff/1",
        "generated": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "page": args.page,
        "sources": {"mapping_table": args.mapping_table, "v4_manifest": v4_path or "",
                    "v4_manifest_hits": v4_hits, "cutout_notes": note_files},
        "out": {"mapping_v1": v1_path, "dynamic_elements": dyn_path},
        "counts": {"mapping_rows": len(rows), "v4_manifest_elements": n_v4,
                   "dynamic_true": sum(1 for e in dyn if e["dynamic"]),
                   "kinds": kinds, "match": {k: v for k, v in stat.items()
                                             if k.startswith("match_") or k == "v4_unmatched"},
                   "dyn_source": {k: stat.get(k, 0) for k in ("note", "v4_dyn", "table_desc", "none")}},
        "note": "v1 对照表行集 = 《资源命名对照表.md》行集（命名权威）；动态性取切图注释 ＞ v4 manifest 的 dyn "
                "＞ 对照表说明，判不出即 dynamic=false/kind=unknown（不编造）。",
        "warnings": notes,
    }
    if args.report:
        os.makedirs(os.path.dirname(os.path.abspath(args.report)), exist_ok=True)
        open(args.report, "w", encoding="utf-8").write(
            json.dumps(report, ensure_ascii=False, indent=1) + "\n")

    print(json.dumps({"ok": rc == EXIT_OK, "rc": rc, "page": args.page,
                      "mapping_v1": v1_path, "dynamic_elements": dyn_path,
                      "mapping_rows": len(rows), "dynamic_true": report["counts"]["dynamic_true"],
                      "kinds": kinds, "v4_matched": sum(v for k, v in stat.items() if k.startswith("match_")
                                                        and k != "match_none"),
                      "v4_unmatched": stat.get("v4_unmatched", 0),
                      "warnings": notes}, ensure_ascii=False))
    return rc


if __name__ == "__main__":
    sys.exit(main())
