#!/usr/bin/env python3
# strategies/arch-worker/single-worker/run.py
"""single-worker 策略（provides: arch-worker）—— 派发状态判定 + dispatch payload 组装。

架构生成由 Worker 完成（通用 subagent 注入制派发，role prompt/锚点模板随本 cell assets）；
本 run.py 承载两段确定性判定（旧 SKILL.md Dispatch/Step 6 判定节收编）：

  --mode payload  组装并校验 dispatch payload：brief 存在且 frontmatter 完整、硬输入
                  （sys-req / CLQ / 锚点模板）命中 → stdout 输出 payload JSON（幂等绑定参）。
                  rc 语义：0=payload 就绪；2=硬输入缺失（阻塞派发）。
  --mode status   幂等/四态判定：产物已在且附录质量门评级 GREEN/YELLOW → rc=0（断点续跑自跳，
                  不重派）；RED → rc=1（回退重派）；评级不可解析/产物缺失 → rc=3（本轮尚未生成，
                  正常派发）。
rc 语义（status 汇总）：0=GREEN/YELLOW（完成或自跳）；1=RED（--goto arch-spawn 重派，
attempt ≤ retry_limit）；3=无产物（首次派发）；4=escalated（停步人工）。
自包含仅 stdlib；输出 UTF-8 JSON。
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import sys
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

# 旧 Worker 输出契约的附录质量门报告标题（评级行的定位锚，机械单源）
GATE_HEADING = "质量门"
# brief-gen briefing pack 的 frontmatter 必填字段（与 brief run.py 产出格式机械同源）
BRIEF_FIELDS = ("spec_id:", "generated_at:", "worker_role:", "sr_total:", "clq_matrix:",
                "binding:", "anchor_template:", "binding_warning:", "retry_note:")


def _read(p: str) -> str:
    with open(p, "r", encoding="utf-8", errors="replace") as f:
        return f.read()


def cmd_payload(spec_config: str, brief: str, sys_req_dir: str, clq_dir: str,
                binding: str, baselines_dir: str, arch_template: str, aq_rules: str,
                anchor_dirs: list[str], anchor_prefix: str,
                attempt: int, retry_fix: str | None) -> tuple[dict, int]:
    result: dict = {"ok": True, "stats": {}, "issues": [], "payload": {}}
    spec_id = json.loads(_read(spec_config)).get("spec_id", "unknown")

    # 1. brief 存在且 frontmatter 完整（上游 brief-gen 产物契约）
    if not os.path.exists(brief):
        result["ok"] = False
        result["issues"].append(f"briefing pack 缺失: {brief}（先跑 brief-gen）")
        return result, 2
    brief_text = _read(brief)
    missing = [f for f in BRIEF_FIELDS if not re.search(rf"(?m)^{re.escape(f)}", brief_text)]
    if missing:
        result["ok"] = False
        result["issues"].append(f"briefing pack frontmatter 缺字段: {missing}（重跑 brief-gen --mode brief）")
        return result, 2
    result["stats"]["brief"] = os.path.basename(brief)
    # brief-gen 携带的 binding 警告（缺失 / 过期，advisory）——源 dispatch payload 的
    # `run_parameters.binding_warning` 绑参（旧 L136）：从 brief frontmatter 原样透传给 Worker。
    m_bw = re.search(r'(?m)^binding_warning:[ \t]*(.*)$', brief_text)
    binding_warning = (m_bw.group(1).strip() if m_bw else "").strip('"')

    # 2. 硬输入命中检查（I1/I2/I3——worker 侧也会自检，此处编排侧先拦）
    sys_req = os.path.join(sys_req_dir, f"sys-req-{spec_id}.md")
    if not os.path.exists(sys_req):
        hits = [f for f in glob.glob(os.path.join(sys_req_dir, "sys-req-*.md")) if ".bak" not in f]
        if not hits:
            result["ok"] = False
            result["issues"].append("I1 sys-req 缺失（阻塞派发）")
            return result, 2
        sys_req = hits[-1]
        result["issues"].append(f"I1 spec_id={spec_id} 未精确命中，回退: {os.path.basename(sys_req)}")
    clq = ([f for f in sorted(glob.glob(os.path.join(clq_dir, "clq-sys-matrix-*-answered*.md"))) if ".bak" not in f]
           or [f for f in sorted(glob.glob(os.path.join(clq_dir, "clq-sys-matrix-*.md"))) if ".bak" not in f])
    clq_degraded = False
    if not clq:
        # brief 声明 clq_matrix: missing（brief-gen 对 SYS 侧澄清缺席的降级）→ 不阻塞派发，
        # Worker 凭 sys-req/锚点模板作业并标 [CLQ-MISSING]（对齐 SYS.2「矩阵缺席=无 SYS 澄清，跳过」先例）
        m_clq = re.search(r"(?m)^clq_matrix:\s*(\S+)", brief_text)
        clq_degraded = bool(m_clq and m_clq.group(1).lower() in ("missing", "none", "not_found", "-"))
        if not clq_degraded:
            result["ok"] = False
            result["issues"].append("I2 CLQ Matrix 缺失且 brief 未声明 clq_matrix: missing（阻塞派发）")
            return result, 2
        result["issues"].append("I2 CLQ Matrix 缺失——brief 声明 clq_matrix: missing，[CLQ-MISSING] 降级派发（Worker 凭 sys-req/锚点作业）")
    # I3 锚点模板发现：目录自上而下（产品 project/config/anchor-templates → cell 命令默认），
    # 首个有 *-anchor-template.yaml 的目录生效；同目录内多命中时优先 --anchor-prefix 前缀，否则字典序首个
    anchor = ""
    pref = (anchor_prefix or "").strip()
    for d in anchor_dirs:
        if not (d and Path(d).is_dir()):
            continue
        hits = [f for f in sorted(glob.glob(os.path.join(d, "*-anchor-template.yaml")))
                if ".bak" not in f and not os.path.basename(f).startswith("_")]
        if hits:
            anchor = next((f for f in hits if pref and os.path.basename(f).startswith(pref)), hits[0])
            break
    if not anchor:
        result["ok"] = False
        result["issues"].append(f"I3 锚点模板缺失（{' / '.join(x for x in anchor_dirs if x)}，阻塞派发）")
        return result, 2
    if not os.path.exists(arch_template):
        result["ok"] = False
        result["issues"].append(f"arch_template 缺失: {arch_template}")
        return result, 2
    if not os.path.exists(aq_rules):
        result["ok"] = False
        result["issues"].append(f"aq_rules 缺失: {aq_rules}")
        return result, 2

    payload = {
        "worker_role": "sys-arch-worker",
        "prompt_text": "<templates/prompts/arch-worker.md 全文注入（role prompt 唯一依据）>",
        "workspace_root": "<repo 根绝对路径>",
        "attempt": attempt,
        "retry_fix_context": retry_fix or "",
        "run_parameters": {
            "spec_id": spec_id,
            "brief": brief.replace("\\", "/"),
            "sys_req_path": sys_req.replace("\\", "/"),
            "clq_matrix": (clq[-1].replace("\\", "/") if clq else ""),
            "anchor_template_dir": os.path.dirname(anchor).replace("\\", "/"),
            "baseline_binding": binding.replace("\\", "/"),
            "baselines_dir": baselines_dir.replace("\\", "/"),
            "arch_template": arch_template.replace("\\", "/"),
            "aq_rules": aq_rules.replace("\\", "/"),
            "binding_warning": binding_warning,
        },
        "output_contract": {
            "artifact": f"project/specs/sys/sys-arch-{spec_id}.md",
            "sections": "§1~§8 全部章节（严格按 arch_template 结构）",
            "self_gate": "附录质量门报告（AQ-00~AQ-29 逐项 + 综合评级 completed/completed_with_warnings/blocked）",
            "status": "GREEN | YELLOW | RED | escalated",
        },
    }
    result["payload"] = payload
    result["stats"] = {"spec_id": spec_id, "sys_req": os.path.basename(sys_req),
                       "clq_matrix": os.path.basename(clq[-1]) if clq else "missing",
                       "anchor_template": os.path.basename(anchor), "attempt": attempt}
    return result, 0


def _gate_rating(text: str) -> str:
    """从附录质量门报告提取综合评级：GREEN/YELLOW/RED/escalated（含旧 completed* 词映射）。
    兼容两种写法：行首 `综合评级: xxx` 与表格行 `| **综合评级** | **xxx** |`（模板产出实况）。"""
    m = (re.search(r"(?m)^\s*(?:综合评级|overall|status)\s*[:：]\s*(\S+)", text)
         or re.search(r"(?m)^\|\s*\**(?:综合评级|overall|status)[^|]*\|\s*\**([A-Za-z_]+)", text))
    word = (m.group(1) if m else "").upper()
    if "ESCALATED" in word or ("BLOCKED" in word and "WARN" not in word):
        return "escalated"
    if "GREEN" in word or ("COMPLETED" in word and "WARN" not in word):
        return "GREEN"
    if "YELLOW" in word or "WARN" in word:
        return "YELLOW"
    if "RED" in word:
        return "RED"
    # 逐项兜底：报告含 RED 项即 RED，否则含警告词即 YELLOW
    if re.search(r"\bRED\b", text):
        return "RED"
    if re.search(r"(?i)escalated|人工介入", text):
        return "escalated"
    return ""


def cmd_status(spec_config: str, arch_doc_dir: str, retry_limit: int,
               attempt: int) -> tuple[dict, int]:
    result: dict = {"ok": True, "stats": {}, "issues": []}
    spec_id = json.loads(_read(spec_config)).get("spec_id", "unknown")
    hits = [f for f in sorted(glob.glob(os.path.join(arch_doc_dir, f"sys-arch-{spec_id}.md")))
            + glob.glob(os.path.join(arch_doc_dir, "sys-arch-*.md"))
            if ".bak" not in f]
    if not hits:
        result["stats"]["arch_doc"] = ""
        result["stats"]["attempt"] = attempt
        result["stop"] = "no_artifact"
        return result, 3   # 首次/重派前：正常派发

    doc = hits[-1]
    text = _read(doc)
    # 附录质量门报告段（含「质量门」标题之后的部分优先）
    seg = text
    idx = text.rfind(GATE_HEADING)
    if idx >= 0:
        seg = text[idx:]
    rating = _gate_rating(seg) or _gate_rating(text)
    result["stats"]["arch_doc"] = os.path.basename(doc)
    result["stats"]["attempt"] = attempt
    result["stats"]["gate_rating"] = rating or "unparsable"
    if rating == "escalated":
        result["ok"] = False
        result["stop"] = "escalated"
        result["issues"].append("Worker 上报 escalated——停步，输出人工介入点")
        return result, 4
    if rating == "RED":
        if attempt >= retry_limit:
            result["ok"] = False
            result["stop"] = "retry_exhausted"
            result["issues"].append(f"RED 回退已达上限（{retry_limit} 轮）——标记 escalated，停步人工")
            return result, 4
        result["ok"] = False
        result["stop"] = "red_retry"
        return result, 1
    if rating in ("GREEN", "YELLOW"):
        result["stats"]["stop"] = ("already_done" if attempt <= 1 and "质量门" in text and
                                   re.search(r"(?m)^\|\s*FINISHED", text) else "fresh_pass")
        return result, 0
    result["ok"] = False
    result["stop"] = "rating_unparsable"
    result["issues"].append("质量门评级不可解析——按 RED 处理需人工确认；未确认前不得自报完成")
    return result, 3


def build_parser():
    ap = argparse.ArgumentParser(description="SYS.3 arch-spawn：派发状态判定 + dispatch payload 组装")
    ap.add_argument("--mode", required=True, choices=["payload", "status"])
    ap.add_argument("--spec-config", required=True, help="产品配置路径（project/config/yxspec.json，spec_id 来源）")
    ap.add_argument("--brief", default=None, help="briefing pack 路径（--mode payload 必填）")
    ap.add_argument("--sys-req-dir", default="project/specs/sys", help="sys-req 所在目录")
    ap.add_argument("--clq-dir", default=None, help="CLQ Matrix 目录（--mode payload 必填）")
    ap.add_argument("--binding", default="", help="sys-baseline-binding.md 路径（缺失警告不阻塞）")
    ap.add_argument("--baselines-dir", default="project/inputs/baselines", help="基线目录")
    ap.add_argument("--arch-template", default=None, help="sys-arch.md.tpl 路径（--mode payload 必填）")
    ap.add_argument("--aq-rules", default=None, help="SYS-AQ-rules.yaml 路径（--mode payload 必填）")
    ap.add_argument("--anchor-prefix", default="", help="锚点模板文件名偏好前缀（空=字典序首个；产品经 yxspec.json overrides 配置）")
    ap.add_argument("--anchor-dir", action="append", dest="anchor_dirs", default=None,
                    help="锚点模板发现目录（--mode payload 必填；可重复：产品 project/config/anchor-templates 优先，cell 命令默认回退）")
    ap.add_argument("--arch-doc-dir", default="project/specs/sys", help="架构产物目录（--mode status）")
    ap.add_argument("--attempt", type=int, default=1, help="本轮派发 attempt（RED 回退递增）")
    ap.add_argument("--retry-limit", type=int, default=3, help="RED 回退重派上限")
    ap.add_argument("--retry-fix", default="", help="RED 回退轮携带的上轮 RED 项清单（retry_fix_context）")
    ap.add_argument("--json", action="store_true",
                    help="输出 JSON（本 run.py 恒为 JSON 输出；旗标仅为 ledger 抄数调用习惯保留）")
    return ap


def main(argv=None) -> int:
    args = build_parser().parse_args(argv)
    if args.mode == "payload":
        missing = [a for a, v in (("brief", args.brief), ("clq-dir", args.clq_dir),
                                  ("arch-template", args.arch_template),
                                  ("aq-rules", args.aq_rules),
                                  ("anchor-dir", args.anchor_dirs)) if not v]
        if missing:
            print(json.dumps({"ok": False, "error": f"--mode payload 缺必填参数: {missing}"},
                             ensure_ascii=False), file=sys.stderr)
            return 2
        result, rc = cmd_payload(args.spec_config, args.brief, args.sys_req_dir,
                                 args.clq_dir, args.binding, args.baselines_dir,
                                 args.arch_template, args.aq_rules, args.anchor_dirs,
                                 args.anchor_prefix, args.attempt, args.retry_fix or None)
    else:
        result, rc = cmd_status(args.spec_config, args.arch_doc_dir,
                                args.retry_limit, args.attempt)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return rc


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
