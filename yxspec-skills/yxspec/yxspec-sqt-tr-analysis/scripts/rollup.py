#!/usr/bin/env python3
# strategies/rollup/cross-category/scripts/rollup.py
"""cross-category 策略运行件 —— 车载强制项跨类别项目级 rollup（旧 Step 4.5 收编，唯一判定执行点）。

纯确定性跨文件汇总：Glob FUNC/NFR/IF 文件 → 读各文件 §5 贡献值行（D6/D8 锚行内数字）→ Σ 判定 →
（--write-back 时）把各文件 §7 内项目级判定占位（--writeback-anchors）替换为项目级结论文本。

阈值与回写话术由命令行传入（魔法值进 config 单源，脚本零 DEFAULT）：
  ΣD6 ≥ --d6-min → 项目级 D6 = PASS，否则 FAIL（rc=1，全部文件阶段状态强制 blocked）
  ΣD8 ≥ --d8-min → 项目级 D8 = PASS，否则 WARN（恒 warning 级，不产生 blocked）

回写范围（与旧 Step 4.5 步骤 3 逐字对齐）：
  FUNC `sqt-tr-func-*.md` → §7.1 D6 / D8 两行「门控结果」列 + §7.7 两行 rollup 状态行；
  IF   `sqt-tr-if-*.md`   → §7.1 D6 行「门控结果」列 + §7.4「整体门控结果」括注；
  NFR  `sqt-tr-nfr-*.md`  → 不回写（旧 Step 4.5 未要求）。
锚文本以 `||` 分隔 D6 / D8 两组、组内以 `|` 分隔多个等价锚，保证「D6 结论只进 D6 位、D8 结论只进 D8 位」。
回写幂等：占位被**替换**（非追加），重跑以最新 Σ 覆盖旧结论（含日期）。

输出协议：stdout JSON（{"ok": bool, "rc": int, "stats": {...}, "issues": [...]}），
留痕写 --out（d6-d8-rollup.json，post 可检产物）。自包含仅 stdlib；参数 required=True 零 DEFAULT。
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


def _posix(p) -> str:
    return str(p).replace("\\", "/")


def _read(p) -> str:
    with open(p, "r", encoding="utf-8", errors="replace") as f:
        return f.read()


def _anchor_sum(paths: list[str], anchor: str) -> tuple[int, dict]:
    """逐文件读 §5 贡献值行：锚行内第一个整数（本文件贡献值），缺失/无数字计 0。"""
    per: dict = {}
    total = 0
    for p in paths:
        text = _read(p)
        val = 0
        for line in text.splitlines():
            if anchor in line:
                m = re.search(r"(\d+)", line.split(anchor, 1)[1])
                if m:
                    val = int(m.group(1))
                break
        per[_posix(p)] = val
        total += val
    return total, per


def _parse_anchors(spec: str) -> tuple[list[str], list[str]]:
    """`d6a1|d6a2||d8a1|d8a2` → ([d6anchors], [d8anchors])；`||` 缺失时 D8 组为空。"""
    d6_part, _, d8_part = spec.partition("||")
    d6 = [a.strip() for a in d6_part.split("|") if a.strip()]
    d8 = [a.strip() for a in d8_part.split("|") if a.strip()]
    return d6, d8


def _conclusion(tpl: str, verdict: str, sum_d6: int, sum_d8: int, today: str) -> str:
    return (tpl.replace("{verdict}", verdict)
               .replace("{sum_d6}", str(sum_d6))
               .replace("{sum_d8}", str(sum_d8))
               .replace("{date}", today))


def _writeback_file(path: str, d6_anchors: list[str], d8_anchors: list[str],
                    d6_concl: str, d8_concl: str) -> int:
    """把文件内各项目级判定占位就地替换为对应结论。返回替换的占位数。"""
    text = _read(path)
    n = 0
    for anchors, concl in ((d6_anchors, d6_concl), (d8_anchors, d8_concl)):
        for a in anchors:
            if a in text:
                text = text.replace(a, concl)
                n += 1
    if n:
        Path(path).write_text(text, encoding="utf-8")
    return n


def run(tr_dir: str, func_glob: str, nfr_glob: str, if_glob: str,
        d6_anchor: str, d8_anchor: str, d6_min: int, d8_min: int,
        writeback_text: str, writeback_anchors: str, write_back: bool, out: str) -> dict:
    issues: list[str] = []
    stats: dict = {}
    func_files = sorted(_posix(p) for p in glob.glob(os.path.join(tr_dir, os.path.basename(func_glob))))
    nfr_files = sorted(_posix(p) for p in glob.glob(os.path.join(tr_dir, os.path.basename(nfr_glob))))
    if_files = sorted(_posix(p) for p in glob.glob(os.path.join(tr_dir, os.path.basename(if_glob))))
    stats["func_files"] = func_files
    stats["nfr_files"] = nfr_files
    stats["if_files"] = if_files

    # D6：Σ(IF + FUNC) 贡献值；D8：Σ(FUNC) 贡献值
    sum_d6, d6_per = _anchor_sum(func_files + if_files, d6_anchor)
    sum_d8, d8_per = _anchor_sum(func_files, d8_anchor)
    stats["sum_d6"] = sum_d6
    stats["sum_d8"] = sum_d8
    stats["d6_per_file"] = d6_per
    stats["d8_per_file"] = d8_per

    verdict_d6 = "PASS" if sum_d6 >= d6_min else "FAIL"
    verdict_d8 = "PASS" if sum_d8 >= d8_min else "WARN"
    stats["verdict_d6"] = verdict_d6
    stats["verdict_d8"] = verdict_d8

    zero_contrib = [f for f, v in d6_per.items() if v == 0]
    stats["d6_zero_contrib_files"] = zero_contrib

    today = datetime.now().strftime("%Y-%m-%d")

    # 触发条件：无 FUNC 域文件 = 局部生成（--domain/--top 单类别）→ 触发条件不满足，自跳
    if not func_files:
        issues.append(f"无 FUNC 域文件可汇总（{tr_dir}）——触发条件不满足，本步自跳")
    if verdict_d6 == "FAIL":
        issues.append(f"项目级 D6 = FAIL（ΣD6={sum_d6} < {d6_min}）：全部三类文件阶段状态强制 blocked；"
                      f"0 贡献域文件: {', '.join(zero_contrib) or '-'}；"
                      "请按四层覆盖模型 G8 隐含需求补齐离线缓存 TR，或经 review 确认本项目确无离线缓存场景")
    if verdict_d8 == "WARN":
        issues_warn = (f"项目级 D8 = WARN（ΣD8={sum_d8} < {d8_min}）：阶段状态最高 completed_with_warnings，"
                       f"不产生 blocked；缺口 = 首次上电 / SIM 换卡 / OTA / 重启 / 复位 关键节点覆盖不足，"
                       f"0 贡献域文件: {', '.join(f for f, v in d8_per.items() if v == 0) or '-'}")
        stats["d8_warning"] = issues_warn

    d6_anchors, d8_anchors = _parse_anchors(writeback_anchors)
    if write_back and func_files:
        d6_concl = _conclusion(writeback_text, verdict_d6, sum_d6, sum_d8, today)
        d8_concl = _conclusion(writeback_text, verdict_d8, sum_d6, sum_d8, today)
        filled = 0
        touched: list[str] = []
        # 回写范围与旧 Step 4.5 步骤 3 逐字对齐：FUNC 全文件 + IF 文件；NFR 不回写
        for f in func_files + if_files:
            if not os.path.isfile(f):
                continue
            n = _writeback_file(f, d6_anchors, d8_anchors, d6_concl, d8_concl)
            if n:
                filled += n
                touched.append(_posix(f))
        stats["writeback_cells"] = filled
        stats["writeback_files"] = touched
        stats["writeback_date"] = today

    rc = 1 if issues else 0
    result = {"ok": rc == 0, "rc": rc, "stats": stats, "issues": issues, "warnings": [],
              "write_back": write_back,
              "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}
    out_path = Path(out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return rc


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="sqt-tr-analysis rollup-d6-d8")
    p.add_argument("--tr-dir", required=True, help="SQT-TR 产物目录")
    p.add_argument("--func-glob", required=True, help="FUNC 文件 glob（文件名口径）")
    p.add_argument("--nfr-glob", required=True, help="NFR 文件 glob（文件名口径）")
    p.add_argument("--if-glob", required=True, help="IF 文件 glob（文件名口径）")
    p.add_argument("--d6-anchor", required=True, help="§5 D6 贡献值行锚文本")
    p.add_argument("--d8-anchor", required=True, help="§5 D8 贡献值行锚文本")
    p.add_argument("--d6-min", required=True, type=int, help="项目级 D6 PASS 阈值（Σ ≥ min）")
    p.add_argument("--d8-min", required=True, type=int, help="项目级 D8 PASS 阈值（Σ ≥ min，否则 WARN）")
    p.add_argument("--writeback-text", required=True,
                   help="回写话术模板（含 {verdict}/{sum_d6}/{sum_d8}/{date} 占位）")
    p.add_argument("--writeback-anchors", required=True,
                   help="回写锚文本（`D6锚1|D6锚2||D8锚1|D8锚2`；锚即占位全文，就地替换）")
    p.add_argument("--write-back", action="store_true", help="执行就地回写（缺省只判定不回写）")
    p.add_argument("--out", required=True, help="Σ 判定留痕 JSON 输出路径（d6-d8-rollup.json）")
    p.add_argument("--json", action="store_true", help="stdout JSON 计数")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    return run(a.tr_dir, a.func_glob, a.nfr_glob, a.if_glob,
               a.d6_anchor, a.d8_anchor, a.d6_min, a.d8_min,
               a.writeback_text, a.writeback_anchors, a.write_back, a.out)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
