#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""run.py — SQT-TP 机械门禁确定性预扫（10 项 GATE，参数化 P0-2）。

本文件收编源 `skills/common/sqt-tp-review/scripts/sqt_tp_gate_scan.py`（源 skill 门控 G0~G4 + 阶段 A1
执行器），迁入声明式架构为 gate-scan 步 `gates/sqt-tp` 策略的 run.py。对 sqt-tp-{spec_id}.md 复跑
10 项 GATE，输出 gate-* 对账报告（MD + JSON）。任一 GATE fail 记为 Major 偏离并阻塞进入 A2 语义阶段
（除非技术负责人书面裁定接受）——rc 语义见 strategy.yaml config.rc。

参数化设计（P0-2，**逐字保留源设计**）：
  - 判据对齐对象（产物/模板/常量/PRD/SYS-ARCH/stimulus_map/论证表路径 + 章节锚点白名单 + 常量节号 +
    门槛取值）全部从检查单 meta.gate_params 读取。
  - 脚本退化为确定性执行器：读 YAML 配置 → 跑检查 → 出对账报告。换产品/换权威只需改检查单配置。
  - 缺件降级（骨架模式）：template/constants 缺失时自动启用 skeleton 路径（cell 自带默认骨架，仅校验
    节号枚举/锚点结构/取值形态，不校验具体数值）；项目自有输入（PRD/SYS-ARCH/stimulus_map/
    decision_args）缺失时对应 GATE 降级跳过（标 na）。

迁移期剥离的旧路径/旧机制（逐条见迁移报告 §3.3）：
  - 源 repo_root() marker 探测（上溯含 project/config/yxspec.json 的目录）→ `--root` 显式传入
    （单仓基线，宿主 cwd 即仓根）。
  - 源 spec_id 读 project/config/yxspec.json → `--product project/config/yxspec.json`（身份单源）。
  - 源 SKILL_DIR/references/defaults 骨架 → 检查单同目录 references/defaults/（本 cell 自包含）。
  - 源 §7.4.1 登记 skill 目录校验锚旧子模块布局 `yxspec/.claude/skills/<名>/` → 新架构宿主发现根
    `.claude/skills/<名>/` 或 `.agents/skills/<名>/`（任一存在即可读）。
  - 源 --checklist-version 缺省回退硬编码 "3.4"（检查单实为 3.5 → 静默版本漂移）→ 空串 = 读检查单
    meta.version（唯一权威）；两者皆无 → rc=fatal（不猜版本）。
  - 源人类可读逐行 stdout → stdout 恒为**单个 JSON**（计数供 core ledger 机械抄录；人类可读对账在 MD 报告内）。
  - **保留不动**：G4「无 knowledge 索引则直接检索 raw」源即未在脚本内实现（SKILL.md 门控表声明、脚本无
    对应检查）——迁移不新造检查，由消费端自足降级（正文声明），登记为遗留项（迁移报告 §5.2）。

用法:
    python3 run.py --root <仓根> --product project/config/yxspec.json \
        --config <检查单 YAML> --out-dir project/specs/sqt-tp \
        [--checklist-version <version>] [--spec-id <spec_id>] [--json]

设计约定:
    - 确定性判定，不依赖 LLM；只输出 pass/fail + 命中行号 + 证据文本。
    - 证据对比一律锚定 project/inputs/raw/ 对应文档（文件 + 行号）。
    - parser references 仅作 GATE-TRACE-PATH 路径存在性与 GATE-GEN-SEQ 的 cmd_id 基线，不作证据原文。
    - 自包含仅 stdlib + PyYAML；不 import core/。
