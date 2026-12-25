# -*- coding: utf-8 -*-
"""gen_chart_table.py — Stateflow 图表几何表生成引擎（P1，从 MOD-005 手搓表反提）

职责：读 chart_<id>.xml 拓扑（状态/转移/连接关系）→ 转移四分类（默认/扇出分派/跨态/自环）
→ 按 chart_policy.yaml 策略参数确定性产出 tools/bcm_layout.py 可消费的 CHARTS 条目
（states/trans/junctions/maxid 五元组 + 例外清单），写入 <工作台>/temp/chart_table_gen.json。

复用边界（SKILL §5.3 同构）：引擎 = 纯函数(拓扑 XML + 策略 config) → 几何表。
函数体通用；模型特有信息全部在输入侧（XML 拓扑 + policy yaml）。

用法：
  python gen_chart_table.py <in.slx|解包目录> --chart=chart_37.xml \
      --policy=<工作台>/tools/chart_policy.yaml --out=<工作台>/temp/chart_table_gen.json
  python gen_chart_table.py --selftest golden.json now.json   # golden 回归 diff=0 判定

退出码：0=成功；2=拓扑超公式覆盖（>max_states 或单锚边>n_max_anchors，需人工审）；
1=参数/IO 错误。

硬判据契约（与 slx_layout.py verify_charts 对齐，2026-09-03 MOD-005 六轮实测固化）：
  C1 int8 边码两套体系：状态边码 [edge,z,sign]（右[2 1 0]/左[4 -1 0]/顶[1 0 0]/底[3 0 0]）；
     junction 缘码 [edge,z,sign]（上[1 0 -1]/下[3 0 1]/左[4 -1 0]/右[2 1 0]）
  C2 链段段端方向码 = 「进入 junction」缘码（含链段起点，不分进出）
  C3 缘偏移只发生在法向轴：左/右缘 x±7，上/下缘 y±7；结点半径 jr=7
  C4 链结点数 = 段数 - 1；tids2 = 段数-1 个；chain 条目须带顶层 src_int=segs[0][0]
  C5 转移线三点共线（直线）/逐段正交（链）；mid 在线段中点；dataLimits=端点包围盒±2.4
  C6 锚点等分位：每状态每边 n 锚 → k/(n+1)*边长（≤6px 过、6~12 warn、>12 需例外登记）
  C7 SSID 空间：新 junction/tid2 从 ssIdHighWaterMark+1 起连续分配，勿撞 machine 级 id
"""
import sys, os, json, re, zipfile, shutil, tempfile

JR = 7.0        # junction 圆半径（verify_charts 同源）
PAD = 2.4       # dataLimits 包围盒 pad（slx_layout._bb 同源）
UP, DOWN, LEFT, RIGHT = (1, 0, -1), (3, 0, 1), (4, -1, 0), (2, 1, 0)

# ---------------- 状态边码 / junction 缘码（C1） ----------------
def state_code(edge, t, x, y):
    """状态边码：edge 'R'/'L'/'T'/'B'"""
    m = {'R': [2, 1, 0], 'L': [4, -1, 0], 'T': [1, 0, 0], 'B': [3, 0, 0]}[edge]
    return [float(m[0]), float(m[1]), float(m[2]), round(float(t), 4),
            round(float(x), 4), round(float(y), 4), 0.0, 0.0]

def rim_code(triple, x, y):
    """junction 缘码：triple=UP/DOWN/LEFT/RIGHT，(x,y)=圆缘锚点绝对坐标"""
    return [float(triple[0]), float(triple[1]), float(triple[2]), 0.5,
            round(float(x), 4), round(float(y), 4), 0.0, 0.0]

def bb(p1, p2):
    return [round(min(p1[0], p2[0]) - PAD, 4), round(max(p1[0], p2[0]) + PAD, 4),
            round(min(p1[1], p2[1]) - PAD, 4), round(max(p1[1], p2[1]) + PAD, 4)]

# ---------------- 拓扑解析 ----------------
def read_chart_xml(slx_or_dir, chart_name):
    """从 slx（ZIP）或解包目录读 chart XML 文本"""
    if os.path.isdir(slx_or_dir):
        p = os.path.join(slx_or_dir, 'simulink', 'stateflow', chart_name)
        with open(p, encoding='utf-8') as f:
            return f.read()
    with zipfile.ZipFile(slx_or_dir) as z:
        names = [n for n in z.namelist() if n.endswith('stateflow/' + chart_name)]
        if not names:
            raise SystemExit('chart %s not found in %s' % (chart_name, slx_or_dir))
        return z.read(names[0]).decode('utf-8')

