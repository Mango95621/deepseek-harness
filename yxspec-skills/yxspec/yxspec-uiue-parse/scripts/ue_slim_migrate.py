#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# ⚠ 历史工具（2026-10-22 八节→五节迁移，已执行完毕）。澄清子系统已于 2026-10-23 撤销：
#   本脚本的澄清迁移落点（写 澄清/、状态栏-澄清、澄清引用标记）为历史行为，禁止在现役产物树上再跑完整迁移模式；
#   现役仅用 --classify-only（组件切片帧/同构屏分类，只读 ue/ui 出清单，不写澄清）。
"""
ue_slim_migrate.py — 逐屏 UE 文档精简迁移（八节 → 五节 + 按需节；一次性迁移现有产物）

做什么（全部机械、可复现，不做语义改写）：
  1. 结构：一 界面分区（去 ASCII 图 / 坐标 / 尺寸）· 二 可见元素（去 元素id/类型/坐标/尺寸/图片 列，
     并入原 §八.1 动态一览）· 三 显示条件（并入原 §五 界面形态、§八.2、§八.3 说明；去「常驻」行）·
     四 用户操作 · 五 界面跳转 · 六 设计稿未覆盖（按需）；去 §七 溯源、去「## 待确认」。
  2. 「## 待确认」表 / 「### 8.3 待确认」条目 → 追加进该屏澄清文件 A 区（open，带依据/负责人，不阻断门禁）。
  3. 状态栏公共件（主页/返回/虚拟开关/USB/蓝牙/WiFi/4G/时间）每屏折叠为一行，统一指向 ue/_公共/状态栏.md；
     折叠行保留元素名与〔设计注：原文〕（ue_wave_accept C 项不丢）。
  4. 0 元素「组件切片屏」（伪屏）按坐标并入其叠加的宿主屏 §二「叠加部件」组；伪屏 ue/澄清 文件删除，
     ui/ 切片目录保留（外观资产唯一来源），登记 ue-fragments.json。
  5. 元素集合一致 **且** 效果图逐字节一致的同构屏：一份主屏保留全文，其余改为别名文档
     （只留本屏特有的形态 / 设计注 / 操作 / 跳转），登记 ue-aliases.json。
  6. 噪声：删「本帧为默认态」类纯帧描述短语（〔设计注：…〕原文一律保留）；
     正文「待澄清 / 待确认 / 留澄清」改为澄清引用标记〔澄清 C<n>·已答|开放〕/〔见澄清〕。

用法（workspace 根目录）：
  python3 ue_slim_migrate.py                       # dry-run：写预览树 + 报告，不动产物
  python3 ue_slim_migrate.py --apply               # 落盘到 parsed_ui_ue（先确认 dry-run 报告）

退出码：0 = 自检全过 / 1 = 自检有缺失（报告列明）/ 2 = 输入缺失
"""
import argparse
import collections
import hashlib
import json
import os
import re
import shutil
import sys
from datetime import datetime

DEF_ROOT = 'project/inputs/parsed_ui_ue'
DEF_TREE = 'project/traceability/uiue-parse/corpus/prefix_tree.json'
DEF_NAMES = 'project/traceability/uiue-parse/corpus/_meta/name_map.json'
DEF_IMPL = 'project/inputs/parsed_ui_ue/回填/impl-pages.json'
DEF_OUT = 'project/traceability/uiue-parse/ue-slim'
DEF_TRACE = 'project/traceability/uiue-parse'

# 状态栏公共件按「名称模式」识别（设计稿不同版本命名不同：qt_icon_status_usb / qt_status_ic_usb / qt_istatus_ic_bt /
# qt_status_ic_signal_4G / qt_status_time …），不写死元素名；顺序 = 公共文档里的行序
STATUS_KINDS = [('home', '主页键', r'home'), ('return', '返回键', r'return|back'), ('virtual', '虚拟开关', r'virtual'),
                ('usb', 'USB', r'usb'), ('bt', '蓝牙', r'bt|bluetooth'), ('wifi', 'WiFi', r'wifi'),
                ('4g', '4G', r'(?:signal_)?inter4g|(?:signal_)?4g|signal')]
KIND_LABEL = {k: lab for k, lab, _ in STATUS_KINDS}
KIND_LABEL['time'] = '时间'
_STATUS_RES = [(k, re.compile(r'^qt_(?:icon_)?i?status_(?:ic_)?(?:%s)$' % pat, re.I)) for k, _, pat in STATUS_KINDS]
TIME_RE = re.compile(r'^qt_(?:\d{1,2}:\d{2}|(?:i?status_)?time)$', re.I)


def status_kind(name):
    """元素名 → 状态栏公共件类别（home/return/…/time）；非公共件返回 None。"""
    if TIME_RE.match(name):
        return 'time'
    for k, rx in _STATUS_RES:
        if rx.match(name):
            return k
    return None


class _StatusSet:
    """`name in STATUS_STD` ≡ 非时间类状态栏公共件（时间另由 TIME_RE 判）。"""
    def __contains__(self, name):
        k = status_kind(name)
        return k is not None and k != 'time'


class _StatusLabel:
    def __getitem__(self, name):
        return KIND_LABEL[status_kind(name) or name]


STATUS_STD = _StatusSet()
STATUS_LABEL = _StatusLabel()
COMMON_DOC = '_公共/状态栏.md'

NOISE_RES = [re.compile(r'[；;，,]?\s*本帧(?:为|均为|是)?默认态(?:（[^）]*）)?'),
             re.compile(r'[；;，,]?\s*当前为默认态（未按下）')]
TBD_RES = [re.compile(r'（留澄清）'), re.compile(r'待澄清(?:确认)?(?:（D\d+）)?'),
           re.compile(r'(?<!命名)待确认(?:（留澄清）)?'), re.compile(r'[，,]?\s*留澄清')]
LABEL_ONLY_RE = re.compile(r'^\*{0,2}动态（[^）]*）\*{0,2}$')
STATUS_COND_RE = re.compile(r'^(?:状态栏\s*)?(?:USB|蓝牙|WiFi|4G)(?:\s*/\s*(?:USB|蓝牙|WiFi|4G))*\s*'
                            r'(?:设备)?(?:连接)?(?:网络)?(?:状态)?图标$|^(?:状态栏)?(?:系统)?时间$')
STATUS_EVT_RESP_RE = re.compile(r'^(?:状态栏\s*)?(?:USB|蓝牙|WiFi|4G|系统)?\s*(?:状态)?(?:图标|时间)|^状态栏')
STATUS_EVT_RE = re.compile(r'USB|蓝牙|WiFi|4G|时间|时钟|走时')
STATUS_TODO_RE = re.compile(r'状态栏|qt_i?(?:con_)?status|qt_\d{1,2}:\d{2}|顶部开关形态控件')
COMMON_CLARIFY = '_公共/状态栏-澄清.md'
FRAG_BOILER = [re.compile(r'^一句话界面说明：'), re.compile(r'，?为宿主界面的组件切片屏（manifest 元素数 0）。?'),
               re.compile(r'本屏 manifest 未收录任何元素单元.*$')]


# ───────────────────────── 读写 ─────────────────────────

def read(p):
    with open(p, encoding='utf-8') as f:
        raw = f.read()
    return raw.replace('\r\n', '\n'), ('\r\n' if '\r\n' in raw else '\n')


def write(p, text, eol='\r\n'):
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, 'w', encoding='utf-8', newline='') as f:
        f.write(text.replace('\n', eol))


def _lp(p):
    """Windows 长路径防护（切片全路径可超 260 字符）：转 `\\\\?\\` 绝对路径；非 Windows 原样。"""
    if os.name != 'nt':
        return p
    s = os.path.abspath(str(p)).replace('/', '\\')
    return s if s.startswith('\\\\?\\') else '\\\\?\\' + s


def md5(p):
    try:
        with open(_lp(p), 'rb') as f:
            return hashlib.md5(f.read()).hexdigest()
    except OSError:
        return None


def pixel_key(ui_dir):
    """同构判定的像素依据：优先整屏效果图哈希；效果图缺失时退回「全部切片文件哈希」（同名同序逐字节一致）。
    返回 (key, 依据)；两者都没有返回 (None, None)。"""
    eff = md5(os.path.join(ui_dir, '效果图.png'))
    if eff:
        return eff, '效果图'
    img = os.path.join(ui_dir, '图片')
    try:
        files = sorted(f for f in os.listdir(_lp(img)) if f.endswith('.png'))
    except OSError:
        return None, None
    if not files:
        return None, None
    h = hashlib.md5()
    for f in files:
        h.update(f.encode('utf-8'))
        # 先拼普通路径，再由 md5() 统一转长路径串（MSYS2 Python 的 os.path.join 会拼正斜杠，不能拼在 \\?\ 串后面）
        h.update((md5(os.path.join(img, f)) or '').encode())
    return 'slices:' + h.hexdigest(), '切片哈希'


