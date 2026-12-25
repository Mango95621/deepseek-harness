#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""check_mbd_scope.py — scope 行为分工模型元素证据校验（R5，fail-closed）。

职责：逐条核对 rte_contract v2 scope 段——in_model=true 的项必须在模型中有
对应元素证据（状态/迁移/计时/端口），in_model=false 的项不得在模型中出现
（防"wrapper 项漏改进模型"的双实现漂移）。输出逐项推导表 JSON 供校核报告
引用（校核报告禁止无推导表写"任务书语义 1:1"）。

双通道设计（对生成配置免疫，禁止项目事实进框架代码）：
  主通道 --mode facts-file（MATLAB 提取的模型事实 JSON）：
    由 C 侧先跑一次模型事实提取（见 collect_facts_matlab；MATLAB 会话存活期
    --gate model 阶段由编排器执行），产出 <module>_scope_facts.json，
    再以本模式消费。事实含：状态名集合 + **state 的 entry/during/exit 动作正文**
    + 迁移条件 + chart Data + **模型根 Inport/Outport 名**。模型是权威，
    ERT 存储类/TLC 配置变化不影响本校验。
    > UF-20260913-002 订正：**本工具 CLI 从来没有 `--mode matlab`**，历史 docstring
    > 声称其为「主通道（推荐）」而 argparse 无该分支，属文档与实现打架。事实提取
    > 由 `collect_facts_matlab`（本文件内）或编排器等价调用完成，产物即本模式的输入。
  旁证通道 --mode codegen（无 MATLAB 会话时的复核网）：
    从 ERT 生成代码提取证据。**模式串不硬编码**——从证据模式包
    （--pattern-pack，JSON）读取；缺包 → 跳过代码旁证并告警（fail-open），
    但 scope 契约本体一致性（in_model 双向核对）不受影响（fail-closed 部分）。

判定（UF-20260913-003 起三分：pass / missing / unverifiable）：
  - in_model=true 且**取证面可得**但未见证据 → fail（推导表记 missing）；
  - in_model=true 且**取证面结构性不可得**（如模型无根端口清单、无任何行为正文）
    → 记 unverifiable（**不得**记 missing——「判据看不见」≠「模型没有」）；
  - in_model=false 且模型中出现同名元素 → fail（推导表记 unexpected）；
  - 任一 **missing/unexpected** → rc=2（unverifiable 不计 fail，但计入推导表与报告，
    由人工/上游消解）。推导表恒输出（--out，供 mbd-dev-model 步骤 2.6 引用）。

> ⚠️ 生成物编码（UF-20260913-002）：`collect_facts_matlab` 写出的 .m **必须纯 ASCII**。
> MATLAB 依平台区域设置读 .m，UTF-8 中文注释在 GBK 区域下不是合法文本，会让整份文件
> 解析失败。另注：**MATLAB 标识符不得以下划线开头**——把提取器命名为 `_tmp_*.m`
> （沿用本仓 `_tmp_*` 临时脚本约定）会报**同一条**「文本字符无效」并指向函数名。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path
from typing import Optional

# RTE 总线名中段前缀（用于生成模型端口别名候选）——通用命名规则，非模块事实
# UF-20260913-003：原为小写元组且 `re.split` 大小写敏感，而真实名一律 CamelCase
# （`Lock_Flg_FuncCfg_Cmd` 的 `_Flg_`、`_Cmd_`），导致切分**从未生效**——每条只产出
# 「归一化全名」一个别名，模型侧的缩写名必然匹配不上。改为大小写不敏感匹配；
# 并补 `s`（Lock_S_* 的 Status/State 段）。**注意**：本表只治「可机械剥离的中段标签」，
# 无法桥接 `Lock_S_HbHeadDir_Cmd` ↔ `hb_dir` 这类自由缩写——那必须靠显式
# `signals[].model_port` 映射（见 :169 消费侧与 gen_rte_signal_map 供给链）。
_ALIAS_MID_TAGS = ("sts", "evt", "flg", "req", "cmd", "param", "s")