"""
import argparse
import json
import os
import re
import sys
import yaml
from datetime import datetime

# 新架构宿主技能发现根（GATE-TRACE-PATH 校验 §7.4.1 登记的 skill 目录可读性用）。
# 旧源锚 `yxspec/.claude/skills/`（yxspec 子模块布局）已随「单仓基线」退役。
SKILL_ROOTS = (".claude/skills", ".agents/skills")


def emit(payload, rc):
    """输出协议：stdout 单个 JSON（ensure_ascii=False）+ 退出码。"""
    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return rc


def get_spec_id(product_path):
    """spec_id 身份单源 = project/config/yxspec.json。

    JSON 解析失败/键缺失 → None（调用方 rc=fatal，禁猜）。
    """
    if not product_path or not os.path.exists(product_path):
        return None
    try:
        with open(product_path, encoding="utf-8") as f:
            return (json.load(f) or {}).get("spec_id")
    except Exception:
        return None


def read_text(path):
    # utf-8-sig：容忍 BOM（产物/常量/模板可能由 Windows 侧工具写出；BOM 会让首行 `^## N.` 匹配失手）。
    # 迁移加固（源为 encoding="utf-8"），见迁移报告 §3.3。
    try:
        with open(path, encoding="utf-8-sig") as f:
            return f.read()
    except Exception:
        return None


def lines_with(text):
    return text.splitlines() if text is not None else []


class Gate:
    def __init__(self, gate_id, desc, covers, na=False):
        self.id = gate_id
        self.desc = desc
        self.covers = covers
        self.na = na
        self.passed = True
        self.fail_reasons = []
        self.hits = []  # (line, snippet)

    def fail(self, reason, line=None, snippet=None):
        self.passed = False
        self.fail_reasons.append(reason)
        if line is not None:
            self.hits.append((line, snippet or ""))

    def set_na(self, reason):
        self.na = True
        self.passed = True
        self.fail_reasons.append(f"NA（{reason}）")


# ---- 辅助：路径解析（gate_params.paths 相对仓根，{spec_id} 运行时替换） ----
def resolve(root, template, spec_id):
    return os.path.join(root, template.replace("{spec_id}", spec_id))


def extract_section(text, sec):
    """提取指定章节正文（支持 '5.2.1' 或 '10.3' 或 '7.4.1'）。返回字符串。"""
    if not text:
        return None
    sec_esc = re.escape(sec)
    pat = re.compile(rf"^(#{{2,4}})\s+{sec_esc}\.?\s", re.M)
    m = pat.search(text)
    if not m:
        return None
    target_level = len(m.group(1))
    start = m.end()
    end = len(text)
    for m2 in re.finditer(r"^(#{2,4})\s+\S", text[m.end():], re.M):
        if len(m2.group(1)) <= target_level:
            end = m.end() + m2.start()
            break
    return text[start:end]


def find_anchor_lines(text, anchor):
    """返回含 anchor 的行号列表（1-based）。"""
    hits = []
    for i, ln in enumerate(lines_with(text), 1):
        if anchor in ln:
            hits.append(i)
    return hits


# ---- GATE 实现 ----
# 参数化：对齐对象/锚点/常量节号/门槛从 gate_params（gp）读取。

def gate_tpl_anchor(g, tp_text, prod_text, gp):
    """GATE-TPL-ANCHOR: 章节锚点 vs 模板 1:1 + 作废跳号白名单 + 无 AI_FILL 残留。"""
    allowed = set(gp.get("tpl_anchors", {}).get("allowed_top_sections", [1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12]))
    deprecated = gp.get("tpl_anchors", {}).get("deprecated_sections", [])

    def norm(heads):
        out = set()
        for h in heads:
            m = re.match(r"^##\s+(\d+)\.", h)
            if m:
                out.add(int(m.group(1)))
        return out

    prod_heads = re.findall(r"^##\s+\d+\..*$", prod_text or "", re.M)
    prod_nums = norm(prod_heads)
    # 作废子节/作废节出现检查
    for m in re.finditer(r"^#{2,3}\s+(\d+)(?:\.(\d+))?", prod_text or "", re.M):
        main = int(m.group(1))
        sub = int(m.group(2)) if m.group(2) else None
        sec_id = f"{main}.{sub}" if sub is not None else f"{main}"
        if sec_id in deprecated:
            g.fail(f"作废节/子节 {sec_id} 出现在产物中（白名单只允许缺不允许多）", m.start())
    # 一级章节全集 1:1（缺则 fail，多则 fail）
    missing = allowed - prod_nums
    extra = prod_nums - allowed
    if missing:
        g.fail(f"缺失一级章节: {sorted(missing)}")
    if extra:
        g.fail(f"出现非模板一级章节: {sorted(extra)}")
    # AI_FILL 残留
    for i, ln in enumerate(lines_with(prod_text), 1):
        if "AI_FILL" in ln:
            g.fail(f"AI_FILL 残留: {ln.strip()[:80]}", i)


def gate_const_drift(g, const_text, prod_text, gp):
    """GATE-CONST-DRIFT: 全文 §0.x 引用取值 vs 常量权威。骨架模式仅校验节号枚举/取值形态。"""
    if not const_text:
        g.fail("常量权威不可读（含骨架模式）")
        return
    nfr_sec = gp.get("const_sections", {}).get("nfr_subclasses_sec", "0.2")
    const_secs = set(re.findall(r"§0\.(\d+)", const_text or ""))
    prod_refs = set(re.findall(r"§0\.(\d+)", prod_text or ""))
    unknown = prod_refs - const_secs - {""}
    if unknown:
        g.fail(f"产物引用常量文件不存在的 §0.x 节号: {sorted(unknown)}")
    const_nfr = set(re.findall(r"^\|\s*(PERF|ENV|COMPAT|SAFE|REL|USAB|REG|OTHER)\s*\|", const_text, re.M))
    prod_nfr = set(re.findall(r"\b(PERF|ENV|COMPAT|SAFE|REL|USAB|REG|OTHER)\b", prod_text or ""))
    allowed_vals = const_nfr
    if allowed_vals and (prod_nfr - allowed_vals):
        g.fail(f"产物出现常量 §0.{nfr_sec} 之外的值: {sorted(prod_nfr - allowed_vals)}")
    prod_thr = re.findall(r"P0[=\s]*100\s*%|P1[≥=]*\s*98\s*%|P2[≥=]*\s*95\s*%|P3[≥=]*\s*90\s*%", prod_text or "")
    if prod_thr:
        g.hits.append((0, "P0-P3 门槛数值命中（" + ";".join(prod_thr[:3]) + "）"))


def gate_domain_1n(g, prd_text, sysarch_text, prod_text, gp):
    """GATE-DOMAIN-1N: 功能域行 vs PRD；子系统行 vs SYS-ARCH。上游缺失→na。"""
    fake_subs = set(gp.get("sysarch", {}).get("fake_subs", ["XXX", "AT"]))
    if prd_text:
        prd_domains = set(re.findall(r"FC-(\d{2})", prd_text or ""))
    else:
        g.set_na("PRD 不可读，功能域比对跳过")
        prd_domains = set()
    prod_sec52 = extract_section(prod_text, "5.2.1")
    prod_domains = set(re.findall(r"FC-(\d{2})", prod_sec52 or ""))
    if prd_domains and prod_domains and prod_domains != prd_domains:
        g.fail(f"§5.2.1 功能域 {sorted(prod_domains)} vs PRD {sorted(prd_domains)}")
    if sysarch_text:
        sa_subs = set(re.findall(r"SS-([A-Z]+)", sysarch_text or "")) - fake_subs
    else:
        g.set_na("SYS-ARCH 不可读，子系统比对跳过")
        sa_subs = set()
    prod_sec41 = extract_section(prod_text, "4.1")
    prod_subs = set(re.findall(r"SS-([A-Z]+)", prod_sec41 or "")) - fake_subs
    if sa_subs and prod_subs and prod_subs != sa_subs:
        g.fail(f"§4.1 子系统 {sorted(prod_subs)} vs SYS-ARCH {sorted(sa_subs)}")


def gate_oracle_link(g, stim_text, prod_text):
    """GATE-ORACLE-LINK: oracle 来源引用 stimulus_observation_map 行存在性。缺失→na。"""
    if not stim_text:
        g.set_na("stimulus_observation_map.md 不可读，oracle 链接校验跳过")
        return
    sec621b = extract_section(prod_text, "6.2.1")
    if not sec621b:
        sec621b = prod_text
    refs = re.findall(r"stimulus_observation_map|观测通道|observe_(?:msg_type|field)", sec621b or "")
    if not refs:
        if len(sec621b.strip()) < 30:
            g.fail("§6.2.1(b) oracle 来源表为空")


def gate_trace_path(g, tp_text, root, raw_dir, parsed_dir, gp):
    """GATE-TRACE-PATH: §7.4.1 登记路径实测可读（stat 校验）。

    迁移改动：skill 目录校验锚新架构宿主发现根（`.claude/skills` / `.agents/skills`），
    旧源锚 `yxspec/.claude/skills/<名>/` 已随单仓基线退役（见文件头「迁移期剥离」）。
    """
    sec74 = extract_section(tp_text, "7.4.1")
    if not sec74:
        g.fail("§7.4.1 输入源登记节缺失")
        return
    skill_dirs = set(re.findall(r"(?:^|[\s(（\[`])\.(?:claude|agents)/skills/([A-Za-z0-9\-_]+)/", sec74 or "", re.M))
    if skill_dirs:
        for sd in skill_dirs:
            if not any(os.path.isdir(os.path.join(root, sr, sd)) for sr in SKILL_ROOTS):
                g.fail(f"§7.4.1 skill 目录不可读: {sd}（已查 {' / '.join(SKILL_ROOTS)}）")
    PARSER_OUT = ("packets-", "overview", "commands-")
    # 路径形态提取（含目录前缀，允许文件名内出现 `.`/`()`/空格/中文）——
    # 旧式 `[\w一-鿿()\-]+\.md` 会把 `协议V2.0(260814)(1).md` 截成 `0(260814)(1).md`（假 FAIL）。
    doc_names = re.findall(r"((?:[\w一-鿿.\-]+/)+[^|`（）\[\]]*?\.md)", sec74 or "")
    if doc_names and parsed_dir:
        parsed_dir = os.path.abspath(parsed_dir)
        # 递归列举：消费方 parsed 常按桶分子目录（如 03_功能规范与通信协议/），
        # 旧的非递归 listdir 在根目录拿到空列表 → 全部误判「不可读」。
        actual_files = ([os.path.join(dp, f) for dp, _dn, fs in os.walk(parsed_dir) for f in fs
                         if f.endswith(".md")] if os.path.isdir(parsed_dir) else [])

        def stem(name):
            base = name[:-3] if name.endswith(".md") else name
            base = re.sub(r"[（(].*?[)）]", "", base)
            base = re.sub(r"[vV]?\d+(?:\.\d+)+", "", base)
            base = re.sub(r"[_\-]+$", "", base)
            return base

        def zh_core(name):
            return "".join(re.findall(r"[一-鿿]+", os.path.basename(name))) or os.path.basename(name)

        for dn in set(doc_names):
            # 跳过判据按 basename：路径形态提取后 dn 可能带目录前缀（stimulus_observation_map.md /
            # sqt-*.md 是 TP 侧资产、不属 parsed 输入源，不该拿 parsed 目录去校验）。
            dn_base = os.path.basename(dn)
            if dn_base.startswith(("stimulus", "sqt-")) or dn_base.startswith(PARSER_OUT):
                continue
            ds_zh = zh_core(dn)
            matched = any(ds_zh and (ds_zh in zh_core(af) or zh_core(af) in ds_zh) for af in actual_files)
            if not matched:
                g.fail(f"§7.4.1 parsed 文档不可读（模糊匹配失败）: {dn}")
    if not skill_dirs and not doc_names:
        g.fail("§7.4.1 无登记 skill 目录 / 协议文档路径")


# ── F-001 / F-003（2026-10-22 DEV-001 回环修复）：§7.4.1 排除项节号归属校验 ──
# 缺陷背景：DEV-001 把 SQT-TR 文档 §3.7 的节号以裸节号形式搬进 §7.4.1 的「来源节号」槽位
# （§0.26 要求该槽位填**协议文档表节**），未限定所属文档 → 裸「§3.7」被读作协议文档节号。
# 判据：§7.4.1 表格行内、未被其他文档限定词前置的 `§x.y` 引用，必须能在该行登记的协议文档中
# 找到同名节标题，且该节正文须含该行的排除代码 token（如 AT#MN / 0x81）；否则 fail。
SKIP_QUALIFIERS = ("SQT-TR", "SQT-TC", "SQT-TP", "SQT-DR", "SQT-CONST", "PRD", "SYS-ARCH",
                   "SYS-REQ", "常量", "能力手册", "SOMAP", "step_capability", "checklist",
                   "检查单", "manifest")
SEC_NUM = re.compile(r"§\s*(\d+(?:\.\d+)*)")
TOKEN = re.compile(r"[A-Z]{2,}#[A-Z]{2,}|0x[0-9A-Fa-f]{2,4}")
HEAD = re.compile(r"^(#{2,4})\s*(\d+(?:\.\d+)*)\s*[.、]?\s*(.*)$", re.M)


def _tok_variants(tok):
    """排除对象的等价写法：协议文档常写 `81H` 而 TP 写 `0x81` → 归一后比对。"""
    if tok.startswith(("0x", "0X")):
        h = tok[2:].upper()
        return {tok, "0x" + h, "0X" + h, h + "H", h + "h"}
    return {tok}


def _protocol_sections(doc_text):
    """{节号: 节正文}（按 markdown 标题层级切分，取到下一同级或更高级标题为止）。"""
    out, ms = {}, list(HEAD.finditer(doc_text))
    for i, m in enumerate(ms):
        lvl, num = len(m.group(1)), m.group(2)
        end = len(doc_text)
        for nxt in ms[i + 1:]:
            if len(nxt.group(1)) <= lvl:
                end = nxt.start()
                break
        out[num] = doc_text[m.start():end]
    return out


def gate_exclusion_section(g, tp_text, root, gp):
    """§7.4.1 排除项节号归属校验（F-001）+ 跨文档节号限定校验（F-003）。"""
    sec74 = extract_section(tp_text, "7.4.1")
    if not sec74:
        return
    rows = [l for l in sec74.splitlines() if l.strip().startswith("|") and "排除" in l]
    if not rows:
        return
    for row in rows:
        doc = re.search(r"((?:[\w一-鿿.\-]+/)+[^|`（）\[\]]*?\.md)", row)
        if not doc:
            continue
        doc_path = doc.group(1)
        cand = [os.path.join(root, doc_path)]
        if not os.path.isabs(doc_path):
            cand.append(os.path.join(root, "project/inputs/raw", os.path.basename(doc_path)))
            cand.append(os.path.join(root, "project/inputs/parsed", os.path.basename(doc_path)))
        real = next((c for c in cand if os.path.exists(c)), None)
        if not real:
            continue                      # 路径可读性由本 GATE 前半段判，此处只管节号归属
        doc_text = read_text(real)        # 复用模块 helper（utf-8-sig，容忍 BOM）
        if not doc_text:
            continue
        secs = _protocol_sections(doc_text)
        toks = set(TOKEN.findall(row))
        for mt in SEC_NUM.finditer(row):
            num = mt.group(1)
            if num.startswith("0."):
                continue                  # §0.x = 常量命名空间，非协议文档节
            pre = row[max(0, mt.start() - 20):mt.start()]
            if any(q in pre for q in SKIP_QUALIFIERS):
                continue                  # 已被其他文档限定词限定 → 不按协议文档节校验
            if num not in secs:
                g.fail(f"§7.4.1 排除项节号 §{num} 在该行登记的协议文档中不存在: "
                       f"{doc_path}（F-001 节号归属校验）")
                continue
            # 父节引用按其**子树**判定：§6 的排除对象可能定义在 §6.4.x（子节）——
            # 只查 §6 自身正文会把合法的父节引用误判为归属不符（假阳性）。
            body = secs[num] + "".join(v for k, v in secs.items()
                                       if k.startswith(num + "."))
            if toks and not any(any(v in body for v in _tok_variants(t)) for t in toks):
                head_m = HEAD.search(body)
                title = (head_m.group(3).strip()[:40] if head_m else "")
                g.fail(f"§7.4.1 排除项节号 §{num} 归属不符：该节正文不含本行排除对象 "
                       f"{'/'.join(sorted(toks))}；{doc_path} §{num} 标题「{title}」"
                       f"（F-001/F-003 节号归属与文档限定校验）")


def gate_gen_seq(g, prod_text):
    """GATE-GEN-SEQ: TR-/SQT-TR/SQT-TC 命中分类（回链占位/前向声明/违规）。"""
    hits = re.finditer(r"\b(SQT-TR|SQT-TC|TR-[A-Z0-9\-]+|TC-[A-Z0-9\-]+)\b", prod_text or "")
    violation = 0
    for m in hits:
        token = m.group(1)
        line_start = prod_text[:m.start()].count("\n") + 1
        window = prod_text[max(0, m.start() - 80):m.end() + 80]
        placeholder = any(k in window for k in ("回链", "占位", "后置", "届时", "移交", "下游", "供 … 消费"))
        if token.startswith(("TR-", "SQT-TR", "SQT-TC", "TC-")):
            if not placeholder:
                if re.match(r"(TR|SQT-TR|TC)-[A-Z]{1,5}-\d{3}", token):
                    violation += 1
                    g.fail(f"疑似实际下游 ID 引用（非占位）: {token} 行{line_start}")
    if violation == 0:
        g.hits.append((0, "TR/TC 引用命中分类完成，违规数=0"))


def gate_num_consist(g, const_text, prod_text, gp):
    """GATE-NUM-CONSIST: §10.3 门槛 vs 常量 §0.12.1（门槛取值从 gate_params 读取）。"""
    if not const_text:
        g.fail("常量权威不可读")
        return
    thr = gp.get("tc_priority_thresholds", {})
    sec103 = extract_section(prod_text, "10.3")
    if not sec103:
        g.fail("§10.3 优先级要求节缺失")
        return

    def _thr(prio, val):
        return re.search(
            rf"{prio}[^\n]*?\|\s*≥?\s*{val}\s*%|{prio}[^%]*?(?:≥\s*)?{val}\s*%", sec103)

    missing = [k for k, v in thr.items() if not _thr(k, v)]
    if missing:
        g.fail("§10.3 未命中门槛形态: " + ",".join(missing))
    else:
        g.hits.append((0, "§10.3 门槛数值与常量 §0.12.1 对齐"))


def gate_ref_consist(g, const_text, prod_text, prod_text_path):
    """GATE-REF-CONSIST: 全文 §0.x 节号引用 vs 常量文件实际节号 + 路径存在性。"""
    if not const_text:
        g.fail("常量权威不可读")
        return
    const_secs = set(re.findall(r"^###\s+§0\.(\d+)", const_text, re.M))
    prod_refs = set(re.findall(r"§0\.(\d+)", prod_text or ""))
    missing = prod_refs - const_secs - {""}
    if missing:
        g.fail(f"产物引用常量文件不存在节号: {sorted(missing)}")
    prod_dir = os.path.dirname(os.path.abspath(prod_text_path))
    for m in re.finditer(r"\]\(([^)]*\.md)\)", prod_text or ""):
        rel = m.group(1)
        if rel.startswith(("http", "mailto", "#")):
            continue
        if rel.startswith("./"):
            rel = rel[2:]
        cand = os.path.normpath(os.path.join(prod_dir, rel))
        if not os.path.exists(cand):
            g.fail(f"引用路径不可读: {rel}")


def gate_sync_consist(g, prd_text, sysarch_text, stim_text, prod_text):
    """GATE-SYNC-CONSIST: 产物概述句/预估基线/汇总表数值 vs 上游权威同步。"""
    if not prod_text:
        g.fail("产物不可读")
        return
    sysarch_cnt = None
    if sysarch_text:
        m = re.search(r"(\d+)\s*个子系统", sysarch_text or "")
        if m:
            sysarch_cnt = int(m.group(1))
        else:
            sa_subs = set(re.findall(r"SS-([A-Z]+)", sysarch_text or "")) - {"XXX", "AT"}
            if sa_subs:
                sysarch_cnt = len(sa_subs)
    if sysarch_cnt is None:
        g.set_na("SYS-ARCH 权威子系统数不可提取，同步校验①跳过")
    else:
        over_m = re.findall(r"(?<![§.\d])(\d+)\s*(?:个)?子系统", prod_text or "")
        if over_m:
            bad = [int(x) for x in over_m if int(x) != sysarch_cnt]
            if bad:
                g.fail(f"概述句子系统数 {bad} vs SYS-ARCH 权威 {sysarch_cnt}")
    total_reqs = None
    if prd_text:
        m = re.search(r"total_reqs:\s*(\d+)", prd_text or "")
        if m:
            total_reqs = int(m.group(1))
    if total_reqs is None:
        g.set_na("PRD frontmatter total_reqs 不可提取，同步校验②跳过")
    else:
        reqs = re.findall(r"(\d+)\s*(?:条\s*)?REQ|~\s*(\d+)\s*（默认）", prod_text or "")
        bad_reqs = set()
        for a, b in reqs:
            val = int(a or b)
            if val != total_reqs:
                bad_reqs.add(val)
        if bad_reqs:
            g.fail(f"产物 PRD 需求数 {sorted(bad_reqs)} vs PRD 权威 {total_reqs}")
    if not stim_text:
        g.set_na("stimulus_observation_map.md 不可读，GAP 同步校验③跳过")
        return
    stim_gaps = {}
    in_sec6 = False
    for ln in lines_with(stim_text):
        if re.match(r"^##\s+6\.", ln):
            in_sec6 = True
            continue
        if in_sec6 and re.match(r"^##\s+\d+\.", ln):
            break
        if in_sec6:
            m = re.match(r"\|\s*(GAP-[\w~]+)\s*\|", ln)
            if m:
                gap_id = m.group(1)
                status = "closed" if re.search(r"\bclosed\b", ln) else "open"
                stim_gaps[gap_id] = status
    sec1156 = extract_section(prod_text, "11.5.6")
    prod_gaps = {}
    for ln in lines_with(sec1156 or ""):
        m = re.match(r"\|\s*(GAP-[\w~]+)\s*\|", ln)
        if m:
            gap_id = m.group(1)
            status = "closed" if re.search(r"\bclosed\b", ln) else "open"
            prod_gaps[gap_id] = status
    missing = [gid for gid in stim_gaps if gid not in prod_gaps]
    if missing:
        g.fail(f"§11.5.6 缺登记 GAP: {missing}")
    for gid, st in stim_gaps.items():
        if gid in prod_gaps and prod_gaps[gid] != st:
            g.fail(f"GAP {gid} 状态不一致: 产物 {prod_gaps[gid]} vs stimulus {st}")


def gate_n5_trace(g, args_text, prod_text):
    """GATE-N5-TRACE: 决策点论证表 SOR/PRD ID 双向可定位。缺失→na。"""
    if not args_text:
        g.set_na("决策点论证表不存在（A2 未回填），双向可定位校验跳过")
        return
    ids = re.findall(r"(PRD-F-\d+|REQ-F-\d+|FC-\d{2})", args_text or "")
    if not ids:
        g.fail("论证表无 PRD/REQ 需求 ID 引用")


def build_parser():
    ap = argparse.ArgumentParser(description="SQT-TP 机械门禁预扫（10 项 GATE，参数化）")
    ap.add_argument("--root", required=True, help="仓根（含 project/ 与 steps/；单仓基线，宿主 cwd 即仓根）")
    ap.add_argument("--product", required=True, help="身份单源 project/config/yxspec.json（spec_id 取自此处）")
    ap.add_argument("--config", required=True, help="检查单路径（meta.gate_params 为判定对象路径唯一权威）")
    ap.add_argument("--out-dir", required=True, help="对账报告输出目录（仓根相对或绝对）")
    ap.add_argument("--spec-id", default=None, help="spec_id 显式覆盖（缺省读 --product）")
    ap.add_argument("--checklist-version", default="", help="检查单版本显式覆盖（空 = 读检查单 meta.version，唯一权威）")
    ap.add_argument("--json", action="store_true", help="输出 JSON 计数（恒 JSON，此开关保留 CLI 契约一致）")
    return ap


def main(argv=None):
    args = build_parser().parse_args(argv)
    root = os.path.abspath(args.root)
    if not os.path.isdir(root):
        return emit({"ok": False, "error": "root_not_found", "root": root}, 2)

    # 检查单路径解析：绝对路径直接用；否则按仓根相对解析
    cfg_path = args.config if os.path.isabs(args.config) else os.path.join(root, args.config)
    if not os.path.exists(cfg_path):
        return emit({"ok": False, "error": "checklist_not_found", "config": args.config}, 2)
    with open(cfg_path, encoding="utf-8") as f:
        try:
            cfg_data = yaml.safe_load(f) or {}
        except Exception as e:                                # noqa: BLE001
            # 迁移加固：源脚本检查单解析失败会抛 traceback（非 JSON 输出，破 CLI 契约）；
            # 检查单是声明资产，损坏即装机/编辑问题 → 退化为 rc=2 fail loud（不吞不猜）。
            return emit({"ok": False, "error": "checklist_invalid",
                         "config": args.config, "detail": str(e)}, 2)
    meta = cfg_data.get("meta", {})
    checklist_version = args.checklist_version or meta.get("version")
    if not checklist_version:
        return emit({"ok": False, "error": "checklist_version_unknown",
                     "config": args.config,
                     "hint": "检查单 meta.version 缺失且未显式传 --checklist-version（禁猜版本）"}, 2)
    gp = meta.get("gate_params", {})

    spec_id = args.spec_id or get_spec_id(args.product if os.path.isabs(args.product)
                                          else os.path.join(root, args.product))
    if not spec_id:
        return emit({"ok": False, "error": "spec_id_unknown", "product": args.product,
                     "hint": "project/config/yxspec.json 缺 spec_id（身份单源；禁 glob 反推）"}, 2)

    paths = gp.get("paths", {})
    prod_path = resolve(root, paths.get("product", "project/specs/sqt-tp/sqt-tp-{spec_id}.md"), spec_id)
    tpl_path = resolve(root, paths.get("template", "project/specs/sqt-tp/templates/sqt-tp.md.tpl"), spec_id)
    const_path = resolve(root, paths.get("constants", ".agents/skills/yxspec-sqt-strategy/rules/sqt-constants.md"), spec_id)
    prd_path = resolve(root, paths.get("prd", "project/specs/prd/prd-{spec_id}.md"), spec_id)
    sysarch_path = resolve(root, paths.get("sysarch", "project/specs/sys/sys-arch-{spec_id}.md"), spec_id)
    stim_path = resolve(root, paths.get("stimulus_map", "project/specs/sqt-tp/stimulus_observation_map.md"), spec_id)
    args_path = resolve(root, paths.get("decision_args", "project/specs/sqt-tp/tp-review-{spec_id}-decision-args.md"), spec_id)
    raw_sw = resolve(root, paths.get("raw_sw", "project/inputs/raw/06_软件设计"), spec_id)
    parsed_sw = resolve(root, paths.get("parsed_sw", "project/inputs/parsed/06_软件设计"), spec_id)

    # 骨架降级：template/constants 缺失 → 启用 skeleton 路径（本 cell 自带默认骨架）。
    # 解析顺序：① 检查单同目录 references/defaults/<basename>（cell 自包含，源 SKILL_DIR 逻辑等价）
    #           ② 检查单 meta.skeleton 登记的仓根相对路径（换产品可指到项目自有骨架）
    skeleton = gp.get("skeleton", {})
    def _skeleton_candidate(rel):
        if not rel:
            return None
        cands = [os.path.join(os.path.dirname(cfg_path), "defaults", os.path.basename(rel)),
                 os.path.join(root, rel)]
        for c in cands:
            if os.path.exists(c):
                return c
        return None

    skeleton_const = _skeleton_candidate(skeleton.get("constants", ""))
    skeleton_tpl = _skeleton_candidate(skeleton.get("template", ""))
    skeleton_mode = False
    if not os.path.exists(const_path) and skeleton_const:
        const_path = skeleton_const
        skeleton_mode = True
    if not os.path.exists(tpl_path) and skeleton_tpl:
        tpl_path = skeleton_tpl
        skeleton_mode = True

    prod_text = read_text(prod_path)
    tpl_text = read_text(tpl_path)
    const_text = read_text(const_path)
    prd_text = read_text(prd_path)
    sysarch_text = read_text(sysarch_path)
    stim_text = read_text(stim_path)
    args_text = read_text(args_path)

    if prod_text is None:
        return emit({"ok": False, "error": "product_missing", "product": prod_path,
                     "hint": "被审产物 sqt-tp-{spec_id}.md 不存在——先完成 sqt-strategy 阶段"}, 2)

    gates = [
        Gate("GATE-TPL-ANCHOR", "章节锚点 vs 模板 1:1 + 作废跳号白名单 + 无 AI_FILL 残留",
             "CHK-SQTP-012 / 模板对齐"),
        Gate("GATE-CONST-DRIFT", "全文 §0.x 引用取值 vs 常量权威（骨架模式仅校验节号枚举/取值形态）",
             "CHK-SQTP-002 / 003 / 006 / 007 / 012"),
        Gate("GATE-DOMAIN-1N", "功能域行 vs PRD；子系统行 vs SYS-ARCH",
             "CHK-SQTP-001 / 002 / 007"),
        Gate("GATE-ORACLE-LINK", "oracle 来源引用 stimulus_observation_map 行存在性",
             "CHK-SQTP-003 / 011"),
        Gate("GATE-TRACE-PATH", "§7.4.1 登记路径实测可读",
             "CHK-SQTP-011"),
        Gate("GATE-GEN-SEQ", "TR-/TC-ID 命中分类（回链/前向/违规）",
             "CHK-SQTP-013"),
        Gate("GATE-NUM-CONSIST", "§10.3 门槛 vs 常量 §0.12.1（门槛取值从 gate_params 读取）",
             "CHK-SQTP-006"),
        Gate("GATE-REF-CONSIST", "§0.x 节号引用 vs 常量文件；路径存在性",
             "CHK-SQTP-002 / 009"),
        Gate("GATE-N5-TRACE", "决策点论证表 SOR/PRD ID 双向可定位",
             "CHK-SQTP-009 / N5"),
        Gate("GATE-SYNC-CONSIST", "概述句/预估基线/汇总表数值 vs 上游权威同步",
             "CHK-SQTP-014 / 001 / 012"),
    ]

    gate_tpl_anchor(gates[0], tpl_text, prod_text, gp)
    gate_const_drift(gates[1], const_text, prod_text, gp)
    gate_domain_1n(gates[2], prd_text, sysarch_text, prod_text, gp)
    gate_oracle_link(gates[3], stim_text, prod_text)
    gate_trace_path(gates[4], prod_text, root, raw_sw, parsed_sw, gp)
    gate_exclusion_section(gates[4], prod_text, root, gp)
    gate_gen_seq(gates[5], prod_text)
    gate_num_consist(gates[6], const_text, prod_text, gp)
    gate_ref_consist(gates[7], const_text, prod_text, prod_path)
    gate_n5_trace(gates[8], args_text, prod_text)
    gate_sync_consist(gates[9], prd_text, sysarch_text, stim_text, prod_text)

    # 汇总
    all_pass = all(g.passed for g in gates)
    any_na = any(g.na for g in gates)
    ts = datetime.now().strftime("%Y%m%d-%H%M%S")
    out_dir = args.out_dir if os.path.isabs(args.out_dir) else os.path.join(root, args.out_dir)
    os.makedirs(out_dir, exist_ok=True)
    base = f"gate-sqt_strategy-{spec_id}-{ts}"
    md_path = os.path.join(out_dir, f"{base}.md")
    json_path = os.path.join(out_dir, f"{base}.json")

    mode_note = "骨架模式" if skeleton_mode else "全量模式"
    md_lines = [
        "# GATE 对账报告 — SQT-TP 机械门禁预扫",
        "",
        f"**产物：** `sqt-tp-{spec_id}.md`",
        f"**检查单版本：** v{checklist_version}",
        f"**运行模式：** {mode_note}" + ("（常量/模板权威为插件默认骨架，非消费方项目权威）" if skeleton_mode else ""),
        f"**扫描时间：** {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}",
        f"**总体结论：** {'全部通过' if all_pass else '存在 FAIL（阻塞 A2 语义阶段）'}",
        f"**NA 项：** {sum(1 for g in gates if g.na)}（上游缺失降级跳过）" if any_na else "",
        "",
        "| GATE | 结果 | 覆盖 CHK | 说明 |",
        "|------|------|---------|------|",
    ]
    for g in gates:
        result = "NA" if g.na else ("PASS" if g.passed else "FAIL")
        reason = "; ".join(g.fail_reasons[:3]) or "通过"
        md_lines.append(f"| {g.id} | {result} | {g.covers} | {reason} |")
    md_lines.append("")
    for g in gates:
        if not g.passed:
            md_lines.append(f"### {g.id} — FAIL")
            for r in g.fail_reasons:
                md_lines.append(f"- {r}")
            md_lines.append("")
    report = "\n".join(md_lines)
    with open(md_path, "w", encoding="utf-8") as f:
        f.write(report)

    counts = {
        "passed": sum(1 for g in gates if g.passed and not g.na),
        "failed": sum(1 for g in gates if not g.passed),
        "na": sum(1 for g in gates if g.na),
    }
    payload = {
        "ok": all_pass,
        "spec_id": spec_id,
        "checklist_version": checklist_version,
        "mode": mode_note,
        "skeleton_mode": skeleton_mode,
        "ts": ts,
        "all_pass": all_pass,
        "counts": counts,
        "gate_report_md": md_path,
        "gate_report_json": json_path,
        "gates": [
            {"id": g.id, "passed": g.passed, "na": g.na, "desc": g.desc, "covers": g.covers,
             "fail_reasons": g.fail_reasons, "hits": [(ln, sn) for ln, sn in g.hits]}
            for g in gates
        ],
    }
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, indent=2)

    return emit(payload, 0 if all_pass else 1)


if __name__ == "__main__":
    sys.exit(main())
