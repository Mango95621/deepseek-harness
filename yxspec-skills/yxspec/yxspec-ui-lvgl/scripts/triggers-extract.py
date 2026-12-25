#!/usr/bin/env python3
"""run.py — extract（ui-lvgl 触发源提取，源 scripts/extract_trigger_map.py 逻辑迁移）

从 SW-SRS（软件需求分析产物）提取界面显示类触发源，做 V38/V39 闭环校验，产出
``ui-trigger-map-<spec>.json``。本脚本是 Q1「哪些触发源？」的唯一判定者（零 AI 自由度）。

口径来源（与上游逐字对齐，不另立）：
  - 界面显示类判定（V36）    : yxspec-swe-analysis/scripts/verifier.py §V36
  - 触发源 token 解析（V38）  : 同文件 §V38 + ops/signal_index.resolve_token()
  - 信号反向闭环（V39）       : 同文件 §V39 + signal-binding.json
  - 四分类关键词表            : 本 cell references/rules/binding-rules.md §1

CLI::

    python3 run.py --spec-config <yxspec.json> --srs-dir <dir> --signal-binding <json> \\
        --protocols-dir <dir> --id-map <json> --ui-dir <dir> [--buses CAN] [--out <path>] [--json]

退出码：
  0  提取完成且 V38/V39 全过
  2  校验失败（存在 unresolved token 或 V39 未覆盖信号）——映射仍写出，由主 agent 处置
  1  输入缺失/损坏（SW-SRS 不存在、spec_id 读不到等）
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from datetime import datetime
from pathlib import Path

# 随包 helpers（V38 口径的唯一实现，禁在本脚本重写 token 解析）
sys.path.insert(0, str(Path(__file__).resolve().parent / "ops"))
import signal_index  # noqa: E402

EXIT_OK = 0
EXIT_INPUT = 1
EXIT_VALIDATION = 2

SRS_NAME = "sw-srs-{spec}.md"
TRIGGER_MAP_NAME = "ui-trigger-map-{spec}.json"

# ── V36 判定词表（与上游 verifier.py §V36 逐字一致） ──────────────────────────
V36_TITLE_KW = ("显示|表|灯|图标|进度条|面板|菜单|界面|提示|弹窗|状态栏|顶栏|底栏"
                "|指示灯|电量表|车速表|胎压|里程|倒计时")
V36_BODY_KW = "界面坐标|显示条件|用户操作|界面跳转|图标可见性|界面状态切换"
V36_CHAIN_KW = "显示|点亮|熄灭|亮起|切换|弹出|隐藏|跳转"

# ── 四分类关键词表（rules/binding-rules.md §1；顺序即优先级） ─────────────────────
CLASS_RULES: list[tuple[str, str]] = [
    ("value_refresh",
     r"(显示|刷新|更新|变化)[^。；\n]*(数值|时间|时钟|车速|里程|电压|电量|SOC|挡位|档位|功率|温度|进度)"),
    ("state_light",
     r"(点亮|熄灭|闪烁|常亮|图标|指示灯|报警灯|变亮|变暗)"),
    ("page_switch",
     r"(进入|退出|切换|跳转|返回)[^。；\n]*(页面|界面|屏|菜单)"),
]

NON_TRIGGER_VALUES = {"N/A", "NA", "NONE", "—", "-", ""}


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _sha256(path: Path) -> str:
    if not path.is_file():
        return ""
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _emit(payload: dict, as_json: bool) -> None:
    if as_json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))


def read_spec_id(spec_config: Path) -> str:
    """spec_id 唯一来源 = 产品配置（project/config/yxspec.json 顶层 spec_id）；禁文件名 glob 推断。"""
    try:
        text = spec_config.read_text(encoding="utf-8")
    except OSError:
        return ""
    m = re.search(r'"spec_id"\s*:\s*"([^"]+)"', text)
    return m.group(1).strip() if m else ""


def _field(blk: str, field: str) -> str:
    """取 ``- **字段**：值`` 形式的字段值（与 verifier.py _v36_field 同口径）。"""
    m = re.search(rf"\*\*{field}\*\*\s*[:：]\s*(.+?)(?=\n- \*\*|\Z)", blk, re.DOTALL)
    return m.group(1).strip() if m else ""


def _split_blocks(text: str) -> list[str]:
    """按 ``#### `` 标题切分 SWR 块。"""
    parts = re.split(r"(?=^#### )", text, flags=re.MULTILINE)
    return [p for p in parts if p.lstrip().startswith("#### ")]