def jload(p, default=None):
    try:
        with open(p, encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


# ───────────────────────── markdown 解析 ─────────────────────────

def split_cells(line):
    s = line.strip()
    if s.startswith('|'):
        s = s[1:]
    if s.endswith('|'):
        s = s[:-1]
    return [c.strip() for c in re.split(r'(?<!\\)\|', s)]


def is_sep(line):
    s = line.strip()
    return s.startswith('|') and set(s) <= set('|-: ') and '-' in s


def blocks(lines):
    """行序列 → [('table', header, rows) | ('code', lines) | ('h3', title) | ('text', line)]。
    表头分隔行后夹空行再接数据行（旧产物断表）按同一表收。"""
    out, i, n = [], 0, len(lines)
    while i < n:
        ln = lines[i]
        if ln.strip().startswith('```'):
            j = i + 1
            while j < n and not lines[j].strip().startswith('```'):
                j += 1
            out.append(('code', lines[i:j + 1]))
            i = j + 1
            continue
        if ln.startswith('### '):
            out.append(('h3', ln[4:].strip()))
            i += 1
            continue
        if ln.strip().startswith('|') and i + 1 < n and is_sep(lines[i + 1]):
            header, rows, j = split_cells(ln), [], i + 2
            while j < n:
                cur = lines[j]
                if cur.strip().startswith('|'):
                    if j + 1 < n and is_sep(lines[j + 1]):
                        break
                    rows.append(split_cells(cur))
                    j += 1
                    continue
                if not cur.strip():
                    k = j
                    while k < n and not lines[k].strip():
                        k += 1
                    if k < n and lines[k].strip().startswith('|') and not (k + 1 < n and is_sep(lines[k + 1])):
                        j = k
                        continue
                break
            out.append(('table', header, rows))
            i = j
            continue
        out.append(('text', ln))
        i += 1
    return out


def parse_doc(text):
    lines = text.split('\n')
    title = lines[0][2:].strip() if lines and lines[0].startswith('# ') else ''
    first = next((i for i, l in enumerate(lines) if l.startswith('## ')), len(lines))
    head = lines[1:first]
    secs, order, cur = {}, [], None
    for l in lines[first:]:
        if l.startswith('## '):
            cur = l[3:].strip()
            secs[cur] = []
            order.append(cur)
        elif cur is not None:
            secs[cur].append(l)
    d = {'title': title, 'head': head, 'secs': secs, 'order': order}
    htxt = '\n'.join(head)
    m = re.search(r'`(UE_P[\w-]+)`', htxt)
    d['uep'] = m.group(1) if m else ''
    m = re.search(r'域：`([^`]+)`', htxt)
    d['dom_code'] = m.group(1) if m else ''
    m = re.search(r'本屏 (\d+) 元素单元', htxt)
    d['n_el'] = int(m.group(1)) if m else -1
    d['similar'] = [l for l in head if '相似屏' in l]
    desc = [l.strip() for l in head if l.strip() and not l.lstrip().startswith('>')]
    d['desc'] = re.sub(r'^一句话界面说明：', '', ' '.join(desc)).strip()
    return d


def sec(d, key):
    for name in d['order']:
        if key in name:
            return d['secs'][name]
    return []


def subsec(lines, key):
    """取 ### 子节（到下一个 ### 为止）。"""
    out, on = [], False
    for l in lines:
        if l.startswith('### '):
            on = key in l
            continue
        if on:
            out.append(l)
    return out


def row(cells):
    return '| ' + ' | '.join(c.replace('\n', ' ').replace('|', '／') for c in cells) + ' |'


def table(header, rows):
    return [row(header), '| ' + ' | '.join('---' for _ in header) + ' |'] + [row(r) for r in rows]


def col(header, *names):
    for nm in names:
        for i, h in enumerate(header):
            if h.strip() == nm:
                return i
    for nm in names:
        for i, h in enumerate(header):
            if nm in h:
                return i
    return None


def cell(r, i):
    return r[i] if i is not None and i < len(r) else ''


def norm(s):
    s = re.sub(r'\]\([^)]*\)', ']', s)
    return re.sub(r'[\s\W_]+', '', s)


def shingles(s):
    s = norm(s)
    return {s[i:i + 2] for i in range(len(s) - 1)}


# ───────────────────────── 文本清洗 ─────────────────────────

class Stat(collections.Counter):
    pass


def tidy(s):
    s = re.sub(r'[。.]\s*([；;，,])', r'\1', s)
    s = re.sub(r'([；;，,])\s*([；;，,。])', r'\2', s)
    s = re.sub(r'[（(]\s*([；;，,])', r'\1', s)
    s = re.sub(r'^[；;，,。\s]+', '', s)
    s = re.sub(r'[；;，,\s]+$', '', s)
    s = s.replace('（）', '').replace('()', '')
    return s.strip()


def denoise(s, st):
    """删「本帧为默认态」类短语：短分句（无设计注）整句删，否则只删短语；〔设计注：…〕原文不动。"""
    parts = re.split(r'([；;。])', s)
    keep = []
    for i in range(0, len(parts), 2):
        seg, sep = parts[i], (parts[i + 1] if i + 1 < len(parts) else '')
        if any(r.search(seg) for r in NOISE_RES):
            if '〔设计注' not in seg and len(seg.strip()) <= 24:
                st['noise_removed'] += 1
                continue
            for r in NOISE_RES:
                seg, k = r.subn('', seg)
                st['noise_removed'] += k
        keep.append(seg + sep)
    out = tidy(''.join(keep))
    if not out or LABEL_ONLY_RE.match(out):
        return s
    return out


def mark_tbd(s, st, cmap=None, names=()):
    """待澄清/待确认/留澄清 → 澄清引用标记。names = 本行涉及的元素名（优先映射到 C 条目）。"""
    ref = None
    if cmap:
        for nm in names:
            if nm in cmap:
                ref = cmap[nm]
                break
    if ref:
        cid, status = ref
        mk = f'〔澄清 {cid}·{"已答" if status == "answered" else "开放"}〕'
        kind = 'answered' if status == 'answered' else 'open'
    else:
        mk, kind = '〔见澄清〕', 'generic'
    out = s
    for r in TBD_RES:
        out, k = r.subn(mk, out)
        st[f'tbd_{kind}'] += k
    out = re.sub(r'(〔[^〕]*〕)(\1)+', r'\1', out)
    return out


def clean(s, st, cmap=None, names=()):
    return mark_tbd(denoise(s, st), st, cmap, names)


def sweep_tbd(text, st):
    """兜底：各节专用清洗之后，正文余下的「待澄清/待确认」统一改〔见澄清〕；〔设计注：…〕原文与页头链接行不动。"""
    out = []
    for ln in text.split('\n'):
        if ln.startswith(('# ', '> **关联 UI**', '> 标识：', '> 本屏澄清：')):
            out.append(ln)
            continue
        parts = re.split(r'(〔设计注：[^〕]*〕)', ln)
        out.append(''.join(p if p.startswith('〔设计注：') else mark_tbd(p, st) for p in parts))
    return '\n'.join(out)


def eid_map(d):
    """旧 §二 表：元素 id（UE_P.._eNNN）→ 元素名；新结构不设 id 列，正文 id 引用据此改写为元素名。"""
    m = {}
    for b in blocks(sec(d, '二、')):
        if b[0] != 'table':
            continue
        ii, iname = col(b[1], '元素id'), col(b[1], '名称')
        for r in b[2]:
            mm = re.search(r'_e(\d{3})', cell(r, ii))
            if mm and cell(r, iname):
                m[mm.group(1)] = cell(r, iname)
    return m


def resolve_eids(text, emap, st):
    if not emap:
        return text

    def paren(mt):
        ids = re.findall(r'e(\d{3})', mt.group(0))
        names = [emap.get(i) for i in ids]
        if not all(names):
            return mt.group(0)
        st['eid_resolved'] += len(ids)
        before = text[max(0, mt.start() - 60):mt.start()]
        if all(n in before for n in names):
            return ''
        return '（' + '/'.join(names) + '）'
    text = re.sub(r'（e\d{3}(?:\s*[/、,，]\s*e\d{3})*）', paren, text)

    def bare(mt):
        n = emap.get(mt.group(1))
        if not n:
            return mt.group(0)
        st['eid_resolved'] += 1
        return f'`{n}`'
    text = re.sub(r'`?UE_P\d+_\d+(?:_\d+)?_e(\d{3})`?', bare, text)
    return re.sub(r'(?<![\w`])e(\d{3})(?![\w])', lambda mt: emap.get(mt.group(1), mt.group(0)), text)


# ───────────────────────── 澄清文件 ─────────────────────────

def clarify_map(ctext):
    """C 条目：元素名 → (C<n>, 状态)。"""
    cmap, lines = {}, ctext.split('\n')
    for i, l in enumerate(lines):
        m = re.match(r'^\*\*(C\d+)｜「([^」]+)」', l)
        if not m:
            continue
        status = 'unknown'
        for l2 in lines[i + 1:i + 5]:
            m2 = re.search(r'状态：\s*(\w+)', l2)
            if m2:
                status = m2.group(1)
                break
        cmap.setdefault(m.group(2), (m.group(1), status))
    return cmap


def clarify_append(ctext, items, today):
    """items: [(对象, 缺什么, 给谁, 来源说明)] → 追加到 A 区末尾（## B. 之前）。返回 (新文本, 追加数, 跳过数)。"""
    ys = [int(x) for x in re.findall(r'\*\*Y(\d+)｜', ctext)]
    nxt = (max(ys) if ys else 0) + 1
    add, skipped = [], 0
    flat = norm(ctext)
    for obj, need, who, src in items:
        key = norm(need)[:14]
        if key and key in flat:
            skipped += 1
            continue
        who = who.strip() or '设计'
        add += [f'**Y{nxt}｜[D18 · ue 正文迁入｜{who}]** **{obj}**：{need}',
                f'　　答：待答复（原在 ue 正文「{src}」，{today} 精简迁移时迁入澄清）',
                f'　　> 状态：open ｜ 依据：ue 正文{src}（迁入前未在澄清登记） ｜ 负责人：{who}', '']
        nxt += 1
    if not add:
        return ctext, 0, skipped
    lines = ctext.split('\n')
    pos = next((i for i, l in enumerate(lines) if l.startswith('## B')), len(lines))
    while pos > 0 and not lines[pos - 1].strip():
        pos -= 1
    lines[pos:pos] = [''] + add[:-1]
    return '\n'.join(lines), len(add) // 4, skipped


def open_count(ctext):
    return len(re.findall(r'^[\s>　]*状态：\s*open', ctext, re.M))


# ───────────────────────── 屏级转换 ─────────────────────────

def links(dom, name):
    return {'ui': f'../../ui/{dom}/{name}/{name}.md', 'eff': f'../../ui/{dom}/{name}/效果图.png',
            'cl': f'../../澄清/{dom}/{name}-澄清.md', 'ov': '../../总览.md'}


def header(d, dom, name, n_el, extra=()):
    lk = links(dom, name)
    out = [f'# {name}', '',
           f'> **关联 UI**：[{name}]({lk["ui"]}) · [效果图]({lk["eff"]})　**澄清**：[{name}-澄清]({lk["cl"]})　'
           f'**总览**：[总览]({lk["ov"]})',
           f'> 标识：`{d["uep"]}` · 域：`{d["dom_code"]}` · 本屏 {n_el} 元素单元']
    out += list(extra)
    out += [l for l in d['similar']]
    if d['desc']:
        out += ['', d['desc']]
    return out


def footer(dom, name, n_open):
    lk = links(dom, name)
    return ['', f'> 本屏澄清：[{name}-澄清.md]({lk["cl"]})（开放 {n_open} 项）']


def collect_todo(d):
    """「## 待确认」表 + 「### 8.3 待确认」条目 → [(对象, 缺什么, 给谁, 来源)]。"""
    items = []
    for b in blocks(sec(d, '待确认')):
        if b[0] != 'table':
            continue
        h, rows = b[1], b[2]
        io, inn, iw = col(h, '对象'), col(h, '缺什么'), col(h, '给谁')
        for r in rows:
            obj, need = cell(r, io), cell(r, inn)
            if not (obj or need) or obj in ('—', '-'):
                continue
            items.append((obj or need[:20], need or obj, cell(r, iw), '待确认表'))
    for l in subsec(sec(d, '八、'), '8.3 待确认'):
        s = l.strip()
        if s.startswith(('-', '*')) and len(s) > 2:
            t = s.lstrip('-* ').strip()
            obj = t.split('：', 1)[0][:30] if '：' in t else t[:24]
            items.append((obj, t, '设计', '§八.3 待确认'))
    return items


def status_fold_rows(rows, iname, isem, st, cmap):
    """§二 某组表行：折叠状态栏公共件。返回 (新行, 折叠元素名列表)。"""
    out, folded, notes, pos = [], [], [], None
    for r in rows:
        nm = cell(r, iname)
        if nm in STATUS_STD or TIME_RE.match(nm):
            if pos is None:
                pos = len(out)
                out.append(None)
            folded.append(nm)
            notes += re.findall(r'〔设计注：[^〕]*〕', cell(r, isem))
            continue
        out.append(r)
    if pos is not None:
        labels = [STATUS_LABEL[n] for n in folded]
        ns = ''.join(dict.fromkeys(notes))
        out[pos] = [f'状态栏公共件：{"、".join(folded)}{ns}',
                    f'本屏含 {"/".join(labels)}；显示规则见 [公共·状态栏](../{COMMON_DOC})']
        st['status_rows_folded'] += len(folded)
    return out, folded


def convert_full(d, dom, name, cmap, st, status_pool, frag_rows):
    """常规屏 → 新五节文档。返回 (行, 待迁入澄清条目, 元素名集合)。"""
    n_std = sum(1 for b in blocks(sec(d, '二、')) if b[0] == 'table'
                for r in b[2] if any(c in STATUS_STD or TIME_RE.match(c) for c in r))
    fold = n_std >= 3
    body = []

    # 一、界面分区
    body += ['', '## 一、界面分区', '']
    for b in blocks(sec(d, '一、')):
        if b[0] == 'code':
            st['ascii_dropped'] += 1
        elif b[0] == 'table':
            h, rows = b[1], b[2]
            ip, ie, ic, ik = col(h, '分区'), col(h, '代表元素'), col(h, '内容'), col(h, '语义/动态性要点', '语义/动态性')
            new = []
            for r in rows:
                c, k = cell(r, ic), cell(r, ik)
                act = c if not k or norm(k) in norm(c) else f'{c}；{k}'
                new.append([cell(r, ip), cell(r, ie), clean(act, st)])
            body += table(['分区', '包含元素', '作用'], new) + ['']
        elif b[0] == 'text':
            t = b[1].strip()
            if t and not re.search(r'无屏级备注|screen_notes 为空|屏级设计注：\s*无', t):
                body += [clean(t, st), '']

    # 二、可见元素（并入 §八.1）
    groups, names_in = [], []
    cur = None
    for b in blocks(sec(d, '二、')):
        if b[0] == 'h3':
            cur = {'title': b[1], 'rows': [], 'text': []}
            groups.append(cur)
            continue
        if cur is None:
            cur = {'title': '', 'rows': [], 'text': []}
            groups.append(cur)
        if b[0] == 'table':
            h = b[1]
            iname, isem = col(h, '名称'), col(h, '语义/动态性')
            rows = b[2]
            if fold:
                rows, folded = status_fold_rows(rows, iname, isem, st, cmap)
                for r0 in b[2]:
                    nm = cell(r0, iname)
                    if nm in STATUS_STD or TIME_RE.match(nm):
                        status_pool[(nm if not TIME_RE.match(nm) else 'qt_time')].append(cell(r0, isem))
            for r in rows:
                if len(r) == 2 and r[0].startswith('状态栏公共件'):
                    cur['rows'].append(r)
                    names_in += re.findall(r'qt_[^、〔\s]+', r[0])
                    continue
                nm = cell(r, iname)
                names_in.append(nm)
                cur['rows'].append([nm, clean(cell(r, isem), st, cmap, (nm,))])
        elif b[0] == 'text':
            t = b[1].strip()
            if t and not re.search(r'manifest 收录元素数为 0', t):
                cur['text'].append(clean(t, st))
    # §八.1 并入
    s81 = subsec(sec(d, '八、'), '8.1')
    orphans = []
    for b in blocks(s81):
        if b[0] != 'table':
            continue
        h = b[1]
        ie = col(h, '元素')
        if col(h, '动态/状态行为（显示规则）', '动态/状态行为') is not None:
            ib = col(h, '动态/状态行为（显示规则）', '动态/状态行为')
            im = col(h, '含义')
            fmt = lambda r: cell(r, ib)
            mean = lambda r: cell(r, im)
        else:
            icn, iac = col(h, '条件'), col(h, '动作')
            fmt = lambda r: f'{cell(r, icn)} → {cell(r, iac)}'.strip(' →')
            mean = lambda r: ''
        for r in b[2]:
            beh = fmt(r)
            toks = re.findall(r'qt_[^\s/、，,（(|~]+', cell(r, ie))
            if toks and all(t in STATUS_STD or TIME_RE.match(t) or status_kind(t) is not None for t in toks) and fold:
                st['s81_status_skipped'] += 1
                continue
            target = None
            for t in toks:
                for g in groups:
                    for rr in g['rows']:
                        if rr[0] == t or (rr[0].startswith(t) and not rr[0].startswith('状态栏')):
                            target = rr
                            break
                    if target:
                        break
                if target:
                    break
            if target is None:
                orphans.append([cell(r, ie), clean('；'.join(x for x in (mean(r), beh) if x), st, cmap, toks)])
                st['s81_orphan'] += 1
                continue
            sh = shingles(beh)
            if sh and len(sh & shingles(target[1])) / len(sh) < 0.6:
                target[1] = f'{target[1]}；{clean(beh, st, cmap, toks)}'
                st['s81_merged'] += 1
            else:
                st['s81_dup'] += 1
    if orphans:
        groups.append({'title': '其他动态元素（自原动态一览并入）', 'rows': orphans, 'text': []})
    for gt, rows in (frag_rows or {}).items():
        groups.append({'title': gt, 'rows': rows, 'text': []})
    body += ['', '## 二、可见元素', '']
    k = 0
    for g in groups:
        if not g['rows'] and not g['text']:
            continue
        k += 1
        t = re.sub(r'^2\.\d+\s*', '', g['title']) or '元素'
        body += [f'### 2.{k} {t}', '']
        if g['rows']:
            body += table(['元素', '语义与显示规则'], g['rows']) + ['']
        for t2 in g['text']:
            body += [t2, '']

    # 三、显示条件（并入 §五 / §八.2 / §八.3 说明）
    body += ['', '## 三、显示条件', '']
    kept = 0
    for b in blocks(sec(d, '三、')):
        if b[0] == 'table':
            h = b[1]
            i0, i1, i2 = col(h, '元素/状态'), col(h, '条件'), col(h, '来源')
            new = []
            for r in b[2]:
                c = cell(r, i1).strip()
                if re.fullmatch(r'常驻(?:显示)?[。]?', c):
                    st['cond_resident_dropped'] += 1
                    continue
                if fold and STATUS_COND_RE.match(cell(r, i0).strip()):
                    st['cond_status_dropped'] += 1
                    continue
                new.append([cell(r, i0), clean(c, st), clean(cell(r, i2), st)])
            if new:
                body += table(['元素/状态', '条件', '来源'], new) + ['']
                kept += len(new)
        elif b[0] == 'text' and b[1].strip():
            body += [clean(b[1].strip(), st), '']
    if not kept:
        body += ['- 本屏无条件显隐项（元素均随本屏常驻显示）。', '']
    seen = set()

    def bullets(lines):
        out = []
        for l in lines:
            t = l.strip()
            if not t or t.startswith('#'):
                continue
            key = norm(t)
            if key in seen:
                st['bullet_dup_dropped'] += 1
                continue
            seen.add(key)
            out.append(clean(t, st))
        return out
    form = bullets(sec(d, '五、'))
    scene = bullets(subsec(sec(d, '八、'), '8.2'))
    note = bullets(subsec(sec(d, '八、'), '8.3 说明'))
    for t, ls in (('界面形态', form), ('状态与场景', scene), ('说明', note)):
        if ls:
            body += [f'### {t}', ''] + ls + ['']

    # 四、用户操作
    body += ['', '## 四、用户操作', '']
    s4 = sec(d, '四、')
    ev_mode = False
    for b in blocks(s4):
        if b[0] == 'h3' or (b[0] == 'text' and '非用户主动触发' in b[1]):
            ev_mode = True
            body += ['### 事件（非用户主动触发）', '']
            continue
        if b[0] == 'table':
            h = b[1]
            if col(h, '事件') is not None:
                ie, isrc, ir, ib = col(h, '事件'), col(h, '触发源'), col(h, '本屏响应'), col(h, '依据')
                new = []
                for r in b[2]:
                    if fold and STATUS_EVT_RESP_RE.match(cell(r, ir).strip()) and STATUS_EVT_RE.search(cell(r, ie)):
                        st['evt_status_dropped'] += 1
                        continue
                    new.append([cell(r, ie), cell(r, isrc), clean(cell(r, ir), st), clean(cell(r, ib), st)])
                if not ev_mode:
                    body += ['### 事件（非用户主动触发）', '']
                if new:
                    body += table(['事件', '触发源', '本屏响应', '依据'], new) + ['']
                else:
                    body += ['- 无（仅状态栏公共件事件，见公共·状态栏）。', '']
            else:
                body += table(h, [[clean(c, st, cmap, re.findall(r'qt_[\w.:\-]+', c)) for c in r] for r in b[2]]) + ['']
        elif b[0] == 'text' and b[1].strip():
            body += [clean(b[1].strip(), st), '']

    # 五、界面跳转
    body += ['', '## 五、界面跳转', '']
    for b in blocks(sec(d, '六、')):
        if b[0] == 'table':
            body += table(b[1], [[clean(c, st) for c in r] for r in b[2]]) + ['']
        elif b[0] == 'text' and b[1].strip():
            body += [clean(b[1].strip(), st), '']

    # 六、设计稿未覆盖（按需）
    s84 = subsec(sec(d, '八、'), '8.4')
    bl = [b for b in blocks(s84) if (b[0] == 'table' and b[2]) or (b[0] == 'text' and b[1].strip())]
    if bl:
        body += ['', '## 六、设计稿未覆盖的界面与逻辑', '']
        for b in bl:
            if b[0] == 'table':
                body += table(b[1], [[clean(c, st) for c in r] for r in b[2]]) + ['']
            else:
                body += [clean(b[1].strip(), st), '']
        st['s84_kept'] += 1

    st['s7_dropped'] += 1 if sec(d, '七、') else 0
    return body, collect_todo(d), set(n for n in names_in if n)


def op_rows(d, key):
    out = []
    for b in blocks(sec(d, key)):
        if b[0] == 'table' and col(b[1], '事件') is None:
            out += [(b[1], r) for r in b[2]]
    return out


def convert_alias(d, canon_d, canon_name, dom, name, canon_dom, st, frag_rows, own_notes, canon_text):
    tgt = f'./{canon_name}.md' if canon_dom == dom else f'../{canon_dom}/{canon_name}.md'
    extra = [f'> **同构主屏**：[{canon_name}]({tgt})'
             f'（元素集合与效果图逐像素一致；界面事实以主屏为准，本文只记本屏特有内容）']
    body = ['', '## 本屏差异', '']
    cform = {norm(l) for l in sec(canon_d, '五、') if l.strip()}
    diff = [clean(l.strip(), st) for l in sec(d, '五、') if l.strip() and norm(l) not in cform]
    lost_notes = [n for n in own_notes if f'〔设计注：{n}〕' not in canon_text]
    if lost_notes:
        diff.append('本屏设计注（主屏未含）：' + ''.join(f'〔设计注：{n}〕' for n in lost_notes))
    body += diff if diff else ['- 无（与主屏完全一致，仅设计稿重复绘制）。']
    body.append('')
    if frag_rows:
        body += ['', '## 二、可见元素', '']
        for i, (gt, rows) in enumerate(frag_rows.items(), 1):
            body += [f'### 2.{i} {gt}', ''] + table(['元素', '语义与显示规则'], rows) + ['']
    for key, title in (('四、', '四、用户操作'), ('六、', '五、界面跳转')):
        crow = {norm(' '.join(r)) for _, r in op_rows(canon_d, key)}
        mine = [(h, r) for h, r in op_rows(d, key) if norm(' '.join(r)) not in crow]
        if mine:
            body += ['', f'## {title}', '', '> 仅列主屏未含的行；其余同主屏。', '']
            body += table(mine[0][0], [[clean(c, st) for c in r] for _, r in mine]) + ['']
            st[f'alias_{key}_kept'] += len(mine)
    return body, extra, collect_todo(d)


def patch_index(root, frag_host, alias_of, n_full, n_alias, now):
    """落盘后修补 总览.md / 澄清清单.md / README.md：伪屏行 UE 指向宿主、别名标主屏、加公共件。"""
    fh = {n: h for (_, n), h in frag_host.items()}
    al = {n: c for (_, n), c in alias_of.items()}
    p = os.path.join(root, '总览.md')
    if os.path.exists(p):
        t, eol = read(p)
        out = []
        for l in t.split('\n'):
            if l.startswith('# '):
                l = re.sub(r'（\d+ 屏 · (\d+) 域）',
                           lambda m: f'（{len(fh) + n_full + n_alias} 帧 · UE {n_full + n_alias} 份'
                                     f'（全文 {n_full} / 同构别名 {n_alias}）· {m.group(1)} 域）', l)
                out += [l, f'> 公共件：[状态栏](./ue/{COMMON_DOC})（逐屏 ue §二 只折叠一行）。'
                           f'组件切片帧（0 元素）不单独出 ue，并入宿主屏 ue §二「叠加部件」（{now} 精简迁移）。']
                continue
            c = split_cells(l) if l.startswith('| ') else []
            if len(c) >= 5 and c[0] in fh:
                h = fh[c[0]]
                c[3] = f'部件→[{h[1]}](./ue/{h[0]}/{h[1]}.md)'
                c[4] = '组件切片（0 元素），并入宿主屏 ue §二'
                l = row(c)
            elif len(c) >= 5 and c[0] in al:
                cn = al[c[0]]
                c[4] = (c[4] + '；' if c[4] else '') + f'同构→[{cn[1]}](./ue/{cn[0]}/{cn[1]}.md)'
                l = row(c)
            out.append(l)
        write(p, '\n'.join(out), eol)
    p = os.path.join(root, '澄清清单.md')
    if os.path.exists(p):
        t, eol = read(p)
        out = []
        for l in t.split('\n'):
            m = re.match(r'^- \[([^\]]+)\]\(', l)
            if m and m.group(1) in fh:
                continue
            if re.match(r'^> 共 \d+ 屏', l):
                l = re.sub(r'共 \d+ 屏', f'共 {n_full + n_alias} 屏 + 公共·状态栏 1 份', l)
                out += [l, '', f'- [公共·状态栏](./澄清/{COMMON_CLARIFY})']
                continue
            out.append(l)
        write(p, '\n'.join(out), eol)
    p = os.path.join(root, 'README.md')
    if os.path.exists(p):
        t, eol = read(p)
        out = []
        for l in t.split('\n'):
            if re.match(r'^- \d+ 域 / \d+ 屏', l):
                l = re.sub(r'(\d+) 域 / \d+ 屏',
                           lambda m: f'{m.group(1)} 域 / {len(fh) + n_full + n_alias} 帧（UE {n_full + n_alias} 份：'
                                     f'全文 {n_full} / 同构别名 {n_alias}；{len(fh)} 帧为组件切片，并入宿主屏 ue）', l)
            elif l.startswith('- 共用元素'):
                l = f'- 公共件: ue/{COMMON_DOC}（状态栏；逐屏只折叠一行）；ui 不设共用元素目录'
            elif l.startswith('- ui/ = '):
                out.append(l)
                l = '- ue 结构: 一 界面分区 / 二 可见元素 / 三 显示条件 / 四 用户操作 / 五 界面跳转 / 六 设计稿未覆盖（按需）'
            out.append(l)
        write(p, '\n'.join(out), eol)


# ───────────────────────── 全量编排 ─────────────────────────

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--root', default=DEF_ROOT)
    ap.add_argument('--tree', default=DEF_TREE)
    ap.add_argument('--name-map', default=DEF_NAMES)
    ap.add_argument('--impl-pages', default=DEF_IMPL)
    ap.add_argument('--out', default=DEF_OUT, help='dry-run 预览与报告目录')
    ap.add_argument('--trace-dir', default=DEF_TRACE, help='ue-fragments.json / ue-aliases.json 落盘目录')
    ap.add_argument('--apply', action='store_true', help='落盘到 --root（先看 dry-run 报告）')
    ap.add_argument('--classify-only', action='store_true',
                    help='只判定伪屏宿主 / 同构别名并写登记文件（build-ue-docs 派发前用），不转换文档')
    a = ap.parse_args()
    today = datetime.now().strftime('%Y-%m-%d')
    now = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    for p in (a.root, a.tree, a.name_map):
        if not os.path.exists(p):
            print(f'输入缺失：{p}')
            return 2

    ue_root, ui_root, cl_root = (os.path.join(a.root, x) for x in ('ue', 'ui', '澄清'))
    # 屏清单以 ui/ 为准（组件切片帧迁移后没有 ue，但仍须参与分类）
    screens = []
    for dom in sorted(os.listdir(ui_root)):
        dp = os.path.join(ui_root, dom)
        if os.path.isdir(dp) and not dom.startswith('_'):
            screens += [(dom, s) for s in sorted(os.listdir(dp)) if os.path.isdir(os.path.join(dp, s))]

    docs, eols, texts, ctexts, mans, notes = {}, {}, {}, {}, {}, {}
    for k in screens:
        dom, name = k
        up = os.path.join(ue_root, dom, name + '.md')
        if os.path.exists(up):
            texts[k], eols[k] = read(up)
            docs[k] = parse_doc(texts[k])
        cp = os.path.join(cl_root, dom, name + '-澄清.md')
        ctexts[k] = read(cp)[0] if os.path.exists(cp) else ''
        mans[k] = (jload(os.path.join(ui_root, dom, name, 'manifest.json'), {}) or {}).get('elements') or []
        nj = jload(os.path.join(ui_root, dom, name, 'note_join.json'), {}) or {}
        notes[k] = sorted({i['text'] for v in nj.get('element_notes', {}).values() for i in v})

    old_fmt = sum(1 for t in texts.values() if '## 八、元素动态与状态说明' in t)
    if not a.classify_only and old_fmt * 2 < len(texts):
        print(f'检测到 ue 已是精简后结构（旧八节文档仅 {old_fmt}/{len(texts)} 份），拒绝重复迁移；'
              f'只需重算登记请加 --classify-only')
        return 2

    # 坐标（伪屏宿主判定）
    nm = jload(a.name_map, {})
    # 目录命名两种形态都认：终名（qa_主页/10-09qb_x，build-index 改名后）与流水线中途形态（主页/主页-09qb_x）
    on_disk = set(screens)
    node2k = {}
    for s in nm.get('screens', []):
        label = s.get('domain_label') or s['domain_name'].replace('qa_', '', 1)
        for cand in ((s['domain_name'], f"{s['domain_code']}-{s['screen_code']}{s['screen_name']}"),
                     (label, f"{label}-{s['screen_code']}{s['screen_name']}")):
            if cand in on_disk:
                node2k[s['screen_nodeId']] = cand
                break
    geo = {}
    for dmn in (jload(a.tree, {}) or {}).get('domains', []):
        for s in dmn.get('screens', []):
            k = node2k.get(s['nodeId'])
            if k:
                geo[k] = (s['x'], s['y'], s['w'], s['h'])

    frags = [k for k in screens if not mans[k]]
    real = [k for k in screens if mans[k]]
    host_of, host_how, run_of = {}, {}, {}

    def containing(dom, cx, cy):
        for r in real:
            if r[0] == dom and r in geo:
                rx, ry, rw, rh = geo[r]
                if rx <= cx <= rx + rw and ry <= cy <= ry + rh:
                    return r
        return None

    def nearest(dom, cx, cy):
        best = None
        for r in real:
            if r[0] == dom and r in geo:
                rx, ry, rw, rh = geo[r]
                dist = ((rx + rw / 2 - cx) ** 2 + (ry + rh / 2 - cy) ** 2) ** 0.5
                if best is None or dist < best[0]:
                    best = (dist, r)
        return best

    loose = []
    for f in frags:
        if f not in geo:
            continue
        x, y, w, h = geo[f]
        r = containing(f[0], x + w / 2, y + h / 2)
        if r:
            host_of[f], host_how[f] = r, '坐标包含'
        else:
            loose.append(f)
    # 屏外碎片：同大仓内屏号连续的整组归属同一宿主（按整组外接框中心就近），整组一条归属待确认
    runs = []
    for f in loose:
        code = int(f[1][3:5]) if f[1][3:5].isdigit() else -99
        if runs and runs[-1][-1][0] == f[0] and int(runs[-1][-1][1][3:5]) == code - 1:
            runs[-1].append(f)
        else:
            runs.append([f])
    for run in runs:
        xs = [geo[f][0] for f in run] + [geo[f][0] + geo[f][2] for f in run]
        ys = [geo[f][1] for f in run] + [geo[f][1] + geo[f][3] for f in run]
        best = nearest(run[0][0], (min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2)
        if not best:
            continue
        label = f'{run[0][1][:5]}~{run[-1][1][:5]}' if len(run) > 1 else run[0][1][:5]
        for f in run:
            host_of[f], run_of[f] = best[1], label
            host_how[f] = f'屏外就近（整组 {label}，中心距 {int(best[0])}px）'

    # LVGL 页表引用的设计屏（同构组主屏优先取被引用者，避免实现侧依据落到别名文档）
    impl = jload(a.impl_pages, {}) or {}
    impl_dirs = {p.get('design_dir') for p in impl.get('pages', []) if p.get('design_dir')}

    # 同构屏（manifest 元素集合 + 像素一致：效果图逐字节一致；效果图缺失时退回全部切片逐字节一致）
    sig = collections.defaultdict(list)
    alias_basis = collections.Counter()
    for k in real:
        els = tuple(sorted((e['name'], e['x'], e['y'], e['w'], e['h'], e.get('file')) for e in mans[k]))
        eff, basis = pixel_key(os.path.join(ui_root, k[0], k[1]))
        if basis:
            alias_basis[basis] += 1
        sig[(hashlib.md5(repr(els).encode()).hexdigest(), eff)].append(k)
    alias_of = {}
    alias_groups = []
    for (_, eff), grp in sig.items():
        if len(grp) < 2 or eff is None:
            continue

        def rank(k):
            label = k[0][3:] if k[0].startswith('qa_') else k[0]
            return (0 if k[1] in impl_dirs else 1, 0 if label and label in k[1] else 1,
                    0 if k[0] == 'qa_主页' else 1, k[1])
        grp = sorted(grp, key=rank)
        alias_groups.append(grp)
        for m in grp[1:]:
            alias_of[m] = grp[0]

    reg_frag = [{'screen': f'{f[0]}/{f[1]}', 'host': f'{host_of[f][0]}/{host_of[f][1]}' if f in host_of else None,
                 'how': host_how.get(f), 'group': run_of.get(f)} for f in frags]
    reg_alias = [{'canonical': f'{g[0][0]}/{g[0][1]}', 'members': [f'{m[0]}/{m[1]}' for m in g[1:]]}
                 for g in alias_groups]

    def write_registries():
        os.makedirs(a.trace_dir, exist_ok=True)
        for fn, key, val in (('ue-fragments.json', 'fragments', reg_frag), ('ue-aliases.json', 'aliases', reg_alias)):
            with open(os.path.join(a.trace_dir, fn), 'w', encoding='utf-8') as fh_:
                json.dump({'generated_at': now, 'rule': 'ue_slim_migrate.py（伪屏=manifest 0 元素，按坐标归宿主；'
                           '同构=manifest 元素集合+效果图逐字节一致，效果图缺失时退回全部切片逐字节一致）', 'pixel_basis': dict(alias_basis), key: val}, fh_, ensure_ascii=False, indent=2)

    if a.classify_only:
        write_registries()
        print(json.dumps({'mode': 'classify-only', 'fragments': len(frags), 'aliases': len(alias_of), 'pixel_basis': dict(alias_basis),
                          'out': [os.path.join(a.trace_dir, 'ue-fragments.json'),
                                  os.path.join(a.trace_dir, 'ue-aliases.json')]}, ensure_ascii=False))
        return 0

    # 伪屏 → 宿主「叠加部件」组（坐标包含一组；屏外每个连续组各一组）
    frag_rows = collections.defaultdict(lambda: collections.OrderedDict())
    frag_todo = collections.defaultdict(list)
    st = Stat()
    for f in frags:
        h = host_of.get(f)
        if not h or f not in docs:
            continue
        d = docs[f]
        txt = d['desc']
        for l in sec(d, '二、'):
            if l.strip().startswith('组件级语义/动态性：'):
                txt = l.strip().split('：', 1)[1]
        for r in FRAG_BOILER:
            txt = r.sub('', txt)
        eff = os.path.join(ui_root, f[0], f[1], '效果图.png')
        tgt = f'../../ui/{f[0]}/{f[1]}/' + ('效果图.png' if os.path.exists(eff) else f'{f[1]}.md')
        if f in run_of:
            gt = f'屏外部件组 {run_of[f]}（设计稿置于屏外，按就近归入本屏，归属待设计确认）'
        else:
            gt = '叠加部件（设计稿以独立 qb_ 切片绘制，已并入本屏）'
        frag_rows[h].setdefault(gt, []).append([f'[{f[1]}]({tgt})', clean(tidy(txt), st)])
        frag_todo[h] += [(f'[部件 {f[1]}] {o}', n, w, s) for o, n, w, s in collect_todo(d)]
        if f in run_of and f[1][:5] == run_of[f][:5]:
            frag_todo[h].append((f'[屏外部件组 {run_of[f]}] 归属', f'该组切片置于屏外，迁移时按{host_how[f]}归入本屏，请确认实际宿主界面与触发时机',
                                 '设计', '精简迁移·伪屏归属'))

    # 原文已断的 ue 互链（旧命名 ue/<域号>/<旧屏号>…）：按 qb_ 屏名在全树唯一匹配时改正
    qb_index = collections.defaultdict(list)
    for k in real:
        m = re.search(r'qb_.*$', k[1])
        if m:
            qb_index[m.group(0)].append(k)
    fixed_links = []

    def fix_links(text, dom):
        def rep(m):
            label, tgt = m.group(1), m.group(2)
            if not tgt.endswith('.md') or tgt.endswith(COMMON_DOC) or '/ui/' in tgt or '澄清' in tgt or '总览' in tgt:
                return m.group(0)
            if os.path.exists(os.path.normpath(os.path.join(ue_root, dom, tgt))):
                return m.group(0)
            mq = re.search(r'qb_.*$', os.path.basename(tgt)[:-3])
            cands = qb_index.get(mq.group(0), []) if mq else []
            if len(cands) != 1:
                return m.group(0)
            d2, n2 = cands[0]
            new = f'./{n2}.md' if d2 == dom else f'../{d2}/{n2}.md'
            fixed_links.append(f'{dom}：{tgt} → {new}')
            return f'[{label}]({new})'
        return re.sub(r'\[([^\]]*)\]\(([^)]+)\)', rep, text)

    # 转换
    status_todo = collections.defaultdict(list)
    status_pool = collections.defaultdict(list)
    new_ue, new_cl, todo_stat, selfcheck = {}, {}, collections.Counter(), collections.defaultdict(list)
    for k in screens:
        if k in frags or k not in docs:
            continue
        dom, name = k
        d = docs[k]
        cmap = clarify_map(ctexts[k])
        if k in alias_of:
            c = alias_of[k]
            body, extra, todo = convert_alias(d, docs[c], c[1], dom, name, c[0], st, frag_rows.get(k),
                                              notes[k], texts[c])
            st['alias_docs'] += 1
        else:
            body, todo, names_in = convert_full(d, dom, name, cmap, st, status_pool, frag_rows.get(k))
            extra = []
            miss = [e['name'] for e in mans[k] if e['name'] not in names_in]
            if miss:
                selfcheck['element_missing'].append(f'{dom}/{name}: {"、".join(sorted(set(miss)))}')
        emap = eid_map(d)
        todo = [(resolve_eids(o, emap, st), resolve_eids(n, emap, st), w, s) for o, n, w, s in todo]
        todo += frag_todo.get(k, [])
        # 状态栏公共件的问题各屏同问 → 汇总到 澄清/_公共/状态栏-澄清.md（去重），不逐屏重复登记
        mine = []
        for it in todo:
            if STATUS_TODO_RE.search(it[0]) and '标题' not in it[0]:
                status_todo[norm(it[1])[:20]].append((it, name[:5]))
            else:
                mine.append(it)
        todo = mine
        ctext = ctexts[k]
        if todo:
            ctext, n_add, n_skip = clarify_append(ctext, todo, today)
            todo_stat['added'] += n_add
            todo_stat['skipped_dup'] += n_skip
            if n_add:
                new_cl[k] = ctext
        lines = header(d, dom, name, len(mans[k]), extra) + body + footer(dom, name, open_count(ctext))
        out = re.sub(r'\n{3,}', '\n\n', '\n'.join(lines)).rstrip() + '\n'
        out = fix_links(sweep_tbd(resolve_eids(out, emap, st), st), dom)
        for mt in re.finditer(r'待澄清|(?<!命名)待确认', re.sub(r'〔设计注：[^〕]*〕', '', out)):
            selfcheck['tbd_residue'].append(f'{dom}/{name}')
        for mt in re.finditer(r'（e\d{3}[^）]{0,20}）|_e\d{3}\b', out):
            selfcheck['eid_dangling'].append(f'{dom}/{name}: {mt.group(0)}')
        new_ue[k] = out
        # 自检：设计注原文保留 / 动态仅标签 / 链接
        if k not in alias_of:
            for n in notes[k]:
                if f'〔设计注：{n}〕' in texts[k] and f'〔设计注：{n}〕' not in out:
                    selfcheck['note_lost'].append(f'{dom}/{name}: {n}')
        for ln in out.split('\n'):
            if ln.startswith('|'):
                for c in split_cells(ln):
                    if LABEL_ONLY_RE.match(c):
                        selfcheck['label_only'].append(f'{dom}/{name}: {c}')
        for tgt in re.findall(r'\]\((\.{1,2}/[^)]+)\)', out):
            if tgt.endswith(COMMON_DOC):
                continue
            if not os.path.exists(os.path.normpath(os.path.join(ue_root, dom, tgt))):
                selfcheck['link_broken'].append(f'{dom}/{name} → {tgt}')

    # 指向被删伪屏的 ue 链接
    frag_set = {f'{d}/{n}' for d, n in frags}
    for k, out in new_ue.items():
        for tgt in re.findall(r'\]\(([^)]+\.md)\)', out):
            rel = os.path.relpath(os.path.normpath(os.path.join(ue_root, k[0], tgt)), ue_root).replace('\\', '/')
            if rel.endswith('.md') and rel[:-3] in frag_set:
                selfcheck['link_to_fragment'].append(f'{k[0]}/{k[1]} → {tgt}')

    # 公共·状态栏
    common = ['# 公共·状态栏', '',
              '> 全部屏幕顶部状态栏的公共件说明（逐屏 ue 文档 §二 只折叠为一行「状态栏公共件」并链到本文）。',
              f'> 由 `ue_slim_migrate.py` 于 {now} 汇总各屏原描述生成：每个元素取出现次数最多的写法，'
              '其余写法计数列在「写法分歧」，以澄清为准。', '',
              '| 元素 | 说明 | 显示规则 | 原写法数 |', '| --- | --- | --- | --- |']
    divergence = []
    _order = [k for k, _, _ in STATUS_KINDS] + ['time']
    for nm_ in sorted(status_pool, key=lambda n: _order.index(status_kind(n) or 'time') if n != 'qt_time' else len(_order)):
        pool = []
        for t in status_pool.get(nm_, []):
            t = re.sub(r'〔设计注：[^〕]*〕', '', t)
            t = re.sub(r'[（(]?(?:本帧|图示|当前为)[^；;。（）()]*[）)]?', '', t)
            t = tidy(denoise(t, Stat())).strip('；;。 ')
            if t:
                pool.append(t)
        if not pool:
            continue
        cnt = collections.Counter(pool)
        n_max = cnt.most_common(1)[0][1]
        top = max((t for t, c in cnt.items() if c * 2 >= n_max), key=len)
        n_top = cnt[top]
        lab = KIND_LABEL['time'] if nm_ == 'qt_time' else KIND_LABEL[status_kind(nm_)]
        disp = 'qt_<时:分>（如 qt_10:58）' if nm_ == 'qt_time' else nm_
        common.append(row([disp, lab, mark_tbd(top, Stat()), f'{len(cnt)}（{len(pool)} 屏）']))
        divergence.append((lab, len(cnt), len(pool), n_top))
    common += ['', '## 写法分歧', '',
               '| 元素 | 不同写法数 | 出现屏数 | 采用写法覆盖屏数 |', '| --- | --- | --- | --- |']
    common += [row([l, str(a_), str(b_), str(c_)]) for l, a_, b_, c_ in divergence]
    common += ['', '> 各屏返回键的去向、虚拟开关的入口等随屏不同的行为，写在各屏「四、用户操作 / 五、界面跳转」。',
               f'> 公共件待澄清项见 [状态栏-澄清.md](../../澄清/{COMMON_CLARIFY})（开放 {len(status_todo)} 项）']
    common_text = '\n'.join(common) + '\n'

    # 公共·状态栏 澄清（各屏同问去重）
    cc = ['# 公共·状态栏 · 澄清清单', '',
          '> 对象：[公共·状态栏](../../ue/_公共/状态栏.md)。汇总各屏 ue 正文「待确认」中关于状态栏公共件的问题，'
          f'按问题去重后逐条登记（{now} 精简迁移生成）。', '',
          '## A. 公共件开放项', '']
    for i, (_, lst) in enumerate(status_todo.items(), 1):
        (obj, need, who, src), _code = lst[0]
        codes = sorted({c for _, c in lst})
        who = who.strip() or '设计'
        shown = '、'.join(codes[:8]) + (f' 等 {len(codes)} 屏' if len(codes) > 8 else '')
        cc += [f'**Y{i}｜[D18 · ue 正文迁入｜{who}]** **{obj}**：{need}（提出屏：{shown}）',
               f'　　答：待答复（原在各屏 ue 正文「{src}」，{today} 精简迁移时汇总）',
               f'　　> 状态：open ｜ 依据：ue 正文{src}（{len(codes)} 屏同问） ｜ 负责人：{who}', '']
    common_cl_text = '\n'.join(cc).rstrip() + '\n'

    # 规模
    def size(ts):
        return sum(t.count('\n') + 1 for t in ts), sum(len(t.encode('utf-8')) for t in ts)
    before_l, before_b = size(texts.values())
    after_l, after_b = size(list(new_ue.values()) + [common_text])

    # LVGL 页表引用
    impl_alias = sorted(k[1] for k in alias_of if k[1] in impl_dirs)
    impl_frag = sorted(k[1] for k in frags if k[1] in impl_dirs)

    plan = {'generated_at': now, 'mode': 'apply' if a.apply else 'dry-run',
            'fragments': reg_frag, 'aliases': reg_alias}

    # 输出
    if a.apply:
        base = a.root
        for k, t in new_ue.items():
            write(os.path.join(base, 'ue', k[0], k[1] + '.md'), t, eols[k])
        for k, t in new_cl.items():
            write(os.path.join(base, '澄清', k[0], k[1] + '-澄清.md'), t, '\r\n')
        write(os.path.join(base, 'ue', COMMON_DOC), common_text)
        write(os.path.join(base, '澄清', COMMON_CLARIFY), common_cl_text)
        for f in frags:
            if f not in host_of:
                continue
            for p in (os.path.join(ue_root, f[0], f[1] + '.md'), os.path.join(cl_root, f[0], f[1] + '-澄清.md')):
                if os.path.exists(p):
                    os.remove(p)
        write_registries()
        patch_index(a.root, host_of, alias_of, len(new_ue) - st['alias_docs'], st['alias_docs'], today)
    else:
        prev = os.path.join(a.out, 'preview')
        if os.path.isdir(prev):
            shutil.rmtree(prev, ignore_errors=True)
        for k, t in new_ue.items():
            write(os.path.join(prev, 'ue', k[0], k[1] + '.md'), t, eols[k])
        for k, t in new_cl.items():
            write(os.path.join(prev, '澄清', k[0], k[1] + '-澄清.md'), t, '\r\n')
        write(os.path.join(prev, 'ue', COMMON_DOC), common_text)
        write(os.path.join(prev, '澄清', COMMON_CLARIFY), common_cl_text)
        with open(os.path.join(a.out, 'ue-slim-plan.json'), 'w', encoding='utf-8') as fh:
            json.dump(plan, fh, ensure_ascii=False, indent=2)

    # 报告
    sc_bad = sum(len(v) for v in selfcheck.values())
    R = [f'# UE 精简迁移 {"落盘" if a.apply else "dry-run"} 报告', '',
         f'> 生成：{now} · 脚本：`.agents/skills/yxspec-uiue-parse/scripts/ue_slim_migrate.py` · '
         f'模式：{"apply（已写入产物）" if a.apply else "dry-run（产物未改动，预览见 preview/）"}', '',
         '## 一、总量', '',
         '| 指标 | 迁移前 | 迁移后 | 变化 |', '| --- | --- | --- | --- |',
         row(['ue 文件数', str(len(texts)), f'{len(new_ue)} + 公共 1', f'-{len(frags)} 伪屏']),
         row(['总行数', str(before_l), str(after_l), f'{(after_l - before_l) * 100 // max(before_l, 1)}%']),
         row(['总字节', f'{before_b // 1024} KB', f'{after_b // 1024} KB', f'{(after_b - before_b) * 100 // max(before_b, 1)}%']),
         row(['全文档 / 别名文档', f'{len(screens)} / 0', f'{len(new_ue) - st["alias_docs"]} / {st["alias_docs"]}', '']),
         '', '## 二、伪屏（0 元素组件切片）并入宿主', '',
         f'共 {len(frags)} 份；ue 与澄清文件删除，ui 切片目录保留并登记 `ue-fragments.json`。', '',
         '| 伪屏 | 宿主屏 | 判定 |', '| --- | --- | --- |']
    R += [row([f'{f[0]}/{f[1]}', host_of[f][1] if f in host_of else '（无，未并入）', host_how.get(f, '—')]) for f in frags]
    R += ['', '## 三、同构屏改别名', '',
          f'判定：manifest 元素集合一致 **且** 效果图逐字节一致。共 {len(alias_groups)} 组，{len(alias_of)} 份改为别名。'
          '元素集合一致但效果图不同（如蓝牙设置/WiFi设置/恢复出厂）属于不同界面，保留全文。', '',
          '| 主屏（保留全文） | 别名屏 |', '| --- | --- |']
    R += [row([f'{g[0][0]}/{g[0][1]}', '、'.join(f'{m[0]}/{m[1]}' for m in g[1:])]) for g in alias_groups]
    R += ['', f'别名文档保留本屏特有行：用户操作 {st["alias_四、_kept"]} 行、界面跳转 {st["alias_六、_kept"]} 行。']
    R += ['', '## 四、逐项删改计数', '', '| 项 | 数量 |', '| --- | --- |']
    items = [('ASCII 布局图删除', st['ascii_dropped']), ('§七 溯源删除', st['s7_dropped']),
             ('状态栏公共件折叠（元素行）', st['status_rows_folded']),
             ('§三「常驻」行删除', st['cond_resident_dropped']), ('§三 状态栏图标行删除', st['cond_status_dropped']),
             ('§四 状态栏事件行删除', st['evt_status_dropped']),
             ('§八.1 并入 §二（补充了新信息）', st['s81_merged']), ('§八.1 与 §二 重复（直接去掉）', st['s81_dup']),
             ('§八.1 状态栏行（由公共件承载）', st['s81_status_skipped']), ('§八.1 在 §二 找不到元素（单列一组）', st['s81_orphan']),
             ('形态/场景/说明 重复条目去重', st['bullet_dup_dropped']), ('§八.4 → §六 设计稿未覆盖', st['s84_kept']),
             ('「本帧为默认态」类短语删除', st['noise_removed']),
             ('待澄清→〔澄清 C·已答〕', st['tbd_answered']), ('待澄清→〔澄清 C·开放〕', st['tbd_open']),
             ('待澄清→〔见澄清〕（无元素级条目可挂）', st['tbd_generic']),
             ('原文已断的 ue 互链按屏名改正', len(fixed_links)),
             ('元素 id 引用（e0NN）改写为元素名', st['eid_resolved']),
             ('「待确认」迁入各屏澄清（新增 open 条目）', todo_stat['added']),
             ('「待确认」状态栏同问 → 公共澄清（原条数 → 去重后）',
              f'{sum(len(v) for v in status_todo.values())} → {len(status_todo)}'),
             ('「待确认」澄清已有同文（跳过）', todo_stat['skipped_dup'])]
    R += [row([a_, str(b_)]) for a_, b_ in items]
    R += ['', '## 五、自检（保证不丢事实）', '', '| 检查 | 结果 |', '| --- | --- |',
          row(['manifest 每个元素名都在新 §二 出现（别名屏随主屏）', '通过' if not selfcheck['element_missing'] else f'缺 {len(selfcheck["element_missing"])} 屏']),
          row(['原文已有的〔设计注：…〕全部保留', '通过' if not selfcheck['note_lost'] else f'丢 {len(selfcheck["note_lost"])} 条']),
          row(['无「动态（…）」仅标签单元格', '通过' if not selfcheck['label_only'] else f'{len(selfcheck["label_only"])} 处']),
          row(['相对链接目标存在', '通过' if not selfcheck['link_broken'] else f'{len(selfcheck["link_broken"])} 处断']),
          row(['无链接指向被删伪屏 ue', '通过' if not selfcheck['link_to_fragment'] else f'{len(selfcheck["link_to_fragment"])} 处']),
          row(['无悬空元素 id 引用', '通过' if not selfcheck['eid_dangling'] else f'{len(selfcheck["eid_dangling"])} 处']),
          row(['正文无「待澄清/待确认」残留（设计注原文除外）', '通过' if not selfcheck['tbd_residue'] else f'{len(selfcheck["tbd_residue"])} 处']),
          row(['LVGL 页表（impl-pages）引用的设计屏', f'别名 {len(impl_alias)} 个 / 伪屏 {len(impl_frag)} 个'])]
    for key, v in selfcheck.items():
        if v:
            R += ['', f'### {key}', ''] + [f'- {x}' for x in v[:40]] + ([f'- …共 {len(v)} 条'] if len(v) > 40 else [])
    if impl_alias:
        R += ['', '### LVGL 页表引用的别名屏', '', '- ' + '、'.join(impl_alias),
              '- 处理：LVGL 还原技能 `ue_state_audit.py` 需跟随「同构主屏」链接读取主屏的操作/跳转（技能改造步骤一并修改）。']
    if fixed_links:
        R += ['', '### 原文已断、本次改正的互链', ''] + [f'- {x}' for x in fixed_links]
    R += ['', '## 六、落盘后需同步的技能 / 产物（不在本脚本内）', '',
          '- 总览.md / 澄清清单.md / README.md：去掉伪屏行，别名屏标注「同构→主屏」（build-index 步重建）。',
          '- 门禁：`mg_uiue_complete.py` 存在性检查豁免 `ue-fragments.json` 登记的 ui 切片目录、跳过 `ue/_公共/`；'
          '`ue_wave_accept.py` 改为新五节 + 别名文档口径（元素行按名称覆盖校验，不再数 `UE_P…_e…` 行）。',
          '- 下游：LVGL 还原技能 `ue_state_audit.py` 节名去掉序号匹配（「六、界面跳转」→「界面跳转」）并跟随别名主屏。',
          '- 模板 / 契约 / steps/07：按新结构改写（含去除 steps/07 重复 3 遍的策略段）。', '',
          '## 七、预览', '',
          f'- 预览树：`{a.out}/preview/ue/`、`{a.out}/preview/澄清/`（只含有变动的澄清文件）',
          f'- 公共状态栏：`{a.out}/preview/ue/{COMMON_DOC}`、`{a.out}/preview/澄清/{COMMON_CLARIFY}`',
          f'- 机读计划：`{a.out}/ue-slim-plan.json`']
    os.makedirs(a.out, exist_ok=True)
    rp = os.path.join(a.out, 'ue-slim-apply-report.md' if a.apply else 'ue-slim-dryrun-report.md')
    write(rp, '\n'.join(R) + '\n', '\n')
    print(json.dumps({'mode': plan['mode'], 'screens': len(texts), 'fragments': len(frags),
                      'aliases': len(alias_of), 'lines': [before_l, after_l], 'kb': [before_b // 1024, after_b // 1024],
                      'clarify_added': todo_stat['added'], 'selfcheck_bad': sc_bad, 'report': rp}, ensure_ascii=False))
    return 1 if sc_bad else 0


if __name__ == '__main__':
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except AttributeError:
        pass
    sys.exit(main())
