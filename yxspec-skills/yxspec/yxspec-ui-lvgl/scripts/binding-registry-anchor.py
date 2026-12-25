#!/usr/bin/env python3
"""run.py — registry-anchor（ui-lvgl 绑定与终检，源 scripts/bind_registry_check.py 逻辑迁移）

把匹配出的绑定关系绑到**正确的锚点**上，产出对照表 v2 与缺口清单，并做四项校验。

## 锚点：消息 ID（主），接口函数（辅）

2026-09-10 接口调研（《ui-lvgl-bind-interface-survey.md》）结论：

  真实 UI 数据流是**消息 ID 总线**驱动的，不是 UE 直接调接口函数。语义词表在
  ``project/source/app_src/include/msg_ids.h``；
  而接口函数名里只有约 64% 含语义，机制化接口（如 ``from_idt_set_sta(idt, uint16_t _id, uint8_t _sta)``）
  语义全在参数里，**函数名匹配不到**。

故本脚本：

  - **主匹配**：SWR 语义 ↔ ``MSG_*`` 枚举（按 binding_class 约束 category）→ 决定 status
  - **辅匹配**：SWR 语义 ↔ ``interface_contract[].function`` → 仅作参考证据写入表尾列，
    **不影响 status**（具体由哪个函数消费消息 ID 由 UE 层决定，不在本命令）

口径来源：``rules/binding-rules.md`` §6-§7；ops/``msg_id_index.py`` / ``synonyms.py``。

CLI::

    python3 run.py --spec-config <yxspec.json> --ui-dir <dir> --pages-dir <dir> \\
        --registry-dir <dir> --msg-ids <h> --signal-binding <json> --srs-dir <dir> \\
        --template <v2.tpl> [--page <p>] [--keep 6] [--write] [--json]

退出码：
  0  四项校验全过
  2  校验失败（未闭环 pending / 行字段非法）——产物仍写出，由主 agent 处置
  1  输入缺失/损坏
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from datetime import datetime
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent / "ops"))
import synonyms as S  # noqa: E402
import msg_id_index as M  # noqa: E402

EXIT_OK = 0
EXIT_INPUT = 1
EXIT_VALIDATION = 2

TRIGGER_MAP_NAME = "ui-trigger-map-{spec}.json"
REGISTRY_NAME = "sw-contract-registry-{spec}.json"
ID_MAP_NAME = "id-map-{spec}.json"
MAPPING_V2_NAME = "ui-ue-mapping-{page}.md"
REGISTRY_DIFF_NAME = "registry-diff-{spec}.md"

# 辅助匹配：接口函数名的动作语义（仅用于 evidence，不决定 status）
ACTION_PATTERNS: dict[str, re.Pattern] = {
    "value_refresh": re.compile(r"(set|update|refresh|show|display)", re.I),
    "state_light": re.compile(r"(set|show|hide|visible|state|light|indicate)", re.I),
    "page_switch": re.compile(r"(switch|goto|go_to|enter|open|jump|push|pop)", re.I),
}

PREFIXES = ("img_", "label_", "lbl_", "dclock_", "clock_", "icon_", "btn_")
SUFFIXES = ("_value", "_unit", "_on", "_off", "_text", "_num", "_icon")


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()[:16] if path.is_file() else ""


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


# ── 主匹配：消息 ID ──────────────────────────────────────────────────────
def entry_concepts(e: dict) -> set[int]:
    """条目语义 → 概念集合。三者并集：组件名 + SWR 标题 + 界面呈现描述。

    组件名给"控件是什么"，SWR 标题/呈现给"显示什么"——两者都可能带语义
    （组件名常是英文、SWR 是中文），合并可提高召回。
    """
    text = " ".join([
        e.get("matched_component") or "",
        e.get("swr_brief") or "",
        e.get("ui_presentation") or "",
    ])
    return S.concepts(text)


def match_msg_id(e: dict, index: dict) -> tuple[str, list]:
    """SWR 语义 ↔ 消息 ID。返回 (结论, 命中列表)。

    结论：unique（唯一最优）/ ambiguous（判别键并列）/ none（无命中）。
    并列判定在 ``msg_id_index.best()`` —— 只有判别键完全相同才算语义歧义。
    """
    concepts = entry_concepts(e)
    hits = M.match(index, concepts, e.get("binding_class", ""))
    if not hits:
        return "none", []
    conclusion, tied = M.best(hits, concepts)
    return conclusion, (tied if conclusion == "ambiguous" else hits)


# ── 辅匹配：接口函数（仅 evidence） ───────────────────────────────────────
def semantic_token(component: str, swr_brief: str) -> list[str]:
    name = component or ""
    for p in PREFIXES:
        if name.startswith(p):
            name = name[len(p):]
            break
    for s in SUFFIXES:
        if name.endswith(s):
            name = name[: -len(s)]
            break
    return [t for t in name.split("_") if len(t) >= 3]


def flatten_registry(registry: dict) -> list[dict]:
    out: list[dict] = []
    for module_id, apis in (registry.get("interface_contract") or {}).items():
        if not isinstance(apis, list):
            continue
        for api in apis:
            if not isinstance(api, dict):
                continue
            fn = api.get("function") or ""
            if fn:
                out.append({"module_id": module_id, "function": fn,
                            "api_id": api.get("api_id") or "",
                            "signature": api.get("signature") or ""})
    return out


def aux_interface(e: dict, funcs: list[dict]) -> dict | None:
    """辅助：按组件语义 token + 动作动词找接口函数。仅写入证据，不决定 status。"""
    pattern = ACTION_PATTERNS.get(e.get("binding_class", ""))
    if pattern is None:
        return None
    toks = semantic_token(e.get("matched_component") or "", e.get("swr_brief") or "")
    if not toks:
        return None
    cands = [f for f in funcs
             if any(t in f["function"].lower() for t in toks)
             and pattern.search(f["function"].lower())]
    if len(cands) == 1:
        return {"function": cands[0]["function"], "module_id": cands[0]["module_id"],
                "api_id": cands[0]["api_id"], "confidence": "unique"}
    if len(cands) > 1:
        return {"function": "", "candidates": [c["function"] for c in cands][:5],
                "confidence": "ambiguous"}
    return None


def parse_mapping_v1(path: Path) -> list[dict]:
    ROW_RE = re.compile(r"^\|\s*(\d+)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|"
                        r"\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*$")
    rows: list[dict] = []
    if not path.is_file():
        return rows
    for line in path.read_text(encoding="utf-8").splitlines():
        m = ROW_RE.match(line.strip())
        if not m:
            continue
        z, comp, asset, xy, wh, desc = (g.strip() for g in m.groups())
        if comp == "组件名" or set(comp) <= {"-"}:
            continue
        rows.append({"z": int(z), "component": comp, "asset": asset,
                     "xy": xy, "wh": wh, "desc": desc})
    return rows


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="ui-lvgl 绑定与终检（Q3）")
    ap.add_argument("--spec-config", required=True, help="产品配置（spec_id 唯一来源）")
    ap.add_argument("--ui-dir", required=True, help="trigger-map 与 v2 对照表落点/回写目录")
    ap.add_argument("--pages-dir", required=True, help="上游还原产物根（pages/*/）")
    ap.add_argument("--registry-dir", required=True, help="契约注册表所在目录（接口权威）")
    ap.add_argument("--registry-status-ok", required=True, help="registry 冻结状态白名单（逗号分隔）")
    ap.add_argument("--msg-ids", required=True, help="msg_ids.h（主绑定锚点）")
    ap.add_argument("--signal-binding", required=True, help="signal-binding.json（校验②）")
    ap.add_argument("--srs-dir", required=True, help="SW-SRS 目录（校验① id-map）")
    ap.add_argument("--template", required=True, help="v2 对照表模板（*.tpl）")
    ap.add_argument("--page", default=None)
    ap.add_argument("--keep", type=int, default=6, help="并列候选写入上限")
    ap.add_argument("--write", action="store_true")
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

    ui_dir = root / args.ui_dir
    pages_dir = root / args.pages_dir
    tm_path = ui_dir / TRIGGER_MAP_NAME.format(spec=spec)
    reg_path = root / args.registry_dir / REGISTRY_NAME.format(spec=spec)
    msg_path = root / args.msg_ids
    sb_path = root / args.signal_binding
    id_map_path = root / args.srs_dir / ID_MAP_NAME.format(spec=spec)

    if not tm_path.is_file():
        _emit({"ok": False, "error": {"code": "TRIGGER_MAP_NOT_FOUND",
                                      "message": f"trigger-map 不存在：{tm_path}"}}, args.json)
        return EXIT_INPUT
    if not reg_path.is_file():
        _emit({"ok": False, "error": {"code": "REGISTRY_NOT_FOUND",
                                      "message": f"registry 不存在：{reg_path}（先完成 SWE.3）"}},
              args.json)
        return EXIT_INPUT

    tm = json.loads(tm_path.read_text(encoding="utf-8"))
    registry = json.loads(reg_path.read_text(encoding="utf-8"))
    status = ((registry.get("validation") or {}).get("status") or "").lower()
    ok_status = {s.strip().lower() for s in args.registry_status_ok.split(",") if s.strip()}
    if status not in ok_status:
        _emit({"ok": False, "error": {
            "code": "REGISTRY_NOT_FROZEN",
            "message": f"registry validation.status='{status}'（需 {sorted(ok_status)}）"}},
            args.json)
        return EXIT_INPUT

    msg_index = M.load(msg_path)
    if not msg_index:
        _emit({"ok": False, "error": {
            "code": "MSG_IDS_NOT_FOUND",
            "message": f"消息 ID 头缺失/无可解析枚举：{msg_path}"
                       "（主绑定锚点，必需——先确认 app_src 已初始化）"}}, args.json)
        return EXIT_INPUT

    funcs = flatten_registry(registry)
    entries = tm.get("entries") or []
    id_map = {}
    if id_map_path.is_file():
        try:
            id_map = json.loads(id_map_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            id_map = {}
    binding_signals = set()
    if sb_path.is_file():
        try:
            binding_signals = set((json.loads(sb_path.read_text(encoding="utf-8"))
                                   .get("signals") or {}).keys())
        except (OSError, json.JSONDecodeError):
            binding_signals = set()

    pages = {p for e in entries for p in (e.get("target_pages") or [])}
    pages |= {p for u in (tm.get("ui_local") or []) for p in (u.get("target_pages") or [])}
    pages = sorted(pages)
    if args.page:
        pages = [args.page] if args.page in pages else []

    # ── 逐条目绑定（msg_id 主匹配） ──────────────────────────────────
    problems: list[str] = []
    diff_rows: list[dict] = []
    for e in entries:
        if e.get("binding_class") == "page_switch":
            # 页切换不绑控件：产 (KEY/PAGE 事件 ID + 触发源) 契约
            conclusion, hits = match_msg_id(e, msg_index)
            if conclusion == "unique":
                e["msg_id"] = hits[0].name
                e["msg_id_value"] = hits[0].value
                e["status"] = "page_switch"
            else:
                e["status"] = "pending_clarify"
                e["msg_id_candidates"] = [h.name for h in hits][:args.keep]
                diff_rows.append({
                    "swr_id": e["swr_id"], "swr_brief": e.get("swr_brief", ""),
                    "component": "", "binding_class": "page_switch",
                    "trigger": e.get("trigger", ""),
                    "reason": ("页切换事件 ID 无命中" if conclusion == "none"
                               else f"多个候选事件 ID：{[h.name for h in hits][:args.keep]}"),
                    "suggested": "人工选定 MSG_KEY_* / MSG_PAGE_*",
                })
            continue
        # 幂等：pending_* 也在重算集合内（否则重跑时既不重算也不产 diff → 后置校验误报）
        if e.get("status") not in ("matched", "dynamic_done", "bound",
                                   "pending_new_api", "pending_clarify"):
            continue

        conclusion, hits = match_msg_id(e, msg_index)
        e["aux_interface"] = aux_interface(e, funcs)
        if conclusion == "unique":
            e["msg_id"] = hits[0].name
            e["msg_id_value"] = hits[0].value
            e["msg_id_category"] = hits[0].category
            if e.get("binding_class") == "state_light":
                # 指示灯状态语义由上游 msg_ids.h 定义，直接引用，不自行设计
                e["state_values"] = M.INDICATOR_STATE_SEMANTICS
            e["status"] = "bound"
            e.pop("msg_id_candidates", None)
        elif conclusion == "ambiguous":
            e["msg_id"] = ""
            e["status"] = "pending_clarify"
            e["msg_id_candidates"] = [h.name for h in hits][:args.keep]
            diff_rows.append({
                "swr_id": e["swr_id"], "swr_brief": e.get("swr_brief", ""),
                "component": e.get("matched_component", ""),
                "binding_class": e.get("binding_class", ""),
                "trigger": e.get("trigger", ""),
                "reason": f"并列候选消息 ID：{e['msg_id_candidates']}",
                "suggested": "人工选定（语义过于泛化，需业务判断）",
            })
        else:
            e["msg_id"] = ""
            e["status"] = "pending_new_api"
            diff_rows.append({
                "swr_id": e["swr_id"], "swr_brief": e.get("swr_brief", ""),
                "component": e.get("matched_component", ""),
                "binding_class": e.get("binding_class", ""),
                "trigger": e.get("trigger", ""),
                "reason": (f"msg_ids.h 中无该类别的匹配 ID"
                           f"（类别 {sorted(M.CLASS_CATEGORY.get(e.get('binding_class',''), []))}）"),
                "suggested": "确认需求是否属 UI 范畴；是则由 SWE.3/app_src 侧新增 MSG_* ID",
            })

    # ── 四项校验 ────────────────────────────────────────────────────
    id_map_ids = set()
    for v in (id_map.values() if isinstance(id_map, dict) else []):
        if isinstance(v, str):
            id_map_ids.add(v)
        elif isinstance(v, dict):
            id_map_ids.add(v.get("swr_id") or v.get("id") or "")
    if isinstance(id_map, dict):
        id_map_ids |= {k for k in id_map if isinstance(k, str)}

    for e in entries:
        sid = e.get("swr_id", "")
        if id_map_ids and sid not in id_map_ids:
            problems.append(f"校验① {sid} 不在 id-map 中")
        tok = e.get("trigger", "")
        if tok and binding_signals:
            up = tok.upper()
            if not any(up == t.upper() for t in binding_signals):
                parts = tok.split("/")
                if not (len(parts) >= 2 and any(
                        t.upper().startswith((parts[0] + "/" + parts[1]).upper())
                        for t in binding_signals)):
                    problems.append(f"校验② {sid} token '{tok}' 不在 signal-binding 接收集")
        st = e.get("status")
        if st in ("static", "ui_local"):
            continue
        if st in ("bound", "page_switch"):
            mid = e.get("msg_id")
            if not mid:
                problems.append(f"校验③ {sid} status={st} 但 msg_id 为空")
            elif mid not in msg_index:
                problems.append(f"校验③ {sid} msg_id='{mid}' 不在 msg_ids.h 枚举中")
            elif st == "bound" and e.get("binding_class") != "page_switch":
                cat = msg_index[mid].category
                allowed = M.CLASS_CATEGORY.get(e.get("binding_class", ""), set())
                if allowed and cat not in allowed:
                    problems.append(
                        f"校验③ {sid} msg_id='{mid}' 类别 {cat} 与 "
                        f"{e.get('binding_class')} 允许集 {sorted(allowed)} 不符")
            continue
        if st in ("pending_new_api", "pending_clarify"):
            if not any(d["swr_id"] == sid for d in diff_rows):
                problems.append(f"校验④ {sid} status={st} 但未登记 registry-diff")
            continue
        problems.append(f"校验④ {sid} 残留未闭环 status='{st}'")

    # ── 渲染 v2 对照表 ──────────────────────────────────────────────
    # 模板是声明资产（{{%strategy.assets.tpl}}）——缺失 = 装机不完整，fail loud（不静默跳过 v2 落盘）
    tpl_path = Path(args.template) if Path(args.template).is_absolute() else root / args.template
    if not tpl_path.is_file():
        _emit({"ok": False, "error": {
            "code": "TEMPLATE_NOT_FOUND",
            "message": f"v2 对照表模板缺失：{tpl_path}（声明资产未就位——重渲染/检查 --template 传入）"}},
            args.json)
        return EXIT_INPUT
    tpl = tpl_path.read_text(encoding="utf-8")
    written: list[str] = []
    page_stats: dict[str, dict] = {}

    for page in pages:
        rows_v1 = parse_mapping_v1(pages_dir / page / "ui-ue-mapping-v1.md")
        by_component = {r["component"]: r for r in rows_v1}
        page_entries = [e for e in entries if page in (e.get("target_pages") or [])]
        bound_components = {e.get("matched_component") for e in page_entries
                            if e.get("matched_component")}

        md_rows: list[str] = []
        stats = {"bound": 0, "pending_new_api": 0, "pending_clarify": 0,
                 "ui_local": 0, "static": 0, "page_switch": 0}

        for e in page_entries:
            comp = e.get("matched_component") or ""
            row = by_component.get(comp, {})
            st = e.get("status", "")
            stats[st] = stats.get(st, 0) + 1
            widget = {"value_refresh": "label", "state_light": "image"}.get(
                e.get("binding_class"), "image")
            comp_cell = f"`{comp}`" if comp else "—"
            mid = e.get("msg_id") or ""
            mid_cell = f"`{mid}`" if mid else (
                "待澄清" if st == "pending_clarify" else "—")
            aux = e.get("aux_interface") or {}
            aux_cell = f"`{aux['function']}`" if aux.get("function") else "—"
            md_rows.append(
                f"| {comp_cell} | {row.get('asset', '—')} | {row.get('xy', '—')} | "
                f"{row.get('wh', '—')} | {widget} | "
                f"{e['swr_id']}（{e.get('swr_brief', '')}） | `{e.get('trigger', '')}` | "
                f"{e.get('binding_class', '')} | {mid_cell} | "
                f"{e.get('msg_id_value') or '—'} | {e.get('state_values') or '—'} | "
                f"{aux_cell} | {st} |")
        for r in rows_v1:
            if r["component"] in bound_components:
                continue
            stats["static"] += 1
            md_rows.append(
                f"| `{r['component']}` | {r['asset']} | {r['xy']} | {r['wh']} | image | "
                f"— | — | — | — | — | — | — | static |")
        for u in (tm.get("ui_local") or []):
            if page not in (u.get("target_pages") or []):
                continue
            stats["ui_local"] += 1
            md_rows.append(
                f"| — | — | — | — | — | {u['swr_id']}（{u.get('swr_brief', '')}） | "
                f"`[UI-LOCAL]` | ui_local | — | — | — | — | ui_local |")

        page_stats[page] = stats
        if args.write:
            out = (tpl
                   .replace("{page}", page)
                   .replace("{spec_id}", spec)
                   .replace("{generated_at}", _now())
                   .replace("{sw_srs_sha}", _sha256(root / args.srs_dir / f"sw-srs-{spec}.md"))
                   .replace("{signal_binding_sha}", _sha256(sb_path))
                   .replace("{registry_sha}", _sha256(reg_path))
                   .replace("{msg_ids_sha}", _sha256(msg_path))
                   .replace("{rows}", "\n".join(md_rows))
                   .replace("{n_bound}", str(stats["bound"]))
                   .replace("{n_new_api}", str(stats["pending_new_api"]))
                   .replace("{n_clarify}", str(stats["pending_clarify"]))
                   .replace("{n_local}", str(stats["ui_local"]))
                   .replace("{n_static}", str(stats["static"]))
                   .replace("{n_switch}", str(stats["page_switch"])))
            out_path = ui_dir / MAPPING_V2_NAME.format(page=page)
            out_path.write_text(out, encoding="utf-8")
            written.append(str(out_path))

    if args.write:
        diff_path = ui_dir / REGISTRY_DIFF_NAME.format(spec=spec)
        lines = [
            f"# 绑定缺口清单 — {spec}", "",
            f"> 生成时间：{_now()}",
            f"> 主锚点：`msg_ids.h`（{len(msg_index)} 条 ID，{msg_path}）",
            "> 处置：**消息 ID 是权威**——缺口不得在本命令杜撰 ID，走 `yxspec-clarify` 或 CR 通道，",
            "> 由 SWE.3 / app_src 侧决策「新增 MSG_* ID」或「改绑现有 ID」。", "",
            "| SWR | 组件 | 绑定类别 | 触发源 | 原因 | 建议 |",
            "|---|---|---|---|---|---|",
        ]
        for d in diff_rows:
            lines.append(f"| {d['swr_id']} | `{d['component']}` | {d['binding_class']} | "
                         f"`{d['trigger']}` | {d['reason']} | {d['suggested']} |")
        if not diff_rows:
            lines.append("| — | — | — | — | 无缺口 | — |")
        diff_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
        written.append(str(diff_path))

        tm["entries"] = entries
        tm["bind_run"] = {"generated_at": _now(), "registry": str(reg_path),
                          "registry_status": status,
                          "msg_ids": str(msg_path), "msg_id_count": len(msg_index),
                          "interface_count": len(funcs)}
        tm_path.write_text(json.dumps(tm, ensure_ascii=False, indent=2) + "\n",
                           encoding="utf-8")

    payload = {
        "ok": not problems,
        "exit": EXIT_VALIDATION if problems else EXIT_OK,
        "wrote": bool(args.write),
        "written": written,
        "registry_status": status,
        "msg_id_count": len(msg_index),
        "interface_count": len(funcs),
        "page_stats": page_stats,
        "diff_count": len(diff_rows),
        "page_switch_count": sum(1 for e in entries if e.get("binding_class") == "page_switch"),
        "problems": problems,
    }
    _emit(payload, args.json)
    if problems and not args.json:
        for p in problems:
            print(f"[ui-lvgl/binding] {p}", file=sys.stderr)
    return EXIT_VALIDATION if problems else EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
