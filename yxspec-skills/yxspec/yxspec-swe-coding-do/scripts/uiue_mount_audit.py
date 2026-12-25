#!/usr/bin/env python3
"""UIUE 业务挂载审计（UI 元素 → 控件 → 数据/动作 → 业务入口 → IPC 接口 → 发布进程）。

为什么要有它：UIUE 工程在模拟器里“看起来一模一样”，但产品上很多元素没有挂到真实业务——
设计稿里的按键在生成页没有点击区、显示元素只是设计样张、业务入口接到了胶水却没人发布数据。
触发表（uiue-trigger-map.json）只核对到 `biz_*` 有没有被调用，查不出这些断层。

本脚本以 UE 文档（project/inputs/parsed_ui_ue/ue）里的动态 / 可交互元素为键，逐层核对：
  L1 控件挂载：生成页里有没有对应控件；控件（或覆盖它的点击区）有没有事件 / subject 绑定，或被控制代码引用
  L2 数据来源：绑定的 subject 由谁写入——业务入口（胶水调用的 Uiue 函数）还是界面本地 / 模拟器
  L3 业务链路：业务入口在 HMI 胶水里所在文件订阅了哪些 IPC 接口，这些接口由哪个进程发布
输出：
  --matrix  挂载矩阵（JSON，每个 (功能域, 元素) 一行，供 arch-if 契约、coding-plan 派任务、coding-do 门禁共用）
  --report  缺口报告（Markdown，人读）
门禁：--gate 时，存在 L1 未挂载的“动作类 / 数值类”元素或 L2 只有界面本地写入的业务显示元素，rc=2。
覆盖文件（--overlay，可选）：人工裁定（豁免 / 采集时机 / SRS），按行 id 合并，不被重算覆盖。

只依赖标准库，结果确定（同一源树两次运行，除 generated_at 外一致）。
"""
import argparse
import datetime as _dt
import json
import os
import re
import sys
from collections import defaultdict

ACTION_WORDS = ('点击', '单击', '点按', '滑动', '拖动', '长按', '左右滑', '上下滑')
NON_DYNAMIC_PREFIX = ('示意/背景元素', '静态装饰', '静态标题', '静态文案')
SYSTEM_SOURCE = re.compile(r'\b(time|localtime|localtime_r|gettimeofday|clock_gettime|lv_tick_get)\s*\(')
TOUCH_BIND = ('lv_obj_add_event_cb', 'lv_obj_add_subject_set_int_event', 'lv_obj_add_subject_toggle_event',
              'lv_obj_add_subject_increment_event')
VIEW_BIND = ('lv_obj_bind_flag_if_eq', 'lv_obj_bind_flag_if_not_eq', 'lv_label_bind_text', 'lv_slider_bind_value',
             'lv_bar_bind_value', 'lv_obj_bind_style', 'lv_subject_add_observer_obj', 'lv_obj_bind_state_if_eq',
             'lv_obj_bind_state_if_not_eq', 'lv_image_bind_src', 'lv_arc_bind_value')
SHARED_COMPONENTS = ('title_bar_gen.c', 'dock_bar_gen.c', 'home_panel_gen.c', 'pull_panel_gen.c', 'vol_popup_gen.c',
                     'disclaimer_gen.c')


# ---------------------------------------------------------------- UE side
UE_ROW = re.compile(r'^\|\s*`(UE_P(\d\d)_(\d\d)_e\d+)`\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*\((-?\d+),\s*(-?\d+)\)\s*\|'
                    r'\s*(\d+)x(\d+)\s*\|\s*([^|]*?)\s*\|\s*(.*?)\s*\|\s*$')


def load_ue(ue_root):
    rows = []
    for dom in sorted(os.listdir(ue_root)):
        ddir = os.path.join(ue_root, dom)
        if not os.path.isdir(ddir):
            continue
        for f in sorted(os.listdir(ddir)):
            if not f.endswith('.md'):
                continue
            with open(os.path.join(ddir, f), encoding='utf-8') as fh:
                for line in fh:
                    m = UE_ROW.match(line.rstrip('\n'))
                    if not m:
                        continue
                    desc = m.group(11)
                    dyn = desc.startswith('动态')
                    act = any(w in desc for w in ACTION_WORDS)
                    if desc.startswith(NON_DYNAMIC_PREFIX) and not any(w in desc for w in ('点击', '点按', '单击')):
                        act = False
                    if not (dyn or act):
                        continue
                    if '不可点击' in desc or '无交互' in desc:
                        act = False
                        if not dyn:
                            continue
                    kind = 'action' if act else ('value' if '数值' in desc or '刷新' in desc else 'state')
                    rows.append({
                        'ue_id': m.group(1), 'domain': dom.replace('qa_', ''), 'screen': f'{m.group(2)}_{m.group(3)}',
                        'screen_doc': f[:-3], 'name': m.group(4).strip(), 'type': m.group(5).strip(),
                        'x': int(m.group(6)), 'y': int(m.group(7)), 'w': int(m.group(8)), 'h': int(m.group(9)),
                        'slice': m.group(10).strip(), 'desc': desc, 'kind': kind,
                    })
    return rows


# ---------------------------------------------------------------- generated pages
CREATE = re.compile(r'lv_obj_t\s*\*\s*(\w+)\s*=\s*(lv_\w+?)_create\((\w+)\)\s*;')


def parse_gen(path):
    """objects of one generated file: name -> {cls, parent, x, y, w, h, src, text, tag, touch, view}"""
    with open(path, encoding='utf-8', errors='replace') as fh:
        text = fh.read()
    objs = {}
    order = []
    for m in CREATE.finditer(text):
        objs[m.group(1)] = {'name': m.group(1), 'cls': m.group(2), 'parent': m.group(3), 'x': 0, 'y': 0, 'w': None,
                            'h': None, 'src': None, 'text': None, 'tag': None, 'touch': [], 'view': [], 'file': path}
        order.append(m.group(1))
    call = re.compile(r'(lv_\w+)\(\s*(\w+)\s*,\s*([^;]*)\)\s*;')
    for m in call.finditer(text):
        fn, obj, args = m.group(1), m.group(2), m.group(3)
        o = objs.get(obj)
        if o is None:
            continue
        a0 = args.split(',')[0].strip()
        if fn == 'lv_obj_set_x':
            o['x'] = _int(a0)
        elif fn == 'lv_obj_set_y':
            o['y'] = _int(a0)
        elif fn == 'lv_obj_set_pos':
            p = [s.strip() for s in args.split(',')]
            o['x'], o['y'] = _int(p[0]), _int(p[1]) if len(p) > 1 else 0
        elif fn == 'lv_obj_set_width':
            o['w'] = _int(a0)
        elif fn == 'lv_obj_set_height':
            o['h'] = _int(a0)
        elif fn == 'lv_obj_set_size':
            p = [s.strip() for s in args.split(',')]
            o['w'], o['h'] = _int(p[0]), _int(p[1]) if len(p) > 1 else None
        elif fn == 'lv_image_set_src':
            o['src'] = a0
        elif fn == 'lv_label_set_text':
            o['text'] = a0.strip('"')
        elif fn == 'lv_obj_set_user_data':
            t = re.search(r'"([^"]+)"', args)
            o['tag'] = t.group(1) if t else None
        elif fn in TOUCH_BIND:
            o['touch'].append(fn + ':' + _sym(args))
        elif fn in VIEW_BIND:
            o['view'].append(fn + ':' + _sym(args))
    # absolute positions (children are placed relative to their parent)
    for n in order:
        o = objs[n]
        ax, ay, p = o['x'] or 0, o['y'] or 0, objs.get(o['parent'])
        guard = 0
        while p is not None and guard < 20:
            ax += p['x'] or 0
            ay += p['y'] or 0
            p = objs.get(p['parent'])
            guard += 1
        o['ax'], o['ay'] = ax, ay
    return [objs[n] for n in order]


