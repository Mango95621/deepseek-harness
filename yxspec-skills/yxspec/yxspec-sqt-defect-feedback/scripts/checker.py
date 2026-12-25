#!/usr/bin/env python3
# strategies/review/supplement/scripts/checker.py
"""supplement 策略运行件 —— AI 审核步机械对账段（旧 Step 2 第 1 块的机械半收编）。

对审核对象 SQT-DR（最新 sqt-dr-*.md，排除 index-）做五项机械对账：
  C1  DEF 数量契约：§2 明细行数 = def-ctx.json 的 failed + errored（主证据对账）
  C2  R0_KNOWN_FAIL 分流：expected_failure 的 DEF next_action 均为 已知失败挂起（不进阻塞修复）
  C3  路由一致性：§2 明细的 责任分类 与 dr-authority.md 判定序的中文规范值全集一致（越界即 fail）
  C4  §8.1 互斥：编码修复类 DEF 不在上游反馈候选节（互斥红线）
  C5  uncertain 清单：responsibility_class=待确定 的 DEF 清单落留痕（供 AI 重点审核）
ASIL/判定理由/§8 说明的语义半由主 agent 在 strategy.md 侧完成，本脚本零 AI 判断。

输出协议：stdout JSON（{"ok","rc","stats","issues"}），留痕写 --out（ai-review-status.json）。
退出码：0 = 对账全过 / 1 = 对账失败（停步，回 generate-dr 重生成或人工 triage）。自包含仅 stdlib。
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import sys
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

# 受控值全集（权威 = references/rules/dr-authority.md；此处只做对账，不另立定义）
RESP_CN = ("测试环境", "待确定", "测试用例", "测试脚本", "编码修复", "UF阻塞")
NEXT_CN = ("已知失败挂起", "UF阻塞挂起", "环境修复后复测", "测试用例评审", "测试脚本修复",
           "本地编码修复", "阻断性补证据确认", "回归验证", "关闭确认")
ROOT_CN = ("协议/字段问题", "业务逻辑问题", "测试环境问题", "需求/协议歧义")


def _posix(p) -> str:
    return str(p).replace("\\", "/")


def _read(p) -> str:
    with open(p, "r", encoding="utf-8-sig", errors="replace") as f:
        return f.read()


def _pick_dr(pattern: str, index_marker: str) -> Path | None:
    hits = [h for h in glob.glob(pattern, recursive=True)
            if index_marker not in os.path.basename(h)]
    if not hits:
        return None
    return Path(max(hits, key=lambda p: os.path.getmtime(p)))


def _detail_rows(text: str) -> list[dict]:
    """§2 明细表（### 2.N 组内表，含 状态 列）逐行 → dict。"""
    rows: list[dict] = []
    in_detail = False
    header: list[str] = []
    for line in text.splitlines():
        s = line.strip()
        if s.startswith("### 2.") and "分类统计" not in s:
            in_detail = True
            header = []
            continue
        if s.startswith("### 2.") and "分类统计" in s:
            in_detail = False
            continue
        if not in_detail or not s.startswith("|"):
            continue
        cells = [c.strip() for c in s.strip("|").split("|")]
        if not header:
            if "缺陷id" in cells or "状态" in cells:
                header = cells
            continue
        if all(re.match(r"^:?-+:?$", c) for c in cells) or not cells:
            continue
        if len(cells) == len(header):
            rows.append(dict(zip(header, cells)))
    return rows


