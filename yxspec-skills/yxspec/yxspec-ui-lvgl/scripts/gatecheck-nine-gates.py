#!/usr/bin/env python3
"""run.py — nine-gates（ui-lvgl 前置门禁 CLI，源 scripts/gate_ui_lvgl.py 逻辑迁移）

由主 agent 在 gate-check 步调用（非全局 Hook）：

    python3 run.py --spec-config project/config/yxspec.json --srs-dir <dir> ... --snapshot <json> --json

rc=0 → 九项硬门齐备，放行进入 extract-triggers；
rc=2 → 前置缺失/阻塞，原因写入 stderr（与 JSON），主 agent 据此停步；
rc=1 → 输入不可用（workspace 根不存在 / spec_id 不可得）。

门禁项（与 strategy.md 判定表一一对应）：
  ① SW-SRS 存在且 review-swe_analysis 已签（verdict + signoff）
  ② id-map-<spec>.json 存在
  ③ signal-binding.json 存在且 schema 正确
  ④ parsed_ui_ue ui 树非空 —— 缺失按上游 V36 兜底口径 **WARN 降级，不阻断**
  ⑤ 【上游】dynamic-elements.json ≥1 页
  ⑥ 【上游】ui-ue-mapping-v1.md 每页（并对「有 v1 缺 dynamic-elements」记降级提示）
  ⑦ sw-contract-registry-<spec>.json 存在且 validation.status ∈ {pass, pass_with_override, partial}
  ⑧ msg_ids.h 存在且可解析出枚举（主绑定锚点）
  ⑨ 无 blocking UF / blocking CLQ

**本命令不代跑上游**：⑤⑥ 不过只报告缺什么、提示用户先完成上游还原（--upstream，默认 mastergo-to-lvgl），
不在本脚本里补做还原，也不搬移上游产物落位。

索引缺失（feedback-index / clq_index）按降级处理并如实报告，不阻断。
路径/白名单全部由 strategy.md 经命令行传入（本脚本零业务路径默认值；spec_id 由 --spec-config 派生）。
"""

from __future__ import annotations

import argparse
import glob
import json
import re
import sys
from datetime import datetime
from pathlib import Path

# 随包 helpers（msg_id_index → synonyms 同目录，本仓 cell scripts/ops 内自包含副本）
sys.path.insert(0, str(Path(__file__).resolve().parent / "ops"))

EXIT_OK = 0
EXIT_INPUT = 1
EXIT_BLOCK = 2

TRUTHY = {"true", "yes", "signed", "ok", "pass", "approved"}
UF_BLOCKING_STATUS = {"open", "fixed", "verify_failed"}
UF_BLOCKING_SEVERITY = {"blocking", "major"}
CLQ_RESOLVED_STATUS = {"resolved", "answered", "closed", "skipped", "deferred",
                       "not_issue", "default_accepted"}

# 主文档名约定（与上游命令同名同路径——sw-srs / id-map / registry 三件，见迁移报告「变量与产物路径」盘点行）
SRS_NAME = "sw-srs-{spec}.md"
ID_MAP_NAME = "id-map-{spec}.json"
REGISTRY_NAME = "sw-contract-registry-{spec}.json"


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _emit(payload: dict, as_json: bool) -> None:
    if as_json:
        print(json.dumps(payload, ensure_ascii=False, indent=2))


def _read_json(path: Path):
    if not path.is_file():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None


def read_spec_id(spec_config: Path) -> str:
    """spec_id 唯一来源 = 产品配置（project/config/yxspec.json 顶层 spec_id）。

    纯正则提取（JSON 键值），不引解析库；缺失/空 → 空串（门禁 rc=1，
    禁文件名 glob `ls | head -1` 模糊推断）。
    """
    try:
        text = spec_config.read_text(encoding="utf-8")
    except OSError:
        return ""
    m = re.search(r'"spec_id"\s*:\s*"([^"]+)"', text)
    return m.group(1).strip() if m else ""