def _int(s):
    try:
        return int(s)
    except (TypeError, ValueError):
        return 0


def _sym(args):
    m = re.search(r'&?(\w+)', args.split(',')[0] if args.split(',')[0].strip() not in ('', 'NULL') else args)
    first = args.split(',')[0].strip()
    m = re.search(r'&(\w+)', args) or re.search(r'(\w+_cb)\b', args) or m
    return m.group(1) if m else first


def overlaps(o, x, y, w, h):
    """a press area that overlaps the element's rectangle (a row slice often has its switch as the only press area)"""
    if o['w'] is None or o['h'] is None:
        return False
    return o['ax'] < x + w and x < o['ax'] + o['w'] and o['ay'] < y + h and y < o['ay'] + o['h']


# ---------------------------------------------------------------- code index
def read_dir(root, exts=('.c', '.cpp', '.h'), skip=(), max_size=1500000):
    out = {}
    for d, _dirs, fs in os.walk(root):
        if any(s in d.replace('\\', '/') for s in skip):
            continue
        for f in fs:
            if not f.endswith(exts):
                continue
            p = os.path.join(d, f)
            if os.path.getsize(p) > max_size:
                continue
            with open(p, encoding='utf-8', errors='replace') as fh:
                out[p] = fh.read()
    return out


FUNC = re.compile(r'^(?:static\s+|extern\s+"C"\s+)?[\w\s\*:<>,&]+?\b(\w+)\s*\([^;{]*\)\s*(?:const\s*)?\{', re.M)


COMMENT = re.compile(r'/\*.*?\*/|//[^\n]*', re.S)


def blank_comments(text):
    """the same text with comments turned into spaces (newlines kept), so positions stay valid"""
    return COMMENT.sub(lambda m: re.sub(r'[^\n]', ' ', m.group(0)), text)


def functions_of(text):
    """(name, start, end) of top-level function bodies in a C / C++ file (brace matching from each header)"""
    out = []
    text = blank_comments(text)
    for m in FUNC.finditer(text):
        name = m.group(1)
        if name in ('if', 'for', 'while', 'switch', 'return', 'sizeof'):
            continue
        i = m.end() - 1
        depth = 0
        j = i
        n = len(text)
        while j < n:
            c = text[j]
            if c == '{':
                depth += 1
            elif c == '}':
                depth -= 1
                if depth == 0:
                    break
            j += 1
        out.append((name, m.start(), j))
    return out


def enclosing(funcs, pos):
    best = None
    for name, s, e in funcs:
        if s <= pos <= e and (best is None or s > best[1]):
            best = (name, s, e)
    return best[0] if best else None


