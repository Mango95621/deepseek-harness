#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""ut_report.py — SWE.4 单元验证报告生成器（随包自研，UV-3）。

替代业务 workspace 缺失的 project/tests/reports/generate_report.py，供 report 步（旧 controller
Step 8）确定性消费。无包外脚本/模板依赖；只使用 stdlib。旧单体随包 `scripts/ut_report.py` 逐字收编
（仅模板路径改指本 cell `templates/ts-ut.md.tpl`，即旧包 `templates/ts-ut.md.tpl`）。

数据契约（编排器在 build-coverage-gate 步结束后写入，cwd = 业务 workspace root）：
  <WS>/project/tests/reports/coverage/mod-{nnn}-result.json
    { "module_id": "MOD-{NNN}", "module_name": ..., "nnn": ...,
      "effective_test_scope": "full|changed-api-lite", "status": "done|failed|blocked",
      "self_check": "passed|failed", "test_count": N, "tests_passed": N, "tests_failed": N,
      "coverage_gate": "PASS|gap|skipped", "coverage_skipped_reason": "",
      "line_threshold": 80, "branch_threshold": 70,
      "module_info_path": "project/tests/reports/coverage/{module_name}.module.info",
      "trace_yml_path": "project/tests/reports/traceability/mod-{nnn}_trace.yml",
      "has_gap_report": false, "has_unreachable_report": false,
      "fallback_to_full_reason": "" }

模式：
  python3 ut_report.py --module MOD-{NNN} [--build-dir <dir>]
      → 生成 <WS>/project/tests/reports/sw-ut-mod-{nnn}.md
  python3 ut_report.py --summary --spec-id <SUMMARY_BASE_ID>
      → 聚合全部 mod-*-result.json + coverage *.module.info，按随 cell templates/ts-ut.md.tpl
        结构填充，生成 <WS>/project/specs/<SUMMARY_BASE_ID>.md