def parse_topology(xml_text):
    """提取 states {ssid:(x,y,w,h)} / transitions [{ssid,src,dst,label,eo}] / hwm"""
    states = {}
    for m in re.finditer(r'<state SSID="(\d+)">([\s\S]*?)</state>', xml_text):
        sid = m.group(1)
        pos = re.search(r'<P Name="position">\[(\S+) (\S+) (\S+) (\S+)\]</P>', m.group(2))
        if pos:
            states[sid] = tuple(float(v) for v in pos.groups())
    trans = []
    for m in re.finditer(r'<transition\b([^>]*)>([\s\S]*?)</transition>', xml_text):
        ssid = re.search(r'SSID="(\d+)"', m.group(1)).group(1)
        src = re.search(r'<src>\s*<P Name="SSID">(\w+)</P>', m.group(2))
        dst = re.search(r'<dst>\s*<P Name="SSID">(\w+)</P>', m.group(2))
        lbl = re.search(r'<P Name="labelString">([\s\S]*?)</P>', m.group(2))
        trans.append({'ssid': ssid,
                      'src': src.group(1) if src else None,
                      'dst': dst.group(1) if dst else None,
                      'label': lbl is not None,
                      'lbl_w': int((lbl.group(1).count(chr(10)) and max(
                          len(x) for x in lbl.group(1).split(chr(10))) or len(lbl.group(1))) * 7 + 12)
                      if lbl else 0})
    hwm = int(re.search(r'<P Name="ssIdHighWaterMark">(\d+)</P>', xml_text).group(1))
    return states, trans, hwm

def classify(states, trans):
    """四分类：default（src 空）/ fanout（同 src→同 dst 出边 ≥3 的组）/ cross（跨态 1:1）/ self（自环）"""
    default = [t for t in trans if t['src'] is None]
    rest = [t for t in trans if t['src'] is not None]
    groups = {}
    for t in rest:
        groups.setdefault((t['src'], t['dst']), []).append(t)
    fanout, cross, self_ = [], [], []
    for (s, d), ts in groups.items():
        if s == d:
            self_.extend(ts)
        elif len(ts) >= 3:
            fanout.append((s, d, ts))
        else:
            cross.extend(ts)
    return default, fanout, cross, self_

# ---------------- 策略 ----------------
DEFAULT_POLICY = {
    'orientation': 'vertical',          # vertical: S_a 上 S_b 下（扇出 a→b）；horizontal: 左右
    'state_size': {'w': 360, 'h': 200, 'gap': 240},   # 双态尺寸与间距（间隙≥最大标签高+锚走廊）
    'fanout': {'corridor_top0': 430, 'corridor_pitch': 42, 'label_dx': 250},
    'self': {'corridor_x0': 500, 'corridor_dx': 30, 'corridor_y0': 970, 'corridor_dy': 26},
    'label_inbound_x': 250,             # 标签统一左缘（越界硬判据 lx+lw ≤ mxX+500）
    'label_exception': True,            # 宽标签距段/压线/重叠判据例外登记（结构性放不下）
    'ssid_offset': 0,                   # SSID 起点追加偏移（machine 级保留段避让）
    'ssid_reserved': [],                # machine 级已占 id 显式清单（分配时跳过）
    'cross_exit_edge': 'auto',          # cross 出锚缘：auto=选锚少缘，或强制 'B'/'T'/'L'/'R'
    'label_widths': {},                 # {tid: 实测宽} 覆写估算（MATLAB 实测优先）
}

def load_policy(path):
    if not path:
        return dict(DEFAULT_POLICY)
    try:
        import yaml
    except ImportError:
        raise SystemExit('pyyaml 未安装，无法读 policy: %s' % path)
    with open(path, encoding='utf-8') as f:
        user = yaml.safe_load(f) or {}
    pol = json.loads(json.dumps(DEFAULT_POLICY))
    for k, v in user.items():
        if isinstance(v, dict) and isinstance(pol.get(k), dict):
            pol[k].update(v)
        else:
            pol[k] = v
    return pol