# ---------------------------------------------------------------- main audit
def audit(cfg):
    hmi = cfg['hmi_dir']
    app = os.path.dirname(hmi)
    ue = load_ue(cfg['ue_root'])

    gen_root = os.path.join(hmi, 'Uiue', 'ui', 'components')
    gen_files = {}
    for d, _dirs, fs in os.walk(gen_root):
        for f in fs:
            if f.endswith('_gen.c'):
                gen_files[f] = os.path.join(d, f)
    gen_cache = {}

    def gen(fname):
        if fname not in gen_cache:
            gen_cache[fname] = parse_gen(gen_files[fname]) if fname in gen_files else []
        return gen_cache[fname]

    uiue_src = read_dir(os.path.join(hmi, 'Uiue', 'src'))
    ctrl_text = '\n'.join(uiue_src.values())
    glue = read_dir(hmi, skip=('/Uiue', '/GTest'))
    procs = {}
    for name in sorted(os.listdir(app)):
        p = os.path.join(app, name)
        if os.path.isdir(p) and name != 'HMI':
            procs[name] = read_dir(p, skip=('/GTest', '/lib', '/include/boost'))

    # Uiue functions the glue calls = business entries (biz_*, *_apply, link_* ...)
    uiue_funcs = {}
    for p, t in uiue_src.items():
        for name, s, e in functions_of(t):
            uiue_funcs.setdefault(name, []).append((p, s, e))
    glue_all = '\n'.join(glue.values())
    entries = {n for n in uiue_funcs if re.search(r'\b' + re.escape(n) + r'\s*\(', glue_all)}
    # every Uiue function reachable from an entry (direct calls, transitively) is business-driven too
    callees = {}
    ident = re.compile(r'\b([A-Za-z_]\w*)\s*\(')
    for n, defs in uiue_funcs.items():
        called = set()
        for p, s, e in defs:
            called.update(c for c in ident.findall(uiue_src[p][s:e]) if c in uiue_funcs and c != n)
        callees[n] = called
    # observer edges: a function that writes subject S wakes every observer registered on S
    observers = defaultdict(set)
    for p, t in uiue_src.items():
        for m in re.finditer(r'lv_subject_add_observer(?:_obj|_with_target)?\(\s*&(\w+)\s*,\s*(\w+)', t):
            observers[m.group(1)].add(m.group(2))
    writes = defaultdict(set)
    for n, defs in uiue_funcs.items():
        for p, s, e in defs:
            body = uiue_src[p][s:e]
            if re.search(r'lv_subject_(set_|copy_string|snprintf)|set_if_changed', body):
                writes[n].update(re.findall(r'&(\w+)', body))
    reach = set(entries)
    todo = list(entries)
    while todo:
        n = todo.pop()
        nxt = set(callees.get(n, ()))
        for subj in writes.get(n, ()):
            nxt.update(o for o in observers.get(subj, ()) if o in uiue_funcs)
        for c in nxt:
            if c not in reach:
                reach.add(c)
                todo.append(c)

    # subject writers: subject -> {function: class}. A function writes a subject when it takes its address outside a bind /
    # observer / get call (direct lv_subject_set_*, a helper such as set_if_changed(&s, ...), or `s = &x;` then set through s)
    writers = defaultdict(dict)
    addr = re.compile(r'&(\w+)')
    read_only = re.compile(r'(bind|observer|_get_|subject_get|add_subject_|lv_subject_init|register_subject)')
    rank_cls = {'business': 4, 'system': 3, 'ui': 2, 'sim': 1}
    for p, t in uiue_src.items():
        funcs = functions_of(t)
        sim_spans = [(m.start(), t.find('#endif', m.start())) for m in re.finditer(r'#ifdef\s+UI_SIM_HOOKS', t)]
        for name, s, e in funcs:
            body = t[s:e]
            if 'lv_subject_set_' not in body and 'lv_subject_copy_string' not in body and 'set_if_changed' not in body \
                    and 'lv_subject_snprintf' not in body:
                continue
            for m in addr.finditer(body):
                subj = m.group(1)
                head = body[max(0, body.rfind('(', 0, m.start()) - 48):m.start()]
                call = re.findall(r'(\w+)\s*\($', body[:body.rfind('(', 0, m.start()) + 1]) if '(' in body[:m.start()] else []
                if call and read_only.search(call[-1]):
                    continue
                if read_only.search(head.split('\n')[-1]):
                    continue
                in_sim = any(a <= s + m.start() <= b for a, b in sim_spans)
                if in_sim:
                    cls = 'sim'
                elif name in reach:
                    cls = 'business'
                elif SYSTEM_SOURCE.search(body):
                    cls = 'system'
                else:
                    cls = 'ui'
                prev = writers[subj].get(name)
                if prev is None or rank_cls[cls] > rank_cls[prev]:
                    writers[subj][name] = cls

    # entry -> glue files -> subscribed interfaces -> publishing processes
    subs_by_file = {p: sorted(set(re.findall(r'Subscribe<\s*([\w:]+)\s*>', t))) for p, t in glue.items()}
    pub_index = defaultdict(set)
    for pname, files in procs.items():
        for t in files.values():
            for i in re.findall(r'GetPublisherRef<\s*([\w:]+)\s*>', t):
                pub_index[i.split('::')[-1]].add(pname)

    def entry_chain(fn):
        files = [p for p, t in glue.items() if re.search(r'\b' + re.escape(fn) + r'\s*\(', t)]
        ifaces = sorted({i for p in files for i in subs_by_file.get(p, [])})
        return {'glue_files': sorted(os.path.relpath(p, app) for p in files),
                'interfaces': ifaces,
                'publishers': sorted({pp for i in ifaces for pp in pub_index.get(i.split('::')[-1], set())})}

    # bridge sinks: business entries implemented in the HMI glue (hmi_bridge.h biz_* and CUiueBridge::Biz*). A sink that only stores
    # into the C++ model and never reaches a Uiue function is a half wire: the business value never shows (2026-10 ledger UM-001..023)
    sinks = []
    for p, t in glue.items():
        if not p.endswith('.cpp'):
            continue
        for name, s, e in functions_of(t):
            if not (name.startswith('biz_') or name.startswith('Biz')):
                continue
            body = blank_comments(t)[s:e]
            calls = set(ident.findall(body))
            ui_calls = sorted(c for c in calls if c in uiue_funcs)
            subj = bool(re.search(r'lv_subject_(set_|copy_string)', body))
            fwd = sorted(c for c in calls if (c.startswith('Biz') or c.startswith('biz_')) and c != name)
            sinks.append({'sink': name, 'file': os.path.relpath(p, app), 'ui_calls': ui_calls, 'writes_subject': subj,
                          'forwards': fwd})
    sink_names = {x['sink'] for x in sinks}

    def reaches_ui(name, seen=None):
        seen = seen or set()
        if name in seen:
            return False
        seen.add(name)
        for x in sinks:
            if x['sink'] == name:
                if x['ui_calls'] or x['writes_subject']:
                    return True
                if any(reaches_ui(f, seen) for f in x['forwards'] if f in sink_names):
                    return True
        return False

    for x in sinks:
        x['reaches_ui'] = reaches_ui(x['sink'])

    literals = {s for s in re.findall(r'"([^"\\%\n]{4,})"', ctrl_text)}

    def ctrl_mentions_text(label):
        return bool(label) and any(lit in label for lit in literals if len(lit) >= 4)

    results = []
    for r in ue:
        page_files = [f for f in (f'pg_p{r["screen"]}_gen.c', f'dlg_p{r["screen"]}_gen.c') if f in gen_files]
        cx, cy = r['x'] + r['w'] // 2, r['y'] + r['h'] // 2
        sym = r['slice'][:-4] if r['slice'].endswith('.png') else None
        text = r['name'][3:] if r['name'].startswith('qt_') else r['name']
        match, where = None, None
        search = [(f, 'page') for f in page_files] + [(f, 'shared') for f in SHARED_COMPONENTS if f in gen_files]
        for f, scope in search:
            objs = gen(f)
            cand = [o for o in objs if sym and o['src'] == sym]
            if not cand and r['type'] == 'TEXT':
                cand = [o for o in objs if o['text'] and text and text in o['text']]
            if not cand and scope == 'page':
                cand = [o for o in objs if abs(o['ax'] - r['x']) <= 2 and abs(o['ay'] - r['y']) <= 2
                        and o['cls'] != 'lv_obj']
            if cand:
                cand.sort(key=lambda o: abs(o['ax'] - r['x']) + abs(o['ay'] - r['y']))
                match, where = cand[0], f
                break
        res = dict(r)
        res['page_files'] = page_files
        if not page_files:
            res['l1'] = 'variant'            # the screen is a state of another page (not generated on its own)
        elif match is None and all(f.startswith('dlg_') for f in page_files):
            res['l1'] = 'variant'            # a dialog frame: elements not in the dialog belong to the page under it
        elif match is None:
            res['l1'] = 'missing'
        else:
            objs = gen(where)
            # the element's rectangle in the coordinates of the matched object (shared components are placed by their host page)
            press = [o for o in objs if o['touch'] and o is not match
                     and overlaps(o, match['ax'], match['ay'], r['w'], r['h'])]
            ctrl_ref = bool((sym and re.search(r'\b' + re.escape(sym) + r'\b', ctrl_text))
                            or (match['tag'] and ('"%s"' % match['tag']) in ctrl_text)
                            or ctrl_mentions_text(match['text']))
            res['widget'] = {'file': where, 'obj': match['name'], 'touch': match['touch'], 'view': match['view'],
                             'press': [p['touch'] for p in press], 'ctrl_ref': ctrl_ref}
            if r['kind'] == 'action':
                ok = bool(match['touch'] or press)
                res['l1'] = 'bound' if ok else ('ctrl' if ctrl_ref else 'unbound')
            else:
                ok = bool(match['view'] or match['touch'])
                res['l1'] = 'bound' if ok else ('ctrl' if ctrl_ref else 'static')
            subjects = sorted({b.split(':', 1)[1] for b in match['view'] + match['touch']
                               + [t for p in press for t in p['touch']] if ':' in b})
            res['subjects'] = subjects
            wsum = {}
            for s in subjects:
                if s in writers:
                    wsum[s] = writers[s]
            res['writers'] = wsum
            biz_fns = sorted({fn for s in subjects for fn, c in writers.get(s, {}).items() if c == 'business'})
            res['entries'] = biz_fns
            sys_fns = [fn for s in subjects for fn, c in writers.get(s, {}).items() if c == 'system']
            res['l2'] = ('business' if biz_fns else 'system' if sys_fns else
                         ('ui-only' if any(writers.get(s) for s in subjects) else ('no-writer' if subjects else '-')))
            chains = {fn: entry_chain(fn) for fn in biz_fns if fn in entries}
            res['chain'] = chains
        results.append(res)

    # ---- index for the signal binding table (IPC method -> glue chain -> bridge sink -> UIUE entry; publishers)
    iface_of_method = {}
    for pname, files in list(procs.items()) + [('HMI', glue)]:
        for p, t in files.items():
            if not p.endswith('.h'):
                continue
            for blk in re.finditer(r'INTERFACE_BEGIN\(\s*(\w+)[^)]*\)(.*?)INTERFACE_END', t, re.S):
                for mm in re.finditer(r'METHOD_V1\(\s*\w+\s*,\s*(\w+)', blk.group(2)):
                    iface_of_method.setdefault(mm.group(1), blk.group(1))
    glue_funcs = defaultdict(list)
    for p, t in glue.items():
        bt = blank_comments(t)
        for name, s, e in functions_of(t):
            glue_funcs[name].append(bt[s:e])
    glue_callees = {n: {c for b in bodies for c in ident.findall(b) if (c in glue_funcs or c in uiue_funcs) and c != n}
                    for n, bodies in glue_funcs.items()}

    fanin = defaultdict(int)
    for n, cs in glue_callees.items():
        for c in cs:
            fanin[c] += 1

    def glue_reach(start, depth=8):
        """functions reachable from start along the glue call graph; shared helpers (many callers, e.g. PostToLvgl, Model) are
        reached but not expanded, otherwise every IPC method would reach every sink through them"""
        seen, frontier = {start}, [start]
        for _ in range(depth):
            nxt = []
            for n in frontier:
                if n != start and fanin.get(n, 0) > 6 and n not in sink_names:
                    continue
                for c in glue_callees.get(n, ()):
                    if c not in seen:
                        seen.add(c)
                        nxt.append(c)
            frontier = nxt
        return seen

    # a sink's UIUE entries: the Uiue functions its own body calls, plus those of the sinks it forwards to (same rule as reaches_ui;
    # a wider call-graph walk would reach the UI through shared helpers and hide half wires)
    sink_by_name = defaultdict(list)
    for x in sinks:
        sink_by_name[x['sink']].append(x)

    def sink_ui(name, seen):
        if name in seen:
            return set()
        seen.add(name)
        out = set()
        for x in sink_by_name.get(name, []):
            out.update(x['ui_calls'])
            for f in x['forwards']:
                out |= sink_ui(f, seen)
        return out
    sink_entries = {n: sorted(sink_ui(n, set())) for n in sink_by_name}
    sink_reaches = {x['sink']: x['reaches_ui'] for x in sinks}
    entry_ifaces, sink_ifaces = defaultdict(set), defaultdict(set)
    for method, iface in iface_of_method.items():
        if method not in glue_funcs:
            continue
        for n in glue_reach(method):
            if n in uiue_funcs:
                entry_ifaces[n].add(iface)
            if n in sink_names:
                sink_ifaces[n].add(iface)
                for e in sink_entries.get(n, []):
                    entry_ifaces[e].add(iface)
    publishers = defaultdict(set)
    for pname, files in procs.items():
        for p, t in files.items():
            funcs = functions_of(t)
            for m in re.finditer(r'GetPublisherRef<\s*([\w:]+)\s*>\s*\(\s*\)\s*\.\s*(\w+)', t):
                fn = enclosing(funcs, m.start()) or '?'
                publishers[m.group(1).split('::')[-1]].add(f'{pname}:{fn}')
    entry_subjects = {n: sorted({s for c in ([n] + sorted(callees.get(n, ()))) for s in writes.get(c, ())
                                 if s in writers}) for n in uiue_funcs}
    # HMI_CMD_* numeric values (enum order in biz_in.h / hmi_bridge.h) and the codes the UI emits by number ((hmi_cmd_t)18)
    cmd_value = {}
    for t in [s for p, s in list(glue.items()) + list(uiue_src.items()) if p.endswith('.h')]:
        for blk in re.finditer(r'enum\s*\w*\s*\{([^}]*HMI_CMD_[^}]*)\}', blank_comments(t)):
            v = -1
            for item in blk.group(1).split(','):
                mm = re.match(r'\s*(HMI_CMD_\w+)\s*(?:=\s*(\d+))?', item)
                if not mm:
                    continue
                v = int(mm.group(2)) if mm.group(2) else v + 1
                cmd_value.setdefault(mm.group(1), v)
    emitted_numbers = {int(n) for n in re.findall(r'\(\s*hmi_cmd_t\s*\)\s*(\d+)', ctrl_text)}
    index_cmd = {'cmd_value': cmd_value, 'emitted_numbers': emitted_numbers}
    index = {'uiue_funcs': set(uiue_funcs), 'entries': entries, 'sink_names': sink_names, **index_cmd,
             'sink_entries': sink_entries, 'sink_reaches': sink_reaches, 'entry_ifaces': entry_ifaces, 'sink_ifaces': sink_ifaces,
             'publishers': publishers, 'entry_subjects': entry_subjects, 'reach': reach, 'ctrl_text': ctrl_text, 'glue': glue,
             'proc_subs': {i.split('::')[-1] for t in [x for f in procs.values() for x in f.values()] for i in re.findall(r'Subscribe<\s*([\w:]+)\s*>', t)},
             'proc_pubs': {i.split('::')[-1] for t in [x for f in procs.values() for x in f.values()] for i in re.findall(r'GetPublisherRef<\s*([\w:]+)\s*>', t)}}
    return results, entries, sinks, index