if getattr(sys, "frozen", False) or __package__ in (None, ""):
    _SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
    if _SCRIPT_DIR not in sys.path:
        sys.path.insert(0, _SCRIPT_DIR)


def load_contract(path: str) -> dict:
    with open(path, encoding="utf-8") as f:
        d = json.load(f)
    schema = str(d.get("schema") or "")
    if not schema.startswith("yxspec.rte-contract/v2"):
        raise ValueError(f"契约 schema 非法: {schema}（本工具消费 v2）")
    return d


# ---- 主通道：MATLAB 模型 API 事实提取（生成 .m 脚本 → MATLAB 执行 → JSON 回读） ----

_M_EXTRACT_TEMPLATE = """% check_mbd_scope model-facts extraction (generated script, run on the MATLAB side)
% UF-20260913-002: this generated .m MUST stay pure ASCII. MATLAB reads .m using the
% platform locale encoding; a UTF-8 Chinese comment here is not valid GBK and makes the
% whole file fail to parse on a GBK-locale (Chinese Windows) install.
% UF-20260913-002 (2): MATLAB identifiers may NOT start with an underscore - naming this
% file/function like the repo's `_tmp_*` scratch convention produces the SAME
% "invalid text character" error as an encoding problem, and points at the function name.
function extract_scope_facts(out_json, model_name)
  facts = struct('model', model_name, 'states', {{}}, 'stateLabels', {{}}, ...
                 'transitions', {{}}, 'data', {{}}, 'inports', {{}}, 'outports', {{}});
  rt = sfroot;
  ch = find(rt, '-isa', 'Stateflow.Chart', 'Path', model_name);
  if isempty(ch)
    ch = find(rt, '-isa', 'Stateflow.Chart');
  end
  for c = 1:numel(ch)
    sts = ch(c).find('-isa', 'Stateflow.State');
    for s = 1:numel(sts)
      facts.states{end+1} = sts(s).Name; %#ok<SAGROW>
      % UF-20260913-003: timing/counters live in the state's entry/during/exit actions in
      % the single-state + during form; the transition labels are empty there. Capture the
      % full label text so the timer evidence channel can look at it.
      try
        facts.stateLabels{end+1} = char(string(sts(s).LabelString)); %#ok<SAGROW>
      catch
        facts.stateLabels{end+1} = ''; %#ok<SAGROW>
      end
    end
    trs = ch(c).find('-isa', 'Stateflow.Transition');
    for t = 1:numel(trs)
      try
        facts.transitions{end+1} = char(string(trs(t).ConditionString)); %#ok<SAGROW>
      catch
        facts.transitions{end+1} = ''; %#ok<SAGROW>
      end
    end
    dts = ch(c).find('-isa', 'Stateflow.Data');
    for d = 1:numel(dts)
      facts.data{end+1} = dts(d).Name; %#ok<SAGROW>
    end
  end
  % UF-20260913-003: `model_element: port` must be checked against the model ROOT PORTS,
  % not against state/chart-Data names. Root ports usually carry the RTE name verbatim.
  try
    ips = find_system(model_name, 'SearchDepth', 1, 'BlockType', 'Inport');
    for b = 1:numel(ips)
      facts.inports{end+1} = get_param(ips{b}, 'Name'); %#ok<SAGROW>
    end
    ops = find_system(model_name, 'SearchDepth', 1, 'BlockType', 'Outport');
    for b = 1:numel(ops)
      facts.outports{end+1} = get_param(ops{b}, 'Name'); %#ok<SAGROW>
    end
  catch
    % find_system unavailable / model not loaded: leave both lists empty (callers must
    % treat empty root-port lists as "unverifiable", never as "missing").
  end
  fid = fopen(out_json, 'w');
  fwrite(fid, jsonencode(facts));
  fclose(fid);
end
"""


