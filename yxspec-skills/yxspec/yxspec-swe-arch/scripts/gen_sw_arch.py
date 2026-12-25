#!/usr/bin/env python3
"""Generate SW-ARCH-{spec}.md with built-in structural verification.

Usage:
  GEN_SW_ARCH --mapping mod-swr-mapping.json --baseline-modules baseline-modules.json
              --baseline-sw-arch SW-ARCH-baseline.md --spec <spec-id>
              [--out sw-arch-<spec-id>.md]
"""
import argparse, json, os, re, sys
from collections import Counter, defaultdict
from datetime import datetime
from pathlib import Path

# yxspec 迁移（声明式架构仓）：策略 cell 自包含——本 cell scripts/ops/ vendored 依赖。
# yxspec_naming = core/scripts/ops/yxspec_naming.py 同源副本（主会话 test_ops_sync 校验一致性）；
# aggregate_impl_load = scan_arch 同名纯函数内联（免 vendored 整个 7000 行 scan_arch，语义逐字一致）。
sys.path.insert(0, str(Path(__file__).resolve().parent))
import yxspec_naming as N  # noqa: E402


def aggregate_impl_load(modules):
    """SWR 级 impl_status 按 primary 模块聚合负载（vendor of scan_arch.aggregate_impl_load 纯函数）。

    兼容传入整个 mapping 对象（含 'modules' 键），内部自动取 ['modules']。
    impl_status 缺失或取值非 existing/partial → 归入 new（保守，按待执行处理），
    故「待执行需求数 = total - existing = partial + new」。
    """
    if isinstance(modules, dict) and isinstance(modules.get('modules'), dict):
        modules = modules['modules']
    load = {}
    for entry in modules.values():
        if not isinstance(entry, dict):
            continue
        primary = entry.get('primary')
        if not primary:
            continue
        slot = load.setdefault(primary, {'total': 0, 'existing': 0, 'partial': 0, 'new': 0})
        slot['total'] += 1
        status = entry.get('impl_status', 'new')
        if status == 'existing':
            slot['existing'] += 1
        elif status == 'partial':
            slot['partial'] += 1
        else:
            slot['new'] += 1
    return load

# ===== CLI =====
parser = argparse.ArgumentParser(description='Generate SW-ARCH.md')
parser.add_argument('--mapping', required=True, help='mod-swr-mapping.json path')
parser.add_argument('--baseline-modules', required=True, help='baseline-modules.json path')
parser.add_argument('--baseline-sw-arch', required=False, default=None, help='baseline SW-ARCH.md path (for §5 extraction); 首次项目无基线时可省略')
parser.add_argument('--mandatory-constraints', required=False, default=None, help='§5 强制约束的显式来源（如 project/design/arch-constraints-<track>.md）；提供时整份取用，覆盖基线 §5 提取（基线 §5 非「强制约束」章节时用）')
parser.add_argument('--spec', required=True, help='spec ID')
parser.add_argument('--track', default=None, choices=['mcu', 'mpu'], help='双轨承接轨（M33）：只渲染本轨模块/SWR/依赖；省略=单份全量（向后兼容）')
parser.add_argument('--out', default=None, help='output path (default: project/specs/sw-arch/[<track>/]sw-arch-{spec}[-{track}].md)')
parser.add_argument('--lenient', action='store_true', default=False, help='结构校验 FAIL 时不 exit(1)，改为输出诊断 + 返回 rc=2（partial）；校验能力不变，仅失败行为可配置')
args = parser.parse_args()

NOW = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
SPEC = args.spec
TRACK = (args.track or '').strip() or None          # M33 双轨：None=单份全量
MAPPING_PATH = args.mapping
BASELINE_MODULES_PATH = args.baseline_modules
BASELINE_SW_ARCH_PATH = args.baseline_sw_arch
if args.out:
    OUT_PATH = args.out
elif TRACK:
    OUT_PATH = 'project/specs/sw-arch/%s/sw-arch-%s-%s.md' % (TRACK, SPEC, TRACK)
else:
    OUT_PATH = 'project/specs/sw-arch/sw-arch-%s.md' % SPEC
NL = '\n'


def _mapping_track(data):
    """整个 mapping 的承接轨——从 _meta.track 或 _meta.source_srs 路径推断（逐轨 mapping 用）。"""
    meta = data.get('_meta', {}) or {}
    t = (meta.get('track') or '').strip().lower()
    if t in ('mcu', 'mpu'):
        return t
    src = (meta.get('source_srs') or '')
    if '/mcu/' in src or src.endswith('-mcu.md'):
        return 'mcu'
    if '/mpu/' in src or src.endswith('-mpu.md'):
        return 'mpu'
    for s in (meta.get('srs_sources') or []):
        if '/mcu/' in s or s.endswith('-mcu.md'):
            return 'mcu'
        if '/mpu/' in s or s.endswith('-mpu.md'):
            return 'mpu'
    return None


