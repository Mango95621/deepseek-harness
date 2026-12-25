#!/usr/bin/env python3
# strategies/brief/consolidated/run.py
"""consolidated 策略（provides: brief）—— SYS.3 上游门禁 + 输入盘点 + briefing pack 生成。

旧 scan_sys.py（gate / binding-check 子命令，stdlib）按 sys-arch 侧需要收编于此
（**与 sys-analysis 共用件，主会话统一归位**）；旧 Step 3 prepare 盘点 + Step 4 brief-gen
合并为本 run.py 三段确定性判定：

  --mode gate     上游前置条件检查（旧 scan_sys.py gate）：sys-req 存在 / review-sys-analysis
                  verdict 通过 / 无 blocking CLQ / binding 存在性（缺失仅警告）。
                  rc 语义：0=PASS；1=FAIL（issues 即停步原因，不得带病备料）；2=WARNING（binding 缺失）。
  --mode binding  Binding 时效性检测（旧 scan_sys.py binding-check，advisory）：
                  parsed/sys/index.yaml 比 binding 新 → rc=1 过期警告（不阻塞，随步携带）。
  --mode brief    生成 Worker briefing pack（对齐 Worker 输入项 I1~I9）：
                  spec_id 唯一来源 = project/config/yxspec.json；SR 总数/分类统计（从 sys-req §1.1 动态读取）；
                  CLQ Matrix（*-ANSWERED 优先回退任意匹配）；锚点模板发现（*-anchor-template.yaml，
                  多命中时优先 anchor_prefix 前缀）；Binding / baselines 文件清点。
                  rc 语义：0=brief 落盘；1=硬输入缺失（sys-req/CLQ/锚点模板）；2=WARNING。

输出协议：stdout JSON（{"ok": bool, "stats": {...}, "issues": [...]}）。
自包含仅 stdlib；路径/阈值全部 argparse required（探测型可选收 strategy.yaml config）。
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

# 人工签认终版文件名后缀（约定源：review 命令 signoff-verify 策略 strategy.yaml
# ::config.signoff_suffix = "-signoff.md"；两文件制 = plain 预审报告 + 人工签认终版）
SIGNOFF_SUFFIX = "-signoff.md"

# 旧 gate 的 blocking CLQ 关闭态词表（魔法值剥到模块常量并注释来源：旧 scan_sys gate 口径）
CLQ_CLOSED_WORDS = ("answered", "closed", "resolved", "dismissed", "skipped")
# briefing pack 头部（frontmatter）——给 arch-spawn 的 Worker 机械读取
BRIEF_FIELDS = ("spec_id", "generated_at", "worker_role", "inputs", "binding_warning", "retry_note")


def _read(p: str) -> str:
    with open(p, "r", encoding="utf-8", errors="replace") as f:
        return f.read()


def _posix(p: str) -> str:
    """统一 posix 斜杠（产物/注入路径一律仓相对 posix，Windows 反斜杠不外泄）。"""
    return str(p).replace("\\", "/")


def _resolve_sys_req(spec_id: str, sys_req_dir: str) -> tuple[str | None, list[str]]:
    """sys-req-{spec_id}.md 命中：先按 spec_id 精确，再按目录 glob 兜底（旧 gate 口径）。"""
    exact = os.path.join(sys_req_dir, f"sys-req-{spec_id}.md")
    if os.path.exists(exact):
        return exact, []
    hits = [f for f in sorted(glob.glob(os.path.join(sys_req_dir, "sys-req-*.md")))
            if ".bak" not in f]
    if len(hits) == 1:
        return hits[0], [f"spec_id={spec_id} 未精确命中 sys-req，目录唯一匹配回退: {os.path.basename(hits[0])}"]
    if hits:
        return hits[-1], [f"sys-req 多候选（{len(hits)}），取最新: {os.path.basename(hits[-1])}——请核对 spec_id"]
    return None, []


def _review_verdict(review_files: list[str], passed_words: list[str],
                    blocking_words: list[str]) -> tuple[bool, str, list[str]]:
    """上游审查判定：取最新一份 review-sys-analysis-*，提取 verdict——final_verdict 机器行
    （REPORT/SIGNOFF 头部）优先，旧版报告回落审查结论表格行。无报告 = 通过（旧 gate 口径：
    审查可跳过）。verdict 等于阻塞词或（可解析但）不在通过词表 → 不过。阻塞词只比对 verdict
    值本身，禁止全文扫——报告模板的枚举说明含 rejected 字样，全文扫会把 approved 报告误杀。
    两文件制（plain 报告 + -signoff 人工签认终版）时优先取 signoff——sorted()[-1] 会因
    '.'(0x2E) > '-'(0x2D) 取到过时的 plain 报告，人工改判会被 AI 预审版掩盖。"""
    if not review_files:
        return True, "skipped", []
    signoffs = [f for f in review_files if os.path.basename(f).endswith(SIGNOFF_SUFFIX)]
    latest = sorted(signoffs or review_files)[-1]
    text = _read(latest)
    m = (re.search(r"(?m)^\s*(?:final_verdict|verdict)\s*[:：=]\s*([A-Za-z_-]+)", text)
         or re.search(r"(?m)^\|\s*\**(?:AI\s*)?审查结论\**\s*\|\s*\**([A-Za-z]+)\**", text))
    verdict = m.group(1).strip().lower() if m else "unknown"
    for w in blocking_words:
        if w.lower() == verdict:
            return False, verdict, [f"审查 verdict 命中阻塞判定 {w!r}: {os.path.basename(latest)}"]
    if verdict != "unknown" and not any(w.lower() in verdict for w in passed_words):
        return False, verdict, [f"审查 verdict={verdict!r} 不在通过词表: {os.path.basename(latest)}"]
    return True, verdict or "passed", []


def _clq_stats(clq_dir: str) -> dict:
    """CLQ Matrix 盘点：*-ANSWERED 优先，回退任意匹配；统计回答状态。"""
    files = [f for f in sorted(glob.glob(os.path.join(clq_dir, "clq-sys-matrix-*.md")))
             if ".bak" not in f]
    answered = [f for f in files if "-answered" in os.path.basename(f).lower()]
    picked = answered[-1] if answered else (files[-1] if files else None)
    stats = {"clq_matrix": "found" if picked else "not_found",
             "clq_matrix_file": os.path.basename(picked) if picked else "",
             "clq_answered_variant": bool(answered), "clq_total_files": len(files)}
    if picked:
        text = _read(picked)
        stats["clq_items_total"] = len(re.findall(r"(?m)^###\s*CLQ-", text))
        m = re.search(r"(?m)^answer_status:\s*\n\s*answered\s*[:：]\s*(\d+)", text)
        answered_n = int(m.group(1)) if m else len(re.findall(r"(?mi)^\s*\**回答\**\s*[:：]", text))
        stats["clq_items_answered"] = answered_n
    return stats


def cmd_gate(spec_config: str, sys_req_dir: str, clq_dir: str, binding: str,
             review_globs: list[str], passed_words: list[str],
             blocking_words: list[str]) -> tuple[dict, int]:
    result: dict = {"ok": True, "stats": {}, "issues": []}
    spec_id = "unknown"
    try:
        spec_id = json.loads(_read(spec_config)).get("spec_id", "unknown")
    except (OSError, json.JSONDecodeError) as e:
        result["issues"].append(f"yxspec.json 读取失败（按 unknown 兜底，禁止臆造）: {e}")
    result["stats"]["spec_id"] = spec_id

    sys_req, notes = _resolve_sys_req(spec_id, sys_req_dir)
    result["issues"].extend(notes)
    if not sys_req:
        result["ok"] = False
        result["issues"].append("sys-req-{spec_id}.md 不存在，请先执行上游 SYS.2（yxspec:sys-analysis）")
        return result, 1
    result["stats"]["sys_req"] = os.path.basename(sys_req)

    review_files: list[str] = []
    for g in review_globs:
        review_files.extend(f for f in glob.glob(g) if ".bak" not in f)
    ok, verdict, rv_issues = _review_verdict(review_files, passed_words, blocking_words)
    result["stats"]["review_verdict"] = verdict
    result["stats"]["review_found"] = bool(review_files)
    result["issues"].extend(rv_issues)
    if not ok:
        result["ok"] = False
        return result, 1

    clq = _clq_stats(clq_dir)
    result["stats"].update(clq)
    if clq["clq_matrix"] != "found":
        # CLQ Matrix 缺席降级（advisory 不阻塞，rc=2）：对齐 SYS.2「矩阵缺席=无 SYS 澄清，跳过」先例——
        # SYS 侧澄清从未生成的场景下，Worker 凭 sys-req/锚点模板降级作业并标 [CLQ-MISSING]
        # （CLQ 决策类章节降级 [TBD-HUMAN-REVIEW]），brief 如实记 clq_matrix: missing
        result["issues"].append("CLQ Matrix 缺失（clq-sys-matrix-*.md）——SYS 侧澄清缺席，降级继续："
                                "按无 SYS 澄清作业，Worker 标 [CLQ-MISSING]")
        result["stats"]["clq_degraded"] = True

    result["stats"]["binding"] = "ok" if os.path.exists(binding) else "missing"
    if result["stats"]["binding"] == "missing":
        # 旧 gate 口径：binding 缺失非阻塞，仅警告（rc=2）
        result["issues"].append("sys-baseline-binding.md 不存在，建议执行 yxspec:sys-clarify 的 gen-binding（警告不阻塞）")
    if clq["clq_matrix"] != "found" or result["stats"]["binding"] == "missing":
        return result, 2
    return result, 0


def cmd_binding(spec_config: str, binding: str, parsed_index: str) -> tuple[dict, int]:
    """旧 scan_sys.py binding-check（advisory）：index.yaml 比 binding 新 → 过期警告。"""
    result: dict = {"ok": True, "stats": {}, "issues": []}
    if not os.path.exists(binding):
        result["stats"]["binding"] = "missing"
        return result, 0
    result["stats"]["binding"] = "ok"
    if not os.path.exists(parsed_index):
        result["stats"]["index_yaml"] = "missing"
        return result, 0
    b_mt, i_mt = os.path.getmtime(binding), os.path.getmtime(parsed_index)
    result["stats"]["binding_mtime"] = int(b_mt)
    result["stats"]["index_mtime"] = int(i_mt)
    if i_mt > b_mt:
        result["issues"].append("parsed/sys/index.yaml 比 sys-baseline-binding.md 更新，binding 可能过期，"
                                "建议重跑 yxspec:sys-clarify gen-binding（advisory 不阻塞）")
        return result, 1
    return result, 0


def _sr_stats(sys_req: str) -> dict:
    """SR 统计：总数 + 按分类读取（SR 记录为 `#### SYS-{CLASS}-{NNNN}` 标题式；分类名从 ID 前缀
    动态读取，禁止预设 F/P/H/M/T/R——分类随文档实际 ID 前缀变化）。"""
    text = _read(sys_req)
    headings = list(re.finditer(r"(?m)^####\s*SYS-([A-Z]+)-(\d{4,6})\b", text))
    if headings:
        types: dict[str, int] = {}
        for m in headings:
            types[m.group(1)] = types.get(m.group(1), 0) + 1
        return {"sr_total": len(headings), "sr_types": types}
    # 兜底：表行式 `| SYS-{CLASS}-{NNNN} |`（旧格式兼容）
    types = {}
    for m in re.finditer(r"(?m)^\|\s*SYS-([A-Z]+)-(\d{4,6})\b", text):
        types[m.group(1)] = types.get(m.group(1), 0) + 1
    return {"sr_total": sum(types.values()), "sr_types": types}


def cmd_brief(spec_config: str, sys_req_dir: str, clq_dir: str, baselines_dir: str,
              binding: str, arch_template: str, aq_rules: str, out: str,
              passed_words: list[str], blocking_words: list[str],
              review_globs: list[str], anchor_dirs: list[str] | None = None,
              parsed_index: str = "", anchor_prefix: str = "") -> tuple[dict, int]:
    result: dict = {"ok": True, "stats": {}, "issues": []}
    spec_id = json.loads(_read(spec_config)).get("spec_id", "unknown")
    sys_req, notes = _resolve_sys_req(spec_id, sys_req_dir)
    result["issues"].extend(notes)
    if not sys_req:
        result["ok"] = False
        result["issues"].append("briefing pack 硬输入缺失：sys-req（先跑 --mode gate）")
        return result, 1

    clq = _clq_stats(clq_dir)
    sr = _sr_stats(sys_req)

    # 锚点模板发现（对齐 Worker I3：目录自上而下 = 产品 project/config/anchor-templates → 命令默认回退；
    # 首个有 *-anchor-template.yaml 的目录生效，同目录内多命中时优先 anchor_prefix 前缀）
    anchor = ""
    pref = (anchor_prefix or "").strip()
    for d in (anchor_dirs or []):
        if not (d and Path(d).is_dir()):
            continue
        hits = [f for f in sorted(glob.glob(os.path.join(d, "*-anchor-template.yaml")))
                if ".bak" not in f and not os.path.basename(f).startswith("_")]
        if hits:
            anchor = next((f for f in hits if pref and os.path.basename(f).startswith(pref)), hits[0])
            break
    if not anchor:
        dirs_txt = ' / '.join(x for x in (anchor_dirs or []) if x) or '未传 --anchor-dir'
        result["ok"] = False
        result["issues"].append(f"锚点模板缺失（{dirs_txt}/*-anchor-template.yaml）——Worker I3 硬门禁")
        return result, 1

    baseline_files = sorted(glob.glob(os.path.join(baselines_dir, "**", "*"), recursive=True))
    baseline_files = [f for f in baseline_files if os.path.isfile(f) and ".bak" not in f]

    binding_ok = os.path.exists(binding)
    review_files: list[str] = []
    for g in review_globs:
        review_files.extend(f for f in glob.glob(g) if ".bak" not in f)
    _, verdict, _ = _review_verdict(review_files, passed_words, blocking_words)

    # 时效性（advisory）随步携带进 brief——旧 Step 4 `binding-check` rc=1 的警告必须并入
    # `binding_warning` 字段（源 L218「记录警告进 binding_warning」+ L231 Step 7 汇总）。
    # 修复：旧实现恒传 parsed_index="" → 时效性判定恒 missing → 过期警告被静默吞掉。
    b_rc, _ = cmd_binding(spec_config, binding, parsed_index or "")
    binding_warning = "；".join(b_rc["issues"]) if b_rc["issues"] else ""
    if not binding_ok:
        binding_warning = (binding_warning + "；" if binding_warning else "") + "BINDING-MISSING（Worker 回退 baselines/ 直接读取）"

    stats = {
        "spec_id": spec_id, "sys_req": os.path.basename(sys_req),
        "review_verdict": verdict, **sr, **clq,
        "anchor_template": os.path.basename(anchor),
        "baseline_count": len(baseline_files),
        "binding": "ok" if binding_ok else "missing",
        "arch_template": os.path.basename(arch_template),
    }
    result["stats"] = stats

    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    lines = [
        "---",
        f"spec_id: {spec_id}",
        f"generated_at: {now}",
        "worker_role: sys-arch-worker",
        f"sr_total: {sr['sr_total']}",
        f"clq_matrix: {stats['clq_matrix_file'] or 'missing'}",
        f"clq_answered_variant: {str(stats['clq_answered_variant']).lower()}",
        f"binding: {'ok' if binding_ok else 'missing'}",
        f"anchor_template: {os.path.basename(anchor)}",
        f"baseline_count: {len(baseline_files)}",
        f'binding_warning: "{binding_warning}"',
        "retry_note: RED 回退 ≤3 轮，超过 escalated 停步人工",
        "---",
        "",
        "# SYS.3 Worker Briefing Pack（brief-gen 产物 · arch-spawn 派发输入）",
        "",
        "> 本文件由 brief-gen 策略 run.py 生成；字段对齐 Worker 输入项 I1~I9。",
        "> Worker 派发时本文件路径作为 run_parameters.brief 注入，具体路径以注入值为准。",
        "",
        "## I1 SYS-REQ",
        f"- 路径: `{_posix(sys_req)}`（{sr['sr_total']} 条 SR；分类: "
        + (", ".join(f"{k}×{v}" for k, v in sorted(sr["sr_types"].items())) or "见文档 §1.1") + "）",
        "",
        "## I2 CLQ-Matrix SYS.3 视图",
        f"- 文件: `{clq['clq_matrix_file'] or 'missing'}`（回答变体: {stats['clq_answered_variant']}；"
        f"条目: {stats.get('clq_items_total', '-')} / 已答: {stats.get('clq_items_answered', '-')}）",
        "- 未回答项 → 使用 NOTIONAL 默认值 + 标注 `[TBD-HUMAN-REVIEW]`（不阻塞）",
        "",
        "## I3 锚点模板",
        f"- 文件: `{_posix(anchor)}`（产品目录优先发现，同目录内多命中时优先 anchor_prefix 前缀）",
        "- 禁止回退到发现目录之外的锚点目录",
        "",
        "## I4 BASELINE-BINDING",
        f"- 文件: `{_posix(binding)}`（{'可用' if binding_ok else '缺失——回退 baselines/ 直接读取，标 [BINDING-MISSING]'}）",
        "",
        f"## I5~I9 baselines/（{len(baseline_files)} 个文件）",
    ]
    lines += [f"- `{_posix(f)}`" for f in baseline_files[:40]]
    if len(baseline_files) > 40:
        lines.append(f"- …共 {len(baseline_files)} 个（其余见目录）")
    lines += [
        "",
        "## 模板与质量门规则",
        f"- arch_template: `{arch_template}`",
        f"- aq_rules: `{aq_rules}`",
        "",
    ]
    out_p = Path(out)
    out_p.parent.mkdir(parents=True, exist_ok=True)
    out_p.write_text("\n".join(lines), encoding="utf-8")
    result["stats"]["brief"] = _posix(str(out_p))
    return result, (2 if (not binding_ok or b_rc["issues"]) else 0)


def build_parser():
    ap = argparse.ArgumentParser(description="SYS.3 brief-gen：上游门禁 + 输入盘点 + briefing pack")
    ap.add_argument("--mode", required=True, choices=["gate", "binding", "brief"])
    ap.add_argument("--spec-config", required=True, help="yxspec.json 路径（spec_id 唯一来源）")
    ap.add_argument("--sys-req-dir", default=None, help="sys-req 所在目录（gate/brief 必填）")
    ap.add_argument("--clq-dir", default=None, help="CLQ Matrix 目录（gate/brief 必填）")
    ap.add_argument("--baselines-dir", default=None, help="基线目录（--mode brief 必填）")
    ap.add_argument("--anchor-prefix", default="", help="锚点模板文件名偏好前缀（空=字典序首个）")
    ap.add_argument("--anchor-dir", action="append", dest="anchor_dirs", default=None,
                    help="锚点模板发现目录（--mode brief 必填；可重复：产品 project/config/anchor-templates 优先，arch-spawn cell 命令默认回退）")
    ap.add_argument("--binding", default=None, help="sys-baseline-binding.md 路径（advisory 输入）")
    ap.add_argument("--arch-template", default=None, help="sys-arch.md.tpl 路径（--mode brief 必填）")
    ap.add_argument("--aq-rules", default=None, help="SYS-AQ-rules.yaml 路径（--mode brief 必填）")
    ap.add_argument("--parsed-index", default=None, help="parsed/sys/index.yaml（--mode binding 时效性比对源；缺失跳过）")
    ap.add_argument("--out", default=None, help="briefing pack 输出路径（--mode brief 必填）")
    ap.add_argument("--review-glob", action="append", default=[],
                    help="上游审查报告 glob（可重复；缺省 = 审查跳过）")
    ap.add_argument("--review-passed-words", default="passed,approved,conditional,通过,通过（带条件）,附条件",
                    help="审查 verdict 通过词表（逗号分隔；approved/conditional 均视为可路由——sys-arch 路由条件）")
    ap.add_argument("--review-blocking-words", default="rejected,blocked,驳回,不通过",
                    help="审查 verdict 阻塞词表（逗号分隔）")
    ap.add_argument("--json", action="store_true",
                    help="输出 JSON（本 run.py 恒为 JSON 输出；旗标仅为 ledger 抄数调用习惯保留）")
    return ap


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    passed_words = [w.strip() for w in args.review_passed_words.split(",") if w.strip()]
    blocking_words = [w.strip() for w in args.review_blocking_words.split(",") if w.strip()]
    review_globs = list(args.review_glob or [])
    if args.mode == "binding":
        result, rc = cmd_binding(args.spec_config, args.binding or "",
                                 args.parsed_index or "")
    elif args.mode == "gate":
        missing = [a for a, v in (("sys-req-dir", args.sys_req_dir),
                                  ("clq-dir", args.clq_dir)) if not v]
        if missing:
            print(json.dumps({"ok": False,
                              "error": f"--mode gate 缺必填参数: {missing}"},
                             ensure_ascii=False), file=sys.stderr)
            return 2
        result, rc = cmd_gate(args.spec_config, args.sys_req_dir, args.clq_dir,
                              args.binding or "", review_globs, passed_words, blocking_words)
    else:
        missing = [a for a, v in (("sys-req-dir", args.sys_req_dir),
                                  ("clq-dir", args.clq_dir),
                                  ("baselines-dir", args.baselines_dir),
                                  ("arch-template", args.arch_template),
                                  ("aq-rules", args.aq_rules),
                                  ("anchor-dir", args.anchor_dirs),
                                  ("out", args.out)) if not v]
        if missing:
            print(json.dumps({"ok": False,
                              "error": f"--mode brief 缺必填参数: {missing}"},
                             ensure_ascii=False), file=sys.stderr)
            return 2
        result, rc = cmd_brief(args.spec_config, args.sys_req_dir, args.clq_dir,
                               args.baselines_dir, args.binding or "",
                               args.arch_template, args.aq_rules, args.out,
                               passed_words, blocking_words, review_globs,
                               anchor_dirs=args.anchor_dirs,
                               parsed_index=args.parsed_index or "",
                               anchor_prefix=args.anchor_prefix)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
