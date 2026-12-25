#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""batch-dispatch 策略运行件 —— case-worker 派发备料（机械半；旧命令「Dispatch」节 LD-027 盲派发收编）。

一次调用完成**全窗口备料**（本阶段零派发回合，不调任何 subagent）：

  1. 拆包清单：读盘点摘要 context-inventory.json（func_domains / nfr_subtotal / if 基线）+ brief 实存集
     （sqt-tc-brief-*.md）→ 派发单元清单；scope（--scope/--domain/--subtype/--protocol）过滤；
     幂等过滤（output_path 已存在且分片齐 / 留痕已 done → 跳过）。
  2. 机械渲染：把 faithful role 正文（--role-prompt，assets/prompts/case-worker.md）**逐字机械落盘**到
     project/traceability/dispatch/（无锚点原样复制；渲染产物与 run_parameters envelope 解耦），并计
     prompt_sha256——同内容任何重派（retry / 增量重派 / 门控重入）逐字节一致（同 hash）。
     主 agent **不得**为派发而 Read 该文件全文（盲派发：controller 只消费本脚本 --json 诊断行）。
  3. 留痕：每单元写 invocations/<unit>.json（run_parameters 摘要 / prompt_file / prompt_sha256 /
     通道 / 状态 pending）；rules_inline 登记随留痕落盘（切片库在本架构退役，登记仅作溯源）。
  4. 派发计划：写 dispatch-plan.json（本步留痕；主 agent 据以在**同一条 assistant 消息**内成批派发）。

真实派发 = 宿主通用 subagent 原语动作（行为指令见 strategy.md「派发协议」）；回收判定归 collect-selfcheck 步。