def _first_line(text: str) -> str:
    return (text or "").strip().split("\n", 1)[0].strip()


def _extract_tokens(blk: str) -> tuple[list[str], bool]:
    """提取一条 SWR 的触发源 token。返回 (tokens, is_na)。

    与 verifier.py §V38 逐字同口径：剥行内反引号、剥尾随中英文标点、
    识别 N/A 族值为「无协议触发」。
    """
    m = re.search(r"^-\s*\*\*触发源\*\*\s*[:：]\s*(.+)$", blk, re.MULTILINE)
    if not m:
        return [], False
    val = m.group(1).strip()
    if val.startswith("N/A") or val.startswith("n/a"):
        return [], True
    tokens: list[str] = []
    for raw in re.split(r"[；;、,]\s*", val):
        tok = raw.strip().replace("`", "").strip()
        tok = re.sub(r"[。；;，、.!?]+$", "", tok).strip()
        if tok.upper() in NON_TRIGGER_VALUES:
            continue
        if tok:
            tokens.append(tok)
    return tokens, False


def _classify(blk: str) -> tuple[str, list[str]]:
    """按 rules/binding-rules.md §1 判定 binding_class。

    返回 (主类别, 命中类别列表)。命中多个 → 主类别取优先级最高者，
    命中列表供后续拆条登记判断。
    """
    text = _field(blk, "处理规则") + "\n" + _field(blk, "功能描述")
    hits = [name for name, pat in CLASS_RULES if re.search(pat, text)]
    if not hits:
        return "unknown", []
    return hits[0], hits


def _target_pages(blk: str) -> list[str]:
    """从「需求来源」的 parsed_ui_ue ui/ 链接中提取屏/页面名。"""
    src = _field(blk, "需求来源")
    pages: list[str] = []
    for m in re.finditer(r"inputs/parsed_ui_ue/(?:[^)>]*[/])?ui/([^)>/\s]+)", src):
        name = m.group(1).strip()
        name = re.sub(r"\.md$", "", name)
        if name and name not in pages:
            pages.append(name)
    return pages


def _is_interface_display(title: str, body: str, src_val: str) -> bool:
    """V36 口径的「界面显示类 FUN」判定，含 12c 纯协议 FUN 豁免。"""
    if not (re.search(V36_TITLE_KW, title) or re.search(V36_BODY_KW, body)):
        return False
    # 12c 豁免：需求来源完全无 parsed_ui_ue → 纯协议/配置字 FUN，不属界面显示类
    return bool(re.search(r"parsed_ui_ue", src_val))