def aggregate(results):
    rows = {}
    rank = {'missing': 5, 'unbound': 4, 'static': 3, 'ctrl': 2, 'bound': 1, 'variant': 0}
    for r in results:
        key = (r['domain'], r['name'])
        row = rows.setdefault(key, {'id': f'MNT-{r["domain"]}-{r["name"]}', 'domain': r['domain'], 'element': r['name'],
                                    'kind': r['kind'], 'desc': r['desc'], 'screens': [], 'ue_ids': [], 'l1': 'variant',
                                    'l2': set(), 'entries': set(), 'interfaces': set(), 'publishers': set(),
                                    'subjects': set(), 'widgets': set()})
        row['screens'].append(r['screen'])
        row['ue_ids'].append(r['ue_id'])
        if r['kind'] == 'action':
            row['kind'] = 'action'
        if rank[r['l1']] > rank[row['l1']]:
            row['l1'] = r['l1']
            row['desc'] = r['desc']
        if r.get('l2') and r['l2'] != '-':
            row['l2'].add(r['l2'])
        row['entries'].update(r.get('entries', []))
        row['subjects'].update(r.get('subjects', []))
        if r.get('widget'):
            row['widgets'].add(os.path.basename(r['widget']['file']) + ':' + r['widget']['obj'])
        for fn, ch in r.get('chain', {}).items():
            row['interfaces'].update(ch['interfaces'])
            row['publishers'].update(ch['publishers'])
    out = []
    for key in sorted(rows):
        row = rows[key]
        for k in ('l2', 'entries', 'interfaces', 'publishers', 'subjects', 'widgets'):
            row[k] = sorted(row[k])
        row['screens'] = sorted(set(row['screens']))
        row['ue_ids'] = sorted(set(row['ue_ids']))
        row['gap'] = gap_of(row)
        out.append(row)
    return out