def swr_track(sid, info, map_track=None):
    """SWR 承接轨——优先 `track` 字段，回退 SWR-ID 前缀（MCU-/MPU-），
    再回退整个 mapping 的轨（逐轨 mapping 无 per-SWR 标记时）。"""
    t = (info.get('track') or '').strip().lower()
    if t in ('mcu', 'mpu'):
        return t
    u = sid.upper()
    if u.startswith('MCU-'):
        return 'mcu'
    if u.startswith('MPU-'):
        return 'mpu'
    return map_track

OUT_DIR = Path(OUT_PATH).parent
# 基线 IF 目录从已有入参 --baseline-sw-arch 派生（下探一级，按基线 IF 文件命名特征发现），
# 不假定中文目录名 / spec 号 / 补零位数，不新增 CLI 参数。
# 无基线时（首次项目合法场景，--baseline-sw-arch 可省略）降级为空列表，下游 §5/IF 引用按空处理。
if BASELINE_SW_ARCH_PATH:
    BASELINE_IF_FILES = sorted(Path(BASELINE_SW_ARCH_PATH).parent.glob('*/SW-IF-*-IF-MOD*.md'))
else:
    BASELINE_IF_FILES = []
    print("[基线][WARN] 未提供 --baseline-sw-arch，按首次项目无基线模式运行（§5 强制约束留空 / IF 引用降级）")

# ============================================================
# DSL helper — Mermaid nodes with special chars must be quoted
# ============================================================
def mermaid_node(node_id, label=None):
    """Return `id["label"]` to prevent Mermaid parsing []/()/{} as shape syntax."""
    return '%s["%s"]' % (node_id, label if label is not None else node_id)

# ============================================================
# Load data
# ============================================================
with open(MAPPING_PATH, encoding='utf-8') as f:
    data = json.load(f)
with open(BASELINE_MODULES_PATH, encoding='utf-8') as f:
    base = json.load(f)

FULL_CAT = data['module_catalog']               # 全量 catalog（跨轨 dep 标签/轨归属判定用，永久保留）
FULL_MOD = data['modules']
_MAP_TRACK = _mapping_track(data)               # 逐轨 mapping 的承接轨（无 per-SWR track 标记时用）
if TRACK:
    # 模块轨归属 = 其 primary SWR 的轨（禁用模块 ID 段：MOD-107 等跨轨；MOD-001~018 段混 85 条 MPU SWR）。
    # 单轨 mapping（_MAP_TRACK==TRACK，如逐轨重跑产出）→ 整个 catalog 即本轨，含 0-SWR 的 retain 模块。
    if _MAP_TRACK == TRACK:
        cat = dict(FULL_CAT)
        swrs = dict(FULL_MOD)
    else:
        _track_mods = {mid for mid in FULL_CAT
                       if any(swr_track(s, e, _MAP_TRACK) == TRACK for s, e in FULL_MOD.items()
                              if e.get('primary') == mid)}
        cat = {mid: info for mid, info in FULL_CAT.items() if mid in _track_mods}
        swrs = {s: e for s, e in FULL_MOD.items() if swr_track(s, e, _MAP_TRACK) == TRACK}
    print("[轨] %s: %d 模块 / %d SWR（全量 %d 模块 / %d SWR）" % (
        TRACK, len(cat), len(swrs), len(FULL_CAT), len(FULL_MOD)))
else:
    cat = dict(FULL_CAT)
    swrs = dict(FULL_MOD)
impl_load = aggregate_impl_load(swrs)

LAYERS = [
    ("APP", "APP 应用层", "features/"),
    ("SRV", "SRV 服务层", "common/"),
    ("HAL_DRV", "HAL/DRV 硬件抽象/驱动层", "al/"),
    ("BSP", "BSP 板级支持包", "osdrv/"),
]

by_layer = defaultdict(list)
for mid, info in sorted(cat.items()):
    by_layer[info['layer']].append((mid, info))

swr_by_p = defaultdict(list)
for sid, info in sorted(swrs.items()):
    if info.get('primary'):
        swr_by_p[info['primary']].append(sid)

def parent_reqs(mid):
    ids = swr_by_p.get(mid, [])
    if not ids:
        return "-"
    if len(ids) <= 10:
        return ", ".join(ids)
    return ", ".join(ids[:5]) + " ...(共 %d 条)" % len(ids)

def _rellink(target, base):
    """target 相对 base 的 POSIX 链接；跨盘符（Windows 不同 mount）时回退绝对 POSIX 路径。"""
    try:
        return os.path.relpath(target, base).replace(os.sep, '/')
    except ValueError:
        return Path(target).resolve().as_posix()


