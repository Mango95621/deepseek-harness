#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mbd_gate.py — MBD 内部子流程门禁 CLI（MBD-SWE 阶段3）。

由 /yxspec-mbd-dev 编排命令在各阶段 skill 调用前调用（非全局 Hook，与 gate_*.py 同构）：
  python3 mbd_gate.py --gate plan|model|codegen --arch-modules <json> [--plan-dir] [--gen-root] [--rte-contract] [--rte-file]
  rc=0 → 前置产物齐备，放行；rc=2 → 缺失/损坏，stderr 给原因。

三态语义（fail-closed）：
  - arch_modules 缺失/损坏或 module.mode 非法 → rc=2（不猜测）
  - 无 mbd 模块 → 所有 gate no-op rc=0（纯 C 轨，零变化）
  - 有 mbd 模块按阶段检查前置产物（空目录首执行 rc=2）
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Optional

# 复用共享库（mbd_module mode 过滤 + slices 校验）
_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)
from mbd_contract import mbd_modules_from_arch  # noqa: E402
from mbd_slices import validate_slices  # noqa: E402
from mbd_arch import ArchError, load_arch_modules, validate_arch_assets  # noqa: E402

PROJECT_ROOT = "project"


def check_rte_coverage(args) -> tuple[bool, str]:
    """RTE 契约覆盖度门（fail-closed，清单 4）：mbd_gate 在 pre-model / post-codegen 调用。

    三项硬规则（任一违反 → rc=2）：
      1) contract_src == "fallback"（--allow-fallback 逃生产物）→ 阻断：真实性降级，
         不允许作为门禁通过依据；
      2) 每 mbd 模块在 contract 有模块项且 signals≥1（R3 口径：MBD 模块 RTE 契约不得为空——
         灯效等经 C 轨 API 输入的模块须在 signal-map 以 wrapper glue 信号显式声明）；
      3) sw-if 提取基线非空（复用 gen_rte_contract._iter_if_signal_rows；提取 0 → 阻断，
         接口缺失/文档无常 → fail-closed，不静默通过）。
    （module 级覆盖度；逐行映射由 rte-signal-map 显式机制承担——见 docs 层口径说明。）
    """
    rtc_path = getattr(args, "rte_contract", "") or ""
    if not rtc_path or not os.path.isfile(rtc_path):
        return False, f"rte_contract.json 缺失: {rtc_path}"
    try:
        with open(rtc_path, encoding="utf-8") as f:
            rtc = json.load(f)
    except (OSError, ValueError, json.JSONDecodeError) as e:
        return False, f"rte_contract.json 损坏: {rtc_path}（{e}）"
    if isinstance(rtc, dict) and rtc.get("contract_src") == "fallback":
        return False, "rte_contract 由 --allow-fallback 生成（contract_src=fallback，真实性降级）——阻断"
    # R6：v2 起契约必须含 scope 段——v1 旧契约（无 scope）禁止进新流程（强制重跑阶段1）
    schema = str(rtc.get("schema") or "")
    if schema.startswith("yxspec.rte-contract/v"):
        try:
            major = int(schema.rsplit("/v", 1)[1].split(".")[0])
        except (IndexError, ValueError):
            major = 1
        if major < 2:
            return False, (f"rte_contract schema={schema} 为 v1 旧契约（无 scope 行为分工段）"
                           f"——阻断：重跑 mbd-dev-plan 阶段1 生成 v2 契约")
    try:
        mbd = _mbd_modules(args.arch_modules)
    except ValueError as e:
        return False, str(e)
    from gen_rte_contract import _iter_if_signal_rows  # 复用任务 A 提取（单 mod 优先/双代兜底）
    by_mid = {m.get("module_id"): m for m in (rtc.get("modules") or [])}
    for m in mbd:
        mid = m["module_id"]
        mn = m["module_name"]
        cm = by_mid.get(mid)
        if cm is None:
            return False, f"模块 {mid}（{mn}）无 rte_contract 模块项"
        signals = cm.get("signals") or []
        if not signals:
            return False, f"模块 {mid}（{mn}）contract signals==0（fail-closed：MBD 模块 RTE 契约不得为空）"
        rows = _iter_if_signal_rows(getattr(args, "sw_if_dir", "") or "", mid, mn)
        if not rows:
            return False, (f"模块 {mid}（{mn}）sw-if 提取基线为空（提取 0 → 阻断；"
                           f"检查 sw-if 文档或 signal-map 声明）")
    return True, ""