def gap_of(row):
    if row['l1'] == 'missing':
        return 'L1-missing'          # the element is not realised in the product page
    if row['l1'] == 'unbound':
        return 'L1-unbound'          # an action element without a press area or callback
    if row['l1'] == 'static' and row['kind'] == 'value':
        return 'L1-static'           # a value element shown as a fixed design sample
    if row['l2'] and not ({'business', 'system'} & set(row['l2'])) and row['kind'] != 'action':
        return 'L2-ui-only'          # the shown state is written only by the UI / simulator, no business entry
    return ''


def ruling_text(r):
    g = r.get('ruling') or {}
    if g.get('waive'):
        return '豁免：' + str(g.get('reason', ''))[:30]
    if g.get('proposal'):
        return '建议' + str(g['proposal']) + '（待确认）'
    if g.get('acquire'):
        return '采集：' + str(g['acquire'].get('when', ''))[:30]
    return '-'


def write_report(path, rows, results, meta, sinks):
    by_dom = defaultdict(list)
    for r in rows:
        by_dom[r['domain']].append(r)
    gaps = [r for r in rows if r['gap']]
    lines = [f'# UIUE 业务挂载审计报告', '',
             f'> 生成：{meta["generated_at"]} · 工具：`uiue_mount_audit.py` · UE 元素实例 {len(results)} 个 → (功能域, 元素) {len(rows)} 行',
             '> 判定口径：L1 控件挂载（生成页控件或覆盖它的点击区有事件/绑定，或被控制代码引用）；L2 数据来源（绑定 subject 的写入者是业务入口还是界面本地）；'
             'L3 业务链路（入口所在胶水文件订阅的 IPC 接口及其发布进程）。屏为“variant”表示该设计屏是另一页面的状态帧，不单独核对。', '',
             '## 汇总', '', '| 缺口类型 | 行数 | 含义 |', '|---|---|---|']
    for g, meaning in (('L1-missing', '设计有、产品页里找不到对应控件'), ('L1-unbound', '可交互元素没有点击区 / 回调'),
                       ('L1-static', '数值类元素是写死的设计样张，未绑定数据'),
                       ('L2-ui-only', '显示状态只被界面本地 / 模拟器写入，没有业务入口')):
        lines.append(f'| {g} | {sum(1 for r in rows if r["gap"] == g)} | {meaning} |')
    lines += ['', '## 按功能域', '', '| 功能域 | 行数 | 缺口 | 已挂业务 |', '|---|---|---|---|']
    for dom in sorted(by_dom):
        rs = by_dom[dom]
        lines.append(f'| {dom} | {len(rs)} | {sum(1 for r in rs if r["gap"])} | '
                     f'{sum(1 for r in rs if "business" in r["l2"])} |')
    lines += ['', '## 缺口明细', '']
    for dom in sorted(by_dom):
        rs = [r for r in by_dom[dom] if r['gap']]
        if not rs:
            continue
        lines += [f'### {dom}', '', '| 缺口 | 元素 | 类 | 屏 | 控件 | subject | 设计描述 | 裁定 |', '|---|---|---|---|---|---|---|---|']
        for r in rs:
            desc = r['desc'].replace('|', '/')
            desc = desc if len(desc) <= 60 else desc[:60] + '…'
            lines.append(f'| {r["gap"]} | `{r["element"]}` | {r["kind"]} | {",".join(r["screens"][:4])}'
                         f'{"…" if len(r["screens"]) > 4 else ""} | {"<br>".join(r["widgets"][:2]) or "-"} | '
                         f'{",".join(r["subjects"][:3]) or "-"} | {desc} | {ruling_text(r)} |')
        lines.append('')
    half = [x for x in sinks if not x['reaches_ui']]
    lines += ['## 半截接线：桥接层业务入口只存模型、不转发界面', '',
              f'> 桥接层业务入口 {len(sinks)} 个，其中 {len(half)} 个的函数体（含转发链）既不调用 Uiue 函数也不写 subject：'
              '业务值进了 C++ 模型，界面看不到。未被界面消费的模型字段若确属后端专用，在覆盖文件里按 `SINK-<名称>` 豁免并写明原因。', '',
              '| 入口 | 文件 | 转发 |', '|---|---|---|']
    for x in half:
        lines.append(f'| `{x["sink"]}` | {x["file"]} | {",".join(x["forwards"]) or "-"} |')
    lines.append('')
    lines += ['## 已挂业务的链路（抽样核对用）', '', '| 元素 | 业务入口 | IPC 接口 | 发布进程 |', '|---|---|---|---|']
    for r in rows:
        if 'business' in r['l2']:
            lines.append(f'| {r["domain"]}/`{r["element"]}` | {",".join(r["entries"][:3])} | '
                         f'{",".join(i.split("::")[-1] for i in r["interfaces"][:4]) or "（胶水未订阅，入口由进程内调用）"} | '
                         f'{",".join(r["publishers"]) or "-"} |')
    with open(path, 'w', encoding='utf-8') as fh:
        fh.write('\n'.join(lines) + '\n')