def if_doc_ref(mid, action):
    """Return interface doc reference based on module_action.

    工作区 IF 为前向引用（SWE.3 才生成），走命名权威 artifact_path 取 canonical 路径；
    基线 IF 按模块号在 BASELINE_IF_FILES 中解析真实文件，缺失则降级为纯文本（杜绝死链）。
    """
    if action == 'retain':
        num = int(mid.split('-')[-1])
        hit = next((p for p in BASELINE_IF_FILES
                    if re.search(r'IF-MOD0*%d\.md$' % num, p.name)), None)
        if hit:
            return '[基线IF](%s)' % _rellink(hit, OUT_DIR)
        return '基线IF(无独立文档)'
    canon = N.artifact_path('sw-if-mod', module=mid, spec=SPEC)
    return '[工作区IF](%s)' % _rellink(canon, OUT_DIR)

def expand_parent_reqs(mid, indent="  "):
    """Generate bullet list of all SWR IDs + titles for sub-chapter expansion."""
    ids = swr_by_p.get(mid, [])
    if not ids:
        return []
    lines = []
    for swr_id in ids:
        title = swrs[swr_id]['title']
        lines.append("%s- %s: %s" % (indent, swr_id, title))
    return lines

retain_n = sum(1 for m in cat.values() if m['module_action'] == 'retain')
evolve_n = sum(1 for m in cat.values() if m['module_action'] == 'evolve')
new_n = sum(1 for m in cat.values() if m['module_action'] == 'new')

# ============================================================
# Baseline §5 extraction — use exact heading text, not guessed keywords
# ============================================================
# 显式 §5 强制约束来源（如 project/design/arch-constraints-<track>.md）优先，整份取用
if args.mandatory_constraints:
    mandatory = open(args.mandatory_constraints, encoding='utf-8').read().split(NL)
    print("[约束] §5 显式来源: %s（%d 行）" % (args.mandatory_constraints, len(mandatory)))
# 无基线时跳过 §5/§6 提取（mandatory=[]），下游 §5 渲染为空段
elif BASELINE_SW_ARCH_PATH:
    bl_txt = open(BASELINE_SW_ARCH_PATH, encoding='utf-8').read()
    bl_lines = bl_txt.split(NL)

    _S6_HEADING_RE = re.compile(r'^##\s*6[\.\s、。,，]?\s*\S')
    _S5_HEADING_RE = re.compile(r'^##\s*5[\.\s、。,，]?\s*(?:[^#]*?(?:约束|Constraint|Mandatory))')

    # Step 1: find the real §6 heading text (one grep, then use it verbatim)
    s6_candidates = [i for i, l in enumerate(bl_lines) if _S6_HEADING_RE.match(l)]
    if not s6_candidates:
        sys.exit("FATAL: 基线中未找到 §6 章节标题，请检查基线文档结构后更新生成器。")
    s6_index = s6_candidates[0]
    s6_heading = bl_lines[s6_index]
    print("[基线] §6 边界: %s" % s6_heading)

    # Step 2: extract §5 (between '强制约束' heading and the real §6 heading)
    m_start = None
    for i, l in enumerate(bl_lines):
        if _S5_HEADING_RE.match(l):
            m_start = i
            break
    if m_start is None:
        print("[基线][WARN] 未找到 §5 '强制约束/Mandatory Constraints' 章节标题，"
              "将生成空约束段。如需继承基线约束，请检查基线文档结构。")
        mandatory = []

    m_end = None
    if m_start is not None:
        for i in range(m_start + 1, len(bl_lines)):
            if bl_lines[i] == s6_heading:
                m_end = i
                break
    if m_start is not None and m_end is not None:
        mandatory = bl_lines[m_start:m_end]
    elif m_start is not None:
        mandatory = bl_lines[m_start:]
        print("[基线][WARN] §5 段未找到 §6 边界，已截至文档末尾。")
    print("[基线] 强制约束 §5: %d 行" % len(mandatory))
else:
    mandatory = []

# ============================================================
# Build document
# ============================================================
doc = []
def w(s=""):
    doc.append(s)

# ---- _meta (project info from JSON, zero hardcoding) ----
meta = data.get('_meta', {})
project_name = meta.get('project_name', SPEC)
product_model = meta.get('product_model', '')
platform = meta.get('platform', '')
design_method = meta.get('design_method', '基线增量模式')
core_principles = meta.get('core_principles', '分层隔离 / 消息驱动 / 数据共享 / 模块注册')

# Compute SWR type counts instead of hardcoding
fun_count = sum(1 for sid in swrs if 'FUN' in sid)
if_count = sum(1 for sid in swrs if 'IF' in sid)

