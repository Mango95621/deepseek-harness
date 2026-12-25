#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — SQT-TP 审查评分引擎（确定性，无 LLM，P1-1）。

收编源 `skills/common/sqt-tp-review/scripts/score-sqt-tp-engine.py`，迁入声明式架构为
chk-judge 步 `score/weighted` 策略的 run.py。将审查结果量化为**可复现的 100 分制评分卡**，
作为健康画像与跨版本/跨文件对比基准。对齐 tr-manual-review 哲学：**评分管画像、门控管放行**。

评分口径（P1-1 设计，**逐字保留源口径**；常量名明示语义，非「0=无上限」类魔法值）：
  - 总分 100；两大板块：GATE 板块（10 项机械门禁）+ CHK 板块（18 项检查单）；
  - GATE 板块权重 0.5、CHK 板块权重 0.5（板块内 na 项剔除后按已评分项归一）；
  - 每项满分 100，按偏离扣分：GATE fail=40（Major）；CHK deviation 按严重度 Major=40 / Minor=10；pass/na 不扣；
  - 最坏缺陷地板：任一 GATE fail 或任一 Major CHK deviation → 分档强制 rejected
    （即使总分 ≥80，门控优先——集中缺陷不被均值稀释）；
  - 分档：≥90 approved / 80~89 conditional / <80 rejected。
  > 评分口径是**审查标准**而非产品拨盘：常量留在本脚本（改口径 = 改脚本，与检查单同批），
  > 不放进可被 yxspec.json overrides 覆盖的 cell config——避免被审产品自行调低评分标准
  > （审查独立性硬约束）。详见迁移报告 §3.3。

确定性保证（逐字保留）：
  - 引擎无随机、无 LLM，同输入必同输出；
  - GATE 判定从 gate-*.json 读取（gate-scan 步产物）；
  - CHK 判定从 facts-{spec_id}.json 读取（chk-judge 步 chk 槽产物，18 项 verdict/severity dump）。
  重跑引擎必得同分（gate JSON + facts JSON 存档即可复现）。

迁移期改动（逐条见迁移报告 §3.3）：
  - 源用法 `--gate <path> [--facts <path>] [-o <out>]` → `--gate/--out` required、`--facts` 可选、`--json` 契约位；
    路径零 DEFAULT（由 strategy.md 经命令行传入）。
  - 源 stdout 打印整份 markdown 评分卡 → stdout 恒为**单个 JSON**（计数供 core ledger 机械抄录），
    评分卡正文按 `--out` 落盘（人类审计读该文件）。
  - 评分口径常量原样保留在本脚本头部（见上「评分口径」）。

用法:
    python3 run.py --gate <gate-sqt_strategy-*.json> --out <scorecard.md> \
        [--facts <facts-{spec_id}.json>] [--spec-id <spec_id>] [--json]
    # 无 --facts → 仅 GATE 板块机械分（CHK 板块标 N/A）＝轻量模式可选口径