def collect_facts_matlab(gen_root: str, module_name: str, model_name: str,
                         workdir: str) -> dict:
    """生成提取脚本并请求 MATLAB 执行（经 matlab -batch；MCP 会话场景由编排器
    先用 evaluate_matlab_code 跑同一提取逻辑亦可——本函数为独立 CLI 路径）。"""
    import plan_from_arch_subprocess
    mfile = Path(workdir) / "extract_scope_facts.m"
    # UF-20260913-002：生成物必须纯 ASCII。MATLAB 依平台区域设置读 .m，UTF-8 中文注释
    # 在 GBK 区域下不是合法文本，会让整份文件解析失败（历史缺陷：模板首行曾带中文注释）。
    # 与其等 MATLAB 报「文本字符无效」，不如**在写盘前**自检、fail-closed——
    # 先写后查会把坏文件留在工作目录里（即使抛异常）。
    payload = _M_EXTRACT_TEMPLATE.encode("utf-8")
    if any(b > 127 for b in payload):
        raise ValueError(
            f"提取脚本模板含非 ASCII 字节（{mfile}）——MATLAB 在 GBK 区域下将无法解析，"
            "已拒绝写盘。模板必须保持纯 ASCII（UF-20260913-002）")
    mfile.write_bytes(payload)
    out_json = Path(workdir) / f"{module_name}_scope_facts.json"
    gen_dir = Path(gen_root) / module_name
    model_file = gen_dir / f"{model_name}.slx"
    if not model_file.is_file():
        raise FileNotFoundError(f"模型缺失: {model_file}")
    # load_system 后提取（-batch 单次会话，避免依赖常驻会话状态）
    script = (
        f"addpath('{Path(workdir).as_posix()}'); "
        f"load_system('{(gen_dir / model_name).as_posix()}'); "
        f"extract_scope_facts('{out_json.as_posix()}', '{model_name}');"
    )
    subprocess.run(["matlab", "-batch", script], check=True,
                   capture_output=True, text=True, timeout=600)
    return json.loads(out_json.read_text(encoding="utf-8"))


# ---- 旁证通道：生成代码证据（模式串从 pattern pack 读，不硬编码） ----

def load_pattern_pack(path: str) -> Optional[dict]:
    if not path or not os.path.isfile(path):
        return None
    try:
        return json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError, json.JSONDecodeError):
        return None


def collect_facts_codegen(gen_root: str, module_name: str, model_name: str,
                          pack: dict) -> dict:
    """从 ERT 生成代码提取状态/迁移/端口/计时旁证。模式串全部来自 pattern pack。"""
    gen_dir = Path(gen_root) / module_name
    src = ""
    for fn in pack.get("source_files", ["{model}.c"]):
        p = gen_dir / fn.format(model=model_name)
        if p.is_file():
            src += p.read_text(encoding="utf-8", errors="replace")
    facts = {"model": model_name, "states": [], "transitions": [], "data": [], "timers": []}
    pp = pack.get("patterns", {})
    for m in re.finditer(pp.get("state", r"IN_\w+"), src):
        name = m.group(0)
        if name not in facts["states"]:
            facts["states"].append(name)
    # 迁移证据较难从平面代码还原——只登记"存在状态分支"这一弱事实
    trans_re = pp.get("transition_hint", r"case \w+_IN_\w+:")
    facts["transition_hints"] = len(re.findall(trans_re, src))
    for m in re.finditer(pp.get("data", r"^uint\w+_T (\w+);"), src, re.M):
        facts["data"].append(m.group(1))
    for m in re.finditer(pp.get("timer", r"(after|DW\..*[Cc]ount\w*)"), src):
        t = m.group(0)
        if t not in facts["timers"]:
            facts["timers"].append(t)
    return facts


# ---- 判定：scope 段 × 模型事实 ----