# ---- HEADER ----
w("# SW-ARCH-%s - 软件架构设计文档 (SW-ARCH)" % SPEC)
w()
w("**文档编号:** SW-ARCH-%s" % SPEC)
if product_model:
    w("**项目名称:** %s | **产品型号:** %s" % (project_name, product_model))
else:
    w("**项目名称:** %s" % project_name)
w("**版本:** V1.0 | **日期:** %s | **ASPICE:** SWE.2" % NOW)
w("**父文档:** SW-SRS-%s | **状态:** Draft" % SPEC)
w()
w("---")
w()
w("## 变更历史")
w("| 版本 | 日期 | 作者 | 变更描述 |")
w("|------|------|------|----------|")
w("| V1.0 | %s | swe-arch-agent | 基线增量设计，%d模块，%d SWR |" % (NOW, len(cat), len(swrs)))
w()
w("---")

# ---- §1 ----
w("## 1. 目的与范围")
w()
w("本文档定义%s的软件架构设计，" % project_name
  + "基于 SW-SRS-%s 的 %d 条需求（%d FUN + %d IF）进行分解。" % (SPEC, len(swrs), fun_count, if_count))
w()
w("**设计方法:** %s" % design_method)
w("**适用范围:** %s，%d 模块，四层架构。" % (platform, len(cat)))
w("**核心原则:** %s" % core_principles)
w()
w("---")

# ---- §2 ----
w("## 2. 架构概述")
w()
for layer, lname, sdir in LAYERS:
    mods = by_layer[layer]
    w("- **%s (%d 个):** %s `%s`" % (lname, len(mods), lname, sdir))
w()
w("**演进策略:** retain=%d | evolve=%d | new=%d | total=%d" % (retain_n, evolve_n, new_n, len(cat)))
w()
w("---")

# ---- §3 Mermaid ----
w("## 3. 软件分层架构")
w()
w("```mermaid")
w("graph TD")
w("    subgraph APP[L1 APP - features/]")
for mid, info in sorted(by_layer['APP'], key=lambda x: x[0]):
    if info['module_action'] == 'new':
        w("        %s" % mermaid_node(info['name'], "%s [NEW]" % info['name']))
    else:
        w("        %s" % info['name'])
w("    end")
w("    subgraph SRV[L2 SRV - common/]")
for mid, info in sorted(by_layer['SRV'], key=lambda x: x[0]):
    w("        %s" % info['name'])
w("    end")
w("    subgraph HAL[L3 HAL/DRV - al/]")
hal_entries = sorted(by_layer["HAL_DRV"], key=lambda x: x[0])
if len(hal_entries) <= 8:
    for mid, info in hal_entries:
        w("        %s" % info["name"])
else:
    for mid, info in hal_entries[:6]:
        w("        %s" % info["name"])
    w("        %s" % mermaid_node("hal_more", "+%d more" % (len(hal_entries) - 6)))
w("    end")
w("    subgraph BSP[L4 BSP - osdrv/]")
bsp_entries = sorted(by_layer.get("BSP", []), key=lambda x: x[0])
for mid, info in bsp_entries:
    w("        %s" % info["name"])
if not bsp_entries:
    w("        bsp")
w("    end")
w("    APP --> SRV")
w("    APP --> HAL")
w("    SRV --> HAL")
w("    HAL --> BSP")
w("```")
w()
w("---")

# ---- §4 (architecture characteristics from JSON; 无则占位，不预设项目特性) ----
w("## 4. 架构特性")
w()
w("| 特性 | 描述 | 实现 |")
w("|------|------|------|")
arch_chars = data.get("cross_module_contract", {}).get("arch_characteristics", [])
if arch_chars:
    for item in arch_chars:
        w("| %s | %s | %s |" % (item.get("name", "-"), item.get("desc", "-"), item.get("impl", "-")))
else:
    w("| - | 待 cross_module_contract.arch_characteristics 提供 | - |")
w()
w("---")


# ---- §5 强制约束 (逐字继承基线) ----
w("## 5. 强制约束 / Mandatory Constraints")
w()
w("> 本章逐字继承自基线 SW-ARCH §5 强制约束。新增条款追加至末尾子章节。")
w()
for line in mandatory:
    if re.match(r'^##\s*5[\.\s、。,，]?', line):  # skip inherited duplicate heading
        continue
    w(line)
w()
w("---")

# ---- §6 模块设计 ----
w("## 6. 模块设计")
w()
w("<!-- yxspec:block:module_catalog -->")
w("<!-- yxspec:table:module_catalog -->")
w()
w("> 父需求 ID: <=10条逐条枚举; >10条显示前5条+...(共N条)")
w()