rc 语义：0=备料完成（有待派单元或全部已完成）；2=无待派单元（全部产物已存在/留痕 done，幂等自跳）；1=硬缺
（盘点摘要缺失 / role prompt 缺失 / 模板缺失）；stdout JSON 吐计数（units/pending/skipped/channel/prompt_sha256）。
自包含仅 stdlib（不 import yaml；spec_id 走 JSON 优先 + YAML 平铺行级回退，对齐同族 cell 惯例）。
"""
from __future__ import annotations

import argparse
import glob
import hashlib
import json
import os
import re
import sys
from datetime import datetime
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

NFR_SUBTYPES = ["PERF", "ENV", "COMPAT", "SAFE", "REL", "USAB", "REG", "OTHER"]
CATEGORY_DIR = {"FUNC": "func", "NFR": "nfr", "IF": "if"}
TEMPLATE_OF = {"FUNC": "sqt-tc-func.md.tpl", "NFR": "sqt-tc-nfr.md.tpl", "IF": "sqt-tc-if.md.tpl"}


def _posix(p) -> str:
    return str(p).replace("\\", "/")


def _read(p) -> str:
    with open(p, "r", encoding="utf-8", errors="replace") as f:
        return f.read()


def _sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def _spec_id(spec_config: str) -> str:
    """spec_id 唯一来源 = 项目宪法（--spec-config）。JSON 优先 + YAML 平铺行级回退（stdlib，不引 PyYAML）。"""
    if spec_config and os.path.exists(spec_config):
        raw = _read(spec_config)
        try:
            data = json.loads(raw)
            sid = (data or {}).get("spec_id")
            if sid:
                return str(sid)
        except (ValueError, TypeError):
            pass
        m = re.search(r'(?m)^\s*spec_id\s*:\s*["\']?([\w.\-]+)["\']?\s*$', raw)
        if m:
            return m.group(1)
    return ""


def _units_from_inventory(inv: dict, brief_dir: str, tc_dir: str, templates: str,
                          spec_id: str, scope: str, domain: str, subtype: str,
                          protocol: str, fd_fallback: str, splits: dict) -> list[dict]:
    """拆包清单：每个有条目的 cat_key 一个派发单元（IF 协议内编号段超限时按 cat_key=n 拆 n 个分片单元）。"""
    stats = (inv or {}).get("stats", {}) or {}
    units: list[dict] = []

    # ── FUNC：按 SQT-TR 功能域拆（域数 = 实际功能域数，动态推导，禁硬编码）
    if scope in ("all", "func"):
        for d in stats.get("func_domains", []) or []:
            fd = str(d.get("fd_code") or "").strip()
            if not fd or (domain and fd != domain):
                continue
            units.append(_mk_unit("FUNC", f"func-{fd}", spec_id, brief_dir, tc_dir, templates,
                                  fd_code=fd, fd_mapping=[{"name": d.get("name", ""), "fd_code": fd}],
                                  func_domains=[{"name": d.get("name", ""), "tr_anchor": d.get("tr_anchor", ""),
                                                 "tr_id_range": d.get("tr_id_range", ""), "fd_code": fd}]))

    # ── NFR：按 8 子类拆；OTHER 无条目仍生成空 brief（保留追溯锚点）但不派 worker
    if scope in ("all", "nfr"):
        subtotal = stats.get("nfr_subtotal", {}) or {}
        for sub in NFR_SUBTYPES:
            if subtype and sub != subtype:
                continue
            if not subtotal.get(sub):
                continue
            units.append(_mk_unit("NFR", f"nfr-{sub.lower()}", spec_id, brief_dir, tc_dir, templates,
                                  nfr_subtype=sub,
                                  fd_mapping=[{"name": "跨域通用", "fd_code": fd_fallback}]))

    # ── IF：按协议拆（协议集 = 当轮 references 实际协议，从 brief 实存集动态推导，不写死枚举）
    if scope in ("all", "if") and not stats.get("if_blocked"):
        for p in sorted(glob.glob(os.path.join(brief_dir, "sqt-tc-brief-if-*.md"))):
            proto = os.path.basename(p)[len("sqt-tc-brief-if-"):-len(".md")]
            if not proto or (protocol and proto != protocol):
                continue
            n = int(splits.get(f"if-{proto}", 1) or 1)
            for i in range(1, n + 1):
                units.append(_mk_unit("IF", f"if-{proto}", spec_id, brief_dir, tc_dir, templates,
                                      protocol=proto, shard=(i if n > 1 else None), shard_total=(n if n > 1 else None),
                                      fd_mapping=[{"name": proto.upper(), "fd_code": proto.upper()}]))
    return units


def _mk_unit(top: str, cat_key: str, spec_id: str, brief_dir: str, tc_dir: str, templates: str,
             fd_code: str = "", nfr_subtype: str = "", protocol: str = "", shard=None,
             shard_total=None, fd_mapping=None, func_domains=None) -> dict:
    """输出路径决策（编排器统一决定并注入，worker 不另立命名；-{spec_id} 尾段 = 分类分文件名规范）。"""
    base = f"sqt-tc-{cat_key}-{spec_id}"
    out_name = f"{base}-p{shard}.md" if shard else f"{base}.md"
    return {
        "unit": f"{cat_key}-p{shard}" if shard else cat_key,
        "cat_key": cat_key,
        "top_category": top,
        "nfr_subtype": nfr_subtype,
        "protocol_type": protocol,
        "layers": ["single"],
        "func_domains": func_domains or [],
        "fd_mapping": fd_mapping or [],
        "briefing_pack_path": _posix(os.path.join(brief_dir, f"sqt-tc-brief-{cat_key}.md")),
        "template_path": _posix(os.path.join(templates, TEMPLATE_OF[top])),
        "output_path": _posix(os.path.join(tc_dir, CATEGORY_DIR[top], out_name)),
        "shard": shard,
        "shard_total": shard_total,
    }


def prepare(inventory: str, brief_dir: str, tc_dir: str, templates: str, spec_config: str,
            role_prompt: str, dispatch_root: str, invocations_root: str, fd_fallback: str,
            scope: str, domain: str, subtype: str, protocol: str, splits: dict,
            inline_threshold_kb: int, window_max: int, slices: list[str],
            out: str, force: bool) -> dict:
    issues: list[str] = []
    stats: dict = {}

    if not os.path.exists(inventory):
        issues.append(f"盘点摘要缺失: {inventory}（先跑 load-context 步）")
        inv = {}
    else:
        try:
            inv = json.loads(_read(inventory))
        except ValueError:
            issues.append(f"盘点摘要不可解析: {inventory}")
            inv = {}
    if not os.path.exists(role_prompt):
        issues.append(f"worker role 正文缺失: {role_prompt}（assets/prompts/case-worker.md，禁止凭记忆派发）")

    spec_id = _spec_id(spec_config)
    if not spec_id:
        issues.append(f"spec_id 不可得（{spec_config} 缺 spec_id 字段）——派发 payload 必须显式注入")

    # ── 机械渲染 faithful role 正文（逐字复制，无锚点；同内容重派同 hash）
    role_bytes = Path(role_prompt).read_bytes() if os.path.exists(role_prompt) else b""
    prompt_sha256 = _sha256_bytes(role_bytes)
    stats["role_prompt_bytes"] = len(role_bytes)
    stats["prompt_sha256"] = prompt_sha256

    units = _units_from_inventory(inv, brief_dir, tc_dir, templates, spec_id, scope, domain,
                                  subtype, protocol, fd_fallback, splits) if not issues else []

    # brief 是 worker 的唯一输入料：预期 brief 缺失 = brief-pack 步未完成（硬缺，不派半料）
    missing_briefs = [u["briefing_pack_path"] for u in units if not os.path.exists(u["briefing_pack_path"])]
    if missing_briefs:
        issues.append("Briefing Pack 缺失（先跑 brief-pack 步）: " + ", ".join(sorted(set(missing_briefs))))
        units = []

    dispatch_root = dispatch_root.rstrip("/\\")
    invocations_root = invocations_root.rstrip("/\\")
    os.makedirs(dispatch_root, exist_ok=True)
    os.makedirs(invocations_root, exist_ok=True)

    plan_units: list[dict] = []
    for u in units:
        out_p = u["output_path"]
        inv_p = _posix(os.path.join(invocations_root, f'{u["unit"]}.json'))
        prompt_file = _posix(os.path.join(dispatch_root, f'sqt-case-worker-{u["unit"]}.md'))
        done = _invocation_done(inv_p)
        exists = os.path.exists(out_p) and not force
        if exists or done:
            u.update({"status": "skipped-done", "prompt_file": prompt_file,
                      "prompt_sha256": prompt_sha256, "invocation": inv_p,
                      "reason": "产物已存在" if exists else "留痕已 done（幂等）"})
            plan_units.append(u)
            continue
        # 逐字落盘（若已存在且 hash 一致则不重写——保时间戳与可追溯性）
        if not (os.path.exists(prompt_file) and _sha256_bytes(Path(prompt_file).read_bytes()) == prompt_sha256):
            with open(prompt_file, "wb") as f:
                f.write(role_bytes)
        u.update({"status": "pending", "prompt_file": prompt_file, "prompt_sha256": prompt_sha256,
                  "invocation": inv_p})
        plan_units.append(u)
        _write_json(inv_p, {
            "unit": u["unit"], "cat_key": u["cat_key"], "worker_role": "sqt-case-worker",
            "top_category": u["top_category"], "nfr_subtype": u["nfr_subtype"],
            "protocol_type": u["protocol_type"], "shard": u["shard"],
            "prompt_path": _posix(role_prompt),            # 溯源登记（原件；worker 禁读未渲染件）
            "prompt_file": prompt_file,                    # 默认通道：spawn-file（sha256 核对后即唯一 role 依据）
            "prompt_sha256": prompt_sha256,
            "rules_inline": [{"slice_id": s, "sha256": prompt_sha256, "inlined_in": prompt_file}
                             for s in slices],
            "briefing_pack_path": u["briefing_pack_path"],
            "template_path": u["template_path"],
            "output_path": u["output_path"],
            "spec_id": spec_id,
            "dispatched_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "status": "pending",
        })

    pending = [u for u in plan_units if u["status"] == "pending"]
    skipped = [u for u in plan_units if u["status"] == "skipped-done"]
    inline_allowed = bool(units) and len(role_bytes) <= inline_threshold_kb * 1024 and len(pending) <= 1
    stats.update({
        "units": len(plan_units), "pending": len(pending), "skipped_done": len(skipped),
        "scope": scope, "domain": domain, "subtype": subtype, "protocol": protocol,
        "window_max": window_max, "channel": "inline" if inline_allowed else "spawn-file",
        "inline_allowed": inline_allowed,
        "if_blocked": bool((inv.get("stats", {}) or {}).get("if_blocked")),
        "spec_id": spec_id,
        "dispatch_root": dispatch_root, "invocations_root": invocations_root,
    })
    rc = 1 if issues else (2 if not pending and not skipped else 0)
    result = {"ok": rc != 1, "rc": rc, "stats": stats,
              "units": plan_units, "issues": issues,
              "plan_note": ("主 agent 只据本计划成批派发（同一条 assistant 消息内 N 个 invoke），"
                            "禁止为派发 Read prompt_file 全文（盲派发）"),
              "mode": "dispatch-prepare",
              "checked_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S")}
    _write_json(out, result)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if rc != 1 else 1


def _invocation_done(path: str) -> bool:
    if not os.path.exists(path):
        return False
    try:
        return str(json.loads(_read(path)).get("status", "")).lower() in ("done", "ok", "pass")
    except (ValueError, TypeError):
        return False


def _write_json(path: str, payload: dict) -> None:
    os.makedirs(os.path.dirname(os.path.abspath(path)) or ".", exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="sqt-case-design batch-dispatch")
    p.add_argument("--inventory", required=True, help="盘点摘要 context-inventory.json（拆包清单数据面）")
    p.add_argument("--brief-dir", required=True, help="Briefing Pack 目录（brief 实存集 = 待派依据）")
    p.add_argument("--tc-dir", required=True, help="SQT-TC 产物根（worker 直写最终位置）")
    p.add_argument("--templates", required=True, help="分类模板目录（template_path 注入源）")
    p.add_argument("--spec-config", required=True, help="项目宪法（spec_id 唯一来源，显式注入 worker）")
    p.add_argument("--role-prompt", required=True, help="faithful worker role 正文（assets/prompts/case-worker.md）")
    p.add_argument("--dispatch-root", required=True, help="渲染产物落点（project/traceability/dispatch）")
    p.add_argument("--invocations-root", required=True, help="派发留痕落点（project/traceability/invocations/...）")
    p.add_argument("--fd-short-fallback", default="SYS", help="NFR 跨域通用 FD 兜底（§0.3）")
    p.add_argument("--scope", default="all", choices=["all", "func", "nfr", "if"], help="本轮 scope（--all 默认）")
    p.add_argument("--domain", default="", help="仅 FUNC：单个 SQT-TR 功能域（fd 短码）")
    p.add_argument("--subtype", default="", help="仅 NFR：单个子类（PERF/…/OTHER）")
    p.add_argument("--protocol", default="", help="仅 IF：单协议（短码，如 mqtt）")
    p.add_argument("--split", default="", help="编号段拆分：cat_key=n（逗号分隔，如 if-mqtt=3）")
    p.add_argument("--inline-threshold-kb", type=int, default=4, help="inline 例外阈值（≲该值且待派≤1 才可 inline）")
    p.add_argument("--window-max", type=int, default=7, help="滑窗并发上限（旧 dry-run 注记 P4：≤4~7 防日限 429）")
    p.add_argument("--rules-inline", default="worker-doc-base,ref-bigfile-io",
                   help="已内联进 role 正文的切片 id（登记用；切片库本架构退役）")
    p.add_argument("--force", action="store_true", help="忽略产物已存在判据强制重派（强制重刷场景）")
    p.add_argument("--out", required=True, help="派发计划留痕输出（dispatch-plan.json）")
    p.add_argument("--json", action="store_true", help="stdout JSON 计数")
    return p


def main(argv=None) -> int:
    a = build_parser().parse_args(argv)
    splits: dict = {}
    for item in [x.strip() for x in a.split.split(",") if x.strip()]:
        if "=" in item:
            k, v = item.split("=", 1)
            try:
                splits[k.strip()] = int(v.strip())
            except ValueError:
                pass
    return prepare(inventory=a.inventory, brief_dir=a.brief_dir, tc_dir=a.tc_dir,
                   templates=a.templates, spec_config=a.spec_config, role_prompt=a.role_prompt,
                   dispatch_root=a.dispatch_root, invocations_root=a.invocations_root,
                   fd_fallback=a.fd_short_fallback, scope=a.scope, domain=a.domain,
                   subtype=a.subtype, protocol=a.protocol, splits=splits,
                   inline_threshold_kb=a.inline_threshold_kb, window_max=a.window_max,
                   slices=[x.strip() for x in a.rules_inline.split(",") if x.strip()],
                   out=a.out, force=a.force)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
