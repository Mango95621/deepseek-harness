#!/usr/bin/env python3
# strategies/matrix/three-phase/run.py
"""three-phase 策略（provides: matrix）—— Matrix 序号分配 + role prompt 备料渲染 + 产物机械复核。

matrix 生成由 worker 完成（LD-027 盲派发：role prompt 经确定性机械渲染落盘 + sha256 交付，渲染产物
全文不经过主 agent 上下文；role prompt/规则随本 cell assets），本 run.py 承载三段确定性判定：
  --mode seq      断点续传判号：已 ANSWERED Matrix 在 → rc=3 自跳生成（节点幂等）；
                  否则分配下一 {yyyy}-{nnn} 序号（同目录现存序号递增，确定性）。
  --mode prepare  备料：机械渲染 role prompt 交付副本（锚点替换）→ 落 dispatch_root → 计 sha256，
                  回吐 prompt_file / prompt_sha256 / prompt_bytes 供派发 payload。
  --mode verify   机械复核 worker 自检结论：frontmatter 必填 / CLQ 计数 / phase_label 覆盖 /
                  deferred 一致（附录表数据行数 vs frontmatter 声明值，非"是整数即可"）
                  + 锚定率门（< gate → rc=4 [BATCH-ALERT]）。
rc 语义（verify）：0=全过；2=文件缺失/不可解析；3=自检项 fail（[MATRIX-SELFCHECK-FAIL]，退回 worker 重写）；
4=锚定率不足（[BATCH-ALERT]，阻塞发布）。
rc 语义（prepare）：0=交付副本已落盘且 hash 已计；2=输入缺失（role prompt/规则/渲染器）；3=锚点缺失
（渲染残留，不得带残留派发）。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

_HERE = Path(__file__).resolve().parent            # scripts/
_CELL = _HERE.parent                               # 本策略 cell（strategy.yaml 所在目录）
sys.path.insert(0, str(_HERE))                     # scripts/（模块随行，yxspec_common.py）
sys.path.insert(0, str(_HERE / "ops"))             # 打包态 scripts/ops（源码树无此目录，见 --renderer 处注记）；缺席时由上行 _HERE 兜住

from yxspec_common import emit  # noqa: E402

# 旧 worker prompt 固定的 frontmatter 必填字段（第 1 项自检的机械单源）
REQUIRED_FIELDS = ("matrix_id:", "generated_at:", "source_prd:", "binding_file:",
                   "total_clq:", "summary:", "deferred:")
# 锚定率魔法值不在此：--anchoring-gate 必传（required，无默认）——值取 <clarify_rules> §5
# value_source_anchoring.gate.pass 的百分数；降级常量 80 只在调用侧（prompts Step 4a 注释）出现。

# ── 锚点映射表（source 固定字面 → 本轮真值）单源；与 strategy.md「阶段 B」逐字对齐。
# 锚点 2 的值随本轮序号变化，故在此按 --matrix-seq 派生，不由调用方重复声明。
_ANCHOR_RULES = "templates/rules/clarify/sys-clarify-rules.yaml"
_ANCHOR_MATRIX_SAMPLE = "clq-sys-matrix-2026-001.md"



def _matrix_seq(name: str) -> tuple[str, str] | None:
    """clq-sys-matrix-YYYY-NNN[-ANSWERED…].md → (YYYY, NNN)；不匹配返回 None。"""
    m = re.match(r"^clq-sys-matrix-(\d{4})-(\d{3,})(?:-.*|\.)", name)
    if not m:
        return None
    return m.group(1), m.group(2)


def run_seq(matrix_dir: str, json_out: bool) -> int:
    d = Path(matrix_dir)
    if not d.is_dir():
        return emit({"ok": False, "error": "matrix_dir_missing", "matrix_dir": str(d),
                     "hint": f"mkdir -p {d} 后重跑"}, json_out, rc=2)
    answered, open_files = [], []
    for f in sorted(d.glob("clq-sys-matrix-*.md")):
        s = _matrix_seq(f.name)
        if s is None:
            continue
        (answered if "-answered" in f.name else open_files).append(f)
    if answered:
        latest = answered[-1]
        year, seq = _matrix_seq(latest.name)
        return emit({
            "ok": False,
            "stop": "matrix_already_answered",
            "answered_matrix": str(latest),
            "seq": f"{year}-{seq}",
            "hint": "已回答 Matrix 存在 → 本步自跳生成（断点续传）；--goto answer-import 进回收段",
        }, json_out, rc=3)
    if open_files:
        year, seq = _matrix_seq(open_files[-1].name)
        return emit({
            "ok": True, "seq": f"{year}-{seq}",
            "matrix_file": str(open_files[-1]),
            "resume": "existing_open_matrix",   # 未答矩阵已在（上轮停等未收）→ 续用同号不换
        }, json_out)
    # 全新：年份取当前年份，NNN 从 001 起（同目录无现存序号时）
    from datetime import datetime
    year = datetime.now().strftime("%Y")
    return emit({
        "ok": True, "seq": f"{year}-001",
        "matrix_file": str(d / f"clq-sys-matrix-{year}-001.md"),
        "resume": "new",
    }, json_out)


def _sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    h.update(p.read_bytes())
    return h.hexdigest()


def run_prepare(prompt: str, rules: str, matrix_seq: str, dispatch_root: str,
                renderer: str, json_out: bool) -> int:
    """备料：机械渲染 role prompt 交付副本 → 落 dispatch_root → 计 sha256（LD-027 盲派发）。

    渲染/落盘/计 hash 全部机械化（stdout 直接落盘），渲染产物全文不回吐——stdout 只给
    prompt_file / prompt_sha256 / prompt_bytes / replacements 计数，主 agent 据此发派发 payload。
    """
    prompt_p = Path(prompt)
    rules_p = Path(rules)
    if not prompt_p.is_file():
        return emit({"ok": False, "error": f"worker_prompt_missing: {prompt_p}"}, json_out, rc=2)
    if not rules_p.is_file():
        return emit({"ok": False, "error": f"rules_missing: {rules_p}"}, json_out, rc=2)
    # 渲染器按打包态布局落 scripts/ops/（strategy.yaml config.renderer 声明相对 cell 根的路径，此处归一为绝对）
    renderer_p = Path(renderer)
    if not renderer_p.is_absolute():
        renderer_p = _CELL / renderer_p
    if not renderer_p.is_file():
        return emit({"ok": False, "error": f"renderer_missing: {renderer_p}"}, json_out, rc=2)

    matrix_basename = f"clq-sys-matrix-{matrix_seq}.md"
    out_dir = Path(dispatch_root)
    out_dir.mkdir(parents=True, exist_ok=True)
    prompt_file = out_dir / f"sys-clarify-worker-{matrix_seq}.md"

    # 渲染器确定性：同参数重渲逐字节一致（哨兵通道 + 填值后不二次替换）→ 同 hash。
    # stdout = 渲染产物（直接落盘）；stderr = 一行诊断 JSON（replacements 计数，controller 唯一需要看的渲染信息）。
    proc = subprocess.run(
        [sys.executable, str(renderer_p),
         "--prompt", str(prompt_p),
         "--map", f"{_ANCHOR_RULES}={rules_p.resolve()}",
         "--map", f"{_ANCHOR_MATRIX_SAMPLE}={matrix_basename}",
         "--require", _ANCHOR_RULES,
         "--require", _ANCHOR_MATRIX_SAMPLE],
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
    if proc.returncode != 0:
        return emit({
            "ok": False,
            "stop": "prompt_render_failed" if proc.returncode != 3 else "required_anchor_missing",
            "renderer_rc": proc.returncode,
            "stderr": proc.stderr.decode("utf-8", errors="replace")[:500],
            "hint": "锚点缺失/渲染失败：不得带残留派发（修 worker_prompt 锚点字面或 --rules 路径后重跑）",
        }, json_out, rc=3 if proc.returncode == 3 else 2)

    prompt_file.write_bytes(proc.stdout)
    diag: dict = {}
    for line in proc.stderr.decode("utf-8", errors="replace").splitlines():
        line = line.strip()
        if line.startswith("{"):
            try:
                diag = json.loads(line)
            except ValueError:
                diag = {}
    return emit({
        "ok": True,
        "prompt_file": str(prompt_file.resolve()),
        "prompt_sha256": _sha256_file(prompt_file),
        "prompt_bytes": len(proc.stdout),
        "matrix_out": f"project/inputs/clarify/clq_sys/{matrix_basename}",
        "replacements": (diag.get("replacements") or {}),
        "channel": "spawn-file",
        "diagnostics": diag.get("ok"),
    }, json_out)


def _frontmatter(text: str) -> dict:
    m = re.match(r"(?s)^---\s*\n(.*?)\n---\s*\n", text)
    if not m:
        return {}
    fm: dict = {}
    for line in m.group(1).splitlines():
        km = re.match(r"^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$", line)
        if km:
            fm[km.group(1)] = km.group(2).strip()
    return fm


def run_verify(matrix: str, gate: float, json_out: bool) -> int:
    p = Path(matrix)
    if not p.exists():
        return emit({"ok": False, "error": f"matrix_missing: {p}"}, json_out, rc=2)
    text = p.read_text(encoding="utf-8", errors="replace")
    fm = _frontmatter(text)
    if not fm:
        return emit({"ok": False, "error": "matrix_frontmatter_unparsable", "matrix": str(p)},
                    json_out, rc=2)

    checks: dict[str, dict] = {}

    # 1. frontmatter 必填字段
    missing = [f for f in REQUIRED_FIELDS if f not in text]
    checks["frontmatter_complete"] = {"pass": not missing, "missing": missing}

    # 2. CLQ 条目计数 vs frontmatter 声明
    declared = _int_or_none(fm.get("total_clq", ""))
    actual = len(re.findall(r"(?m)^### CLQ-", text))
    checks["clq_count_match"] = {"pass": declared is not None and declared == actual,
                                 "declared": declared, "actual": actual}

    # 3. phase_label 全覆盖（两种载体形态均计：`phase_label:` 字段行 / 条目属性表「阶段标签」行，粗体可选）
    total = actual
    has_label = len(re.findall(r"phase_label\s*:", text)) \
        + len(re.findall(r"\*{0,2}阶段标签\*{0,2}\s*\|", text))
    checks["phase_label_covered"] = {"pass": total > 0 and has_label >= total,
                                     "with_label": has_label, "total": total}

    # 4. deferred 计数一致（附录「阶段边界过滤记录」表数据行数 == frontmatter 声明值）
    declared_defer = _int_or_none(fm.get("deferred", ""))
    appendix_rows = _appendix_rows(text)
    if declared_defer is None:
        checks["deferred_consistent"] = {
            "pass": False, "declared": None, "actual": appendix_rows,
            "reason": "deferred_unparsable"}
    elif appendix_rows is None:
        checks["deferred_consistent"] = {
            "pass": False, "declared": declared_defer, "actual": None,
            "reason": "appendix_section_missing",
            "hint": "「阶段边界过滤记录」附录章节缺失（输出结构强制要求），补写后重出"}
    else:
        checks["deferred_consistent"] = {
            "pass": declared_defer == appendix_rows,
            "declared": declared_defer, "actual": appendix_rows}

    failed = [k for k, v in checks.items() if not v["pass"]]
    if failed:
        return emit({
            "ok": False, "stop": "matrix_selfcheck_fail", "failed": failed,
            "checks": checks,
            "hint": "退回 worker 按失败项修正后重新 Write（[MATRIX-SELFCHECK-FAIL]）",
        }, json_out, rc=3)

    vs = _frontmatter_value_source(text, fm)
    rate = vs.get("anchoring_rate_pct")
    if rate is None:
        return emit({
            "ok": False, "stop": "matrix_selfcheck_fail",
            "failed": ["value_source_block"], "checks": checks,
            "hint": "frontmatter value_source 块缺失或 anchoring_rate 不可解析，退回 worker 重写",
        }, json_out, rc=3)
    if rate < gate:
        return emit({
            "ok": False, "stop": "batch_alert",
            "value_source": vs, "gate": gate,
            "hint": "锚定率低于门限：[BATCH-ALERT] 阻塞发布，退回 worker 按明细补锚后重出",
        }, json_out, rc=4)
    return emit({
        "ok": True, "matrix": str(p), "total_clq": actual,
        "value_source": vs, "gate": gate, "self_check": "pass",
    }, json_out)


def _int_or_none(v: str) -> int | None:
    m = re.match(r"^(\d+)", str(v or ""))
    return int(m.group(1)) if m else None


_APPENDIX_SECTION = "阶段边界过滤记录"
_APPENDIX_ROW = re.compile(r"^\|.*\|$")
_APPENDIX_SEP = re.compile(r"^\|[\s:\-|]+\|$")


def _appendix_rows(text: str) -> int | None:
    """统计「阶段边界过滤记录」附录章节内的表格数据行数（去表头与分隔行）。

    返回 None 表示**章节缺失**（结构缺陷），与返回 0（合法空附录）区分。
    只在该章节内计数，避免误伤「总览」表与 CLQ「属性」表。
    """
    m = re.search(
        rf"(?ms)^#+\s*[^\n]*{re.escape(_APPENDIX_SECTION)}[^\n]*\n(.*?)(?=^#+\s|\Z)",
        text)
    if m is None:
        return None
    rows, sep_seen = 0, False
    for line in m.group(1).splitlines():
        s = line.strip()
        if not _APPENDIX_ROW.match(s):
            continue
        if _APPENDIX_SEP.match(s):
            sep_seen = True
            continue
        if not sep_seen:            # 表头行
            continue
        rows += 1
    return rows


def _frontmatter_value_source(text: str, fm: dict) -> dict:
    """从 frontmatter 提取 value_source 块计数与 anchoring_rate 百分比。"""
    out: dict = {}
    m = re.search(r"(?ms)^value_source:\s*\n((?:\s{2,}[\w_]+\s*:.*\n)+)", text)
    if m:
        for line in m.group(1).splitlines():
            km = re.match(r"^\s*([\w_]+)\s*:\s*(.*)$", line)
            if km:
                out[km.group(1)] = km.group(2).strip().strip('"').strip("'")
    rate_raw = out.get("anchoring_rate", "")
    rm = re.search(r"(\d+(?:\.\d+)?)\s*%", rate_raw)
    if rm:
        out["anchoring_rate_pct"] = float(rm.group(1))
    for k in ("L1_standard", "L2_notional", "L3_deferred", "unanchored"):
        if k in out:
            out[k] = _int_or_none(out[k])
    return out


def build_parser():
    p = argparse.ArgumentParser(prog="three-phase")
    p.add_argument("--mode", required=True, choices=["seq", "prepare", "verify"])
    p.add_argument("--matrix-dir", default=None, help="Matrix 目录（--mode seq 必填，= artifact.matrix_dir）")
    p.add_argument("--matrix", default=None, help="Matrix 文件路径（--mode verify 必填）")
    p.add_argument("--prompt", default=None, help="role prompt 原件路径（--mode prepare 必填 = strategy.assets.worker_prompt）")
    p.add_argument("--rules", default=None, help="CLQ 规则文件路径（--mode prepare 必填 = strategy.assets.rules）")
    p.add_argument("--matrix-seq", default=None, help="本轮序号 yyyy-nnn（--mode prepare 必填；取 --mode seq 的 seq）")
    p.add_argument("--dispatch-root", default=None, help="渲染产物落盘目录（--mode prepare 必填 = config.dispatch_root）")
    # 路径注记：本字面量是**打包态**布局（渲染/打包后 render_prompt.py 落 scripts/ops/）。
    #           本包**源码树**内该文件在 scripts/render_prompt.py（扁平），无 scripts/ops/ 目录；
    #           源码直跑请显式传 --renderer scripts/render_prompt.py。
    p.add_argument("--renderer", default="scripts/ops/render_prompt.py",
                   help="确定性渲染器相对本 cell 的路径（--mode prepare 用 = config.renderer）")
    p.add_argument("--anchoring-gate", type=float, required=True,
                   help="锚定率门（百分数值；必传——取 <clarify_rules> §5 value_source_anchoring.gate.pass 的百分数；规则不可用时用本包降级常量 80 并标 [RULES-DEGRADED]）")
    p.add_argument("--json", action="store_true")
    return p


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    if args.mode == "seq":
        if not args.matrix_dir:
            print(json.dumps({"ok": False, "error": "--matrix-dir required for --mode seq"},
                             ensure_ascii=False), file=sys.stderr)
            return 2
        return run_seq(args.matrix_dir, args.json)
    if args.mode == "prepare":
        missing = [k for k, v in (("--prompt", args.prompt), ("--rules", args.rules),
                                  ("--matrix-seq", args.matrix_seq),
                                  ("--dispatch-root", args.dispatch_root)) if not v]
        if missing:
            print(json.dumps({"ok": False, "error": f"--mode prepare 缺参: {missing}"},
                             ensure_ascii=False), file=sys.stderr)
            return 2
        return run_prepare(args.prompt, args.rules, args.matrix_seq,
                           args.dispatch_root, args.renderer, args.json)
    if not args.matrix:
        print(json.dumps({"ok": False, "error": "--matrix required for --mode verify"},
                         ensure_ascii=False), file=sys.stderr)
        return 2
    return run_verify(args.matrix, args.anchoring_gate, args.json)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