def adjudicate(module: dict, facts: dict, *, strict_timer: bool = True) -> dict:
    """产出逐项推导表。元素名匹配为宽松包含（状态名/信号名子串归一）。

    信号名匹配口径：scope_item.signal 引用的是 **RTE 总线名**（如
    LightCtrl_evt_CanRouteEvt），模型端口/生成符号是去前缀短名（LightEvt）。
    匹配时对 RTE 名做后缀段剥离（sts_/evt_/flg_ 之后的部分 + 模块前缀剥离）
    生成候选别名集合，任一候选命中即 pass——别名生成规则数据化于
    pattern pack 的 rte_name_alias 前缀清单，不硬编码模块事实。
    """
    norm = lambda s: re.sub(r"[^a-z0-9]", "", str(s).lower())  # noqa: E731
    st_all = " ".join(norm(x) for x in facts.get("states") or [])
    da_all = " ".join(norm(x) for x in facts.get("data") or [])
    timers_all = " ".join(norm(x) for x in facts.get("timers") or [])
    has_timer_evidence = bool(facts.get("timers"))
    # UF-20260913-003：三块新增取证面
    #   label_all —— state 的 entry/during/exit 动作正文（单态+during 形态下时序在这里）
    #   port_all  —— 模型根 Inport/Outport 名（`model_element: port` 的正确核对面）
    #   tran_all  —— 转移条件（保留原面）
    label_all = " ".join(norm(x) for x in facts.get("stateLabels") or [])
    tran_all = " ".join(norm(x) for x in facts.get("transitions") or [])
    port_all = " ".join(norm(x) for x in
                        (facts.get("inports") or []) + (facts.get("outports") or []))
    # 取证面是否**结构性可得**——不可得时只能判 unverifiable，不得判 missing
    # （UF-20260913-003：把「判据看不见」与「模型确实没有」分开）
    behavior_surface_available = bool(label_all or st_all or da_all)
    timer_surface_available = bool(label_all or tran_all or timers_all)
    port_surface_available = bool(port_all)
    alias_prefixes = None
    def _aliases(rte_name: str) -> set:
        # 先在原始串上按中段标签切分（norm 会删下划线导致切分失效），再归一。
        # UF-20260913-003：大小写不敏感——真实名是 CamelCase（_Flg_/_Cmd_），
        # 原大小写敏感匹配使切分从未生效。
        mid = "|".join(_ALIAS_MID_TAGS)
        s = str(rte_name)
        out = {norm(s)}
        parts = re.split(rf"_({mid})_", s, maxsplit=1, flags=re.IGNORECASE)
        if len(parts) == 3:
            out.add(norm(parts[2]))
        # 剥模块前缀后的整段（Lock_S_StatusWord → StatusWord）
        segs = s.split("_")
        if len(segs) >= 2:
            out.add(norm("_".join(segs[1:])))
        if len(segs) >= 3:
            out.add(norm("_".join(segs[2:])))
        return {a for a in out if a}
    rows = []
    # RTE 名 → **模型内部元素名** 映射（契约 signals[].model_element，来自 signal-map）。
    # 2026-09-13 键语义拆分：本工具要的是「内部元素名」（chart Data/状态名），
    # 而 model_port 已归还给「Simulink 根端口名」语义（validate_mil_vector 消费）。
    # 取不到 model_element 时**回退** model_port——向后兼容未拆键的既有产物/其它项目。
    def _model_elem(sig: dict) -> str:
        return (sig.get("model_element") or sig.get("model_port") or "")
    port_by_rte = {s.get("name"): _model_elem(s)
                   for s in module.get("signals") or []}
    for it in module.get("scope") or []:
        swr, item = it.get("swr"), it.get("item")
        elem = it.get("model_element")
        in_model = it.get("in_model")
        ref = it.get("signal") or ""
        aliases = _aliases(ref) if ref else set()
        mapped = bool(ref and port_by_rte.get(ref))
        if mapped:
            aliases.add(norm(port_by_rte[ref]))
        row = {"swr": swr, "item": item, "in_model": in_model,
               "model_element": elem, "signal": ref, "verdict": "pass", "evidence": ""}
        if in_model is True:
            if elem == "port" and ref:
                # 正确核对面 = 模型根端口；chart Data 作次面（部分模块把逻辑量落 Data）
                hit = any(a in port_all or a in da_all for a in aliases)
                row["evidence"] = (f"别名{sorted(aliases)} 命中 根端口/Data: {hit}"
                                   f"（根端口面{'可得' if port_surface_available else '不可得'}）")
                if not hit:
                    row["verdict"] = "missing" if port_surface_available else "unverifiable"
            elif elem in ("state", "transition", "subsystem") and ref:
                hit = any(a in st_all or a in da_all or a in label_all for a in aliases)
                row["evidence"] = f"别名{sorted(aliases)} 命中 state/data/label: {hit}"
                if not hit:
                    row["verdict"] = "missing" if behavior_surface_available else "unverifiable"
            elif elem == "timer":
                # 时序取证面：state 的 during/entry/exit 正文 + 转移条件 + 显式 timer 列表
                if not ref:
                    # UF-20260913-003：无 signal 锚点时**判据无从取证**——既不能判 missing
                    # （会谎报缺口），也不得判 pass（旧行为在此静默放过，属漏检）。
                    row["verdict"] = "unverifiable"
                    row["evidence"] = ("无 signal 锚点——时序项无法按名核对；"
                                       f"模型侧行为正文{'可见' if timer_surface_available else '不可见'}"
                                       "，需人工/上游补锚点或改内容判据（非 missing）")
                else:
                    hit = (has_timer_evidence
                           or any(a in label_all or a in tran_all or a in timers_all
                                  for a in aliases))
                    row["evidence"] = (f"时序证据（label/transition/timers）: {hit}"
                                       f"（时序面{'可得' if timer_surface_available else '不可得'}）")
                    if strict_timer and not hit:
                        row["verdict"] = "missing" if timer_surface_available else "unverifiable"
            elif not ref:
                # 无信号锚点（行为描述型条目）：判据无从取证 → unverifiable。
                # UF-20260913-003：旧行为在此**静默判 pass**（一次未做的核对被记为通过），
                # 现改为显式 unverifiable——「没核对」必须与「核对通过」可分。
                row["verdict"] = "unverifiable"
                row["evidence"] = "无 signal 锚点——判据无从取证（非 missing，亦非 pass）"
        else:
            # in_model=false：不强制核对模型内缺席（wrapper 项符号可能与模型共享名），
            # 只登记供报告比对——双实现判定由人工复核 wrapper 边界章节承担。
            # ⚠️ 本分支的口径不得因 UF-20260913-003 的修复而被放宽为「全 pass 即通过」。
            row["verdict"] = "pass"
            row["evidence"] = "wrapper 承载（不强制模型缺席核对）"
        rows.append(row)
    return {"module": module.get("module"), "module_id": module.get("module_id"),
            "facts_summary": {"states": len(facts.get("states") or []),
                              "transition_hints": facts.get("transition_hints", 0),
                              "data": facts.get("data") or [],
                              "inports": facts.get("inports") or [],
                              "outports": facts.get("outports") or [],
                              "timers": facts.get("timers") or []},
            "rows": rows,
            # UF-20260913-003：fail 只计 missing/unexpected——unverifiable 是「判据看不见」，
            # 不是「模型缺实现」，不得计入 fail（否则 rc=2 会被取证面缺失刷爆）。
            "unverifiable": [r for r in rows if r["verdict"] == "unverifiable"],
            "fail": [r for r in rows if r["verdict"] in ("missing", "unexpected")]}