"""
import argparse
import json
import os
import sys
from datetime import datetime
from pathlib import Path

# ---------------- 常量（权重表 = 评分口径，勿随意改） ----------------
GATE_DEDUCT = 40           # GATE fail 扣分（Major 级，阻塞 A2）
CHK_DEDUCT = {"Major": 40, "Minor": 10}   # CHK deviation 按严重度扣分
GATE_WEIGHT = 0.5          # GATE 板块在总分中的权重
CHK_WEIGHT = 0.5           # CHK 板块在总分中的权重
BAND_APPROVED = 90         # 分档阈值：≥90 approved
BAND_CONDITIONAL = 80      # 分档阈值：80~89 conditional


def emit(payload, rc):
    """输出协议：stdout 单个 JSON（ensure_ascii=False）+ 退出码。"""
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return rc


def load_json(path, name):
    if not path or not os.path.exists(path):
        return None, f"{name} 不可读: {path}"
    try:
        # utf-8-sig：容忍 Windows 侧写件工具留下的 BOM（gate JSON 由本命令脚本写出无 BOM；
        # facts JSON 由 agent 写，可能带 BOM——BOM 不吃掉会整份判为不可读）。迁移加固，见迁移报告 §3.3。
        with open(path, encoding="utf-8-sig") as f:
            return json.load(f), None
    except Exception as e:                                    # noqa: BLE001
        return None, f"{name} 解析失败: {path}（{e}）"


def gate_score(gate_json):
    """GATE 板块：10 项 pass/fail/na → 板块分 0~100。"""
    gates = gate_json.get("gates", [])
    total = 0
    scored = 0
    for g in gates:
        if g.get("na"):
            continue
        scored += 1
        if g.get("passed"):
            total += 100
        else:
            total += max(0, 100 - GATE_DEDUCT)
    if scored == 0:
        return None, gates, 0
    return round(total / scored, 1), gates, len([g for g in gates if not g.get("passed") and not g.get("na")])


def chk_score(facts):
    """CHK 板块：18 CHK 判定（pass/deviation/na + severity）→ 板块分 0~100。"""
    chks = (facts or {}).get("chks", {})
    if not chks:
        return None, chks, 0
    total = 0
    scored = 0
    dev_count = 0
    for cid, c in chks.items():
        verdict = c.get("verdict", "pass")
        if verdict == "na":
            continue
        scored += 1
        if verdict == "pass":
            total += 100
        else:
            dev_count += 1
            sev = c.get("severity", "Major")
            total += max(0, 100 - CHK_DEDUCT.get(sev, CHK_DEDUCT["Major"]))
    if scored == 0:
        return None, chks, 0
    return round(total / scored, 1), chks, dev_count


def build_parser():
    ap = argparse.ArgumentParser(description="SQT-TP 审查评分引擎（确定性，无 LLM）")
    ap.add_argument("--gate", required=True, help="GATE 对账报告 JSON 路径（gate-sqt_strategy-*.json，gate-scan 步产物）")
    ap.add_argument("--out", required=True, help="评分卡输出路径（scorecard-{spec_id}.md）")
    ap.add_argument("--facts", default=None, help="CHK 判定 facts-{spec_id}.json 路径（可选；缺 = 仅 GATE 机械分）")
    ap.add_argument("--spec-id", default=None, help="spec_id（缺省读 gate JSON）")
    ap.add_argument("--json", action="store_true", help="输出 JSON 计数（恒 JSON，此开关保留 CLI 契约一致）")
    return ap


def main(argv=None):
    args = build_parser().parse_args(argv)

    gate_json, err = load_json(args.gate, "GATE 报告")
    if err:
        return emit({"ok": False, "error": "gate_unreadable", "detail": err}, 2)
    facts = None
    if args.facts:
        facts, err = load_json(args.facts, "facts.json")
        if err:
            return emit({"ok": False, "error": "facts_unreadable", "detail": err}, 2)

    spec_id = args.spec_id or gate_json.get("spec_id", "?")
    version = gate_json.get("checklist_version", "?")
    mode = gate_json.get("mode", "全量模式")

    g_score, gates, g_fail = gate_score(gate_json)
    c_score, chks, c_dev = chk_score(facts)

    # 板块权重归一（na 剔除后加权平均）
    total_w = 0.0
    weighted = 0.0
    if g_score is not None:
        total_w += GATE_WEIGHT
        weighted += g_score * GATE_WEIGHT
    if c_score is not None:
        total_w += CHK_WEIGHT
        weighted += c_score * CHK_WEIGHT
    total = round(weighted / total_w, 1) if total_w else None

    # 最坏缺陷地板：任一 GATE fail 或任一 Major CHK deviation → 门控锁 rejected
    major_dev = sum(1 for c in chks.values()
                    if c.get("verdict") == "deviation" and c.get("severity") == "Major")
    gate_locked = g_fail > 0 or major_dev > 0

    if total is None:
        band = "未评分（无已评分板块）"
    elif total >= BAND_APPROVED and not gate_locked:
        band = "approved（≥90，可放行）"
    elif total >= BAND_CONDITIONAL and not gate_locked:
        band = "conditional（80~89，附条件）"
    else:
        band = "rejected（门控锁：存在 GATE fail 或 Major 偏离未关闭，即使总分达标）"

    out = []
    out.append(f"# SQT-TP 审查评分卡 — {spec_id}")
    out.append("")
    out.append(f"> 评分口径：总分 100；GATE 板块 ×0.5 + CHK 板块 ×0.5；板块内 na 剔除归一；"
               f"GATE fail 扣 {GATE_DEDUCT} / CHK Major 扣 {CHK_DEDUCT['Major']} / Minor 扣 {CHK_DEDUCT['Minor']}。")
    out.append(f"> 引擎：score/weighted run.py（确定性，无 LLM，同输入必同输出）｜ "
               f"检查单 v{version}｜ 运行模式 {mode}｜ CHK facts：{'facts.json' if facts else '未提供（仅 GATE 机械分）'}")
    out.append("")
    out.append("| 板块 | 板块分(0~100) | 总分贡献 | 明细 |")
    out.append("|------|--------------|---------|------|")
    if g_score is not None:
        out.append(f"| **GATE 机械门禁**（10 项） | **{g_score}** | {round(g_score*GATE_WEIGHT,1)} | "
                   f"fail {g_fail} 项 / na {len([g for g in gates if g.get('na')])} 项 |")
    else:
        out.append("| **GATE 机械门禁**（10 项） | N/A（全部 na） | — | — |")
    if c_score is not None:
        out.append(f"| **CHK 检查单**（{len(chks)} 项） | **{c_score}** | {round(c_score*CHK_WEIGHT,1)} | "
                   f"deviation {c_dev} 项（Major {major_dev}） |")
    else:
        out.append("| **CHK 检查单**（18 项） | N/A（facts.json 未提供） | — | — |")
    out.append(f"| **总分** | **{total}** | **100** | — |")
    out.append("")
    out.append(f"**分档：{band}**")
    if gate_locked:
        out.append("")
        out.append("> ⚠️ **门控锁**：存在 GATE fail 或 Major CHK 偏离未关闭。评分卡为健康画像，"
                   "**门控管放行**——即使总分 ≥80 亦判 rejected，须关闭门控项后重审。")
    out.append("")
    out.append("### GATE 明细（来源 gate-*.json，确定性）")
    out.append("")
    out.append("| GATE | 结果 | 扣分 | 覆盖 CHK |")
    out.append("|------|------|------|---------|")
    for g in gates:
        if g.get("na"):
            st, ded = "NA", "—"
        elif g.get("passed"):
            st, ded = "PASS", "0"
        else:
            st, ded = "FAIL", str(GATE_DEDUCT)
        out.append(f"| {g['id']} | {st} | {ded} | {g.get('covers', '')} |")
    out.append("")
    if facts and chks:
        out.append("### CHK 明细（来源 facts-{spec_id}.json，审查过程判定）")
        out.append("")
        out.append("| CHK | 判定 | 严重度 | 扣分 |")
        out.append("|-----|------|--------|------|")
        for cid, c in sorted(chks.items()):
            verdict = c.get("verdict", "pass")
            sev = c.get("severity", "Major")
            if verdict == "na":
                ded = "—"
            elif verdict == "pass":
                ded = "0"
            else:
                ded = str(CHK_DEDUCT.get(sev, CHK_DEDUCT["Major"]))
            out.append(f"| {cid} | {verdict} | {sev if verdict == 'deviation' else '—'} | {ded} |")
        out.append("")
    out.append("> **门控说明**：评分卡为健康画像（跨版本横向可比）；放行仍以 GATE fail / "
               "Major CHK 偏离关闭为准（任一未关闭即 rejected，即使总分 ≥90）。")

    card = "\n".join(out)
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(card, encoding="utf-8")

    return emit({
        "ok": True,
        "spec_id": spec_id,
        "checklist_version": version,
        "mode": mode,
        "scorecard": str(out_path),
        "counts": {
            "gate_score": g_score, "gate_fail": g_fail, "gate_na": len([g for g in gates if g.get("na")]),
            "chk_score": c_score, "chk_deviation": c_dev, "chk_major": major_dev,
            "total": total,
        },
        "gate_locked": gate_locked,
        "band": band,
        "scored_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
    }, 0)


if __name__ == "__main__":
    sys.exit(main())