# ---------------------------------------------------------------- baseline IPC parity (基线 IPC 对照)
def baseline_ipc_parity(cfg_src, glue, proc_subs=frozenset(), proc_pubs=frozenset()):
    """Behaviour that only the baseline has (no design frame, no product entry) is invisible to the element matrix and to the binding
    table: e.g. the phone link mirror (baseline HMI publishes IReqECVideo; the product never did, 2026-10-20). Compare the IPC interfaces
    the baseline HMI publishes / subscribes with the product HMI. Config: uiue-api-source.json baseline_ref {repo, ref, hmi_path}."""
    import subprocess
    ref = cfg_src.get('baseline_ref') or {}
    repo, gitref, path = ref.get('repo'), ref.get('ref'), ref.get('hmi_path', 'project/src/app/HMI')
    if not repo or not gitref:
        return None
    try:
        out = subprocess.run(['git', '-C', repo, 'grep', '-n', '-E', r'(GetPublisherRef|Subscribe)<\s*[A-Za-z_:]+\s*>', gitref, '--', path],
                             capture_output=True, text=True, timeout=120).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    base = defaultdict(set)      # (kind, iface) -> files
    for line in out.splitlines():
        parts = line.split(':', 3)
        if len(parts) < 4:
            continue
        for m in re.finditer(r'(GetPublisherRef|Subscribe)<\s*([A-Za-z_:]+)\s*>', parts[3]):
            kind = 'publish' if m.group(1) == 'GetPublisherRef' else 'subscribe'
            base[(kind, m.group(2).split('::')[-1])].add(os.path.basename(parts[1]) + ':' + parts[2])
    prod = set()
    for t in glue.values():
        for m in re.finditer(r'(GetPublisherRef|Subscribe)<\s*([A-Za-z_:]+)\s*>', t):
            prod.add(('publish' if m.group(1) == 'GetPublisherRef' else 'subscribe', m.group(2).split('::')[-1]))
    rows, replaced = [], []
    for (kind, iface), files in sorted(base.items()):
        if (kind, iface) in prod:
            continue
        # the other end still uses it in the product (a service subscribes what the HMI should publish, or publishes what the HMI should
        # subscribe): a real gap. Otherwise the product replaced the channel (e.g. the unified IHmiCmd) and it is listed for reference only
        other_end = (iface in proc_subs) if kind == 'publish' else (iface in proc_pubs)
        row = {'id': f'BASE-{kind}-{iface}', 'kind': kind, 'interface': iface, 'baseline': sorted(files)[:4]}
        (rows if other_end else replaced).append(row)
    return {'ref': gitref, 'baseline_total': len(base), 'missing': rows, 'replaced': [r['id'] for r in replaced]}


# ---------------------------------------------------------------- signal binding table (信号绑定表)
SPEC_FIELDS = ('source', 'decode', 'value_map', 'acquire')     # filled by people / the arch-if worker, never by this script
BINDING_SCHEMA = 'uiue-signal-binding/v1'
BINDING_NOTE = ('UIUE 信号绑定表（唯一权威，取代 uiue-trigger-map.json）。每行一条链：下行 down = 信号源 source → 解析 decode → '
                '值域变换 value_map → 发布方采集 acquire → IPC 接口 → 桥接 API bridge_api → 界面入口 ui_entry → subject → 控件；'
                '上行 up = 界面动作 ui_action → 命令 command → 业务处理 handler → 下行协议 downlink → 回读 readback。'
                '顶层字段由人或 arch-if worker 填写并裁定；code 字段由 uiue_mount_audit.py --sync-binding 从代码重算（勿手改）。'
                'status：bound 已定 / open SRS 无判据（UF）/ todo 待补（含 vibe-coding 新增入口）/ waive 豁免（须 reason + decided_by）。'
                '契约：project/specs/sw-arch/mpu/sw-uiue-mount-contract.md。')


def biz_in_exports(hmi_dir):
    p = os.path.join(hmi_dir, 'Uiue', 'src', 'biz_in.h')
    if not os.path.isfile(p):
        return []
    with open(p, encoding='utf-8', errors='replace') as fh:
        text = blank_comments(fh.read())
    names = set()
    for line in text.split(';'):
        line = ' '.join(line.split())
        if not line or line.startswith('typedef') or '(*' in line or line.startswith('#'):
            continue
        m = re.match(r'^(?:extern\s+)?(?:const\s+)?[A-Za-z_][\w\s\*]*?\b([A-Za-z_]\w*)\s*\([^{}]*\)$', line.split('\n')[-1].strip())
        if m and m.group(1) not in ('void', 'int', 'bool', 'char', 'if', 'while', 'return'):
            names.add(m.group(1))
    return sorted(names)


def migrate_trigger_map(trigger, index):
    rows = []
    for i, e in enumerate(trigger.get('entries', []), 1):
        api, kind = e.get('api', ''), e.get('kind', '')
        row = {'id': f'SB-{i:03d}', 'direction': 'down', 'srs': e.get('srs', []), 'status': e.get('status', 'todo'),
               'ui_entry': '', 'bridge_api': '', 'source': '', 'decode': '', 'value_map': '', 'acquire': '',
               'legacy': {k: e[k] for k in ('api', 'kind', 'message', 'wiring', 'note', 'resolution') if k in e}}
        if kind == 'out-command' or api.startswith('HMI_CMD_'):
            row.update(direction='up', command=api, ui_action='', handler='', downlink='', readback='')
        elif kind == 'in-process-downlink':
            row.update(direction='local', bridge_api=api)
        elif api in index['uiue_funcs']:
            row['ui_entry'] = api
        else:
            row['bridge_api'] = api
            ents = index['sink_entries'].get(api, [])
            if len(ents) == 1:
                row['ui_entry'] = ents[0]
        rows.append(row)
    return rows