# ---- R4：scope 可表达性规则引擎（规则数据外置 project/config/mbd-scope-rules.yaml） ----

def check_scope_expressibility(args) -> tuple[bool, str]:
    """scope 行为分工可表达性门（R4）：--gate plan/model --phase post/pre 消费 v2 契约。

    规则引擎只实现规则语义，规则数据（元素集合/阈值）从规则包读：
      - 契约无 scope 段（v1）→ 阻断（与 check_rte_coverage v2 检查双保险）；
      - timer_requires_period：elements 集合内的 model_element 项要求 tasks[].period_ms；
      - require_value_domain：elements 集合内的项要求点名信号声明 value_domain；
        信号未声明 value_domain → 告警级（返回 warnings，由调用方并入 reason 前缀）；
        声明且 item 带 cardinality → 校验 value_domain.max >= cardinality（阻断级）。
    规则包缺失/损坏 → 全部规则跳过并告警（fail-open 降级：scope 契约本体校验
    仍由 gen_rte_contract v2 fail-closed 把守，此处是 gate 侧复核网）。
    """
    rtc_path = getattr(args, "rte_contract", "") or ""
    if not rtc_path or not os.path.isfile(rtc_path):
        return False, f"rte_contract.json 缺失: {rtc_path}"
    try:
        with open(rtc_path, encoding="utf-8") as f:
            rtc = json.load(f)
    except (OSError, ValueError, json.JSONDecodeError) as e:
        return False, f"rte_contract.json 损坏: {rtc_path}（{e}）"
    rules = _load_scope_rules(getattr(args, "scope_rules", ""))
    if rules is None:
        print("[mbd_gate] WARN: scope 规则包缺失/损坏——可表达性规则跳过"
              "（fail-open；契约本体校验由 gen_rte_contract v2 承担）", file=sys.stderr)
        return True, ""
    blocks, warns = [], []
    for m in rtc.get("modules") or []:
        mn = m.get("module") or "?"
        sig_by_name = {s.get("name"): s for s in (m.get("signals") or [])}
        period = None
        for t in (m.get("tasks") or []):
            if isinstance(t, dict) and t.get("period_ms"):
                period = t["period_ms"]
                break
        for i, it in enumerate(m.get("scope") or []):
            elem = str(it.get("model_element") or "")
            label = f"{mn}#{i}（{it.get('swr')}:{it.get('item')}）"
            # 规则 1：timer/state/transition 需要周期定义
            if elem in (rules.get("timer_requires_period") or {}).get("elements", []):
                if not period:
                    blocks.append(f"{label} model_element={elem} 但 tasks 无 period_ms")
            # 规则 2：subsystem 类复合域要求值域覆盖
            if elem in (rules.get("require_value_domain") or {}).get("elements", []):
                ref = it.get("signal") or ""
                if not ref:
                    continue
                sig = sig_by_name.get(ref)
                vd = (sig or {}).get("value_domain")
                if vd is None:
                    warns.append(f"{label} 点名信号 {ref} 未声明 value_domain（建议补 rte-signal-map）")
                elif it.get("cardinality") is not None:
                    try:
                        if float(vd.get("max", 0)) < float(it["cardinality"]):
                            blocks.append(
                                f"{label} cardinality={it['cardinality']} 超出信号 "
                                f"{ref} value_domain.max={vd.get('max')}")
                    except (TypeError, ValueError):
                        blocks.append(f"{label} cardinality/value_domain 非数值，不可校验")
    for w in warns:
        print(f"[mbd_gate] WARN(scope): {w}", file=sys.stderr)
    if blocks:
        return False, "scope 可表达性未过: " + "; ".join(blocks[:3])
    return True, ""


def _load_scope_rules(path: str) -> Optional[dict]:
    """读规则包（YAML 子集：两层 key + 列表，无第三方依赖）。缺失/损坏 → None。"""
    if not path or not os.path.isfile(path):
        return None
    try:
        text = Path(path).read_text(encoding="utf-8")
    except OSError:
        return None
    out: dict = {}
    cur: Optional[str] = None
    for line in text.splitlines():
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        if s.startswith(("schema:", "note:", "-")) is False and s.endswith(":") and ":" == s[-1]:
            cur = s[:-1].strip()
            out[cur] = {}
            continue
        if cur and s.startswith("elements:"):
            val = s.partition(":")[2].strip().strip("[]")
            out[cur]["elements"] = [x.strip() for x in val.split(",") if x.strip()]
    return out or None