退出码：0 成功；1 运行错误；2 必需数据缺失（编排器记 blocker，不合成成功）；3 参数错误。
"""
import argparse
import json
import re
import sys
from datetime import datetime
from pathlib import Path

WS = Path.cwd()
REPORTS = WS / "project" / "tests" / "reports"
COVERAGE = REPORTS / "coverage"
SPECS = WS / "project" / "specs"
PKG_SCRIPTS = Path(__file__).resolve().parent
PKG_TEMPLATES = PKG_SCRIPTS.parent / "templates"
TS_UT_TPL = PKG_TEMPLATES / "ts-ut.md.tpl"


def _err(msg):
    sys.stderr.write(f"[ut_report] {msg}\n")


def now_str(fmt="%Y-%m-%d %H:%M:%S"):
    return datetime.now().strftime(fmt)


def module_number(module_id):
    """MOD-020 -> '020'；MOD7 -> '007'（source 编号连续三字段，按 module_id 数字段原样）。"""
    m = re.search(r"(\d+)$", module_id or "")
    if not m:
        raise ValueError(f"cannot derive module number from module_id {module_id!r}")
    return m.group(1)


def result_json_path(module_id):
    return COVERAGE / ("mod-%s-result.json" % module_number(module_id))


def parse_lcov(info_path):
    """Parse lcov module.info → dict(total,hit) for lines/functions/branches + uncovered funcs."""
    out = {"lines": [0, 0], "functions": [0, 0], "branches": [0, 0], "uncovered_functions": []}
    if not info_path.exists():
        return None
    for line in info_path.read_text(encoding="utf-8-sig", errors="replace").splitlines():
        s = line.strip()
        if s.startswith("LF:"):
            out["lines"][0] += int(s[3:])
        elif s.startswith("LH:"):
            out["lines"][1] += int(s[3:])
        elif s.startswith("FNF:"):
            out["functions"][0] += int(s[4:])
        elif s.startswith("FNH:"):
            out["functions"][1] += int(s[4:])
        elif s.startswith("BRF:"):
            out["branches"][0] += int(s[4:])
        elif s.startswith("BRH:"):
            out["branches"][1] += int(s[4:])
        elif s.startswith("FNDA:"):
            count, name = s[5:].split(",", 1)
            if count == "0":
                out["uncovered_functions"].append(name)
    return out


def pct(hit, total):
    return round(100.0 * hit / total, 2) if total else None


def load_result(module_id):
    p = result_json_path(module_id)
    if not p.exists():
        raise FileNotFoundError(p)
    return json.loads(p.read_text(encoding="utf-8-sig"))


def _render_md_report(r, cov, cov_path):
    mnum = module_number(r["module_id"])
    scope = r.get("effective_test_scope", "unknown")
    lines = []
    a = lines.append
    a("# sw-ut-mod-{}.md — {} 模块单元测试报告 (SWE.4)".format(mnum, r["module_name"]))
    a("")
    a("| 项目 | 值 |")
    a("|------|-----|")
    a("| 模块 | {} ({}) |".format(r["module_id"], r["module_name"]))
    a("| 测试范围 | {} |".format(scope))
    a("| 模块状态 | {} |".format(r.get("status", "-")))
    a("| worker self_check | {} |".format(r.get("self_check", "-")))
    a("| 用例数 | {}（通过 {} / 失败 {}） |".format(r.get("test_count", "-"), r.get("tests_passed", "-"), r.get("tests_failed", "-")))
    a("| coverage gate | {} |".format(r.get("coverage_gate", "-")))
    if r.get("coverage_skipped_reason"):
        a("| coverage 跳过原因 | {} |".format(r["coverage_skipped_reason"]))
    if r.get("fallback_to_full_reason"):
        a("| fallback_to_full | {} |".format(r["fallback_to_full_reason"]))
    a("")
    a("## 覆盖率汇总")
    a("")
    if cov is None:
        a("> 覆盖率数据缺失（{} 不存在或 --skip-coverage）。".format(cov_path or "module.info"))
    else:
        a("| 维度 | 命中 | 总量 | 覆盖率 | 门槛 | 达标 |")
        a("|------|------|------|--------|------|------|")
        lt = int(r.get("line_threshold", 80) or 80)
        bt = int(r.get("branch_threshold", 70) or 70)
        ltotal, lhit = cov["lines"]
        ftotal, fhit = cov["functions"]
        btotal, bhit = cov["branches"]
        lp = pct(lhit, ltotal)
        fp = pct(fhit, ftotal)
        bp = pct(bhit, btotal)
        a("| 行 | {} | {} | {}% | >= {}% | {} |".format(lhit, ltotal, lp if lp is not None else "-", lt, "✅" if (lp is not None and lp >= lt) else "❌/N/A"))
        a("| 函数 | {} | {} | {}% | 信息项 | {} |".format(fhit, ftotal, fp if fp is not None else "-", "✅" if ftotal == 0 or fhit == ftotal else "⚠"))
        a("| 分支 | {} | {} | {}% | >= {}% | {} |".format(bhit, btotal, bp if bp is not None else "-", bt, "✅" if (bp is not None and btotal > 0 and bp >= bt) else "N/A" if btotal == 0 else "❌"))
        if cov["uncovered_functions"]:
            a("")
            a("未覆盖函数（N/A/waiver 需在 gap/unreachable 中说明）：{}".format("、".join(cov["uncovered_functions"])))
    a("")
    a("## 数据文件")
    a("")
    a("| 文件 | 路径 |")
    a("|------|------|")
    if r.get("module_info_path"):
        a("| 模块覆盖率 | `{}` |".format(r["module_info_path"]))
    if r.get("trace_yml_path"):
        a("| 追溯映射 | `{}` |".format(r["trace_yml_path"]))
    if r.get("has_gap_report"):
        a("| 覆盖率缺口矩阵 | `project/tests/reports/coverage/{}-gap.md` |".format(r["module_name"]))
    if r.get("has_unreachable_report"):
        a("| 不可达分支分析 | `project/tests/reports/coverage/{}-unreachable-analysis.md` |".format(r["module_name"]))
    a("")
    a("## 追溯与说明")
    a("")
    a("- 每条非 N/A 用例追溯见 `{}`；per-case 执行结果以 ctest 输出为准。".format(r.get("trace_yml_path", "trace.yml")))
    a("- 本报告由随 cell `scripts/ut_report.py` 确定性生成（UV-3），覆盖数据源为 lcov module.info。")
    return "\n".join(lines) + "\n"


def cmd_module(args):
    r = load_result(args.module)
    mnum = module_number(r["module_id"])
    info_p = WS / r["module_info_path"] if r.get("module_info_path") else COVERAGE / ("%s.module.info" % r["module_name"])
    cov = parse_lcov(info_p) if (not r.get("coverage_gate") or r.get("coverage_gate") != "skipped") else None
    text = _render_md_report(r, cov, r.get("module_info_path"))
    out = REPORTS / ("sw-ut-mod-{}.md".format(mnum))
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(text, encoding="utf-8")
    sys.stdout.write("module report written: {}\n".format(out))
    return 0


def _tpl_meta():
    meta = {
        "{{PROJECT_NAME}}": "待确认",
        "{{VERSION}}": "待确认",
        "{{AUTHOR}}": "待确认",
        "{{PARENT_ID}}": "N/A（SW-DDD 已废弃；追溯以 SW-ARCH/SW-IF/SW-SRS 为准）",
    }
    cfg = WS / "project" / "product" / "product.yaml"
    if cfg.exists():
        try:
            # 仅取 spec_id / 产品名两字段，避免为一条元数据引入 yaml 依赖
            for raw in cfg.read_text(encoding="utf-8-sig", errors="replace").splitlines():
                m = re.match(r"^\s*(spec_id|product_name|project_name)\s*:\s*(.+?)\s*$", raw)
                if not m:
                    continue
                val = m.group(2).strip().strip('"').strip("'")
                if m.group(1) == "spec_id" and val:
                    meta["{{VERSION}}"] = val
                elif val:
                    meta["{{PROJECT_NAME}}"] = val
        except Exception as e:  # pragma: no cover - defensive
            _err("config read warning: %s" % e)
    return meta


def _all_results():
    files = sorted(COVERAGE.glob("mod-*-result.json"))
    return [json.loads(f.read_text(encoding="utf-8-sig")) for f in files]


def _summary_cells(results, cov_map):
    """Aggregate per-module rows for template §5.2 / §5.4 / §7."""
    rows52, rows54, rows7 = [], [], []
    for r in results:
        mname = r["module_name"]
        mnum = module_number(r["module_id"])
        cov = cov_map.get(mnum) or cov_map.get(mname)
        info_rel = r.get("module_info_path") or ("project/tests/reports/coverage/%s.module.info" % mname)
        lt = int(r.get("line_threshold", 80) or 80)
        bt = int(r.get("branch_threshold", 70) or 70)
        if cov:
            ltotal, lhit = cov["lines"]; ftotal, fhit = cov["functions"]; btotal, bhit = cov["branches"]
            lp = pct(lhit, ltotal); fp = pct(fhit, ftotal); bp = pct(bhit, btotal)
            ok = "✅" if (lp is not None and lp >= lt and (btotal == 0 or (bp is not None and bp >= bt))) else "❌"
            rows52.append("| {} | {} | >= {}% | {}% | >= {}% | {}% | {}% | `{}` | {} |".format(
                r["module_id"], mname, lt, lp if lp is not None else "-", bt,
                bp if bp is not None else "-", fp if fp is not None else "-", info_rel, ok))
            rows54.append("| {} | test_{} | {} | `{}` | `{}` | lines {}% / funcs {}% / branches {}% |".format(
                r["module_id"], mname, "passed" if r.get("tests_failed", 0) == 0 else "failed",
                r.get("module_info_path") or "-", info_rel, lp if lp is not None else "-",
                fp if fp is not None else "-", bp if bp is not None else "-"))
        else:
            rows52.append("| {} | {} | >= {}% | 待确认 | >= {}% | 待确认 | 待确认 | `{}` | ⏳ |".format(r["module_id"], mname, lt, bt, info_rel))
            rows54.append("| {} | test_{} | 待确认 | - | - | coverage 数据缺失（--skip-coverage） |".format(r["module_id"], mname))
        rows7.append("| {} | {}-UT-{} 全部用例 | 单元测试 | ✅已覆盖 |".format(r["module_id"], r["module_id"], mname))
    return rows52, rows54, rows7


def cmd_summary(args):
    results = _all_results()
    if not results:
        _err("no mod-*-result.json under %s — run the build-coverage-gate step first" % COVERAGE)
        return 2
    cov_map = {}
    for r in results:
        mname = r["module_name"]
        p = WS / r["module_info_path"] if r.get("module_info_path") else COVERAGE / ("%s.module.info" % mname)
        c = parse_lcov(p)
        if c:
            cov_map[mname] = c
            cov_map[module_number(r["module_id"])] = c
    if not TS_UT_TPL.exists():
        _err("template missing: %s" % TS_UT_TPL)
        return 1
    tpl = TS_UT_TPL.read_text(encoding="utf-8")
    base = args.spec_id
    meta = _tpl_meta()
    tpl = tpl.replace("{{SPEC_ID}}", base)
    for k, v in meta.items():
        tpl = tpl.replace(k, v)
    dt_day = datetime.now().strftime("%Y%m%d %H:%M:%S")
    tpl = tpl.replace("{{DATETIME:YYYYMMDD hh:mm:ss}}", dt_day)
    tpl = re.sub(r"\{\{DATETIME:[^}]*\}\}", dt_day, tpl)
    total = sum(int(r.get("test_count", 0) or 0) for r in results)
    passed = sum(int(r.get("tests_passed", 0) or 0) for r in results)
    failed = sum(int(r.get("tests_failed", 0) or 0) for r in results)
    # §5.1 execution stats
    tpl = tpl.replace("<!-- AI_FILL -->", "待确认")
    tpl = tpl.replace("<!-- AI_FILL: 计划用例总数 -->", str(total))
    tpl = tpl.replace("<!-- AI_FILL -->%", "待确认%")
    rows52, rows54, rows7 = _summary_cells(results, cov_map)
    rows4 = []
    rows6 = []
    for r in results:
        mnum = module_number(r["module_id"])
        rows4.append("| {} 全部用例（{} 条） | {} | 单元验证（{}） | 见 trace.yml / brief | 见 sw-ut-mod-{}.md | 见场景矩阵 | 通过 {} / 失败 {} | {} |".format(
            r["module_id"], r.get("test_count", "-"), r["module_name"], r.get("effective_test_scope", "-"),
            mnum, r.get("tests_passed", "-"), r.get("tests_failed", "-"),
            "done" if int(r.get("tests_failed", 0) or 0) == 0 else "blocked"))
        if int(r.get("tests_failed", 0) or 0) > 0:
            rows6.append("| {} UT 失败 | 关联 {} | 用例失败需补测/人工处理 | Major | {} | ut_report | Open | - |".format(
                r["module_id"], r["module_name"], now_str("%Y-%m-%d")))
    if not rows6:
        rows6.append("| - | - | 本批无失败用例记录 | - | - | - | - | - |")
    # 简单结构化替换：把模板内对应表格示例行（含未解析 {{...}} 的行）清掉（保持表头），并插入聚合行。
    tpl = _inject_rows(tpl, rows4, "## 4.")
    tpl = _inject_rows(tpl, rows6, "## 6.")
    tpl = _inject_rows(tpl, rows52, "### 5.2")
    tpl = _inject_rows(tpl, rows54, "### 5.4")
    tpl = _inject_rows(tpl, rows7, "## 7.")
    # 确定性守门：任何未解析模板 token 一律清空，避免 {{...}} 残余进交付物
    tpl = re.sub(r"\{\{[^{}]*\}\}", "", tpl)
    out = SPECS / ("{}.md".format(base))
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(tpl, encoding="utf-8")
    sys.stdout.write("TS-UT summary written: {}\n".format(out))
    return 0


def _inject_rows(tpl, rows, section_marker):
    """在指定 section 首个表格体：保留表头与分隔行，丢弃其后既有数据/示例行，插入 rows。

    状态机：0=普通 → 1=命中 section 标记（正常追加行，直至表头分隔行）→ 2=已追加分隔行
    （丢弃其后以 '|' 开头的既有数据行，遇空行或非表行时插入 rows）。

    section_marker 命中用**行首字面前缀**判定（旧实现用裸子串 `in`——`## 6.` 会误命中
    `## 7.`？不：子串方向相反，但 `## 4.` 会命中 `## 4.1`、`### 5.2` 会命中 `### 5.20`，
    且顺序错位时行会落到相邻节；改前缀后锚点唯一）。
    """
    lines = tpl.splitlines()
    out = []
    state = 0
    inserted = False
    marker = section_marker.rstrip()
    for line in lines:
        if not inserted and state == 0 and line.startswith(marker):
            state = 1
            out.append(line)
            continue
        if state == 1:
            if re.match(r"^\s*\|[\s:\-|]+\|\s*$", line):
                state = 2
                out.append(line)
            else:
                out.append(line)
            continue
        if state == 2:
            if line.strip() == "" or not line.lstrip().startswith("|"):
                for r_ in rows:
                    out.append(r_)
                inserted = True
                state = 0
                out.append(line)
                continue
            continue  # 丢弃既有数据/示例行
        out.append(line)
    if state == 2 and not inserted:
        # 表格体一直延伸到文件末尾（末尾无空行/非表行触发）→ 在此收口插入，不再误判「锚点未命中」
        out.extend(rows)
        inserted = True
    if not inserted:
        _err("warning: section %r table anchor not matched; rows appended at end" % section_marker)
        out.extend(rows)
    return "\n".join(out) + "\n"


def main(argv=None):
    ap = argparse.ArgumentParser(description="YXSpec SWE.4 单元验证报告生成器（随 cell）")
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--module", metavar="MOD-{NNN}", help="生成模块报告 sw-ut-mod-{nnn}.md")
    g.add_argument("--summary", action="store_true", help="生成 TS-UT 汇总规格")
    ap.add_argument("--build-dir", default="project/tests/.build/unit/build", help="(兼容 source 调用形态) 编译目录；本实现数据来自 result JSON + lcov module.info")
    ap.add_argument("--spec-id", metavar="BASE", help="--summary 模式：汇总规格文档 base id（不含 .md）")
    args = ap.parse_args(argv)
    try:
        if args.module:
            return cmd_module(args)
        if args.summary:
            if not args.spec_id:
                _err("--summary requires --spec-id")
                return 3
            return cmd_summary(args)
    except FileNotFoundError as e:
        _err("required data missing: %s" % e)
        return 2
    except Exception as e:  # noqa
        _err("error: %s" % e)
        return 1
    return 3


if __name__ == "__main__":
    sys.exit(main())