def _frontmatter(path: Path) -> dict:
    """解析 review 报告的 YAML frontmatter（源 gate_ui_lvgl._frontmatter 逐字迁移）。

    返回顶层标量键 + 两个复合探测结果：
      ``_signoff_any``  — frontmatter 中任意缩进层级的 ``signoff:`` 是否为真值
                          （yxspec-next 规范用 ``tech_lead.signoff`` 是嵌套键，顶层标量解析读不到）
      ``_raw``          — frontmatter 原文（调试/诊断用）
    """
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return {}
    m = re.match(r"^---\n(.*?)\n---", text, re.DOTALL)
    if not m:
        return {}
    fm_text = m.group(1)
    out: dict = {"_raw": fm_text}
    for line in fm_text.splitlines():
        km = re.match(r"^(\w[\w.-]*)\s*:\s*(.+?)\s*$", line)
        if km:
            out[km.group(1)] = km.group(2).strip().strip("\"'")
    signed = False
    for line in fm_text.splitlines():
        sm = re.match(r"^\s*(signoff|tech_lead_signoff)\s*:\s*(.+?)\s*$", line)
        if sm and sm.group(2).strip().strip("\"'").lower() in TRUTHY:
            signed = True
            break
    out["_signoff_any"] = signed
    return out


def check_review(review_dir: Path, review_glob: str,
                 verdict_ok: set[str]) -> tuple[bool, str, dict]:
    """① 检查上游审查报告是否通过（verdict + 人工签署）。"""
    reports = sorted(glob.glob(str(review_dir / review_glob)))
    if not reports:
        return False, f"审查报告缺失：{review_dir}/{review_glob}（先执行 /yxspec-review swe_analysis）", {}
    latest = Path(reports[-1])
    fm = _frontmatter(latest)
    verdict = (fm.get("verdict") or "").lower()
    if verdict not in verdict_ok:
        return False, (f"{latest.name} verdict='{verdict or '未知'}'"
                       f"（需 {'/'.join(sorted(verdict_ok))}）"), {"report": str(latest)}
    signoff_file = latest.with_name(latest.stem + "-signoff.md")
    signed = bool(fm.get("_signoff_any")) or signoff_file.is_file()
    if not signed:
        return False, f"{latest.name} 缺人工签署（tech_lead.signoff 或 {signoff_file.name}）", {"report": str(latest)}
    return True, "", {"report": str(latest), "verdict": verdict}


def check_uf_clq(feedback_index: Path, clq_index: Path) -> tuple[bool, str, dict]:
    """⑨ blocking UF / CLQ 检查。索引缺失 → 降级不阻断（如实报告）。"""
    detail: dict = {}
    uf_idx = _read_json(feedback_index)
    if uf_idx is None:
        detail["uf"] = f"degraded: {feedback_index.name} 缺失（未能检查 UF 阻塞）"
    else:
        items = uf_idx.get("items") or uf_idx.get("feedback") or []
        blocking = [i for i in items
                    if isinstance(i, dict)
                    and str(i.get("status", "")).lower() in UF_BLOCKING_STATUS
                    and str(i.get("severity", "")).lower() in UF_BLOCKING_SEVERITY]
        detail["uf"] = f"{len(blocking)} 条 blocking UF"
        if blocking:
            ids = [i.get("id") or i.get("uf_id") for i in blocking[:5]]
            return False, f"存在 {len(blocking)} 条 blocking UF 未闭环（sample: {ids}）", detail

    clq_idx = _read_json(clq_index)
    if clq_idx is None:
        detail["clq"] = f"degraded: {clq_index.name} 缺失（未能检查 CLQ 阻塞）"
    else:
        items = clq_idx if isinstance(clq_idx, list) else (clq_idx.get("items") or [])
        blocking = [i for i in items
                    if isinstance(i, dict)
                    and str(i.get("severity", "")).lower() == "blocking"
                    and str(i.get("status", "")).lower() not in CLQ_RESOLVED_STATUS]
        detail["clq"] = f"{len(blocking)} 条 blocking CLQ 未决议"
        if blocking:
            ids = [i.get("id") or i.get("clq_id") for i in blocking[:5]]
            return False, f"存在 {len(blocking)} 条 blocking CLQ 未决议（sample: {ids}）", detail
    return True, "", detail


