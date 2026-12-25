#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""score-tr-engine.py — TR 八维加权评分引擎（确定性，无 LLM）

评分口径（按用户指定）：
  - 总分 100 分；8 个维度等权重 0.125；每维度 0~100 分
  - 总分 = Σ(维度分 × 0.125) = 8 维平均分
  - 维度内按检查项严重度加权：Blocking=3 / Major=2 / Minor=1

确定性保证：
  - 机械检查（覆盖率/分布/模糊词/编号/链接/元信息/自洽）由脚本正则+结构扫描计算，与上下文无关
  - 语义检查（可测性三问/原子性/语义对应/冲突重复/风险强度）从 facts.json 读取（由审查产物存档），
    引擎按二元事实通过率计分；facts.json 缺省时该子项记 1.0 并标注"语义未评分"
  - 引擎无随机、无 LLM，同输入必同输出

用法：
  python score_tr_engine.py <tr_file.md> [facts.json] [-o scorecard.md] [--json]
  # --json 只输出机器可读摘要（供同 cell run.py 逐文件聚合）；不带 --json 时行为与原 CLI 一致
  # compute(tr_file, facts_path) -> (评分卡 markdown, 摘要 dict)：可复用入口（run.py 用）

输出：八维评分卡 markdown（维度分 + 总分 + 分档 + 检查项明细）。
"""
import argparse
import json
import re
import sys
from pathlib import Path

# ---------------- 常量（权重表 = 框架权威，勿随意改） ----------------
# 每维度检查项严重度权重（Blocking=3/Major=2/Minor=1），来源 review-tr-common.yaml
DIM_CHECKS = {
    'A': {'001': (3, '显式全覆盖'), '002': (2, '隐含覆盖'), '003': (2, '负向覆盖'),
          '004': (2, '无超范围'), '005': (2, '分布健康'), '006': (2, '领域强制')},
    'B': {'007': (2, '激励明确'), '008': (2, '观测明确'), '009': (3, '判据明确'),
          '010': (2, '可执行'), '011': (2, 'non-testable 替代')},
    'C': {'012': (3, '量化覆盖率'), '013': (2, '零模糊词'), '014': (2, '量化保真')},
    'D': {'015': (2, '单断言'), '016': (2, '复合拆分'), '017': (1, '无过度拆分'), '018': (1, '粒度一致')},
    'E': {'019': (3, '来源真实'), '020': (2, '语义对应'), '021': (2, '双向追溯'), '022': (1, 'TR→TC 预留')},
    'F': {'023': (2, '无矛盾'), '024': (2, '上游合规'), '025': (2, '无重复'), '026': (1, '编号规范')},
    'G': {'027': (2, '风险分级'), '028': (2, '高风险强度'), '029': (2, '安全法规标注')},
    'H': {'030': (1, '元信息'), '031': (2, '诊断自洽'), '032': (1, '待澄清项'), '033': (1, '变更履历')},
}
DIM_WEIGHT = 0.125          # 每维度在总分中的权重（等权）
FUZZY_WORDS = ['正常', '正确', '及时', '适当', '若干', '一段时间', '合理']
THRESHOLD = {'negative': 0.10, 'bva': 0.10, 'state': 0.10, 'quant': 0.90}

# ---------------- 一锤定音扣分表（V2.2，参考 tc-review L0~L5 固定扣分梯子） ----------------
# 语义事实 false → 固定扣分（最严重优先：同维取 max 扣分，维度分地板 = 100 − 最坏扣分）
DEDUCT = {
    # L1 冲突（50）：与上游数值/引用/CLQ 裁决冲突
    'no_conflict': 50, 'quant_matches_upstream': 50,
    # L2 无源/假追溯（60）：核心量化值无上游原文 / 引用泛指
    'trace_real': 60, 'semantic_match': 60,
    # L3 重大缺口（40）：判据不可判定（未量化）
    'has_judgment': 40,
    # L4 可测性削弱（20）：观测不可达 / 内部日志判据 / 激励不明
    'observation_external': 20, 'reachable': 20, 'has_stimulus': 20,
    # L5 轻量注意（10）：编号/文档/pending 值/重复出条等 Minor
    'no_duplicate': 10, 'is_single_assertion': 10, 'composite_split': 10,
    'no_over_split': 10, 'granularity_consistent': 10,
    'implicit_covered': 10, 'no_over_scope': 10, 'mandatory_scenario': 10,
    'bidirectional': 10, 'upstream_compliant': 10, 'high_risk_intensity': 10,
}
# 机械信号 → 扣分（检查项子分 < 100 时按此扣；C-012 阈值型以 ≥90 为达标不扣）
MECH_DEDUCT = {
    'A': {'001': 40, '003': 40, '005': 40},     # 覆盖/分布不达标 → L3
    'B': {'011': 10},                            # non-testable 缺替代 → L5
    'C': {'012': 40, '013': 10},                 # 量化覆盖<90% → L3；模糊词 → L5
    'E': {'019': 60},                            # 假追溯/泛指 → L2
    'F': {'026': 10},                            # 编号跳号 → L5
    'G': {'027': 10, '029': 10},                 # 单档/无标注 → L5
    'H': {'030': 10, '031': 10, '032': 10, '033': 10},
}

# ---------------- 结构解析 ----------------
def parse_frontmatter(text):
    m = re.match(r'^---\n(.*?)\n---', text, re.S)
    data = {}
    if m:
        for line in m.group(1).split('\n'):
            if ':' in line:
                k, _, v = line.partition(':')
                data[k.strip()] = v.strip().strip('"\'')
    return data

def parse_tables(text):
    """按 markdown 表格行解析，返回 [(表头行, [数据行]), ...]"""
    TRID_PAT = re.compile(r'TR-[A-Z0-9]+(?:-[A-Z0-9]+)*-\d+')
    rows = []
    for line in text.split('\n'):
        if line.strip().startswith('|'):
            cells = [c.strip() for c in line.strip().strip('|').split('|')]
            rows.append(cells)
    tables = []
    i = 0
    while i < len(rows):
        # 数据行（首格为合法 TR-ID）跳过——注意勿把表头 "TR-ID" 误判为数据行
        if rows[i] and rows[i][0] and TRID_PAT.match(rows[i][0]):
            i += 1
            continue
        # 找表头行（含 TR-ID / PRD-ID 关键词）
        if rows[i] and any('tr-id' in c.lower() or 'prd-id' in c.lower() for c in rows[i]):
            header = rows[i]
            j = i + 1
            data = []
            while j < len(rows) and rows[j] and not any(
                    'tr-id' in c.lower() or 'prd-id' in c.lower() for c in rows[j]):
                data.append(rows[j])
                j += 1
            tables.append((header, data))
            i = j
        else:
            i += 1
    return tables

def col_idx(header, names):
    for n in names:
        for idx, h in enumerate(header):
            if h and n.lower() in h.lower():
                return idx
    return None

# ---------------- 机械检查 ----------------
def mechanical_scores(lines, text, fm):
    """返回 {维度: {检查项: (分数, 说明)}}，语义项不在此列"""
    mech = {}
    sec4 = False
    tr_rows = []          # {id, prd, sem, weapon, vp, status, note, prio}
    for line in lines:
        if re.match(r'^##\s+4\.', line): sec4 = True; continue
        if sec4 and re.match(r'^##\s+[5-9]', line): sec4 = False
    for header, data in parse_tables(text):
        # 仅处理 §4 内的表（含 TR-ID 列）
        if col_idx(header, ['TR-ID']) is None or col_idx(header, ['PRD-ID']) is None:
            continue
        i_tr = col_idx(header, ['TR-ID']); i_prd = col_idx(header, ['PRD-ID'])
        i_sem = col_idx(header, ['语义维度']); i_w = col_idx(header, ['主武器'])
        i_vp = col_idx(header, ['验证点']); i_st = col_idx(header, ['TR-STATUS'])
        i_nt = col_idx(header, ['备注']); i_pr = col_idx(header, ['优先级'])
        for row in data:
            if len(row) <= i_tr or not re.match(r'TR-', row[i_tr]):
                continue
            rec = {'id': row[i_tr]}
            rec['prd'] = row[i_prd] if i_prd is not None and len(row) > i_prd else ''
            rec['sem'] = row[i_sem] if i_sem is not None and len(row) > i_sem else ''
            rec['weapon'] = row[i_w] if i_w is not None and len(row) > i_w else ''
            rec['vp'] = row[i_vp] if i_vp is not None and len(row) > i_vp else ''
            rec['status'] = row[i_st] if i_st is not None and len(row) > i_st else ''
            rec['note'] = row[i_nt] if i_nt is not None and len(row) > i_nt else ''
            rec['prio'] = row[i_pr] if i_pr is not None and len(row) > i_pr else ''
            tr_rows.append(rec)

    testable = [r for r in tr_rows if 'non-testable' not in r['status']]
    n_testable = len(testable) or 1
    # 按 TR-ID 去重（IF 等文件同一 TR 可能出现在多个表，防重复计数）
    seen = set()
    tr_rows = [r for r in tr_rows if not (r['id'] in seen or seen.add(r['id']))]
    testable = [r for r in tr_rows if 'non-testable' not in r['status']]
    n_testable = len(testable) or 1

    # ---- A-001 显式覆盖率：§4 去重 REQ-ID / 文本内 PRD 范围 ----
    prd_range = fm.get('PRD 范围', '')
    if not re.search(r'REQ-[A-Z]+-\d+~\s*REQ-[A-Z]+-\d+', prd_range):
        m0 = re.search(r'REQ-[A-Z]+-\d+~\s*REQ-[A-Z]+-\d+', text)
        if m0:
            prd_range = m0.group(0)
    m = re.search(r'REQ-[A-Z]+-\d+~\s*REQ-[A-Z]+-\d+', prd_range)
    expected = 0
    if m:
        a, b = m.group(0).split('~')
        an, bn = int(re.search(r'\d+$', a).group()), int(re.search(r'\d+$', b).group())
        expected = bn - an + 1
    covered = len({re.search(r'REQ-[A-Z]+-\d+', r['prd']).group() if re.search(r'REQ-[A-Z]+-\d+', r['prd']) else '' for r in tr_rows} - {''})
    a001 = min(100.0, round(covered * 100.0 / expected, 1)) if expected else None

    # ---- A-003 负向占比 / A-005 分布健康（依赖语义维度/主武器列，缺失则 N/A） ----
    if i_sem is not None and i_w is not None:
        neg = sum(1 for r in testable if ('V3' in r['sem']) or ('异常' in r['sem'])) / n_testable
        bva = sum(1 for r in testable if ('V2' in r['sem']) or ('BVA' in r['weapon'])) / n_testable
        stt = sum(1 for r in testable if ('STT' in r['weapon']) or ('V5' in r['sem'])) / n_testable
        a003 = min(100.0, round(neg * 100 / THRESHOLD['negative'], 1)) if neg < THRESHOLD['negative'] else 100.0
        a005 = min(100.0, round(min(bva / THRESHOLD['bva'], neg / THRESHOLD['negative'], stt / THRESHOLD['state']) * 100, 1))
        a003_note, a005_note = f'负向占比 {neg*100:.1f}%', f'BVA {bva*100:.0f}%/异常 {neg*100:.0f}%/状态 {stt*100:.0f}%'
    else:
        a003 = a005 = None
        a003_note = a005_note = 'N/A（文件无 语义维度/主武器 列，非 FUNC 结构）'

    # ---- B-011 non-testable 替代验证 ----
    nt = [r for r in tr_rows if 'non-testable' in r['status']]
    b011 = 100.0 if all(('替代' in r['note']) or ('验证' in r['note']) or ('审查' in r['note']) for r in nt) else \
        (100.0 - 20 * sum(1 for r in nt if not (('替代' in r['note']) or ('验证' in r['note']) or ('审查' in r['note'])))) if nt else 100.0

    # ---- C-012 量化覆盖率 / C-013 模糊词（依赖验证点列） ----
    if i_vp is not None:
        q = sum(1 for r in testable if re.search(r'\d', r['vp']))
        c012 = min(100.0, round(q * 100.0 / n_testable, 1))
        fz = sum(1 for r in testable if any(w in r['vp'] for w in FUZZY_WORDS))
        c013 = max(0.0, 100.0 - 20 * fz)
        c012_note, c013_note = f'量化覆盖率 {q}/{n_testable}', f'模糊词 {fz}'
    else:
        c012 = c013 = None
        c012_note = c013_note = 'N/A（文件无 验证点 列）'

    # ---- E-019 来源真实（PRD-ID 含 REQ 且非泛指；IF 协议派生结构无 REQ 则 N/A） ----
    any_req = any(re.search(r'REQ-[A-Z]+-\d+', r['prd']) for r in tr_rows)
    if any_req:
        e019_bad = sum(1 for r in tr_rows if not re.search(r'REQ-[A-Z]+-\d+', r['prd']))
        e019 = max(0.0, 100.0 - 20 * e019_bad)
        e019_note = f'来源泛指/缺 REQ {e019_bad}'
    else:
        e019 = None
        e019_note = 'N/A（PRD-ID 列无 REQ-ID，协议派生/IF 结构，需协议引用口径评分）'

    # ---- E-022 TR→TC 预留 ----
    e022 = 100.0 if re.search(r'TR→TC|对应TC|TC-ID|对应TC', text) else 60.0

    # ---- F-026 编号连续性（按 ID 前缀分组内连续，兼容多段 ID 如 TR-NFR-PERF-GPS-001） ----
    def _id_groups(recs):
        from collections import defaultdict
        g = defaultdict(list)
        for r in recs:
            m2 = re.match(r'(.*?)(\d+)$', r['id'])
            if m2:
                g[m2.group(1)].append(int(m2.group(2)))
        return g
    gaps = sum(1 for grp in _id_groups(tr_rows).values() for a, b in zip(grp, grp[1:]) if b != a + 1)
    f026 = max(0.0, 100.0 - 15 * gaps)

    # ---- G-027 风险分级（优先级分布非单档） ----
    prio_bands = {re.search(r'P\d', r['prio']).group() for r in tr_rows if re.search(r'P\d', r['prio'])}
    g027 = 100.0 if len(prio_bands) >= 2 else 50.0

    # ---- G-029 安全法规标注 ----
    g029 = 100.0 if re.search(r'ASIL|GB\s*17761|GB17761|法规|标准条款|SAFE|REG', text) else 60.0

    # ---- H-030 元信息 / H-031 诊断自洽 / H-032 待澄清 / H-033 变更履历 ----
    meta_fields = ['文档编号', '版本', '日期', '状态']
    h030 = 100.0 * sum(1 for f in meta_fields if re.search(rf'\|\s*{re.escape(f)}\s*\|', text)) / len(meta_fields)
    # H-031：§5 声称量化覆盖率 vs C-012 实测（取 "量化覆盖率...= NN%" 形式，避开阈值行）
    m_q = re.search(r'量化覆盖率[^\n]*?=\s*([\d.]+)%', text)
    if m_q and c012 is not None:
        h031 = 100.0 if abs(float(m_q.group(1)) - c012) <= 1.5 else 60.0
        h031_note = f'§5 声称 {m_q.group(1)}% vs 实测 {c012}'
    else:
        h031 = None
        h031_note = 'N/A（未找到可比的量化覆盖率声称）'
    h032 = 100.0 if re.search(r'待澄清|澄清项|Q-\d', text) else 50.0
    h033 = 100.0 if re.search(r'变更履历|变更历史|修订', text) else 50.0

    mech['A'] = {'001': (a001, f'显式覆盖 {covered}/{expected or "?"}'),
                 '003': (a003, a003_note), '005': (a005, a005_note)}
    mech['B'] = {'011': (b011, f'non-testable {len(nt)} 替代验证')}
    mech['C'] = {'012': (c012, c012_note), '013': (c013, c013_note)}
    mech['E'] = {'019': (e019, f'来源泛指/缺 REQ {e019_bad}'), '022': (e022, 'TR→TC 矩阵')}
    mech['F'] = {'026': (f026, f'编号跳号 {gaps}')}
    mech['G'] = {'027': (g027, f'优先级档 {sorted(prio_bands)}'), '029': (g029, '安全/法规标注')}
    mech['H'] = {'030': (h030, '元信息'), '031': (h031, h031_note), '032': (h032, '待澄清'), '033': (h033, '变更履历')}
    return mech, len(tr_rows)

# ---------------- 语义事实（facts.json） ----------------
def semantic_scores(facts, dim_semantic):
    """返回 {维度: {检查项: (分数, 说明)}}，基于二元事实通过率"""
    out = {}
    per_tr = (facts or {}).get('per_tr', {})
    for dim, checks in dim_semantic.items():
        out[dim] = {}
        for cid in checks:
            key = SEMANTIC_KEY.get((dim, cid), cid)
            vals = []
            for tid, f in per_tr.items():
                v = (f.get(dim) or {}).get(key)
                if v is not None:
                    vals.append(1 if v else 0)
            if vals:
                s = round(sum(vals) * 100.0 / len(vals), 1)
                out[dim][cid] = (s, f'{key} 通过 {sum(vals)}/{len(vals)}')
            else:
                out[dim][cid] = (None, f'{key} 未评分（facts.json 缺失该事实）')
    return out

SEMANTIC_KEY = {
    ('A', '002'): 'implicit_covered', ('A', '004'): 'no_over_scope', ('A', '006'): 'mandatory_scenario',
    ('B', '007'): 'has_stimulus', ('B', '008'): 'observation_external', ('B', '009'): 'has_judgment',
    ('B', '010'): 'reachable', ('C', '014'): 'quant_matches_upstream',
    ('D', '015'): 'is_single_assertion', ('D', '016'): 'composite_split', ('D', '017'): 'no_over_split',
    ('D', '018'): 'granularity_consistent', ('E', '020'): 'semantic_match', ('E', '021'): 'bidirectional',
    ('F', '023'): 'no_conflict', ('F', '024'): 'upstream_compliant', ('F', '025'): 'no_duplicate',
    ('G', '028'): 'high_risk_intensity',
}

# ---------------- 聚合 ----------------
def dim_score(mech, sem, dim, worst):
    """维度分 = 已评分检查项的严重度加权均分（聚合画像），再叠加「最坏缺陷地板」：
    维度分 = min(加权均值, 100 − 最坏扣分) —— 集中缺陷不被均值稀释（参考 tc-review 最严重优先）。
    返回 (最终分|None, 均值, 最坏扣分, [明细])。"""
    checks = DIM_CHECKS[dim]
    num = den = 0
    detail = []
    for cid, (sev, name) in checks.items():
        score = None
        note = ''
        if cid in mech.get(dim, {}):
            score, note = mech[dim][cid]
        elif cid in sem.get(dim, {}):
            score, note = sem[dim][cid]
        if score is None:
            note = note or 'N/A（未评分）'
            detail.append((cid, name, sev, None, note))
            continue
        num += sev * score
        den += sev
        detail.append((cid, name, sev, score, note))
    if den == 0:
        return None, None, worst, detail
    avg = round(num / den, 1)
    final = min(avg, 100 - worst) if worst else avg
    return final, avg, worst, detail

def compute(tr_file: str, facts_path: str | None = None):
    """确定性评分：返回 (评分卡 markdown, 机器可读摘要 dict)。

    新架构适配（迁移时唯一改动）：原 main() 的计算体抽成可复用函数，供 run.py 逐文件调用并聚合；
    评分口径、扣分表、卡面输出逐字未改。无随机、无 LLM，同输入必同输出。
    """
    text = Path(tr_file).read_text(encoding='utf-8')
    lines = text.split('\n')
    fm = parse_frontmatter(text)
    mech, tr_count = mechanical_scores(lines, text, fm)

    facts = None
    if facts_path and Path(facts_path).exists():
        facts = json.loads(Path(facts_path).read_text(encoding='utf-8'))
    sem = semantic_scores(facts, {d: list(c.keys()) for d, c in DIM_CHECKS.items()})

    # ---- 最坏缺陷扣分（一锤定音：语义事实 false + 机械信号，最严重优先取 max） ----
    worst_per_dim = {}
    per_tr = (facts or {}).get('per_tr', {})
    for dim in 'ABCDEFGH':
        w = 0
        for tid, f in per_tr.items():
            fd = f.get(dim) or {}
            if 'worst_deduct' in fd:                    # 一锤定音表显式裁决优先
                w = max(w, int(fd['worst_deduct']))
            else:
                for k, v in fd.items():
                    if v is False and k in DEDUCT:
                        w = max(w, DEDUCT[k])
        for cid, ded in MECH_DEDUCT.get(dim, {}).items():
            if cid in mech.get(dim, {}):
                s, _ = mech[dim][cid]
                if s is None:
                    continue
                if cid == '012' and s >= THRESHOLD['quant'] * 100:
                    continue
                if s < 100:
                    w = max(w, ded)
        worst_per_dim[dim] = w

    rows = []
    total = 0.0
    scored_dims = 0
    for dim in 'ABCDEFGH':
        s, avg, worst, detail = dim_score(mech, sem, dim, worst_per_dim[dim])
        if s is None:
            rows.append((dim, None, None, worst, detail))
            continue
        total += s * DIM_WEIGHT
        scored_dims += 1
        rows.append((dim, s, avg, worst, detail))

    if scored_dims < 8:
        total = round(total / (scored_dims * DIM_WEIGHT), 1) if scored_dims else None
        completeness = f'（仅 {scored_dims}/8 维已评分；未评分维度需 facts.json 补齐语义事实）'
    else:
        total = round(total, 1)
        completeness = ''
    band = 'approved（≥90，可放行）' if (total or 0) >= 90 else ('conditional（80~89，附条件）' if (total or 0) >= 80 else 'rejected（<80，需修正）')

    out = []
    out.append(f'# TR 八维加权评分卡 — {Path(tr_file).name}')
    out.append('')
    out.append(f'> 评分口径：总分 100；8 维等权重 **0.125**；每维 0~100；维度内按检查项严重度加权（B=3/M=2/Min=1）。')
    out.append(f'> 引擎：score_tr_engine.py（确定性，无 LLM，同输入必同输出）｜ TR 总数 {tr_count}｜ 语义事实：{"facts.json" if facts else "未提供"}')
    out.append('')
    out.append('| 维度 | 维度分(0~100) | 总分贡献(×0.125) | 关键检查项子分 |')
    out.append('|------|--------------|-----------------|---------------|')
    for dim, s, avg, worst, detail in rows:
        if s is None:
            subs = '；'.join(f'{cid}:N/A' for cid, _, _, v, _ in detail)
            out.append(f'| {dim} | **N/A**（未评分） | — | {subs} |')
            continue
        subs = '；'.join(f'{cid}:{v}' for cid, _, sev, v, _ in detail)
        floor_tag = f'（均值{avg}，地板{100 - worst}）' if worst else f'（均值{avg}）'
        out.append(f'| {dim} | **{s}**{floor_tag} | {round(s*DIM_WEIGHT,1)} | {subs} |')
    out.append(f'| **总分** | **{total}** | **100** | — |')
    out.append('')
    out.append(f'**分档：{band}**{completeness}')
    out.append('')
    out.append('### 检查项明细')
    for dim, s, avg, worst, detail in rows:
        out.append(f'#### 维度 {dim}（{s if s is not None else "N/A"}{f"，最坏扣分 {worst}（地板 {100-worst}）" if worst else ""}）')
        out.append('')
        out.append('| 检查项 | 严重度权重 | 子分 | 说明 |')
        out.append('|--------|-----------|------|------|')
        for cid, name, sev, v, note in detail:
            out.append(f'| {cid} {name} | {sev} | {v if v is not None else "N/A"} | {note} |')
        out.append('')
    out.append('> 门控说明：评分卡为健康画像；4 条 Blocking 门控仍为放行开关（任一不过即 rejected，即使总分 ≥90）。')

    card = '\n'.join(out)
    summary = {
        'tr_file': str(Path(tr_file).as_posix()),
        'tr_count': tr_count,
        'total': total,
        'band': band,
        'completeness': completeness,
        'scored_dims': scored_dims,
        'semantic_facts': bool(facts),
        'dims': {dim: {'score': s, 'avg': avg, 'worst_deduct': worst}
                 for dim, s, avg, worst, _ in rows},
    }
    return card, summary


def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('tr_file')
    ap.add_argument('facts', nargs='?', default=None)
    ap.add_argument('-o', '--out', default=None)
    ap.add_argument('--json', action='store_true',
                    help='只输出机器可读摘要 JSON（供 run.py 聚合；原 CLI 行为不变）')
    args = ap.parse_args(argv)

    card, summary = compute(args.tr_file, args.facts)
    if args.json:
        print(json.dumps({'ok': True, **summary}, ensure_ascii=False, indent=2))
        return 0
    print(card)
    if args.out:
        Path(args.out).write_text(card, encoding='utf-8')
        print(f'\n[OK] 评分卡已写入 {args.out}')
    return 0


if __name__ == '__main__':
    sys.exit(main())