def sync_binding(table, index, matrix_rows, exports):
    rows = table.setdefault('rows', [])
    elem_by_entry = defaultdict(set)
    for r in matrix_rows:
        for en in r['entries']:
            elem_by_entry[en].add(r['id'])
    covered_entries, covered_sinks = set(), set()
    for row in rows:
        code = {}
        if row.get('direction') == 'down':
            ue, ba = row.get('ui_entry', ''), row.get('bridge_api', '')
            bridge = [ba] if ba else sorted(s for s, ents in index['sink_entries'].items() if ue and ue in ents)
            targets = [ue] if ue else sorted({t for b in bridge for t in index['sink_entries'].get(b, [])})
            ipc = sorted({i for t in targets for i in index['entry_ifaces'].get(t, ())}
                         | {i for b in bridge for i in index['sink_ifaces'].get(b, ())})
            pubs = sorted({p for i in ipc for p in index['publishers'].get(i.split('::')[-1], ())})
            issues = []
            if ue and ue not in index['uiue_funcs']:
                issues.append('ui_entry_missing')
            if ba and ba not in index['sink_names']:
                issues.append('bridge_missing')
            if ba and ba in index['sink_names'] and not index['sink_reaches'].get(ba):
                issues.append('half_wired')
            if ue and ue in index['uiue_funcs'] and not bridge and ue not in index['entries']:
                issues.append('not_fed')
            if (ue or ba) and not ipc:
                issues.append('no_ipc')
            if ipc and not pubs:
                issues.append('no_publisher')
            code = {'bridge': bridge, 'ui_entries': targets, 'ipc': ipc, 'publishers': pubs,
                    'subjects': sorted({s for t in targets for s in index['entry_subjects'].get(t, [])}),
                    'elements': sorted({m for t in targets for m in elem_by_entry.get(t, ())}), 'issues': issues}
            covered_entries.update(targets)
            covered_sinks.update(bridge)
        elif row.get('direction') == 'up':
            cmd, ue = row.get('command', ''), row.get('ui_entry', '')
            emitted = bool(cmd and re.search(r'\b' + re.escape(cmd) + r'\b', index['ctrl_text'])) or bool(ue) \
                or index['cmd_value'].get(cmd, -2) in index['emitted_numbers']
            code = {'emitted_in_ui': emitted, 'issues': [] if emitted else ['not_emitted']}
            if ue:
                covered_entries.add(ue)
        else:
            covered_sinks.add(row.get('bridge_api', ''))
        if row.get('status') == 'bound':
            need = [f for f in SPEC_FIELDS if row.get('direction') == 'down' and f != 'decode' and not row.get(f)]
            if need:
                code.setdefault('issues', []).append('spec_incomplete:' + '/'.join(need))
        row['code'] = code
    nxt = max([int(r['id'][3:]) for r in rows if r.get('id', '').startswith('SB-')] + [0]) + 1
    for name in exports:
        if name in covered_entries:
            continue
        up = name.startswith('hmi_')
        row = {'id': f'SB-{nxt:03d}', 'direction': 'up' if up else 'down', 'srs': [], 'status': 'todo',
               'ui_entry': name, 'bridge_api': '', 'source': '', 'decode': '', 'value_map': '', 'acquire': '',
               'note': 'biz_in.h 导出、未在触发表登记（vibe-coding 新增）：补 SRS 与链路'}
        if up:
            row.update(command='', ui_action='', handler='', downlink='', readback='')
        rows.append(row)
        nxt += 1
    for s in sorted(index['sink_names'] - covered_sinks):
        rows.append({'id': f'SB-{nxt:03d}', 'direction': 'down', 'srs': [], 'status': 'todo', 'ui_entry': '',
                     'bridge_api': s, 'source': '', 'decode': '', 'value_map': '', 'acquire': '',
                     'note': '桥接 sink 未在触发表登记：补 SRS、界面入口与链路，或裁定为后端专用（waive）'})
        nxt += 1
    # the code columns of the rows appended just now (one more pass; nothing is appended twice)
    if any('code' not in r for r in rows):
        sync_binding(table, index, matrix_rows, [])
    table['schema'] = BINDING_SCHEMA
    table['note'] = BINDING_NOTE
    return table


def binding_stats(table):
    st = defaultdict(int)
    for r in table.get('rows', []):
        st['rows'] += 1
        st[r.get('direction', '?')] += 1
        st['status_' + r.get('status', '?')] += 1
        for i in (r.get('code') or {}).get('issues', []):
            st['issue_' + i.split(':')[0]] += 1
    return dict(st)


def binding_blocking(table):
    """bound rows whose code chain is broken (the gate fails on these; spec gaps and no_ipc are warnings)"""
    hard = ('ui_entry_missing', 'bridge_missing', 'half_wired', 'not_fed', 'not_emitted')
    return [r for r in table.get('rows', []) if r.get('status') == 'bound'
            and any(i.split(':')[0] in hard for i in (r.get('code') or {}).get('issues', []))]