STAGE_PRODUCTS = {
    "plan": "{plan_dir}/",                    # 建模任务书目录
    "model": "{gen_root}/<module>/",          # mbd_gen/<module>/ 生成代码
    "codegen": "{gen_root}/",                 # 生成代码汇总
    "layout": "{gen_root}/<module>/<model>_layout_optimizer/",  # 布局工作台（P1 门禁化）
}


def _read_arch(arch_modules_path: str) -> Optional[dict]:
    try:
        with open(arch_modules_path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError, json.JSONDecodeError):
        return None


def _slices_errors(args, profile="codegen-post") -> list:
    """统一 slices 真实资产校验（R5 §4.3）：统一 validate_arch_assets(profile)。

    从 args.repo_root 解析仓库根（已归一化为绝对路径）；读取失败返回错误清单。
    """
    arch = _read_arch(args.arch_modules)
    if arch is None:
        return [f".arch_modules.json 不可读: {args.arch_modules}"]
    res = validate_arch_assets(arch, repo_root=args.repo_root, profile=profile)
    return res["errors"]


def _mbd_modules(arch_modules_path: str):
    """mbd 模块清单；通过统一加载器（fail-closed：缺文件/坏JSON/空modules/非法mode/缺slices → 抛错）。"""
    _ = load_arch_modules(arch_modules_path)  # 结构 + slices 校验（fail-closed）
    # slices 一致性由加载器保障，此处仅取 mbd 模块
    try:
        return mbd_modules_from_arch(arch_modules_path)
    except ArchError as e:
        raise ValueError(str(e)) from e


# ---- skill 加载证据门（软宣言 -> 硬门禁）：pre-model 强制 4 建模规范 skill 证据 ----
REQUIRED_MODEL_SKILLS = ("mbd-modeling-skill", "mbd-naming-skill",
                         "mbd-arch-skill", "mbd-check-rules")


def _check_skill_load(path: str) -> tuple:
    """读取 project/traceability/spawn/skill-load.json：skills 含全部 REQUIRED_MODEL_SKILLS 即通过。

    证据由 mbd-dev-model 步骤 2.0 写入（Skill 加载成功后）；缺失/损坏/缺项 → fail。
    """
    p = Path(path)
    if not p.is_file():
        return False, f"缺 skill 加载证据 {path}（先执行 mbd-dev-model 步骤 2.0 加载 4 个建模规范 skill 并写证据）"
    try:
        d = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError, json.JSONDecodeError):
        return False, f"证据文件损坏（非 JSON）：{path}"
    missing = [s for s in REQUIRED_MODEL_SKILLS if s not in (d.get("skills") or [])]
    if missing:
        return False, f"证据 skills 缺失: {missing}"
    return True, ""