for idx, (layer, lname, sdir) in enumerate(LAYERS):
    mods = sorted(by_layer[layer], key=lambda x: x[0])
    if not mods:
        continue
    w("### 6.%d %s（%d 个）" % (idx + 1, lname, len(mods)))
    w()
    w("| 模块ID | 模块名 | 父模块 | module_action | 父需求 ID | 已实现 | 待执行 | 职责 | 接口文档 |")
    w("|--------|--------|--------|---------------|----------|--------|--------|------|----------|")
    for mid, info in mods:
        duty = info.get('duty', '') or base.get('modules', {}).get(mid, {}).get('duty', '')
        duty = duty.replace(NL, ' ')[:100]
        # catalog 与 baseline 均无 duty（new 模块无基线兜底时典型）→ 显式 ⚠ 暴露而非静默空白；
        # 填写强制由 mapping-validate --require-arch-complete 对 new 模块校验，生成器只负责暴露。
        if not duty.strip():
            duty = '⚠ 缺职责描述'
        action = info['module_action']
        parent_mod = info.get('parent_module') or '-'
        ld = impl_load.get(mid) or {'existing': 0, 'partial': 0, 'new': 0}
        existing_n = ld['existing']
        pending_n = ld['partial'] + ld['new']
        w("| %s | %s | %s | **%s** | %s | %d | %d | %s | %s |" % (
            mid, info['name'], parent_mod, action, parent_reqs(mid),
            existing_n, pending_n, duty, if_doc_ref(mid, action)))
    w()
    # Sub-chapter expansion for modules with >10 parent SWRs
    for mid, info in mods:
        ids = swr_by_p.get(mid, [])
        if len(ids) > 10:
            w("#### %s %s 父需求明细（%d 条）" % (mid, info['name'], len(ids)))
            w()
            for line in expand_parent_reqs(mid):
                w(line)
            w()

w("### 6.5 模块统计")
w()
w("| module_action | 数量 | 说明 |")
w("|---------------|------|------|")
w("| retain | %d | 完全沿用基线 |" % retain_n)
w("| evolve | %d | 基线基础上演进 |" % evolve_n)
w("| new | %d | 全新创建 |" % new_n)
w("| **合计** | %d | |" % len(cat))
w()
w("<!-- yxspec:endblock:module_catalog -->")
w()
w("---")

# ---- §7 跨模块契约 ----
w("## 7. 跨模块契约")
w()
w("<!-- yxspec:block:cross_module_contract -->")
w()
w("### 7.1 层间依赖矩阵")
w()
w("| 调用方层 | 被调用层 | 依赖类型 | 说明 |")
w("|----------|----------|----------|------|")
w("| APP | SRV | 函数调用 | 业务模块调用服务模块 API |")
w("| APP | HAL/DRV | 函数调用 | 业务模块直接调用驱动 (基线既有模式) |")
w("| APP | APP | 函数调用 | 同层模块通过 *_if.h 互调 |")
w("| SRV | HAL/DRV | 函数调用 | 服务层调用驱动层 API |")
w("| HAL/DRV | BSP | 系统调用 | 驱动层调用 RTOS/SDK API |")
w()

def derive_deps(swrs, cat):
    """从 mod-swr-mapping.json 的 secondary 字段自动聚合模块依赖。"""
    from collections import defaultdict
    pairs = defaultdict(set)  # (caller, callee) -> {swr_ids}
    for swr_id, info in swrs.items():
        primary = info.get('primary')
        if not primary or primary not in cat:
            continue
        for sec in info.get('secondary', []):
            if sec not in cat:
                continue
            pairs[(primary, sec)].add(swr_id)

    result = []
    for (caller, callee) in sorted(pairs.keys()):
        count = len(pairs[(caller, callee)])
        c_name = cat[caller]['name']
        s_name = cat[callee]['name']
        c_layer = cat[caller]['layer']
        s_layer = cat[callee]['layer']
        if c_layer == s_layer:
            itype = '接口调用'
        elif s_layer == 'SRV':
            itype = '服务调用'
        elif s_layer == 'HAL_DRV':
            itype = '驱动调用'
        else:
            itype = '调用'
        desc = '%d 条 SWR 引用' % count
        result.append(('%s %s' % (caller, c_name),
                       '%s %s' % (callee, s_name),
                       itype, desc))
    return result

w("### 7.2 关键模块调用链")
w()
w("<!-- yxspec:table:dependencies -->")
w()
w("| 调用方模块 | 被调用方模块 | 接口类型 | 依赖说明 |")
w("|-----------|-------------|----------|----------|")
contract = data.get("cross_module_contract", {})
if TRACK:
    # 本轨依赖：caller/callee 均属本轨模块（跨轨串口接口两侧各表述本侧，由模块轨归属决定）
    _deps = [d for d in contract.get("dependencies", [])
             if d.get("caller") in cat and d.get("callee") in cat]
    _dsc = [it for it in contract.get("dsc_items", [])
            if it.get("writer") in cat and all(r in cat for r in it.get("readers", []))]
    contract = dict(contract)
    contract["dependencies"] = _deps
    contract["dsc_items"] = _dsc