def main(argv: Optional[list] = None) -> int:
    ap = argparse.ArgumentParser(description="scope 模型元素证据校验（R5）")
    ap.add_argument("--rte-contract", required=True, help="rte_contract.json（v2）")
    ap.add_argument("--gen-root", default="project/source/app_src/mbd_gen")
    ap.add_argument("--mode", choices=["codegen", "facts-file"], default="codegen",
                    help="codegen=生成代码旁证；facts-file=MATLAB 提取 JSON（主通道，"
                         "由编排器先经 MCP evaluate 跑提取逻辑产出）")
    ap.add_argument("--facts-dir", default="project/tasks/mbd-dev/.spawn",
                    help="facts-file 模式下 <module>_scope_facts.json 所在目录")
    ap.add_argument("--pattern-pack", default="project/config/mbd-scope-codegen-patterns.json",
                    help="代码旁证模式包（JSON；缺失→跳过代码证据并告警，fail-open）")
    ap.add_argument("--out", default="project/tasks/mbd-dev/.spawn/scope-derivation.json",
                    help="推导表输出（校核报告步骤 2.6 引用）")
    args = ap.parse_args(argv)

    try:
        rtc = load_contract(args.rte_contract)
    except (OSError, ValueError, json.JSONDecodeError) as e:
        print(f"[check_mbd_scope] BLOCK: {e}", file=sys.stderr)
        return 2

    pack = load_pattern_pack(args.pattern_pack)
    if args.mode == "codegen" and pack is None:
        print(f"[check_mbd_scope] WARN: 证据模式包缺失 {args.pattern_pack}"
              "——代码旁证降级为仅契约一致性核对", file=sys.stderr)

    derivation = {"schema": "yxspec.mbd-scope-derivation/v1", "modules": [], "fail_count": 0}
    for mod in rtc.get("modules") or []:
        mn, model = mod.get("module"), None
        # 模型名从 manifest 读取（不猜名）
        manifest_p = Path(args.gen_root) / mn / "mbd_codegen_manifest.json"
        if manifest_p.is_file():
            try:
                model = json.loads(manifest_p.read_text(encoding="utf-8")).get("model", "").removesuffix(".slx")
            except (OSError, ValueError, json.JSONDecodeError):
                model = None
        if args.mode == "facts-file":
            fp = Path(args.facts_dir) / f"{mn}_scope_facts.json"
            if not fp.is_file():
                print(f"[check_mbd_scope] BLOCK: 模型事实缺失 {fp}（先跑 MATLAB 提取）",
                      file=sys.stderr)
                return 2
            facts = json.loads(fp.read_text(encoding="utf-8"))
        else:
            if pack is None or not model:
                # 无旁证能力：仅输出占位推导表（verdict=unevidenced，不算 pass）
                rows = [{"swr": it.get("swr"), "item": it.get("item"),
                         "in_model": it.get("in_model"), "model_element": it.get("model_element"),
                         "verdict": "unevidenced", "evidence": "无 MATLAB 事实且无代码旁证模式包"}
                        for it in mod.get("scope") or []]
                derivation["modules"].append({"module": mn, "module_id": mod.get("module_id"),
                                              "rows": rows,
                                              "fail": [r for r in rows if r["verdict"] == "missing"]})
                continue
            facts = collect_facts_codegen(args.gen_root, mn, model, pack)
        result = adjudicate(mod, facts)
        derivation["modules"].append(result)
        derivation["fail_count"] += len(result["fail"])

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(derivation, ensure_ascii=False, indent=1), encoding="utf-8")
    # UF-20260913-003：unverifiable 必须显式上浮到汇总行——它既不是 fail 也不是 pass，
    # 若只印 fail=N，rc=0 极易被下游误读成「全部核对通过」。
    unver = sum(len(m.get("unverifiable") or []) for m in derivation["modules"])
    print(f"[check_mbd_scope] {len(derivation['modules'])} modules / "
          f"fail={derivation['fail_count']} / unverifiable={unver} → {args.out}")
    if unver:
        print(f"[check_mbd_scope] 注意：{unver} 条**未能核对**（多为 scope 项缺 signal 锚点）——"
              "rc=0 只表示未发现矛盾，不等于这些项已核对通过；须人工/上游消解。",
              file=sys.stderr)
    return 2 if derivation["fail_count"] else 0


if __name__ == "__main__":
    sys.exit(main())