def check_gate(gate: str, phase: str, args) -> tuple[bool, str]:
    """mbd 子流程门禁。pre=前置检查（放行进阶段），post=本阶段产物检查。

    关键修复：plan pre 不检查任务书（空目录首次执行可进入），plan post 才检查任务书。
    第四轮 §6.3：post 阶段接入真实 slices 资产校验（required/planned 分层，repo_root 传入）。
    """
    mbd = _mbd_modules(args.arch_modules)
    if not mbd:
        return True, "无 MBD 模块（纯 C 轨），no-op"

    # 第四轮 §6.3 + 第五轮 §4.3：post 阶段统一跑 slices 真实资产校验
    # （profile：model-post 只要求 plan+model；codegen-post 要求 plan/model/codegen/
    #   wrapper/integration，verification 只以 planned 呈现，不提前阻断）。repo_root 已归一化。
    if phase == "post" and gate in ("model", "codegen"):
        profile = "model-post" if gate == "model" else "codegen-post"
        slice_errs = _slices_errors(args, profile=profile)
        if slice_errs:
            head = "; ".join(slice_errs[:3])
            more = f"（共 {len(slice_errs)} 项）" if len(slice_errs) > 3 else ""
            return False, f"slices 资产校验未过[{profile}]: {head}{more}"

    if gate == "plan":
        plan_dir = Path(args.plan_dir)
        if phase == "pre":
            # 空目录首次执行必须允许进入 plan（生成任务书），不自锁。
            return True, ""
        # post：每 mbd 模块至少一份任务书 + rte contract + scope 可表达性（R4/R6）
        if not plan_dir.is_dir():
            return False, f"建模任务书目录缺失：{plan_dir}（post-plan 须已生成任务书）"
        for m in mbd:
            if not list(plan_dir.glob(f"MOD-{m['module_id'].split('-')[1]}-*.md")):
                return False, f"缺 mbd 模块建模任务书: {m['module_id']}"
        if args.rte_contract and Path(args.rte_contract).exists():
            ok_exp, reason_exp = check_scope_expressibility(args)
            if not ok_exp:
                return False, f"post-plan scope 门未过: {reason_exp}"
        return True, ""
    if gate == "model":
        plan_dir = Path(args.plan_dir)
        if phase == "pre":
            # pre-model: 检查任务书 + RTE contract 就绪 + skill 加载证据（硬门禁）
            if not plan_dir.is_dir() or not list(plan_dir.glob("MOD-*-*.md")):
                return False, f"pre-model 缺建模任务书：{plan_dir}"
            if not args.rte_contract or not Path(args.rte_contract).exists():
                return False, f"pre-model 缺 rte_contract.json：{args.rte_contract}"
            # 清单 4：RTE 契约覆盖度门（每 mbd 模块 signals≥1 + sw-if 提取基线 + fallback 标记
            #          + R6 v2 schema 检查：v1 旧契约阻断）
            cov_ok, cov_reason = check_rte_coverage(args)
            if not cov_ok:
                return False, f"pre-model RTE 契约覆盖度未过: {cov_reason}"
            # R4/R6：scope 可表达性门（规则包外置；v1 契约无 scope 段在此二次拦截）
            exp_ok, exp_reason = check_scope_expressibility(args)
            if not exp_ok:
                return False, f"pre-model scope 门未过: {exp_reason}"
            if not args.skip_skill_check:
                ok_s, reason_s = _check_skill_load(args.skill_load)
                if not ok_s:
                    return False, f"pre-model 未过 skill 加载证据门: {reason_s}"
            return True, ""
        # post-model: 模型产物（R3 manifest 契约：以 manifest 声明的文件名为准）
        from mbd_contract import check_mbd_generated
        ok, gen_missing = check_mbd_generated(args.arch_modules, args.gen_root)
        if not ok:
            return False, f"MBD 模型产物缺失: {[m['item'] for m in gen_missing[:5]]}"
        return True, ""
    if gate == "codegen":
        gen_root = Path(args.gen_root)
        if not gen_root.is_dir():
            return False, f"生成代码根目录缺失：{gen_root}"
        if phase == "pre":
            # pre-codegen: 检查模型产物已存在 + RTE contract 就绪
            pre_ok, pre_reason = check_gate("model", "post", args)
            if not pre_ok:
                return False, f"pre-codegen 依赖模型产物未就绪: {pre_reason}"
            # 清单 4：RTE 契约覆盖度门（每 mbd 模块 signals≥1 + sw-if 提取基线 + fallback 标记）
            cov_ok, cov_reason = check_rte_coverage(args)
            if not cov_ok:
                return False, f"pre-codegen RTE 契约覆盖度未过: {cov_reason}"
            return True, ""
        # post-codegen: generated 完整（R3 §8.3 逐模块检查）
        # ① 逐模块 manifest + 模型 .c/.h + rtwtypes.h
        from mbd_contract import check_mbd_generated
        ok, gen_missing = check_mbd_generated(args.arch_modules, args.gen_root)
        if not ok:
            return False, f"codegen 模型产物缺失: {[m['item'] for m in gen_missing[:5]]}"
        # ② RTE contract + ASW_RTE.h 一致性
        if not args.rte_contract or not Path(args.rte_contract).exists():
            return False, f"post-codegen 缺 rte_contract.json：{args.rte_contract}"
        # 清单 4：RTE 契约覆盖度门（post-codegen 二次复核，fail-closed）
        cov_ok, cov_reason = check_rte_coverage(args)
        if not cov_ok:
            return False, f"post-codegen RTE 契约覆盖度未过: {cov_reason}"
        # R6：post-codegen scope 门二次复核（契约可能中途被降级改写）
        exp_ok, exp_reason = check_scope_expressibility(args)
        if not exp_ok:
            return False, f"post-codegen scope 门未过: {exp_reason}"
        # F1-G3：符号桥接门（storage_class 契约 vs 生成代码实际形态；P0 防线）
        try:
            from check_port_bridge import load_contract as _pb_load, \
                collect_generated_symbols as _pb_sym, adjudicate_module as _pb_adj
            rtc_pb = _pb_load(args.rte_contract)
            pb_fails = []
            for mod_pb in rtc_pb.get("modules") or []:
                mn_pb = mod_pb.get("module") or ""
                model_pb = None
                manifest_pb = Path(args.gen_root) / mn_pb / "mbd_codegen_manifest.json"
                if manifest_pb.is_file():
                    try:
                        with open(manifest_pb, encoding="utf-8") as fpb:
                            model_pb = json.load(fpb).get("model", "").removesuffix(".slx")
                    except (OSError, ValueError, json.JSONDecodeError):
                        model_pb = None
                if not model_pb:
                    pb_fails.append(f"{mn_pb}: 缺 manifest")
                    continue
                sym_pb = _pb_sym(args.gen_root, mn_pb, model_pb)
                res_pb = _pb_adj(mod_pb, args.gen_root, sym_pb)
                pb_fails.extend(f"{r['signal']}({r['verdict']})" for r in res_pb["fail"])
            if pb_fails:
                return False, (f"post-codegen 符号桥接门未过（storage_class 契约 vs 生成代码形态，"
                               f"历史事故 P0 防线）: {'; '.join(pb_fails[:4])}")
        except ValueError as e_pb:
            return False, f"post-codegen 符号桥接门: {e_pb}"
        # F1-G4：构建图覆盖门（model/wrapper/adapter 三件套必须进 ewp；P1 防线）
        try:
            from check_build_coverage import load_build_units as _bc_units, \
                expected_units as _bc_exp
            ewp_dir = Path(args.app_src_root if hasattr(args, "app_src_root") else "project/source/app_src") / "build"
            ewp_paths = [str(p) for p in sorted(ewp_dir.glob("*.ewp"))] if ewp_dir.is_dir() else []
            if not ewp_paths:
                return False, "post-codegen 构建图覆盖门: 未找到 ewp（禁止静默通过）"
            units_bc = _bc_units(ewp_paths)
            if not units_bc:
                return False, "post-codegen 构建图覆盖门: ewp 解析 0 编译单元"
            miss_bc = []
            for mod_bc in mbd:
                # .arch_modules 的 mbd 模块用 module_name 键；expected_units 读 module 键
                exp_mod = dict(mod_bc)
                exp_mod.setdefault("module", mod_bc.get("module_name") or "")
                for e_bc in _bc_exp(exp_mod, "mbd_wrapper"):
                    kind_bc, _, path_bc = e_bc.partition(":")
                    segs = [s for s in path_bc.replace("\\", "/").lower().split("/")
                            if s and s not in ("..", ".")]
                    t2 = "/".join(segs[-2:]) if len(segs) >= 2 else path_bc.lower()
                    t1 = segs[-1] if segs else path_bc.lower()
                    if not any(u.endswith(t2) or u.endswith(t1) for u in units_bc):
                        miss_bc.append(f"{mod_bc.get('module_id')}:{kind_bc}:{path_bc}")
            if miss_bc:
                return False, (f"post-codegen 构建图覆盖门未过（P1 防线，编译清单缺员）: "
                               f"{'; '.join(miss_bc[:4])}")
        except (OSError, ValueError, json.JSONDecodeError) as e_bc:
            return False, f"post-codegen 构建图覆盖门: {e_bc}"
        if not args.rte_file or not Path(args.rte_file).exists():
            return False, f"post-codegen 缺 ASW_RTE.h：{args.rte_file}"
        from mbd_contract import check_rte_contract
        ok, missing = check_rte_contract(args.rte_contract, args.rte_file)
        if not ok:
            return False, f"RTE 契约不一致: {[m['item'] for m in missing[:5]]}"
        # ③ wrapper/adapter/ASW_RTE.c 逐模块存在性（R3 §8.3）
        gen_root = Path(args.gen_root)
        rte_dir = Path(args.rte_file).parent
        mbd_wrapper_root = rte_dir.parent / "mbd_wrapper"   # 数据模型 §4 落点：app_src/mbd_wrapper/
        wmissing = []
        for m in mbd:
            gdir = gen_root / m["module_name"]
            manifest = None
            from mbd_contract import load_codegen_manifest
            manifest = load_codegen_manifest(str(gdir))
            wrapper_c = manifest.get("wrapper_c") if manifest else None
            # 路径解析（B-4a 修复）：wrapper_c 为相对名——按落点表 mbd_wrapper/ 优先，
            # 兼容 gdir 下与 CWD 相对。任一存在即通过（manifest 声明为准，不允许猜名）。
            wpath = None
            if wrapper_c:
                for cand in (mbd_wrapper_root / wrapper_c, gdir / wrapper_c, Path(wrapper_c)):
                    try:
                        if cand.is_file():
                            wpath = cand
                            break
                    except OSError:
                        continue
            if not wpath:
                wmissing.append(f"{m['module_id']}:wrapper 缺失/未在 manifest 声明（{wrapper_c}）")
            adapter = rte_dir / f"{m['module_name']}_rte_adapter.c"
            if not adapter.is_file():
                wmissing.append(f"{m['module_id']}:adapter 缺失 {adapter.name}")
            if not (rte_dir / "ASW_RTE.c").is_file():
                wmissing.append(f"{m['module_id']}:ASW_RTE.c 缺失")
        if wmissing:
            return False, f"codegen 集成产物缺失: {wmissing}"
        return True, ""
    if gate == "layout":
        # P1 门禁化（2026-09-07 DEC）：布局优化从「无门禁旁路」收编为门禁驱动阶段。
        # 顺序硬约束机器落地：layout 依赖 post-codegen rc=0（工作台 baseline 取自 codegen 后冻结 slx）。
        # P2 接线（2026-09-11，UF-20260911-004）：本门自 09-07 建成后全仓 0 调用者（死代码），
        #   且 mbd-dev 步骤 0 明写「布局记录缺失不影响重入判定」→ 阶段 4 在自动化链上永不触发。
        #   现由 mbd-dev 步骤 4（pre/post 两相）与 swe-coding-do-spawn 收口条件共同调用；
        #   语义定为「必跑免阻」：本门只判**阶段有没有被进入并登记终态**，不判布局质量。
        pre_ok, pre_reason = check_gate("codegen", "post", args)
        if not pre_ok:
            return False, f"pre-layout 依赖 codegen 产物未就绪: {pre_reason}"
        from mbd_contract import load_codegen_manifest
        gen_root = Path(args.gen_root)
        missing = []
        for m in mbd:
            mn = m["module_name"]
            gdir = gen_root / mn
            manifest = load_codegen_manifest(str(gdir))
            model = (manifest.get("model") or "") if manifest else ""
            model_stem = model[:-4] if model.endswith(".slx") else (model or mn)
            ws = gdir / f"{model_stem}_layout_optimizer"
            if not ws.is_dir():
                missing.append(f"{m['module_id']}:{mn} 工作台未建（{ws.name}/，先跑 init_workspace 或落 SKIPPED/FAILED 登记）")
                continue
            # 免阻语义（UF-20260911-004）：SKIPPED=显式跳过（如环境无 Simulink），
            # FAILED=agent 跑过但失败/超时/异常——二者均为**合法终态**，登记即放行。
            # 布局只影响图面可读性、不影响代码功能，不得阻断 codegen 收口与 build 汇合。
            if (ws / "SKIPPED").is_file() or (ws / "FAILED").is_file():
                continue
            if phase == "pre":
                if not (ws / "temp" / f"{model_stem}_baseline.slx").is_file():
                    missing.append(f"{m['module_id']}:{mn} 工作台缺 baseline 快照（temp/{model_stem}_baseline.slx）")
                continue
            # post：layout 产物 + exec_log 留痕（执行证据）
            if not (ws / f"{model_stem}_layout.slx").is_file():
                missing.append(f"{m['module_id']}:{mn} 缺 {model_stem}_layout.slx（post-layout 产物）")
            if not (ws / "temp" / "exec_log.md").is_file():
                missing.append(f"{m['module_id']}:{mn} 缺 temp/exec_log.md 留痕（断点续跑与审计唯一依据）")
        if missing:
            label = "pre-layout 工作台未就绪" if phase == "pre" else "post-layout 布局产物缺失"
            return False, f"{label}: {missing[:4]}"
        return True, ""
    return False, f"未知 gate/phase: {gate}/{phase}"