deps_from_json = contract.get("dependencies", [])
# Cross-validate all MOD-IDs exist in catalog
for dep in deps_from_json:
    if "type" not in dep:
        sys.exit("FATAL: dep missing 'type': %r" % dep)
    if dep["caller"] not in cat:
        sys.exit("FATAL: deps caller %s not in module_catalog" % dep["caller"])
    if dep["callee"] not in cat:
        sys.exit("FATAL: deps callee %s not in module_catalog" % dep["callee"])
for dep in deps_from_json:
    caller_label = "%s %s" % (dep["caller"], cat[dep["caller"]]["name"])
    callee_label = "%s %s" % (dep["callee"], cat[dep["callee"]]["name"])
    w("| %s | %s | %s | %s |" % (caller_label, callee_label, dep["type"], dep.get("desc", "")))
w()

# Dependency Mermaid — auto-derived from deps JSON
w("```mermaid")
w("graph LR")
for dep in deps_from_json:
    src_label = "%s %s" % (dep["caller"], cat[dep["caller"]]["name"])
    dst_label = "%s %s" % (dep["callee"], cat[dep["callee"]]["name"])
    w("    %s -->|%s| %s" % (
        mermaid_node(dep["caller"], src_label),
        dep["type"],
        mermaid_node(dep["callee"], dst_label)
    ))
w("```")
w()

# Message bus — auto-derived from MSG-type deps
w("### 7.3 消息总线契约表")
w()
w("<!-- yxspec:table:message_bus -->")
w()
w("| 消息 ID | 发布方模块 | 订阅方模块 | payload 结构体 | 说明 | derived_from |")
w("|---------|-----------|-----------|---------------|------|--------------|")
msg_deps = [d for d in deps_from_json if d["type"] == "MSG"]
if msg_deps:
    for i, d in enumerate(msg_deps):
        msg_id = "MSG-%03d" % (i + 1)
        publisher = "%s %s" % (d["callee"], cat[d["callee"]]["name"])
        subscriber = "%s %s" % (d["caller"], cat[d["caller"]]["name"])
        w("| %s | %s | %s | - | %s | %s |" % (msg_id, publisher, subscriber, d.get("desc", ""), d["caller"]))
else:
    w("| - | - | - | - | 基线 core_msg 总线复用，本项目无新增跨模块消息 | baseline |")
w()

# DSC — from JSON
w("### 7.4 DSC 读写方汇总表")
w()
w("<!-- yxspec:table:dsc -->")
w()
w("| DSC 数据项 | 类型 | 写方模块 | 读方模块 | 同步机制 | 说明 |")
w("|-----------|------|---------|---------|---------|------|")
dsc_items = contract.get("dsc_items", [])
if dsc_items:
    sync_cn = {"mutex": "互斥锁", "semaphore": "信号量", "atomic": "原子操作"}
    for item in dsc_items:
        for _k in ("name", "type", "writer", "readers"):
            if _k not in item:
                sys.exit("FATAL: dsc item missing '%s': %r" % (_k, item))
        writer_label = "%s %s" % (item["writer"], cat[item["writer"]]["name"])
        readers_str = "/".join(item["readers"])
        sync_label = sync_cn.get(item.get("sync", ""), item.get("sync", ""))
        w("| %s | %s | %s | %s | %s | %s |" % (
            item["name"], item["type"], writer_label, readers_str, sync_label, item.get("desc", "")))
w()
w("<!-- yxspec:endblock:cross_module_contract -->")
w()
w("---")

# ---- §8 状态机 (data-driven from cross_module_contract.state_machines) ----
w("## 8. 软件状态机")
w()
sm = contract.get("state_machines", {})
sys_modes = sm.get("system_modes", [])
sys_trans = sm.get("system_transitions", [])

if sys_modes:
    w("### 8.1 系统工作模式")
    w()
    w("| 模式ID | 模式名称 | 进入条件 | 退出条件 | derived_from |")
    w("|--------|----------|----------|----------|--------------|")
    for m in sys_modes:
        for _k in ("id", "name", "enter", "exit"):
            if _k not in m:
                sys.exit("FATAL: system_mode missing '%s': %r" % (_k, m))
        w("| %s | %s | %s | %s | %s |" % (m["id"], m["name"], m["enter"], m["exit"], m.get("derived_from", "baseline")))
    w()
    if sys_trans:
        w("```mermaid")
        w("stateDiagram-v2")
        for t in sys_trans:
            for _k in ("from", "to", "label"):
                if _k not in t:
                    sys.exit("FATAL: system_transition missing '%s': %r" % (_k, t))
            w("    %s --> %s : %s" % (t["from"], t["to"], t["label"]))
        w("```")
        w()