def gate_bind(root: Path, spec: str, a) -> tuple[bool, list[str], dict]:
    blocks: list[str] = []
    detail: dict = {}
    verdict_ok = {v.strip().lower() for v in a.review_verdict_ok.split(",") if v.strip()}

    # ① SW-SRS + review
    srs = root / a.srs_dir / SRS_NAME.format(spec=spec)
    if not srs.is_file():
        blocks.append(f"① SW-SRS 缺失：{srs}（先完成 SWE.1）")
    else:
        ok, why, d = check_review(root / a.review_dir, a.review_glob, verdict_ok)
        detail["review"] = d or why
        if not ok:
            blocks.append(f"① SWE.1 审查未通过：{why}")

    # ② id-map
    id_map = root / a.srs_dir / ID_MAP_NAME.format(spec=spec)
    if not id_map.is_file():
        blocks.append(f"② id-map 缺失：{id_map}")

    # ③ signal-binding
    sb = root / a.signal_binding
    sb_data = _read_json(sb)
    if sb_data is None:
        blocks.append(f"③ signal-binding.json 缺失/损坏：{sb}（先跑 swe-analysis gen-signal-binding）")
    elif sb_data.get("schema") != a.signal_binding_schema:
        blocks.append(f"③ signal-binding schema='{sb_data.get('schema')}'"
                      f"（期望 {a.signal_binding_schema}）")
    else:
        detail["signal_count"] = sb_data.get("signal_count")

    # ④ parsed_ui_ue ui 树 —— WARN 降级，不阻断
    uiue = root / a.uiue_dir
    ui_tree = list(uiue.rglob("ui/*")) if uiue.is_dir() else []
    if not ui_tree:
        detail["uiue"] = "degraded: parsed_ui_ue/ ui 树为空 → 三源挂钩强制链关闭（V36 兜底口径）"
    else:
        detail["uiue"] = f"ui 树 {len(ui_tree)} 项"

    # ⑤ dynamic-elements.json
    pages_dir = root / a.pages_dir
    dyn = sorted(glob.glob(str(pages_dir / "*" / "dynamic-elements.json")))
    if not dyn:
        blocks.append(f"⑤ 无 dynamic-elements.json：{pages_dir}/*/dynamic-elements.json"
                      f"（上游还原未完成或产物未落位——本命令不代跑，请先完成上游 {a.upstream} 还原）")
    else:
        detail["dynamic_pages"] = [Path(p).parent.name for p in dyn]

    # ⑥ v1 对照表，每页
    v1 = sorted(glob.glob(str(pages_dir / "*" / "ui-ue-mapping-v1.md")))
    dyn_pages = {Path(p).parent.name for p in dyn}
    v1_pages = {Path(p).parent.name for p in v1}
    missing_v1 = sorted(dyn_pages - v1_pages)
    if missing_v1:
        blocks.append(f"⑥ 以下页缺 ui-ue-mapping-v1.md：{missing_v1}")
    elif v1:
        detail["mapping_v1_pages"] = sorted(v1_pages)
    # 反向：有 v1 却缺 dynamic-elements.json → 上游产物不完整。
    # 记 degraded 不阻断（该页可能确为纯静态页），但如实提示供人工确认。
    orphan_v1 = sorted(v1_pages - dyn_pages)
    if orphan_v1:
        detail["restore_incomplete"] = (
            f"degraded: 以下页有 v1 对照表但缺 dynamic-elements.json，"
            f"phase-2 动态登记证据路将不可用：{orphan_v1}")

    # ⑦ registry
    reg_path = root / a.registry_dir / REGISTRY_NAME.format(spec=spec)
    reg = _read_json(reg_path)
    if reg is None:
        blocks.append(f"⑦ registry 缺失/损坏：{reg_path}（先完成 SWE.3 yxspec-swe-arch-if）")
    else:
        status = ((reg.get("validation") or {}).get("status") or "").lower()
        detail["registry_status"] = status
        ok_status = {s.strip().lower() for s in a.registry_status_ok.split(",") if s.strip()}
        if status not in ok_status:
            blocks.append(f"⑦ registry validation.status='{status}'（需 {sorted(ok_status)}）")
        if not (reg.get("interface_contract") or {}):
            blocks.append("⑦ registry.interface_contract 为空（无 public API 可绑定）")

    # ⑧ 消息 ID 头（主绑定锚点）—— 终绑步靠它把 SWR 语义绑到 MSG_* 上；
    # 缺了就只能退化成按接口函数名匹配，而调研证实那样覆盖不全（UI/HMI 约 36% 匹配不到）。
    msg_ids = root / a.msg_ids
    if not msg_ids.is_file():
        blocks.append(f"⑧ 消息 ID 头缺失：{msg_ids}"
                      "（主绑定锚点，必需——确认 app_src 子模块已初始化）")
    else:
        try:
            import msg_id_index as _M  # noqa: PLC0415
            n = len(_M.load(msg_ids))
        except Exception:  # noqa: BLE001
            n = 0
        if n == 0:
            blocks.append(f"⑧ 消息 ID 头无可解析枚举：{msg_ids}（格式异常？）")
        else:
            detail["msg_id_count"] = n

    # ⑨ blockers
    ok, why, d = check_uf_clq(root / a.feedback_index, root / a.clq_index)
    detail["blockers"] = d
    if not ok:
        blocks.append(f"⑨ {why}")

    return (not blocks), blocks, detail


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="ui-lvgl 前置门禁 CLI（九项，源 gate_ui_lvgl --gate bind）")
    ap.add_argument("--spec-config", required=True,
                    help="产品配置路径（project/config/yxspec.json，spec_id 唯一来源）")
    ap.add_argument("--srs-dir", required=True, help="SW-SRS + id-map 所在目录")
    ap.add_argument("--review-dir", required=True, help="上游审查报告探测根")
    ap.add_argument("--review-glob", required=True, help="审查报告 glob（如 review-swe_analysis-*.md）")
    ap.add_argument("--review-verdict-ok", required=True, help="合格 verdict 白名单（逗号分隔）")
    ap.add_argument("--signal-binding", required=True, help="signal-binding.json 路径")
    ap.add_argument("--signal-binding-schema", required=True, help="期望 schema 值")
    ap.add_argument("--registry-dir", required=True, help="契约注册表所在目录")
    ap.add_argument("--registry-status-ok", required=True, help="registry 冻结状态白名单（逗号分隔）")
    ap.add_argument("--msg-ids", required=True, help="msg_ids.h 路径（主绑定锚点）")
    ap.add_argument("--pages-dir", required=True, help="上游还原产物落位根（pages/*/）")
    ap.add_argument("--uiue-dir", required=True, help="parsed_ui_ue 根（WARN 降级项）")
    ap.add_argument("--feedback-index", required=True, help="feedback-index.json 路径")
    ap.add_argument("--clq-index", required=True, help="clq_index.json 路径")
    ap.add_argument("--snapshot", required=True, help="门控快照落盘路径（project/traceability/…）")
    ap.add_argument("--upstream", required=True, help="上游还原能力名（缺失提示文案用，不编排）")
    ap.add_argument("--root", default=".", help="工作区根（默认 cwd = 仓根）")
    ap.add_argument("--spec-id", default=None, help="调试用显式 spec_id（缺省读 --spec-config）")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args(argv)

    root = Path(args.root).resolve()
    if not root.is_dir():
        print(f"[ui-lvgl/gate] BLOCK workspace 不存在：{root}", file=sys.stderr)
        return EXIT_INPUT

    spec = args.spec_id or read_spec_id(root / args.spec_config)
    if not spec:
        print(f"[ui-lvgl/gate] BLOCK spec_id 不可得：{root / args.spec_config} 缺 spec_id"
              "（禁文件名 glob 反推——先建 project/config/yxspec.json）", file=sys.stderr)
        return EXIT_INPUT

    ok, blocks, detail = gate_bind(root, spec, args)

    payload = {
        "schema": "yxspec.ui-lvgl-gate/v1",
        "ok": ok,
        "gate": "bind",
        "spec_id": spec,
        "workspace_root": str(root),
        "checked_at": _now(),
        "blocking": blocks,
        "detail": detail,
    }
    snap = root / args.snapshot
    try:
        snap.parent.mkdir(parents=True, exist_ok=True)
        snap.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    except OSError as exc:
        print(f"[ui-lvgl/gate] 快照写入失败：{exc}", file=sys.stderr)

    _emit(payload, args.json)
    if ok:
        return EXIT_OK
    print("[ui-lvgl/gate] BLOCK 阶段「bind」前置门禁失败：", file=sys.stderr)
    for b in blocks:
        print(f"  - {b}", file=sys.stderr)
    return EXIT_BLOCK


if __name__ == "__main__":
    sys.exit(main())