def main(argv: Optional[list] = None) -> int:
    from cli_io import cli_emit, ensure_utf8_stdio, print_json

    ensure_utf8_stdio()  # P1-2：Windows 管道（GBK）与 PowerShell（UTF-8）解码错配修复
    ap = argparse.ArgumentParser(description="MBD internal sub-flow gate (rc=0 pass / rc=2 block)")
    ap.add_argument("--gate", required=True, choices=["plan", "model", "codegen", "layout"])
    ap.add_argument("--phase", choices=["pre", "post"], default="post",
                    help="pre=stage entry pre-check / post=stage product check")
    ap.add_argument("--arch-modules", required=True, help=".arch_modules.json path")
    ap.add_argument("--plan-dir", default=f"{PROJECT_ROOT}/tasks/mbd-dev/plan")
    ap.add_argument("--gen-root", default=f"{PROJECT_ROOT}/source/app_src/mbd_gen")
    ap.add_argument("--rte-contract", default=f"{PROJECT_ROOT}/tasks/mbd-dev/.spawn/rte_contract.json")
    ap.add_argument("--rte-file", default=f"{PROJECT_ROOT}/source/app_src/rte/ASW_RTE.h")
    ap.add_argument("--sw-if-dir", default="project/specs/sw-arch/sw-if",
                    help="sw-if 目录（RTE 契约覆盖度 sw-if 提取基线；提取 0 → 阻断）")
    ap.add_argument("--skill-load", default=f"{PROJECT_ROOT}/tasks/mbd-dev/.spawn/skill-load.json",
                    help="skill 加载证据文件（pre-model 硬门禁）")
    ap.add_argument("--scope-rules", default=f"{PROJECT_ROOT}/config/mbd-scope-rules.yaml",
                    help="scope 可表达性规则包（R4；缺失→规则跳过并告警，fail-open）")
    ap.add_argument("--skip-skill-check", action="store_true",
                    help="跳过 skill 加载证据门（调试/兼容逃生舱；交付不建议跳过）")
    ap.add_argument("--repo-root", default=".", help="repo root (asset existence resolution base)")
    ap.add_argument("--json", action="store_true", help="JSON output")
    args = ap.parse_args(argv)
    # R4 §6.1：统一 repo_root 解析（相对 → 相对 CWD 的绝对路径；失败则保留原值由校验报错）
    try:
        args.repo_root = os.path.abspath(args.repo_root)
    except OSError:
        pass

    try:
        ok, reason = check_gate(args.gate, args.phase, args)
    except ValueError as e:
        if args.json:
            # ensure_ascii=True：纯 ASCII JSON，任何管道/GBK 控制台都可 json.loads（P1-2）
            print_json({"ok": False, "gate": args.gate, "phase": args.phase,
                        "errors": [str(e)], "reason": str(e)})
        else:
            cli_emit(f"[mbd_gate] BLOCK 阶段「{args.gate}/{args.phase}」: {e}", stream=sys.stderr)
        return 2
    if args.json:
        # 第五轮 §8.1：所有主入口 JSON 最小公共字段（schema/ok/rc/repo_root/checked_stages/
        # present/planned/missing/errors）——工具可追加业务字段，不可删机器字段
        import os as _os
        arch = _read_arch(args.arch_modules)
        assets = {"checked_stages": [], "present": [], "planned": [], "missing": []}
        if arch is not None and ok:
            try:
                profile = "model-post" if args.gate == "model" else (
                    "codegen-post" if args.gate == "codegen" else "plan-post")
                assets = validate_arch_assets(arch, repo_root=args.repo_root, profile=profile)
            except Exception:  # noqa: BLE001 — 业务字段失败不影响主结果
                assets = {"checked_stages": [], "present": [], "planned": [], "missing": []}
        print_json({
            "schema": "yxspec.mbd-gate/v1",
            "ok": ok, "rc": 0 if ok else 2,
            "gate": args.gate, "phase": args.phase,
            "repo_root": _os.path.abspath(args.repo_root),
            "checked_stages": assets["checked_stages"],
            "present": assets["present"],
            "planned": assets["planned"],
            "missing": assets["missing"],
            "errors": [] if ok else [reason], "reason": "" if ok else reason,
        })
    elif not ok:
        cli_emit(f"[mbd_gate] BLOCK 阶段「{args.gate}/{args.phase}」{reason}", stream=sys.stderr)
    return 0 if ok else 2


if __name__ == "__main__":
    sys.exit(main())