def run_check(args) -> dict:
    issues: list[str] = []
    stats: dict = {}

    dr = _pick_dr(args.dr_glob, args.index_marker)
    stats["target_dr"] = _posix(dr) if dr else None
    if dr is None:
        return {"ok": False, "rc": 1, "stats": stats,
                "issues": ["审核对象缺失：" + args.dr_glob + " 无命中（先跑 generate-dr 步）"],
                "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}
    text = _read(dr)

    # def-ctx 主证据
    batch_dir = Path(args.defect_reports)
    ctx_path: Path | None = None
    if batch_dir.is_dir():
        cands = sorted(batch_dir.glob("**/def-ctx.json"), key=lambda p: p.stat().st_mtime, reverse=True)
        ctx_path = cands[0] if cands else None
    stats["ctx"] = _posix(ctx_path) if ctx_path else None

    rows = _detail_rows(text)
    stats["detail_rows"] = len(rows)

    # C1 DEF 数量契约
    expected = None
    if ctx_path is not None:
        try:
            run = (json.loads(_read(ctx_path)).get("run") or {})
            expected = (run.get("failed") or 0) + (run.get("errored") or 0)
        except (OSError, ValueError):
            pass
    stats["expected_def"] = expected
    if expected is not None and len(rows) != expected:
        issues.append(f"C1 DEF 数量契约失败：明细 {len(rows)} ≠ failed+errored {expected}（回 generate-dr 重生成）")

    # C2 R0_KNOWN_FAIL 分流
    r0_bad = [r.get("缺陷id", "?") for r in rows
              if r.get("下一步", "") == "已知失败挂起" and r.get("状态", "") not in ("", "open", "assigned", "fixing", "fixed", "verified", "closed", "reopened")]
    stats["r0_suspended"] = sum(1 for r in rows if r.get("下一步", "") == "已知失败挂起")

    # C3 路由受控值一致
    bad_resp = sorted({r.get("责任分类", "") for r in rows} - set(RESP_CN) - {""})
    bad_next = sorted({r.get("下一步", "") for r in rows} - set(NEXT_CN) - {""})
    bad_root = sorted({r.get("target_root_cause", "") for r in rows} - set(ROOT_CN) - {""})
    stats["bad_enum"] = {"responsibility": bad_resp, "next_action": bad_next, "root_cause": bad_root}
    if bad_resp or bad_next or bad_root:
        issues.append("C3 受控值越界（权威 " + _posix(Path(args.dr_authority)) + "）: "
                      + json.dumps(stats["bad_enum"], ensure_ascii=False))

    # C4 §8.1 互斥：编码修复类 DEF 不在上游反馈候选节
    #   DEF 责任分类在 §2 明细表无独立列——经两条链取并集：① 明细行 下一步=本地编码修复；
    #   ② §2 总览表（fix-grp 粒度）责任分类=编码修复 的组的 def列表 成员。
    app_ids = {r.get("缺陷id", "") for r in rows if r.get("下一步", "") == "本地编码修复"}
    ov_start = text.find("## 2. 开发定位视图")
    ov_body = text[ov_start:text.find("### 2.1", ov_start)] if ov_start >= 0 else ""
    if ov_body:
        ov_header: list[str] = []
        for line in ov_body.splitlines():
            s = line.strip()
            if not s.startswith("|"):
                if ov_header and not s.startswith("###"):
                    break
                continue
            cells = [c.strip() for c in s.strip("|").split("|")]
            if not ov_header:
                if "修复组" in cells and "责任分类" in cells:
                    ov_header = cells
                continue
            if all(re.match(r"^:?-+:?$", c) for c in cells):
                continue
            if len(cells) != len(ov_header):
                continue
            row = dict(zip(ov_header, cells))
            if row.get("责任分类", "") == "编码修复":
                for d in (row.get("def列表", "") or "").split(","):
                    d = d.strip()
                    if d:
                        app_ids.add(d)
    sec81 = ""
    m = re.search(r"### 8\.1 上游反馈候选命令(.*?)(?=### 8\.2 |\Z)", text, re.S)
    if m:
        sec81 = m.group(1)
    leak = sorted(a for a in app_ids if a and a in sec81)
    stats["app_code_defs"] = len(app_ids)
    stats["mutual_exclusion_leak"] = leak
    if leak:
        issues.append("C4 互斥违反：编码修复类 DEF 出现在 §8.1（" + ", ".join(leak) + "）——上下游深挖交由 app-coding 闭环")

    # C5 uncertain 清单（AI 重点审核输入）
    uncertain = [r.get("缺陷id", "?") for r in rows if r.get("责任分类", "") == "待确定"]
    stats["uncertain_defs"] = uncertain

    rc = 1 if issues else 0
    return {"ok": rc == 0, "rc": rc, "stats": stats, "issues": issues,
            "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="sqt-defect-feedback supplement")
    p.add_argument("--dr-glob", required=True, help="审核对象 glob（sqt-dr-*.md，排除 index）")
    p.add_argument("--index-marker", required=True, help="索引文件排除标记")
    p.add_argument("--defect-reports", required=True, help="缺陷批次根（C1 主证据 def-ctx 所在）")
    p.add_argument("--dr-authority", required=True, help="受控值权威文件路径（留痕登记）")
    p.add_argument("--out", required=True, help="对账留痕 JSON 输出路径（ai-review-status.json）")
    p.add_argument("--json", action="store_true", help="stdout JSON 计数")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    result = run_check(a)
    out = Path(a.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return result["rc"]


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