def write_binding_md(path, table):
    rows = table.get('rows', [])
    st = binding_stats(table)
    L = ['# UIUE 信号绑定表（人读视图）', '',
         f'> 由 `uiue_mount_audit.py --sync-binding` 从 `project/config/uiue-signal-binding.json` 生成，勿手改本文件。'
         f' 行 {st.get("rows", 0)}：下行 {st.get("down", 0)}、上行 {st.get("up", 0)}、进程内 {st.get("local", 0)}；'
         f'bound {st.get("status_bound", 0)}、open {st.get("status_open", 0)}、todo {st.get("status_todo", 0)}。', '',
         '> 下行一行 = 信号源 → 解析 → 值域变换 → 采集时机 → IPC 接口 → 发布进程 → 桥接 API → 界面入口 → subject → 控件。'
         '空列即待补；“问题”列为代码核对结果（half_wired 桥接只存模型、not_fed 界面入口无人调用、no_ipc 未找到 IPC 订阅、'
         'spec_incomplete 人工列未填）。', '',
         '## 下行（信号 → 界面）', '',
         '| id | 状态 | SRS | 信号源 | 解析 | 值域变换 | 采集时机 | IPC 接口 | 发布进程 | 桥接 API | 界面入口 | subject | 控件 | 问题 |',
         '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|']

    def cell(v, n=40):
        v = '' if v is None else (','.join(v) if isinstance(v, list) else str(v))
        v = v.replace('|', '/').replace('\n', ' ')
        return v if len(v) <= n else v[:n] + '…'
    for r in rows:
        if r.get('direction') != 'down':
            continue
        c = r.get('code') or {}
        L.append('| ' + ' | '.join([r['id'], r.get('status', ''), cell(r.get('srs'), 30), cell(r.get('source')),
                                     cell(r.get('decode')), cell(r.get('value_map')), cell(r.get('acquire')),
                                     cell([i.split('::')[-1] for i in c.get('ipc', [])], 40),
                                     cell(sorted({p.split(':')[0] for p in c.get('publishers', [])}), 30),
                                     cell(r.get('bridge_api') or c.get('bridge'), 40),
                                     cell(r.get('ui_entry') or c.get('ui_entries'), 40), cell(c.get('subjects'), 40),
                                     cell(c.get('elements'), 50), cell(c.get('issues'), 50)]) + ' |')
    L += ['', '## 上行（界面动作 → 业务）', '', '| id | 状态 | SRS | 界面动作 | 命令 | 业务处理 | 下行协议 | 回读 | 界面入口 | 问题 |',
          '|---|---|---|---|---|---|---|---|---|---|']
    for r in rows:
        if r.get('direction') != 'up':
            continue
        c = r.get('code') or {}
        L.append('| ' + ' | '.join([r['id'], r.get('status', ''), cell(r.get('srs'), 30), cell(r.get('ui_action')),
                                     cell(r.get('command')), cell(r.get('handler')), cell(r.get('downlink')),
                                     cell(r.get('readback')), cell(r.get('ui_entry')), cell(c.get('issues'))]) + ' |')
    L += ['', '## 进程内下行', '', '| id | 状态 | 桥接 API | 说明 |', '|---|---|---|---|']
    for r in rows:
        if r.get('direction') == 'local':
            L.append(f'| {r["id"]} | {r.get("status", "")} | {r.get("bridge_api", "")} | '
                     f'{cell((r.get("legacy") or {}).get("wiring", ""), 80)} |')
    with open(path, 'w', encoding='utf-8') as fh:
        fh.write('\n'.join(L) + '\n')


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--config', default='project/config/uiue-api-source.json')
    ap.add_argument('--ue-root', default='project/inputs/parsed_ui_ue/ue')
    ap.add_argument('--matrix', help='write the mount matrix JSON here')
    ap.add_argument('--report', help='write the Markdown gap report here')
    ap.add_argument('--overlay', help='manual rulings merged by row id (waive / acquire / srs)')
    ap.add_argument('--gate', action='store_true', help='rc=2 when a row has a gap that is not waived in the overlay')
    ap.add_argument('--hmi-dir', help='audit another checkout of the product HMI directory (default: the config port.hmi_dir)')
    ap.add_argument('--binding', help='the signal binding table (default: config trigger_map when it is uiue-signal-binding/v1)')
    ap.add_argument('--sync-binding', action='store_true',
                    help='write the code columns back into the binding table (migrates uiue-trigger-map/v1 on first run)')
    ap.add_argument('--binding-md', help='write the human view of the binding table here')
    a = ap.parse_args()
    with open(a.config, encoding='utf-8') as fh:
        src = json.load(fh)
    cfg = {'hmi_dir': os.path.abspath(a.hmi_dir or src['port']['hmi_dir']), 'ue_root': os.path.abspath(a.ue_root)}
    results, entries, sinks, index = audit(cfg)
    rows = aggregate(results)

    # signal binding table: read (or migrate from the trigger map), recompute the code columns, check
    table = None
    bpath = a.binding or src.get('trigger_map')
    if bpath and os.path.exists(bpath):
        with open(bpath, encoding='utf-8') as fh:
            loaded = json.load(fh)
        if loaded.get('schema') == BINDING_SCHEMA:
            table = loaded
        else:
            table = {'schema': BINDING_SCHEMA, 'migrated_from': bpath, 'rows': migrate_trigger_map(loaded, index)}
        sync_binding(table, index, rows, biz_in_exports(cfg['hmi_dir']))
        if a.sync_binding:
            out = a.binding or bpath
            if loaded.get('schema') != BINDING_SCHEMA:
                out = os.path.join(os.path.dirname(bpath), 'uiue-signal-binding.json')
            with open(out, 'w', encoding='utf-8') as fh:
                json.dump(table, fh, ensure_ascii=False, indent=1)
                fh.write('\n')
        if a.binding_md:
            write_binding_md(a.binding_md, table)
    overlay = {}
    if a.overlay and os.path.exists(a.overlay):
        with open(a.overlay, encoding='utf-8') as fh:
            overlay = {o['id']: o for o in json.load(fh).get('rows', [])}
    for r in rows:
        o = overlay.get(r['id'])
        if o:
            r['ruling'] = {k: v for k, v in o.items() if k != 'id'}
    meta = {'generated_at': _dt.datetime.now().strftime('%Y-%m-%d %H:%M:%S')}
    if a.matrix:
        with open(a.matrix, 'w', encoding='utf-8') as fh:
            json.dump({'schema': 'uiue-mount-matrix/v1', 'generated_at': meta['generated_at'],
                       'note': '每行 = (功能域, UE 动态/可交互元素)。gap 非空即未挂到真实业务；ruling 来自覆盖文件（豁免/采集时机/SRS）。',
                       'business_entries': sorted(entries), 'bridge_sinks': sinks, 'rows': rows}, fh, ensure_ascii=False, indent=1)
    if a.report:
        write_report(a.report, rows, results, meta, sinks)
    open_gaps = [r for r in rows if r['gap'] and not (r.get('ruling') or {}).get('waive')]
    open_sinks = [x for x in sinks if not x['reaches_ui']
                  and not (overlay.get('SINK-' + x['sink']) or {}).get('waive')]
    summary = defaultdict(int)
    for r in rows:
        summary[r['gap'] or 'ok'] += 1
    blocking = binding_blocking(table) if table else []
    parity = baseline_ipc_parity(src, index['glue'], index['proc_subs'], index['proc_pubs'])
    open_parity = [x for x in (parity or {}).get('missing', []) if not (overlay.get(x['id']) or {}).get('waive')]
    if a.matrix:
        with open(a.matrix, encoding='utf-8') as fh:
            mx = json.load(fh)
        mx['baseline_ipc_parity'] = parity
        with open(a.matrix, 'w', encoding='utf-8') as fh:
            json.dump(mx, fh, ensure_ascii=False, indent=1)
    if a.report and parity is not None:
        L = ['', '## 基线 IPC 对照：基线 HMI 有、产品 HMI 没有的接口', '',
             f'> 对照分支 `{parity["ref"]}`，基线 HMI 发布 / 订阅接口 {parity["baseline_total"]} 个；产品 HMI 未接、但产品对端进程仍在使用的 {len(parity["missing"])} 个（真缺口，列于下表）；'
             f'对端也已不用、视为通道已替换（如统一 IHmiCmd）的 {len(parity["replaced"])} 个（只列入矩阵 JSON，不阻断）。'
             '设计稿无画面、代码无入口的基线行为（如手机互联投屏 IReqECVideo）只能靠这一节发现。确属产品不需要的，在覆盖文件按 `BASE-<publish|subscribe>-<接口>` 豁免并写原因。', '',
             '| id | 方向 | 接口 | 基线位置 | 裁定 |', '|---|---|---|---|---|']
        for x in parity['missing']:
            g = overlay.get(x['id']) or {}
            L.append(f'| {x["id"]} | HMI {"发布" if x["kind"] == "publish" else "订阅"} | `{x["interface"]}` | {"<br>".join(x["baseline"][:2])} | '
                     f'{("豁免：" + str(g.get("reason", ""))[:30]) if g.get("waive") else "-"} |')
        with open(a.report, 'a', encoding='utf-8') as fh:
            fh.write('\n'.join(L) + '\n')
    print(json.dumps({'rows': len(rows), 'instances': len(results), 'summary': dict(summary),
                      'open_gaps': len(open_gaps), 'bridge_sinks': len(sinks),
                      'half_wired_sinks': len(open_sinks),
                      'binding': binding_stats(table) if table else None,
                      'binding_blocking': [r['id'] for r in blocking],
                      'baseline_ipc_missing': len(open_parity)}, ensure_ascii=False))
    if a.gate and (open_sinks or blocking or open_parity):
        return 2
    if a.gate and open_gaps:
        return 2
    return 0


if __name__ == '__main__':
    sys.exit(main())