def collect(spec_id: str, srs_text: str, sig_idx: dict,
            binding: dict | None, buses: list[str]) -> tuple[dict, list[str]]:
    """扫描 SW-SRS，产出 trigger-map 主体与校验问题清单。"""
    entries: list[dict] = []
    unresolved: list[dict] = []
    ui_local: list[dict] = []
    problems: list[str] = []

    blocks = _split_blocks(srs_text)
    id_pat = re.compile(rf"####\s+({re.escape(spec_id)}-SWR-[A-Z]+-\d{{4}})", re.MULTILINE)

    for blk in blocks:
        head = blk.split("\n", 1)[0]
        m = id_pat.match(head)
        if not m:
            continue
        swr_id = m.group(1)
        title = head[len(f"#### {swr_id}"):].lstrip("：: ").strip()
        body = re.split(r"\n#### ", blk, maxsplit=1)[0]
        src_val = _field(body, "需求来源")
        constraint = _field(body, "约束条件")

        if not _is_interface_display(title, body, src_val):
            continue

        tokens, is_na = _extract_tokens(body)
        presentation = _first_line(_field(body, "功能描述")) or title
        kind, hits = _classify(body)

        # [UI-LOCAL — 无协议触发]：V36 豁免口径，走旁路清单，不入触发源闭环
        if "[UI-LOCAL" in constraint:
            ui_local.append({
                "swr_id": swr_id, "swr_brief": title,
                "ui_presentation": presentation,
                "reason": _first_line(constraint),
                # target_pages 供终绑步把 ui_local 行落进对应页的 v2 表
                # （v2 是该页完整"户口本"，静态/本地行也要占位）
                "target_pages": _target_pages(body),
            })
            continue

        if is_na or not tokens:
            # 界面显示类但填了 N/A 且未标 UI-LOCAL：口径冲突，记问题不臆造
            if is_na:
                problems.append(f"{swr_id}: 界面显示类 FUN 触发源填 N/A 但未标 [UI-LOCAL]，"
                                "需澄清（V38 口径：本地行为须在约束条件注明）")
            continue

        for tok in tokens:
            ok, why = (True, "skipped: 协议索引为空")
            if sig_idx:
                ok, why = signal_index.resolve_token(tok, sig_idx)
            entry = {
                "swr_id": swr_id,
                "swr_brief": title,
                "trigger": tok,
                "normalized_trigger": signal_index.normalize_token(tok),
                "binding_class": kind,
                "class_candidates": hits,
                "needs_split": len(hits) > 1,
                "ui_presentation": presentation,
                "target_pages": _target_pages(body),
                "candidate_elements": [],
                "status": "extracted",
            }
            if not ok:
                entry["status"] = "unresolved"
                entry["unresolved_reason"] = why
                unresolved.append(entry)
                problems.append(f"V38 {swr_id}: token '{tok}' 无法解析 — {why}")
            else:
                entries.append(entry)

    # ── V39 反向闭环 ────────────────────────────────────────────────
    # 口径提示（与上游 verifier.py §V39 逐字一致，勿"修正"）：上游 2026-09-08 补丁
    # 让**任一** token（含信号级 BUS/MSG/SIGNAL）把其所属报文 BUS/MSG 计入
    # consumed_msgs，从而覆盖该报文下所有接收信号。故信号级 token 亦会使其同报文
    # 兄弟信号判为已覆盖。本脚本保持该口径——另立更严口径会让本命令报出 SWE.1
    # 未报的问题，破坏两阶段一致性。
    v39_uncovered: list[str] = []
    if binding:
        consumed = {e["normalized_trigger"] for e in entries}
        consumed_msgs = set()
        for e in entries:
            parts = [p for p in e["trigger"].split("/") if p.strip()]
            if len(parts) >= 2:
                consumed_msgs.add(parts[0].upper() + "/" + parts[1])
        for tok in (binding.get("signals") or {}):
            if signal_index.normalize_token(tok) in consumed:
                continue
            parts = tok.split("/")
            if len(parts) >= 2 and (parts[0].upper() + "/" + parts[1]) in consumed_msgs:
                continue
            v39_uncovered.append(tok)
        if v39_uncovered:
            problems.append(
                f"V39 有 {len(v39_uncovered)} 个接收信号未被任何 SWR 触发源消费"
                f"（sample: {v39_uncovered[:3]}）")

    # ── 正向：消费集 ⊆ signal-binding 接收集 ───────────────────────
    if binding:
        known = {signal_index.normalize_token(t) for t in (binding.get("signals") or {})}
        known_msgs = set()
        for t in (binding.get("signals") or {}):
            parts = t.split("/")
            if len(parts) >= 2:
                known_msgs.add(parts[0].upper() + "/" + parts[1])
        for e in list(entries):
            norm = e["normalized_trigger"]
            parts = [p for p in e["trigger"].split("/") if p.strip()]
            msg = parts[0].upper() + "/" + parts[1] if len(parts) >= 2 else ""
            if norm in known or (msg and msg in known_msgs):
                continue
            if e["status"] == "extracted":
                e["status"] = "unresolved"
                e["unresolved_reason"] = "token 可解析但不在 signal-binding 接收集（V39 正向）"
                unresolved.append(e)
                entries.remove(e)
                problems.append(
                    f"V39 {e['swr_id']}: token '{e['trigger']}' 不在 signal-binding 接收集")

    payload = {
        "schema": "yxspec.ui-trigger-map/v1",
        "spec_id": spec_id,
        "generated_at": _now(),
        "scope_buses": buses,
        "entries": entries,
        "unresolved": unresolved,
        "ui_local": ui_local,
        "summary": {
            "entries": len(entries),
            "unresolved": len(unresolved),
            "ui_local": len(ui_local),
            "needs_split": sum(1 for e in entries if e.get("needs_split")),
            "v39_uncovered": len(v39_uncovered),
        },
        "v39_uncovered_signals": v39_uncovered,
        "problems": problems,
    }
    return payload, problems


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="ui-lvgl 触发源提取（确定性，Q1）")
    ap.add_argument("--spec-config", required=True, help="产品配置（spec_id 唯一来源）")
    ap.add_argument("--srs-dir", required=True, help="SW-SRS 主文档所在目录")
    ap.add_argument("--signal-binding", required=True, help="signal-binding.json 路径")
    ap.add_argument("--protocols-dir", required=True, help="协议索引根（缺失 → V38 校验跳过）")
    ap.add_argument("--id-map", required=True, help="id-map 路径（仅入 sources 指纹）")
    ap.add_argument("--ui-dir", required=True, help="trigger-map 落点目录")
    ap.add_argument("--buses", default="", help="协议总线范围（逗号分隔；空=全量）")
    ap.add_argument("--out", default=None, help="输出路径覆盖（默认 <ui-dir>/ui-trigger-map-<spec>.json）")
    ap.add_argument("--root", default=".", help="工作区根（默认 cwd = 仓根）")
    ap.add_argument("--spec-id", default=None)
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)

    root = Path(args.root).resolve()
    spec = args.spec_id or read_spec_id(root / args.spec_config)
    if not spec:
        _emit({"ok": False, "error": {
            "code": "SPEC_ID_UNAVAILABLE",
            "message": f"spec_id 不可得：{root / args.spec_config}（先建 project/config/yxspec.json）"}},
            args.json)
        return EXIT_INPUT

    buses = [b.strip().upper() for b in args.buses.split(",") if b.strip()]

    srs_path = root / args.srs_dir / SRS_NAME.format(spec=spec)
    if not srs_path.is_file():
        _emit({"ok": False, "error": {
            "code": "SW_SRS_NOT_FOUND",
            "message": f"SW-SRS 不存在：{srs_path}（先完成 SWE.1 软件需求分析）"}},
            args.json)
        return EXIT_INPUT

    binding_path = root / args.signal_binding
    binding = None
    if binding_path.is_file():
        try:
            binding = json.loads(binding_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            _emit({"ok": False, "error": {
                "code": "SIGNAL_BINDING_INVALID",
                "message": f"signal-binding.json 解析失败：{exc}"}}, args.json)
            return EXIT_INPUT

    id_map_path = root / args.id_map
    protocols_dir = root / args.protocols_dir
    sig_idx = signal_index.load_index(protocols_dir)

    srs_text = srs_path.read_text(encoding="utf-8")
    payload, problems = collect(spec, srs_text, sig_idx, binding, buses)

    payload["sources"] = {
        "sw_srs": str(srs_path),
        "sw_srs_sha256": _sha256(srs_path),
        "signal_binding": str(binding_path) if binding_path.is_file() else "",
        "signal_binding_sha256": _sha256(binding_path),
        "id_map": str(id_map_path),
        "id_map_sha256": _sha256(id_map_path),
        "protocols_dir": str(protocols_dir),
    }
    # 保持 sources 置于头部可读位置
    payload = {k: payload[k] for k in
               ("schema", "spec_id", "generated_at", "scope_buses", "sources")} | {
        k: v for k, v in payload.items()
        if k not in ("schema", "spec_id", "generated_at", "scope_buses", "sources")}

    out_path = Path(args.out) if args.out else \
        (root / args.ui_dir / TRIGGER_MAP_NAME.format(spec=spec))
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    failed = bool(problems)
    _emit({
        "ok": not failed,
        "out": str(out_path),
        "exit": EXIT_VALIDATION if failed else EXIT_OK,
        "summary": payload["summary"],
        "problems": problems[:10],
        "protocols_indexed": bool(sig_idx),
        "binding_present": binding is not None,
    }, args.json)
    return EXIT_VALIDATION if failed else EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