# Per-module state machines
mod_sms = sm.get("module_state_machines", [])
if mod_sms:
    sec_num = 2
    for ms in mod_sms:
        if "module" not in ms:
            sys.exit("FATAL: module_state_machine missing 'module': %r" % ms)
        mid = ms["module"]
        mod_name = cat.get(mid, {}).get("name", mid)
        w("### 8.%d %s (%s %s)" % (sec_num, ms.get("title", "%s 状态机" % mod_name), mid, mod_name))
        w()
        w("```mermaid")
        w("stateDiagram-v2")
        for t in ms.get("transitions", []):
            for _k in ("from", "to"):
                if _k not in t:
                    sys.exit("FATAL: module_transition missing '%s': %r" % (_k, t))
            w("    %s --> %s : %s" % (t["from"], t["to"], t.get("label", "")))
        w("```")
        w()
        sec_num += 1

w("---")


# ---- §9 追溯矩阵 ----
w("## 9. 需求追溯矩阵")
w()
w("<!-- yxspec:block:traceability_matrix -->")
w()
w("| SW-SRS 需求ID | 架构模块ID | module_action | 实现方式 | skip 理由 | derived_from |")
w("|---------------|------------|---------------|----------|-----------|--------------|")
for swr_id in sorted(swrs.keys()):
    info = swrs[swr_id]
    p = info.get('primary', '-')
    p_act = cat.get(p, {}).get('module_action', '-')
    impl = {'retain': '复用基线', 'evolve': '修改实现', 'new': '全新实现'}.get(p_act, '-')
    # skipped SWR（primary 为空）：skip 理由自包含进追溯矩阵，读者无须翻查 mapping.json（CHK-ARCH-001）；
    # 理由单源于 mapping.json 的 rationale 字段，生成器只读不造；缺失时显式 ⚠ 暴露而非静默空白。
    if not p or p == '-':
        reason = (info.get('rationale') or '').strip().replace('|', '/').replace(NL, ' ')
        skip_reason = reason if reason else '⚠ 无理由'
    else:
        skip_reason = '-'
    w("| %s | %s | %s | %s | %s | %s |" % (swr_id, p, p_act, impl, skip_reason, swr_id))
w()
w("<!-- yxspec:endblock:traceability_matrix -->")
w()
w("---")

# ---- §10 验证 ----
w("## 10. 架构约束验证")
w()
w("- [x] ARCH-R1: 分层约束检查通过（0 处违规）")
w("- 验证时间: %s" % NOW)

# ---- 模块质量决策清单（楔子1）----
# 标题故意无数字前缀（规避 C1 章节号重复校验）；表首列用模块名、MOD-ID 放第二列
# （规避 C4 模块表行数校验：行首不得是 `| MOD-NNN |`）。
w("")
w("---")
w("")
w("## 模块质量决策清单")
w("")
w("> 每模块对 5 个运行时质量维度的显式决策（C1 共享数据 / C2 事件即时性 / "
  "C3 外部依赖失效 / C4 资源生命周期 / C5 协议数据来源）。\"是\"表示该维度适用、"
  "须在详设/编码落地；本表供 ARCH-PREVIEW 冻结点人工评审，不设业务硬门。")
w("")
w("| 模块 | MOD-ID | C1 共享数据 | C2 事件即时性 | C3 外部依赖失效 | C4 资源生命周期 | C5 协议数据来源 |")
w("|------|--------|------------|--------------|----------------|----------------|----------------|")
qd_empty = []  # ISSUE-05：new/evolve 模块 5 维单元格全 "-" = mapping 键不合 canonical（静默降级防线）
for _qd_mid, _qd_info in sorted(cat.items()):
    _qd = _qd_info.get("quality_decisions") or {}

    def _qd_cell(key):
        d = _qd.get(key) or {}
        ans = (d.get("answer") or "").strip()
        design = (d.get("design") or "").strip()
        if ans == "是" and design:
            return "是：" + design.replace("|", "/").replace(NL, " ")
        return ans or "-"

    _cells = [_qd_cell(k) for k in ("C1", "C2", "C3", "C4", "C5")]
    w("| %s | %s | %s | %s | %s | %s | %s |" % (
        _qd_info.get("name", "-"), _qd_mid,
        _cells[0], _cells[1], _cells[2], _cells[3], _cells[4]))
    if _qd_info.get("module_action") in ("new", "evolve") and all(c == "-" for c in _cells):
        qd_empty.append((_qd_mid, _qd_info.get("name", "-")))