# ---------------- 布局计算 ----------------
def gen_table(xml_text, policy):
    states0, trans, hwm = parse_topology(xml_text)
    default, fanout, cross, self_ = classify(states0, trans)

    # --- 覆盖护栏（P1-1.3 验收判据：超覆盖退出而非硬套）---
    if len(states0) > 8:
        print('OVER_COVER: states=%d > 8' % len(states0)); sys.exit(2)
    for s, d, ts in fanout:
        edge_n = _edge_anchor_count(states0, s, d, trans)
        if edge_n > 15:
            print('OVER_COVER: fanout %s->%s anchors=%d > 15' % (s, d, len(ts))); sys.exit(2)

    W = policy['state_size']['w']; H = policy['state_size']['h']; GAP = policy['state_size']['gap']
    vert = policy['orientation'] == 'vertical'
    states = {}
    sids = list(states0.keys())
    grid_pos = policy.get('grid_pos') or {}   # {sid: [x,y,w,h]} 显式网格（项目策略，优先）
    if grid_pos and all(s in grid_pos for s in sids):
        for s in sids:
            r = grid_pos[s]
            states[s] = [float(r[0]), float(r[1]), float(r[2]), float(r[3])]
    else:
        # 双主态（或首个扇出对）定位：a 上/左，b 下/右；其余态右列排
        main_pairs = fanout[0] if fanout else None
        a_sid = main_pairs[0] if main_pairs else sids[0]
        b_sid = main_pairs[1] if main_pairs else (sids[1] if len(sids) > 1 else sids[0])
        states[a_sid] = [100.0, 60.0, float(W), float(H)]
        if vert:
            states[b_sid] = [100.0, 60.0 + H + GAP, float(W), float(H)]
        else:
            states[b_sid] = [100.0 + W + GAP, 60.0, float(W), float(H)]
        others = [s for s in sids if s not in (a_sid, b_sid)]
        for i, s in enumerate(others):
            states[s] = [600.0 + (i % 2) * (W + 80), 60.0 + (i // 2) * (H + 60), float(W), float(H)]

    out_trans = {}
    exceptions = set()
    reserved = set(int(x) for x in policy.get('ssid_reserved', []))
    nid = [hwm + 1 + int(policy.get('ssid_offset', 0))]
    lw_ov = {str(k): v for k, v in policy.get('label_widths', {}).items()}

    def take(n):
        ids = []
        while len(ids) < n:
            if nid[0] not in reserved:
                ids.append(nid[0])
            nid[0] += 1
        return ids

    # --- 默认转移：主态顶缘中锚竖直直线 ---
    for t in default:
        d = t['dst']
        x1, y1, w1, h1 = states[d]
        ax = x1 + w1 / 2.0
        out_trans[t['ssid']] = {
            'src_none': True,
            'src_int': [UP[0], UP[1], UP[2], 0.0, round(ax, 4), round(y1 - 40.0, 4), 0.0, 0.0],
            'dst_int': state_code('T', 0.5, ax, y1),
            'mid': [ax, y1 - 20.0],
            'limits': bb((ax, y1 - 40.0), (ax, y1)),
            'label': [float(policy['label_inbound_x']), y1 - 60.0, float(lw_ov.get(t['ssid'], max(t['lbl_w'], 148))), 30.0] if t['label'] else None,
        }
        out_trans[t['ssid']] = {k: v for k, v in out_trans[t['ssid']].items() if v is not None}

    # --- 扇出（分派）：a 底/右缘 k/(n+1) 等分 → b 顶/左缘同位；竖排为竖直线，横排为水平线 ---
    fanout_exception_ids = set()
    for s, d, ts in fanout:
        n = len(ts)
        x1, y1, w1, h1 = states[s]
        x2, y2, w2, h2 = states[d]
        for i, t in enumerate(sorted(ts, key=lambda v: int(v['ssid']))):
            k = i + 1
            if vert:
                ax = round(x1 + w1 * k / (n + 1.0), 4)
                s_int = state_code('B', k / (n + 1.0), ax, y1 + h1)
                d_int = state_code('T', k / (n + 1.0), ax, y2)
                mid = [ax, (y1 + h1 + y2) / 2.0]
                lim = bb((ax, y1 + h1), (ax, y2))
            else:
                ay = round(y1 + h1 * k / (n + 1.0), 4)
                s_int = state_code('R', k / (n + 1.0), x1 + w1, ay)
                d_int = state_code('L', k / (n + 1.0), x2, ay)
                mid = [(x1 + w1 + x2) / 2.0, ay]
                lim = bb((x1 + w1, ay), (x2, ay))
            entry = {'src_int': s_int, 'dst_int': d_int, 'mid': mid, 'limits': lim}
            if t['label']:
                # 标签：统一左缘横排/纵排（距段判据结构性豁免——宽标签 vs 走廊）
                fo = policy['fanout']
                if vert:
                    lbl = [float(policy['label_inbound_x']),
                           round(float(fo['corridor_top0'] + fo['corridor_pitch'] * i), 4),
                           float(lw_ov.get(t['ssid'], max(t['lbl_w'], 148))), 30.0]
                else:
                    lbl = [float(policy['label_inbound_x']),
                           round(float(fo['corridor_top0'] + fo['corridor_pitch'] * i), 4),
                           float(lw_ov.get(t['ssid'], max(t['lbl_w'], 148))), 30.0]
                entry['label'] = lbl
                fanout_exception_ids.add(t['ssid'])
            out_trans[t['ssid']] = entry
    exceptions |= fanout_exception_ids if policy['label_exception'] else set()

    # ================= v3：锚位前置统一分配（缺口①②③④修复） =================
    st_y = {sid: r[1] for sid, r in states.items()}
    st_x = {sid: r[0] for sid, r in states.items()}

    # Phase A：锚需求注册（构造期即知每缘锚集；注册序=锚序）
    edge_use = {}   # (sid, edge) -> [tid,...]
    edge_dir = {}   # tid -> 'v_down'|'v_up'|'h'
    for t in cross:
        same_row = abs(st_y[t['src']] - st_y[t['dst']]) < 1.0
        if same_row:
            direction = 'h'
        elif st_y[t['src']] < st_y[t['dst']]:
            direction = 'v_down'
        else:
            direction = 'v_up'
        edge_dir[t['ssid']] = direction
        if direction == 'h':
            e_out = 'R' if st_x[t['src']] < st_x[t['dst']] else 'L'
            e_in = 'L' if st_x[t['src']] < st_x[t['dst']] else 'R'
        elif direction == 'v_down':
            e_out, e_in = 'B', 'T'
        else:                                   # v_up：左缘出、左缘入（左外侧竖列）
            e_out, e_in = 'L', 'L'
        edge_use.setdefault((t['src'], e_out), []).append(t['ssid'])
        edge_use.setdefault((t['dst'], e_in), []).append(t['ssid'])
    for t in self_:
        edge_use.setdefault((t['src'], 'R'), []).append(t['ssid'])
        edge_use.setdefault((t['src'], 'B' if vert else 'T'), []).append(t['ssid'])

    # Phase B：锚坐标分配——每缘注册序 k/(N+1) 等分（C6 由构造保证）
    anchor_xy = {}   # (sid, edge, tid) -> (tfrac, x, y)
    for (sid, edge), tids in edge_use.items():
        x1, y1, w1, h1 = states[sid]
        N = len(tids)
        for k, tid in enumerate(tids, start=1):
            tf = k / (N + 1.0)
            if edge == 'R':
                anchor_xy[(sid, edge, tid)] = (tf, x1 + w1, round(y1 + h1 * tf, 4))
            elif edge == 'L':
                anchor_xy[(sid, edge, tid)] = (tf, x1, round(y1 + h1 * tf, 4))
            elif edge == 'T':
                anchor_xy[(sid, edge, tid)] = (tf, round(x1 + w1 * tf, 4), y1)
            else:
                anchor_xy[(sid, edge, tid)] = (tf, round(x1 + w1 * tf, 4), y1 + h1)

    def A(sid, edge, tid):
        return anchor_xy[(sid, edge, tid)]

    out_trans = {}
    exceptions = set()
    lw = lambda t: float(lw_ov.get(t['ssid'], max(t['lbl_w'], 148)))
    lbx = float(policy['label_inbound_x'])

    def take(n):
        ids = []
        while len(ids) < n:
            if nid[0] not in reserved:
                ids.append(nid[0])
            nid[0] += 1
        return ids

    # --- 默认转移 ---
    for t in default:
        d = t['dst']
        x1, y1, w1, h1 = states[d]
        ax = x1 + w1 / 2.0
        e = {'src_none': True,
             'src_int': [UP[0], UP[1], UP[2], 0.0, round(ax, 4), round(y1 - 40.0, 4), 0.0, 0.0],
             'dst_int': state_code('T', 0.5, ax, y1),
             'mid': [ax, y1 - 20.0], 'limits': bb((ax, y1 - 40.0), (ax, y1))}
        if t['label']:
            e['label'] = [lbx, round(y1 - 60.0, 4), lw(t), 30.0]
        out_trans[t['ssid']] = e

    # --- 扇出（分派）：a 底缘 k/(n+1) → b 顶缘同 x ---
    for s, d, ts in fanout:
        n = len(ts)
        x1, y1, w1, h1 = states[s]
        x2, y2, w2, h2 = states[d]
        for i, t in enumerate(sorted(ts, key=lambda v: int(v['ssid']))):
            k = i + 1
            ax = round(x1 + w1 * k / (n + 1.0), 4)
            e = {'src_int': state_code('B', k / (n + 1.0), ax, y1 + h1),
                 'dst_int': state_code('T', k / (n + 1.0), ax, y2),
                 'mid': [ax, (y1 + h1 + y2) / 2.0],
                 'limits': bb((ax, y1 + h1), (ax, y2))}
            if t['label']:
                fo = policy['fanout']
                e['label'] = [lbx, round(float(fo['corridor_top0'] + fo['corridor_pitch'] * i), 4), lw(t), 30.0]
                exceptions.add(t['ssid'])
            out_trans[t['ssid']] = e

    # --- 走廊域（正坐标互不重叠）：自环走廊（态右侧/底部）→ cross 底部走廊行（其下 40px 起）---
    max_bottom = max(r[1] + r[3] for r in states.values())
    n_self = len(self_)
    self_y0 = float(policy['self']['corridor_y0'])
    cross_y0 = max(max_bottom + 90.0,
                   self_y0 + n_self * float(policy['self']['corridor_dy']) + 40.0)

    # --- 自环（缺口③）：R 缘出 → 态专属右竖列（底缘右端推进）→ 态专属底走廊行 → 底缘回入 ---
    self_by_state = {}
    for t in self_:
        self_by_state.setdefault(t['src'], []).append(t)
    sc = policy['self']
    for s, ts in self_by_state.items():
        n = len(ts)
        x1, y1, w1, h1 = states[s]
        ids_j = take(3 * n); ids_t = take(3 * n)
        for i, t in enumerate(sorted(ts, key=lambda v: int(v['ssid']))):
            tf_o, ax_o, ay_o = A(s, 'R', t['ssid'])
            tf_i, ax_i, ay_i = A(s, 'B', t['ssid'])
            x_cor = round(x1 + w1 + float(sc['corridor_dx']) * (i + 1), 4)   # 态右缘右侧推进
            y_cor = round(max_bottom + 60.0 + float(sc['corridor_dy']) * i, 4)  # 全局底部域（态间不共列共行冲突由 dx/dy 错开）
            j1 = (x_cor, ay_o)
            j2 = (x_cor, y_cor)
            j3 = (ax_i, y_cor)
            seg0 = (state_code('R', tf_o, x1 + w1, ay_o),
                    rim_code(LEFT, j1[0] - JR, j1[1]),
                    ((x1 + w1 + j1[0] - JR) / 2.0, ay_o), bb((x1 + w1, ay_o), (j1[0] - JR, j1[1])))
            seg1 = (rim_code(DOWN, j1[0], j1[1] + JR),
                    rim_code(UP, j2[0], j2[1] - JR),
                    (j1[0], (j1[1] + JR + j2[1] - JR) / 2.0), bb((j1[0], j1[1] + JR), (j2[0], j2[1] - JR)))
            seg2 = (rim_code(LEFT, j2[0] - JR, j2[1]),
                    rim_code(RIGHT, j3[0] + JR, j3[1]),
                    ((j2[0] - JR + j3[0] + JR) / 2.0, j2[1]), bb((j2[0] - JR, j2[1]), (j3[0] + JR, j3[1])))
            seg3 = (rim_code(UP, j3[0], j3[1] - JR),
                    state_code('B' if vert else 'T', tf_i, ax_i, ay_i),
                    (j3[0], (j3[1] - JR + ay_i) / 2.0), bb((j3[0], j3[1] - JR), (ax_i, ay_i)))
            e = {'chain': True, 'src_int': seg0[0],
                 'jids': ids_j[3 * i:3 * i + 3], 'jpos': [list(j1), list(j2), list(j3)],
                 'tids2': ids_t[3 * i:3 * i + 3], 'dst_state': int(s),
                 'segs': [seg0, seg1, seg2, seg3]}
            if t['label']:
                e['label'] = [lbx, round(ay_o - 15.0, 4), lw(t), 30.0]
                exceptions.add(t['ssid'])
            out_trans[t['ssid']] = e

    # --- 跨态车道制（缺口①②）：统一 2 结点 3 段模板；车道/走廊全正坐标 ---
    cross_by_pair = {}
    for t in cross:
        cross_by_pair.setdefault((t['src'], t['dst']), []).append(t)
    pair_idx = 0
    for (s, d), ts in sorted(cross_by_pair.items()):
        n = len(ts)
        x1, y1, w1, h1 = states[s]
        x2, y2, w2, h2 = states[d]
        ids_j = take(2 * n); ids_t = take(2 * n)
        for i, t in enumerate(sorted(ts, key=lambda v: int(v['ssid']))):
            direction = edge_dir[t['ssid']]
            if direction == 'h':
                # 同行：先判 src→dst 路径是否横穿中间态框（单行带隔态边）
                right = st_x[s] < st_x[d]
                x_lo, x_hi = (x1 + w1, x2) if right else (x2 + w2, x1)
                blocked = any(sid2 not in (s, d) and x_lo < states[sid2][0] and states[sid2][0] + states[sid2][2] < x_hi
                              for sid2 in states)
                if blocked:
                    # 隔态边 → 走底部走廊（2 结点：底缘出→走廊行→底缘入）
                    # 锚位追加：入 (sid,'B') 域尾并按新域 N 反算等分坐标（Phase B 补遗）
                    edge_use.setdefault((s, 'B'), []).append(t['ssid'])
                    edge_use.setdefault((d, 'B'), []).append(t['ssid'])
                    for sid2 in (s, d):
                        tids_b = edge_use[(sid2, 'B')]
                        N_b = len(tids_b)
                        x2b, y2b, w2b, h2b = states[sid2]
                        for kb, tid_b in enumerate(tids_b, start=1):
                            anchor_xy[(sid2, 'B', tid_b)] = (
                                kb / (N_b + 1.0), round(x2b + w2b * kb / (N_b + 1.0), 4), y2b + h2b)
                    tf_a, xa_, _ = A(s, 'B', t['ssid'])
                    tf_b, xb_, _ = A(d, 'B', t['ssid'])
                    y_cor = round(cross_y0 + 60.0 * pair_idx + 20.0, 4)
                    j1, j2 = (xa_, y_cor), (xb_, y_cor)
                    seg0 = (state_code('B', tf_a, xa_, y1 + h1),
                            rim_code(DOWN, xa_, y_cor - JR),
                            (xa_, (y1 + h1 + y_cor - JR) / 2.0), bb((xa_, y1 + h1), (xa_, y_cor - JR)))
                    seg1 = (rim_code(UP, xa_, y_cor - JR),
                            rim_code(DOWN, xb_, y_cor - JR),
                            ((xa_ + xb_) / 2.0, y_cor), bb((xa_, y_cor), (xb_, y_cor)))
                    seg2 = (rim_code(UP, xb_, y_cor - JR),
                            state_code('B', tf_b, xb_, y2 + h2),
                            (xb_, (y_cor - JR + y2 + h2) / 2.0), bb((xb_, y_cor - JR), (xb_, y2 + h2)))
                    e = {'chain': True, 'src_int': seg0[0],
                         'jids': ids_j[2 * i:2 * i + 2], 'jpos': [list(j1), list(j2)],
                         'tids2': ids_t[2 * i:2 * i + 2], 'dst_state': int(d),
                         'segs': [seg0, seg1, seg2]}
                    if t['label']:
                        e['label'] = [lbx, round(y_cor - 36.0, 4), lw(t), 30.0]
                        exceptions.add(t['ssid'])
                    out_trans[t['ssid']] = e
                    continue
                tf_a, _, ya_ = A(s, 'R' if right else 'L', t['ssid'])
                tf_b, _, yb_ = A(d, 'L' if right else 'R', t['ssid'])
                ax_s = x1 + w1 if right else x1
                ax_d = x2 if right else x2 + w2
                lane = round((x1 + w1 + x2) / 2.0 + 26.0 * pair_idx, 4)
                j1, j2 = (lane, ya_), (lane, yb_)
                if right:
                    seg0 = (state_code('R', tf_a, ax_s, ya_), rim_code(LEFT, j1[0] - JR, j1[1]),
                            ((ax_s + j1[0] - JR) / 2.0, ya_), bb((ax_s, ya_), (j1[0] - JR, ya_)))
                    seg1 = ((rim_code(UP, j1[0], j1[1] - JR), rim_code(DOWN, j2[0], j2[1] + JR),
                             (j1[0], (j1[1] - JR + j2[1] + JR) / 2.0), bb((j1[0], j1[1] - JR), (j2[0], j2[1] + JR)))
                            if ya_ > yb_ else
                            (rim_code(DOWN, j1[0], j1[1] + JR), rim_code(UP, j2[0], j2[1] - JR),
                             (j1[0], (j1[1] + JR + j2[1] - JR) / 2.0), bb((j1[0], j1[1] + JR), (j2[0], j2[1] - JR))))
                    seg2 = (rim_code(RIGHT, j2[0] + JR, j2[1]), state_code('L', tf_b, ax_d, yb_),
                            ((j2[0] + JR + ax_d) / 2.0, yb_), bb((j2[0] + JR, yb_), (ax_d, yb_)))
                else:
                    seg0 = (state_code('L', tf_a, ax_s, ya_), rim_code(RIGHT, j1[0] + JR, j1[1]),
                            ((ax_s + j1[0] + JR) / 2.0, ya_), bb((ax_s, ya_), (j1[0] + JR, ya_)))
                    seg1 = ((rim_code(UP, j1[0], j1[1] - JR), rim_code(DOWN, j2[0], j2[1] + JR),
                             (j1[0], (j1[1] - JR + j2[1] + JR) / 2.0), bb((j1[0], j1[1] - JR), (j2[0], j2[1] + JR)))
                            if ya_ > yb_ else
                            (rim_code(DOWN, j1[0], j1[1] + JR), rim_code(UP, j2[0], j2[1] - JR),
                             (j1[0], (j1[1] + JR + j2[1] - JR) / 2.0), bb((j1[0], j1[1] + JR), (j2[0], j2[1] - JR))))
                    seg2 = (rim_code(LEFT, j2[0] - JR, j2[1]), state_code('R', tf_b, ax_d, yb_),
                            ((j2[0] - JR + ax_d) / 2.0, yb_), bb((j2[0] - JR, yb_), (ax_d, yb_)))
                y_lbl = min(ya_, yb_)
            elif direction == 'v_down':
                # 下行：src 底缘 → 底部走廊行（pair 递增 60）→ dst 顶缘
                tf_a, xa_, _ = A(s, 'B', t['ssid'])
                tf_b, xb_, _ = A(d, 'T', t['ssid'])
                y_cor = round(cross_y0 + 60.0 * pair_idx, 4)
                j1, j2 = (xa_, y_cor), (xb_, y_cor)
                seg0 = (state_code('B', tf_a, xa_, y1 + h1),
                        rim_code(DOWN, xa_, y_cor - JR),
                        (xa_, (y1 + h1 + y_cor - JR) / 2.0), bb((xa_, y1 + h1), (xa_, y_cor - JR)))
                seg1 = (rim_code(UP, xa_, y_cor - JR),
                        rim_code(DOWN, xb_, y_cor - JR),
                        ((xa_ + xb_) / 2.0, y_cor), bb((xa_, y_cor), (xb_, y_cor)))
                seg2 = (rim_code(DOWN, xb_, y_cor - JR),
                        state_code('T', tf_b, xb_, y2),
                        (xb_, (y_cor - JR + y2) / 2.0), bb((xb_, y_cor - JR), (xb_, y2)))
                y_lbl = y_cor
            else:
                # 上行回边：src 左缘 → 左侧正坐标列 → dst 左缘
                # 上行竖直段缘码（缺口②实测口径）：j1 端线向上走→上缘 [1 0 -1]@y-7；
                # j2 端线自下来→下缘 [3 0 1]@y+7
                tf_a, _, ya_ = A(s, 'L', t['ssid'])
                tf_b, _, yb_ = A(d, 'L', t['ssid'])
                x_left = min(x1, x2)
                lane = round(max(40.0, x_left - 40.0 - 26.0 * pair_idx), 4)
                j1, j2 = (lane, ya_), (lane, yb_)
                seg0 = (state_code('L', tf_a, x1, ya_),
                        rim_code(RIGHT, j1[0] + JR, j1[1]),
                        ((x1 + j1[0] + JR) / 2.0, ya_), bb((x1, ya_), (j1[0] + JR, ya_)))
                seg1 = (rim_code(UP, j1[0], j1[1] - JR),
                        rim_code(DOWN, j2[0], j2[1] + JR),
                        (j1[0], (j1[1] - JR + j2[1] + JR) / 2.0), bb((j1[0], j1[1] - JR), (j2[0], j2[1] + JR)))
                seg2 = (rim_code(RIGHT, j2[0] + JR, j2[1]),
                        state_code('L', tf_b, x2, yb_),
                        ((j2[0] + JR + x2) / 2.0, yb_), bb((j2[0] + JR, yb_), (x2, yb_)))
                y_lbl = min(ya_, yb_)
            e = {'chain': True, 'src_int': seg0[0],
                 'jids': ids_j[2 * i:2 * i + 2], 'jpos': [list(j1), list(j2)],
                 'tids2': ids_t[2 * i:2 * i + 2], 'dst_state': int(d),
                 'segs': [seg0, seg1, seg2]}
            if t['label']:
                e['label'] = [lbx, round(y_lbl - 36.0, 4), lw(t), 30.0]
                exceptions.add(t['ssid'])
            out_trans[t['ssid']] = e
        pair_idx += 1

    return {'states': states, 'trans': out_trans, 'maxid': nid[0] + 20,
            'exceptions': sorted(exceptions), 'chart_states_order': sids}

def y1_h(s, states):
    r = states[s]; return r[1] + r[3]

def _edge_anchor_count(states0, s, d, trans):
    """状态 s 的最大单边锚数（粗略：出边+入边总数）"""
    return sum(1 for t in trans if t['src'] == s or t['dst'] == s)

# ---------------- golden 自检 ----------------
def selftest(golden_path, now_path, ignore_ids=False):
    with open(golden_path, encoding='utf-8') as f: g = json.load(f)
    with open(now_path, encoding='utf-8') as f: c = json.load(f)
    diffs = []
    def norm(obj, path=''):
        if isinstance(obj, dict):
            return {k: norm(v, path + '/' + str(k)) for k, v in obj.items()
                    if not (ignore_ids and k in ('jids', 'tids2'))}
        if isinstance(obj, list):
            return [norm(v, path) for v in obj]
        if isinstance(obj, (int, float)) and not isinstance(obj, bool):
            return round(float(obj), 4)
        return obj
    for k in ('states', 'trans'):
        gk, ck = g.get(k, {}), c.get(k, {})
        for sid in sorted(set(gk) | set(ck), key=str):
            if sid not in gk: diffs.append('%s[%s] 仅在新表' % (k, sid))
            elif sid not in ck: diffs.append('%s[%s] 仅在 golden' % (k, sid))
            elif json.dumps(norm(gk[sid]), sort_keys=True) != json.dumps(norm(ck[sid]), sort_keys=True):
                diffs.append('%s[%s] 内容不同' % (k, sid))
    if diffs:
        print('SELFTEST_DIFF (%d):' % len(diffs))
        for d in diffs[:20]: print('  ', d)
        sys.exit(3)
    print('SELFTEST_OK: golden diff=0')

def main():
    if len(sys.argv) >= 2 and sys.argv[1] == '--selftest':
        ignore_ids = '--ignore-ids' in sys.argv
        selftest(sys.argv[2], sys.argv[3], ignore_ids=ignore_ids); return
    args = {'--chart': None, '--policy': None, '--out': None}
    pos = []
    i = 1
    while i < len(sys.argv):
        a = sys.argv[i]
        if a.startswith('--') and '=' in a:
            k, v = a.split('=', 1); args[k] = v
        else:
            pos.append(a)
        i += 1
    if not pos or not args['--chart'] or not args['--out']:
        print(__doc__); sys.exit(1)
    xml = read_chart_xml(pos[0], args['--chart'])
    pol = load_policy(args['--policy'])
    table = gen_table(xml, pol)
    os.makedirs(os.path.dirname(args['--out']) or '.', exist_ok=True)
    with open(args['--out'], 'w', encoding='utf-8') as f:
        json.dump(table, f, indent=1)
    print('GEN_OK: states=%d trans=%d maxid=%s exceptions=%d -> %s' % (
        len(table['states']), len(table['trans']), table['maxid'], len(table['exceptions']), args['--out']))

if __name__ == '__main__':
    main()
