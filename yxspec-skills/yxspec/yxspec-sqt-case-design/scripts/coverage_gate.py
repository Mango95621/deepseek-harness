#!/usr/bin/env python3
# strategies/coverage/quant-gate/scripts/coverage_gate.py
"""quant-gate 策略运行件 —— 覆盖率量化门控（旧 Step 9 收编，新写 stdlib）。

五项判定（rc 语义见 strategy.md 表）：
  1. 覆盖率 = 已覆盖可测试需求 / 总可测试需求（non-testable 不计分母；盘点摘要 if_blocked=true 时
     IF TR 整类剔除分母——Gate 6 软门下无 IF TC 为合法态，warning 登记）必须 = 100%
  2. FUNC 归域核查：每条 TR-FUNC 被 TC verifies 命中且归其功能域分文件
  3. 防孤儿对账：分文件集 == 本轮 TR 功能域/子类/协议集（超出 → 孤儿清单，只报不删 → rc=2）
  4. 防悬挂 verifies：SR- 前缀或引用不存在 TR → blocked（rc=1）
  5. 自动化率口径登记（§11.5.4 唯一公式：分子含 @known-fail；分母 −@closed −@untested-by-design）

输出协议：stdout JSON（{"ok", "rc", "stats", "issues", "warnings"}）+ 留痕写 --out。
退出码：0 达标 / 2 带警告达标 / 1 blocked。自包含仅 stdlib；行式扫描，不 import yaml。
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


def _fd_of(filename: str, prefix: str) -> str:
    """sqt-tr-func-<fd>-<spec>.md / sqt-tc-func-<fd>-<spec>.md → fd 段。

    spec_id 自身可含连字符（如 demo-2026-001），fd 取 prefix 后第一个段。"""
    base = os.path.splitext(os.path.basename(filename))[0]
    parts = [p for p in base[len(prefix):].lstrip("-").split("-") if p]
    return parts[0] if parts else ""


def _section4(text: str) -> str:
    """取 §4 测试需求条目表区段（`## 4` 起、至下一个 `## ` 止）。

    修复（2026-09-11）：覆盖率分母必须只取**需求条目表**内的 TR-ID。原实现扫整文件，
    会把 frontmatter doc_id（SQT-TR-FUNC-ALARM-<产品>-2026）与 §4 编号规范示例句
    （如 TR-FUNC-DAQ-001）里的 ID 文本当作需求，产生幻影分母使 100% 硬门不可达。
    找不到 `## 4` 时回退全文（保持旧行为，避免误伤其他 stage 的文档结构）。
    """
    m = re.search(r"(?m)^##\s*4[\.、\s]", text)
    if not m:
        return text
    rest = text[m.end():]
    n = re.search(r"(?m)^##\s*5[\.、\s]", rest)
    return rest[:n.start()] if n else rest


def gate(tc_dir: str, tr_dir: str, inventory: str, index_report: str,
         tr_func_glob: str, tr_nfr_glob: str, tr_if_glob: str,
         tr_id_pattern: str, tc_id_pattern: str, verifies_field: str, sr_prefix: str,
         archive_exclude: str, out: str) -> dict:
    issues: list[str] = []
    warnings: list[str] = []
    stats: dict = {}
    tr_re = re.compile(tr_id_pattern)
    tc_re = re.compile(tc_id_pattern)

    # ── 盘点摘要前置（防孤儿基准 + Gate 6 软门分母口径）
    try:
        inv = json.loads(_read(inventory)).get("stats", {})
    except (OSError, ValueError):
        inv = {}
    if_blocked = bool(inv.get("if_blocked"))

    # ── TR 基线（分母来源；non-testable 排除）
    tr_all: set = set()
    func_tr: dict[str, set] = {}   # fd → TR-IDs
    # 修复（2026-09-11）：分母限定 §4 条目表区段（原扫全文会把 frontmatter doc_id、
    # 文档编号单元格、§4 编号规范示例句里的 ID 文本当作需求，实测产生 13 个幻影需求，
    # 使 100% 硬门永久不可达）。
    for p in sorted(glob.glob(os.path.join(tr_dir, tr_func_glob))):
        fd = _fd_of(p, "sqt-tr-func")
        ids = set(m.group(0) for m in tr_re.finditer(_section4(_read(p))))
        func_tr[fd] = ids
        tr_all |= ids
    for p in sorted(glob.glob(os.path.join(tr_dir, tr_nfr_glob))):
        tr_all |= set(m.group(0) for m in tr_re.finditer(_section4(_read(p))))
    if_tr: set = set()
    for p in sorted(glob.glob(os.path.join(tr_dir, tr_if_glob))):
        if_tr |= set(m.group(0) for m in tr_re.finditer(_section4(_read(p))))
    if if_blocked:
        # Gate 6 软门：IF 类 blocked → 无 IF TC 为合法态，IF TR 剔除分母（防接力死锁）
        stats["if_tr_excluded"] = len(if_tr)
        warnings.append(f"Gate 6 软门：IF 类 blocked——IF TR ×{len(if_tr)} 剔除覆盖率分母"
                        "（协议 references 源档补齐后重跑本命令补 IF 类）")
    else:
        tr_all |= if_tr
    non_testable_ids: set = set()
    # 修复（2026-09-11，三处）：
    # ① 状态列取「行尾倒数第二格」：原按表头 TR-STATUS 列号取，而 NFR §4 表头 10 列、数据行 11 列
    #    （SAFE/REG 行另带 ASIL/法规条款格），按索引会读到隔壁单元格。
    # ② 只登记「行首 TR-ID」：原对整行 finditer，遇 §5 覆盖率统计的多 ID 汇总行
    #    （| TR-FUNC-DATA-051, TR-FUNC-DATA-052 | ... | non-testable |）会把该行状态加到所有 ID 上，
    #    使 §4 中本为 testable 的需求被误判为不可测。
    # ③ pending 纳入不可测口径（与 non-testable 同为 TR-STATUS 取值域，按契约不得生成 TC；
    #    原实现只认 non-testable，导致 39 条 pending 计入分母形成永久缺口）。
    # 并限定 §4 区段（与分母同源），避免正文提及被误判。
    _nt_globs = [tr_func_glob, tr_nfr_glob] + ([] if if_blocked else [tr_if_glob])
    _nt_files = sorted(set(sum([glob.glob(os.path.join(tr_dir, g)) for g in _nt_globs], [])))
    for p in _nt_files:
        text = _section4(_read(p))
        for ln in text.splitlines():
            if not ln.lstrip().startswith("|") or not tr_re.search(ln):
                continue
            cells = [c.strip() for c in ln.strip().strip("|").split("|")]
            if len(cells) >= 2 and cells[-2] in ("non-testable", "pending"):
                first = tr_re.search(ln)
                if first:
                    non_testable_ids.add(first.group(0))
    testable = tr_all - non_testable_ids
    stats["tr_total_testable"] = len(testable)
    stats["tr_non_testable"] = len(non_testable_ids)

    # ── TC 产物扫描（verifies / 标签统计）
    files = [p for p in glob.glob(os.path.join(tc_dir, "**", "*.md"), recursive=True)
             if archive_exclude not in p and ".bak" not in p
             and "worktrees" not in p and "_core_vendor" not in p
             and not re.search(r"sqt-tc-\d|sqt-tc-[0-9a-f]{8}", os.path.basename(p))]
    main_files = [p for p in files if not re.search(r"sqt-tc-(func|nfr|if)-", os.path.basename(p))]
    detail_files = [p for p in files if p not in main_files]
    covered: set = set()
    dangling: list[str] = []
    sr_hits: list[str] = []
    tc_total = auto_numerator = closed_cnt = untested_cnt = 0
    func_tc_domains: set = set()
    for p in sorted(detail_files):
        text = _read(p)
        tc_total += len(set(m.group(0) for m in tc_re.finditer(text)))
        tags = re.findall(r"@(automated|manual|closed|untested-by-design|known-fail)\b", text)
        auto_numerator += sum(1 for t in tags if t == "automated" or t == "known-fail"
                              if t in ("automated", "known-fail"))
        closed_cnt += sum(1 for t in tags if t == "closed")
        untested_cnt += sum(1 for t in tags if t == "untested-by-design")
        # verifies 提取：Meta 表「需求追溯」行 + @REQ- 标签
        ver: set = set()
        for ln in text.splitlines():
            if verifies_field in ln and "|" in ln:
                ver |= set(m.group(0) for m in tr_re.finditer(ln))
            if ln.strip().startswith("@REQ-"):
                ver |= set(m.group(0) for m in tr_re.finditer(ln))
        for v in ver:
            if v in testable or v in non_testable_ids:
                covered.add(v)
            else:
                dangling.append(f"{os.path.basename(p)}: {v}")
        for v in ver:
            if v.startswith(sr_prefix):
                sr_hits.append(f"{os.path.basename(p)}: {v}")
        if "/func/" in p.replace("\\", "/"):
            func_tc_domains.add(_fd_of(p, "sqt-tc-func"))
    stats["tc_total"] = tc_total

    # ── 判定 1：覆盖率
    covered_testable = covered & testable
    stats["tr_covered"] = len(covered_testable)
    coverage = (len(covered_testable) / len(testable) * 100) if testable else 0.0
    stats["coverage_pct"] = round(coverage, 2)
    if coverage < 100:
        missing = sorted(testable - covered)[:20]
        issues.append(f"覆盖率 {coverage:.2f}% < 100%——未覆盖需求（前 20）: {', '.join(missing)}")

    # ── 判定 2：FUNC 归域核查
    unmapped: list[str] = []
    for fd, ids in sorted(func_tr.items()):
        hit = ids & covered
        if not hit or fd not in func_tc_domains:
            unmapped.append(f"{fd}（TR 命中 {len(hit)}，分文件 {'有' if fd in func_tc_domains else '缺'}）")
    stats["func_tr_unmapped"] = unmapped
    if unmapped:
        issues.append("FUNC 归域核查失败——每条 TR-FUNC 须归所属功能域子章节且该子章节 ≥1 条 TC-FUNC: "
                      + "; ".join(unmapped[:10]))

    # ── 判定 3：防孤儿对账（只报不删）
    orphans: list[str] = []
    expected_fds = {d.get("fd_code", "") for d in inv.get("func_domains") or []}
    for p in detail_files:
        base = os.path.basename(p)
        if "sqt-tc-func-" in base:
            fd = _fd_of(p, "sqt-tc-func")
            if fd and fd not in expected_fds:
                orphans.append(_posix(p))
        elif "sqt-tc-if-" in base:
            prot = base.replace("sqt-tc-if-", "").split("-")[0]
            if inv and not any(prot.lower() in str(f).lower() for f in inv.get("if_files") or []):
                orphans.append(_posix(p))
    stats["orphans"] = orphans
    if orphans:
        warnings.append(f"防孤儿对账：超出本轮 TR 集合的过期/孤儿产物 ×{len(orphans)}（交人工确认，"
                        "不自动删除）——" + ", ".join(orphans[:10]))

    # ── 判定 4：防悬挂 verifies
    stats["dangling_verifies"] = dangling[:20]
    stats["dangling_count"] = len(dangling)
    if dangling or sr_hits:
        issues.append(f"防悬挂违规——verifies 引用不存在 TR ×{len(dangling)} / "
                      f"SR- 前缀 ×{len(sr_hits)}（禁退化用 SYS-REQ 生成简版 TC）")

    # ── 判定 5：自动化率口径登记（§11.5.4）
    denom = tc_total - closed_cnt - untested_cnt
    rate = (auto_numerator / denom * 100) if denom > 0 else 0.0
    stats["auto_rate"] = {"numerator": auto_numerator, "denominator": denom,
                          "pct": round(rate, 2),
                          "note": "口径 = SQT-TP §11.5.4 唯一公式（本步只登记；"
                                  "完成条件 14 以该口径判达标，禁止另算）"}

    # non-testable §11 登记核对（主索引缺失登记 → warnings）
    if non_testable_ids and main_files:
        main_text = _read(main_files[-1])
        registered = sum(1 for t in non_testable_ids if t in main_text)
        if registered < len(non_testable_ids):
            warnings.append(f"non-testable ×{len(non_testable_ids) - registered} 未在主索引 §11 登记"
                            "（TRC-02：缺登记视为 completed_with_warnings）")

    rc = 1 if issues else (2 if warnings else 0)
    result = {"ok": rc != 1, "rc": rc, "stats": stats, "issues": issues, "warnings": warnings,
              "mode": "coverage", "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}
    os.makedirs(os.path.dirname(os.path.abspath(out)) or ".", exist_ok=True)
    with open(out, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if rc == 0 else rc


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="sqt-case-design coverage-gate")
    p.add_argument("--tc-dir", required=True, help="TC 分文件根")
    p.add_argument("--tr-dir", required=True, help="SQT-TR 基线目录（分母来源）")
    p.add_argument("--inventory", required=True, help="盘点摘要 JSON（防孤儿基准）")
    p.add_argument("--index-report", required=True, help="主索引时效校验留痕（§11 核对）")
    p.add_argument("--tr-func-glob", required=True, help="TR FUNC 分文件 glob")
    p.add_argument("--tr-nfr-glob", required=True, help="TR NFR 分文件 glob")
    p.add_argument("--tr-if-glob", required=True, help="TR IF 分文件 glob")
    p.add_argument("--tr-id-pattern", required=True, help="TR-ID 正则（§0.6）")
    p.add_argument("--tc-id-pattern", required=True, help="TC-ID 正则（§0.7）")
    p.add_argument("--verifies-field", required=True, help="Meta verifies 字段名")
    p.add_argument("--sr-prefix", required=True, help="防悬挂禁令前缀")
    p.add_argument("--archive-exclude", required=True, help="扫描排除路径（fresh 归档区）")
    p.add_argument("--out", required=True, help="门控留痕 JSON 输出路径")
    p.add_argument("--json", action="store_true", help="stdout JSON 计数")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    return gate(tc_dir=a.tc_dir, tr_dir=a.tr_dir, inventory=a.inventory,
                index_report=a.index_report,
                tr_func_glob=a.tr_func_glob, tr_nfr_glob=a.tr_nfr_glob, tr_if_glob=a.tr_if_glob,
                tr_id_pattern=a.tr_id_pattern, tc_id_pattern=a.tc_id_pattern,
                verifies_field=a.verifies_field, sr_prefix=a.sr_prefix,
                archive_exclude=a.archive_exclude, out=a.out)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