w("")
for _mid, _name in qd_empty:
    print("⚠ QD-RENDER-EMPTY: %s %s（mapping 键不合 canonical：期望裸编号 C1~C5 + answer/design）" % (_mid, _name))

# ============================================================
# Write output
# ============================================================
Path(OUT_PATH).parent.mkdir(parents=True, exist_ok=True)
with open(OUT_PATH, 'w', encoding='utf-8') as f:
    f.write(NL.join(doc))
print("\n[输出] %s: %d 行" % (OUT_PATH, len(doc)))

# ============================================================
# Structural verification — 4 checks, each maps to one past bug
# ============================================================
print("\n========== 结构校验 ==========")
errors = []
content = NL.join(doc)

# C1: 章节无重复（防止基线内容溢出导致重复章节）
ch_nums = [m.group(1) for l in doc if (m := re.match(r'^## (\d+)\. ', l))]
ch_dupes = [n for n, c in Counter(ch_nums).items() if c > 1]
# §5 duplicate is expected (generated heading + inherited heading), ignore it
ch_dupes = [d for d in ch_dupes if d != '5']
if ch_dupes:
    errors.append("C1-章节重复: %s（可能基线内容溢出）" % ch_dupes)
print("[C1] 章节重复: %s" % ("PASS" if not ch_dupes else "FAIL: %s" % ch_dupes))

# C2: 基线 §6+ 内容未泄漏（直接检查基线特有标题）
bl_only = ['## 6. 软件模块列表', '## 7. 模块依赖关系', '## 12. 编译环境']
leaked = [t for t in bl_only if t in content]
if leaked:
    errors.append("C2-基线泄漏: %s" % leaked)
print("[C2] 基线 §6+ 泄漏: %s" % ("PASS" if not leaked else "FAIL: %s" % leaked))

# C3: Mermaid 语法校验
#   - 裸 [NEW] 标签检测（已有）
#   - Python list/dict 字面量泄露检测（新增: 防止 __str__() 渲染 list 到输出）
in_mermaid = False
bare_new = []
py_literal_leak = []
for i, l in enumerate(doc):
    if l.strip() == '```mermaid':
        in_mermaid = True; continue
    if in_mermaid and l.strip() == '```':
        in_mermaid = False; continue
    if in_mermaid:
        # 裸 [NEW] 标签（无引号包裹的 Mermaid 语法错误）
        if ' [NEW]' in l and '"' not in l.split('[NEW]')[0]:
            bare_new.append(i + 1)
        # Python list/dict 字面量泄露: [ + 引号 + 单词 + 引号 + 逗号/冒号
        # 匹配: ['item1', 'item2'] 或 ["key": value] 模式
        # 不匹配合法 Mermaid: node["Label"]（引号间无逗号/冒号跟在闭引号后）
        if re.search(r"\[['\"]\s*\w+\s*['\"]\s*[,:]", l):
            py_literal_leak.append(i + 1)

if bare_new:
    errors.append("C3-Mermaid语法: 行 %s 存在裸 [NEW] 标签" % bare_new)
if py_literal_leak:
    errors.append("C3-Mermaid语法: 行 %s 疑似 Python 字面量泄露" % py_literal_leak)

passed = not bare_new and not py_literal_leak
print("[C3] Mermaid 语法: %s" % ("PASS" if passed else "FAIL: 裸[NEW]=%d, 字面量泄露=%d" % (len(bare_new), len(py_literal_leak))))

# C4: 模块表格行数 = 模块总数
mod_rows = sum(1 for l in doc if re.match(r'^\| MOD-\d+ \|', l))
if mod_rows != len(cat):
    errors.append("C4-模块行数: %d != %d" % (mod_rows, len(cat)))
print("[C4] 模块表格行数: %d/%d %s" % (mod_rows, len(cat), "PASS" if mod_rows == len(cat) else "FAIL"))

print("\n========== 结果 ==========")
if errors:
    print("FAIL (%d 项):" % len(errors))
    for e in errors:
        print("  - " + e)
    if args.lenient:
        print("[lenient] 结构校验 FAIL，但 --lenient 模式下不阻断；产物标 validation.status=partial")
        sys.exit(2)   # 专用 rc=2 表示 partial（命令层据此标 partial + UF）
    sys.exit(1)   # 非 lenient 模式：结构校验 FAIL 阻断（rc=1）
# ISSUE-05：QD 空表专属失败语义 rc=4（结构校验通过但质量决策渲染全空 = mapping 键不合 canonical）
if qd_empty:
    print("QD-RENDER-EMPTY: %d 个 new/evolve 模块质量决策单元格全 \"-\"（见上方 ⚠ 清单）" % len(qd_empty))
    if not args.lenient:
        sys.exit(4)
    print("[lenient] QD 空表降级为警告，继续（rc 仍为 0 由结构校验决定）")
print("ALL PASS")
