#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
slx_layout.py — Simulink/Stateflow 画布布局与布线规范化（SKILL-LAY-001 / SKILL-LAY-002）
阶段 1（本脚本）：解包 .slx → 几何变换（块 Position / 线 Points / Stateflow 几何）→ 校验 → 重打包
仅改几何：块 Position、线 Points/Branch Points、状态 position、迁移 intersection/midPoint/dataLimits/labelPosition、
slide mode、状态名后空行（SKILL-LAY-002 §2.2-3 幂等动作）。
绝不触碰：模块参数、端口顺序、信号连接、labelString 代码字符、名称文本、[Content_Types].xml、configSet。
用法: python slx_layout.py <in.slx> <out.slx>

判据权威（UF-20260911-009，2026-09-11 落为条款）：
  本脚本的站内检查（verify_systems）是**快速预筛**，不是收敛判据。
  其布线判据对 OPTIONAL_ROUTES 有豁免（见下方全局表），判法**比 MATLAB 层宽**；
  同名规则的**唯一权威**是 scripts/verify_layout.m（非分支直连线：行差 >3px 须为方向改变
  ≤2 次的合法 L2；行差 ≤3px 须纯水平直线）。
  故：站内 [LAYOUT] VERIFY PASS **不代表** MATLAB 侧通过——据站内 PASS 判收敛会漏判
  MATLAB 侧回归（lock_ctrl 实测：站内全 PASS，MATLAB 判斜线 51→62，该轮方案被推翻、多花一轮）。
  收敛判据一律以 MATLAB 层为准；轮次归因须标注结论来自**哪一侧**检查器。
"""
import sys, os, zipfile, re
import xml.etree.ElementTree as ET

WORK_SCRIPTS_DIR = os.path.dirname(os.path.abspath(__file__))
# 技能 scripts 固定在 <工程根>/.claude/skills/slx-layout-optimizer/scripts/，上溯 4 级即工程根
#（运行形态：实体 skill 副本位于工作台根/.claude/skills/… → 上溯 4 级 = 工作台根，temp/ 落工作台；
#  主仓直跑时落主仓 temp/，仅供调试——工作台流程一律经副本身份运行）
# 工程根用冒号前缀变量，避免与局部 WORK 混淆
PROJECT_ROOT = os.path.abspath(os.path.join(WORK_SCRIPTS_DIR, '..', '..', '..', '..'))
TEMP_DIR = os.path.join(PROJECT_ROOT, 'temp')
# 过程文件（解包/工作目录）一律写到工程根 temp/，不污染技能 scripts/（只保留可复用工程文件）
WORK = os.path.join(TEMP_DIR, f'_work_layout_{os.getpid()}')

# ---------------------------------------------------------------------------
# 端口偏移规则（ports.json 实测，随块移动不变；子系统/图表按公式 h/(2n) 间距）
# ---------------------------------------------------------------------------
PORT_OFF = {
    'Inport':    ([], [7]),
    'Outport':   ([7], []),
    'Constant':  ([], [7]),
    'Logic':     ([10, 30], [20]),
    'Switch':    ([10, 30, 50], [30]),
    'From':      ([], [10]),
    'Goto':      ([10], []),
    'Demux':     ([20], [20]),
    'Terminator':([9], []),
}

# ---------------------------------------------------------------------------
# R-01 端口卡就近：端口卡到其【直接连接块】的最大曼哈顿净距（px）
# ---------------------------------------------------------------------------
# 2026-09-14 补缺（pwr_mgr 目检发现）：此前两侧校验器对端口卡只有"≥40px 下限"，
# 无任何上限 —— PwrMgmt 画布 6 张 Outport 卡距其驱动子系统 353~813px 一路
# 报 PASS / audit OVERALL true。R-01 正文虽写"优先就近、不默认全局最右大列"，
# 但缺可判定量化口径，故校验层无从实现。
#
# 取值依据（2026-09-14 实测分布，曼哈顿净距）：
#   正常"端口列↔块"呼吸间距 = 55~186px（根层 150 / 接口外壳 60~120 /
#   数据层包装画布 140~186）；缺陷态 = 353~813px。取 240 使两侧各留 ≥54px 余量。
# 项目可在 tools/bcm_layout.py 顶部以 `PORT_NEAR_MAX = <float>` 覆盖。
PORT_NEAR_MAX = 240.0

# ---------------------------------------------------------------------------
# 穿块/穿标签判据：线段与「块 ∪ 标签」矩形的最小交叠长度（px）
# ---------------------------------------------------------------------------
# 2026-09-14 起判据为**有向交叠**（穿过即命中），块与标签**一律零豁免**。
# 旧实现用"整段落在矩形内"（containment）：既能漏掉最常见、视觉最恶劣的"横穿"
# 形态（实测 pwr_mgr 全模型 27 段穿标签 + 1 段穿块全部静默通过），
# 又曾被一条只写给**块体**的 strict-inside 豁免（"长水平段掠过块体不计穿块"）
# 连带豁免了标签——而标签侧规则从未给过任何豁免。该豁免条款已由用户裁定删除。
# 阈值取 1px：滤掉浮点噪声与端口处的贴边接触，不放行任何真实交叠。
CROSS_MIN_OVERLAP = 1.0

def sub_offsets(nin, nout, h):
    """子系统/图表（多端口图标块）：端口行 = 引擎实测均匀分布公式（实测确证）：
    pitch = round5(h/n)，margin = (h - pitch·(n-1))/2 —— 旧式 h/(2n) 等分（margin=pitch/2）
    仅作退化兜底（pitch·(n-1) > h 时）。BCM_LightCtrl_Rebuild 适配替换。"""
    def rows(n):
        if n == 0:
            return []
        p = h / n
        pitch = round(round(p / 5.0) * 5)   # round5
        if pitch * (n - 1) > h:
            pitch = p                       # 退化：达不到整 5 步距时回退实除
            margin = pitch / 2.0
            return [round(margin + i * pitch, 3) for i in range(n)]
        margin = (h - pitch * (n - 1)) / 2.0
        return [round(margin + i * pitch, 3) for i in range(n)]
    return (rows(nin), rows(nout))

# 实测端口偏移覆盖（ports.json 收敛）：{块名: (inOffsets, outOffsets)}
# 图表/子系统端口行由引擎重排决定（公式 ±2px），一律以实测值为准
MEASURED_OFFSETS = None
MEASURED_OFFSETS_FALLBACK = None  # 缺 PortCounts 块（如 Inport/Outport）兜底：键=(名, 宽, 高) 消歧
PORT_OFFSET_OVERRIDES = {}        # 显式覆盖：{(名, 宽, 高): (inOffs, outOffs)}——改尺寸块的公式偏移（实测为旧尺寸，禁用）

# 端口直连零容差（用户规则收紧）：端口→模块直连必须严格同行（dy==0）才走
# L0 单段直线；严禁任何容差——行差 ≠0 一律不归零（须挪块/调状态框尺寸对齐后重跑，见 _route 异常提示）。
# 旧 ROW_TOLERANCE=2px 已废除（曾因引擎图标噪声设 2px 容差，现用户规则要求零容差）。
ROW_TOLERANCE = 0.0

def load_measured_offsets(ports_json):
    """从 ports.json 读取所有块相对 y1 的端口行偏移（实测收敛值）"""
    import json as _json
    if not os.path.exists(ports_json):
        return {}
    with open(ports_json, encoding='utf-8') as f:
        d = _json.load(f)
    # MATLAB jsonencode 兼容：dict {"blocks": [...]} 或 数组 [{blocks: {...}}, ...]
    items = d.get('blocks', []) if isinstance(d, dict) else [e.get('blocks') for e in d if isinstance(e, dict)]
    out = {}
    name_map = {}
    for b in items:
        if not isinstance(b, dict) or 'path' not in b:
            continue
        p = b['position']
        y1 = p[1]
        bsize = (round(p[2] - p[0], 1), round(p[3] - p[1], 1))
        def offs(v):
            if not isinstance(v, list) or not v:
                return []
            # 处理 [x,y] 单端口 vs [[x1,y1],[x2,y2]] 多端口
            if isinstance(v[0], (int, float)):
                v = [v]
            return [round(x[1] - y1, 3) for x in v]
        name = b['path'].split('/')[-1].strip()
        in_off, out_off = offs(b['inports']), offs(b['outports'])
        # 同名块（如多个 ' SFunction '）按 (名, in数, out数) 键控，避免覆盖
        out[(name, len(in_off), len(out_off))] = (in_off, out_off)
        # 按 (名, 宽, 高) 兜底：供缺 PortCounts 的块（Inport/Outport）使用——端口数不可得时
        # 无法命中 (名,in数,out数) 键；同名块跨画布尺寸不同（根层 110x26 vs 外壳 20x18）时
        # 端口偏移不同（13 vs 9），必须以尺寸消歧（引擎修复，LiEffCtrl 实测）。
        # 单元④ 排雷：同名同尺寸多形态（如 'FrntMode' 在 shell59 是 Inport、
        # shell58 是 Outport——in/out 偏移值相反）——全量保留多形态，查询时按块类型选方向匹配。
        name_map.setdefault((name, bsize[0], bsize[1]), []).append((in_off, out_off))
    return out, name_map

# 实测标签度量覆盖（ports.json）：{叶子名: (文本宽, 文本高, NameLocation)}（文本尺寸与块位置无关）
LABEL_META = {}

def load_label_meta(ports_json):
    import json as _json
    if not os.path.exists(ports_json):
        return {}
    with open(ports_json, encoding='utf-8') as f:
        d = _json.load(f)
    items = d.get('blocks', []) if isinstance(d, dict) else [e.get('blocks') for e in d if isinstance(e, dict)]
    out = {}
    for b in items:
        if not isinstance(b, dict) or 'path' not in b:
            continue
        name = b['path'].split('/')[-1].strip()
        if 'label_w' in b and name not in out:
            out[name] = (b['label_w'], b['label_h'], b.get('name_location', 'bottom'))
    return out

def label_rect(blk):
    """块名称标签矩形：NameLocation 方位 + 实测/估算文本尺寸 + 4px 间距（§4 规则 5）"""
    nm = blk.elem.attrib.get('Name', '')
    m = LABEL_META.get(nm.strip())
    if m:
        tw, th, nl = m
    else:
        tw, th, nl = round(0.62 * 10 * len(nm)), 14, 'bottom'
    x1, y1, x2, y2 = blk.pos
    cx, cy = (x1 + x2) / 2.0, (y1 + y2) / 2.0
    if nl in ('bottom', 'inside-bottom'):
        return [cx - tw/2, y2 + 4, cx + tw/2, y2 + 4 + th]
    if nl in ('top', 'inside-top'):
        return [cx - tw/2, y1 - 4 - th, cx + tw/2, y1 - 4]
    if nl in ('left', 'inside-left'):
        return [x1 - 4 - th, cy - tw/2, x1 - 4, cy + tw/2]
    if nl in ('right', 'inside-right'):
        return [x2 + 4, cy - tw/2, x2 + 4 + th, cy + tw/2]
    return None

# ---------------------------------------------------------------------------
# XML 辅助
# ---------------------------------------------------------------------------
def get_p(blk, name):
    e = blk.find(f"P[@Name='{name}']")
    return e

def set_p(blk, name, text):
    e = blk.find(f"P[@Name='{name}']")
    if e is None:
        e = ET.SubElement(blk, 'P')
        e.set('Name', name)
    e.text = text

def parse_pos(s):
    m = re.match(r'\[([^\]]*)\]', s.strip())
    vals = [float(x) for x in re.split(r'[;,]\s*', m.group(1).strip()) if x.strip()]
    return vals

def fmt_pos(vals):
    return '[' + ', '.join(str(int(v)) if float(v).is_integer() else ('%.3f' % v).rstrip('0').rstrip('.') for v in vals) + ']'

def fmt_sf(vals):
    """Stateflow 图表 XML 数组：空格分隔（与 Simulink 块 Position 的逗号格式不同）"""
    return '[' + ' '.join(f'{v:g}' for v in vals) + ']'

def fmt_points(pts):
    """pts: list of (x,y) 相对偏移 → '[x, y; x, y]' 格式"""
    return '[' + '; '.join(f'{int(x) if float(x).is_integer() else x:g}, {int(y) if float(y).is_integer() else y:g}' for x, y in pts) + ']'

def manhattan_gap(a, b):
    """两矩形 [x1,y1,x2,y2] 的曼哈顿净距 = 水平间隙 + 垂直间隙（该轴向重叠记 0）。
    R-01 端口卡就近判据的度量（"端口卡要走多远才碰到它的连接块"）。"""
    dx = max(b[0] - a[2], a[0] - b[2], 0.0)
    dy = max(b[1] - a[3], a[1] - b[3], 0.0)
    return dx + dy

def seg_rect_overlap(p, q, r):
    """正交线段 (p,q) vs 矩形 r=[x1,y1,x2,y2] → 交叠长度（0 = 不相交或仅贴边）。
    判据为**有向交叠**（穿入又穿出即命中），不是"整段落在矩形内"的包含判据。
    2026-09-14：旧的包含判据只能抓到被矩形整个吞掉的短段，抓不到"线从中间横穿"
    ——而后者正是 SKILL-LAY-001 §4-2/§4-4/§4-6 明文禁止的形态。"""
    (x1, y1), (x2, y2) = p, q
    rx1, ry1, rx2, ry2 = r
    if abs(y1 - y2) < 0.5:                       # 水平段
        if not (ry1 < y1 < ry2):
            return 0.0
        return max(0.0, min(max(x1, x2), rx2) - max(min(x1, x2), rx1))
    if abs(x1 - x2) < 0.5:                       # 垂直段
        if not (rx1 < x1 < rx2):
            return 0.0
        return max(0.0, min(max(y1, y2), ry2) - max(min(y1, y2), ry1))
    return 0.0

def line_segments(line, cv):
    """Line 元素 → [(p, q)] 绝对坐标线段清单，**含任意层级的嵌套分支**。
    父线段自 Src 端口起按 Points 累积；分支段自父线末点起累积；末端有 Dst
    时并入目标端口点（重合不追加）。
    取代旧实现的两处覆盖漏洞：①受 BRANCH_POINTS 门控（未登记的源整条线不查）；
    ②`bdst is None → continue` 使嵌套子分支段整段漏检。"""
    srcp = get_p(line, 'Src')
    if srcp is None or not srcp.text:
        return []
    sp = cv.port_of(srcp.text)
    if sp is None:
        return []
    segs = []
    def walk(node, origin):
        cur = origin
        pts = get_p(node, 'Points')
        if pts is not None:
            vals = parse_pos(pts.text)
            for x, y in zip(vals[::2], vals[1::2]):
                nxt = (cur[0] + x, cur[1] + y)
                segs.append((cur, nxt))
                cur = nxt
        d = get_p(node, 'Dst')
        if d is not None and d.text:
            dp = cv.port_of(d.text)
            if dp is not None and dp != cur:
                segs.append((cur, dp))
        for br in node.findall('Branch'):
            walk(br, cur)
    walk(line, sp)
    return segs

def line_edges(line):
    """Line 元素 → [(src_ref, dst_ref)]，递归展开嵌套 Branch。
    分支段继承父线 Src（Simulink 分支语义）；无 Dst 的次级分支点只递归、不下边。
    与 verify_layout.m 的 PortConnectivity 取边法同义（两侧检查器口径必须一致）。"""
    s = get_p(line, 'Src')
    if s is None or not s.text:
        return []
    out = []
    def walk(node):
        d = get_p(node, 'Dst')
        if d is not None and d.text:
            out.append((s.text, d.text))
        for br in node.findall('Branch'):
            walk(br)
    walk(line)
    return out

# ---------------------------------------------------------------------------
# 画布模型：块 + 线
# ---------------------------------------------------------------------------
class Block:
    def __init__(self, sid, btype, elem, nin, nout, has_pc=True):
        self.sid = sid
        self.type = btype
        self.elem = elem
        self.nin, self.nout = nin, nout
        self.has_pc = has_pc  # XML 有无 PortCounts（缺时端口数不可信，实测按名兜底）
        self.pos = None       # 目标位置 [x1,y1,x2,y2]

    def port_offsets(self):
        h = self.pos[3] - self.pos[1]
        name = self.elem.attrib.get('Name', '').strip()
        if PORT_OFFSET_OVERRIDES:
            w = round(self.pos[2] - self.pos[0], 1)
            mo0 = PORT_OFFSET_OVERRIDES.get((name, w, h))
            if mo0 is not None:
                return mo0  # ：改尺寸块显式覆盖（优先于陈旧实测）
        if MEASURED_OFFSETS:
            w = round(self.pos[2] - self.pos[0], 1)
            h = round(self.pos[3] - self.pos[1], 1)
            mo = None
            if not self.has_pc and MEASURED_OFFSETS_FALLBACK:
                # 引擎缺陷修复（LiEffCtrl 4px 台阶归因）：无 PortCounts 块
                # （Inport/Outport）先按 (名, 宽, 高) 尺寸消歧——旧逻辑 (名,in数,out数) 优先，
                # 跨画布同名块（根层 DrvMod / 子系统卡 DrvMod / 外壳内 DrvMod）后写覆盖
                # 使偏移取自外壳实例（17 vs 13）→ 卡行线 4px 台阶/斜线。
                mo = MEASURED_OFFSETS_FALLBACK.get((name, w, h))
                # 同名同尺寸多形态（Inport/Outport 方向相反）：按块类型选方向匹配的形态；
                # 旧格式（直接元组）兼容不动。单元④ 排雷（FrntMode 跨壳异型）。
                if isinstance(mo, list) and mo and isinstance(mo[0], (tuple, list)):
                    for cand in mo:
                        if (self.type == 'Inport' and cand[1]) or (self.type == 'Outport' and cand[0]):
                            mo = cand
                            break
                    else:
                        mo = mo[0]
            if mo is None:
                mo = MEASURED_OFFSETS.get((name, self.nin, self.nout))
            if mo is None and MEASURED_OFFSETS_FALLBACK and self.has_pc:
                # 带 PortCounts 块（子系统/图表/外壳）兜底：尺寸消歧查询
                mo = MEASURED_OFFSETS_FALLBACK.get((name, w, h))
            if mo is not None:
                return mo
        if self.type == 'Logic':
            # 2 入 [10,30]；3 入 [10,30,50]（如 And/Or n=3；n 入缺省取前 n 个）
            nin = self.nin
            IN = [10, 30, 50, 70]
            return (IN[:nin] if nin <= len(IN) else sub_offsets(nin, self.nout, h)[0],
                    [20])
        if self.type in PORT_OFF:
            return PORT_OFF[self.type]
        if self.type == 'S-Function':
            # SF_LAYO通用 来自配置模块（tools/bcm_layout.py），键 (nin, nout) → (inOffs, outOffs)
            try:
                return SF_LAYOUTS[(self.nin, self.nout)]
            except KeyError:
                raise ValueError(f'no SF port layout for nin={self.nin} nout={self.nout}'
                                 f'（配置模块 SF_LAYO通用 未定义）')
        if self.type in ('SubSystem', 'BusSelector', 'UnitDelay',
                         'RelationalOperator', 'DataTypeConversion', 'Merge', 'DiscreteIntegrator',
                         'Mux'):
            # 多端口图标块（子系统/图表/BusSelector）与单端口图标块（UD/Rel/DTC）统一
            # 用引擎均匀分布公式兜底（BCM_LightCtrl_Rebuild 适配：原实现对
            # BusSelector/UD/Relational/DTC 无端口规则直接抛错，属引擎规则缺口）。
            return sub_offsets(self.nin, self.nout, h)
        raise ValueError(f'no port rule for {self.type}')

    def in_pos(self, k):
        off = self.port_offsets()[0][k]
        return (self.pos[0] - 15, self.pos[1] + off)

    def out_pos(self, k):
        off = self.port_offsets()[1][k]
        return (self.pos[2] + 5, self.pos[1] + off)

class Canvas:
    def __init__(self, xmlpath, branch_map=None, opt_routes=None, opt_branch_routes=None,
                 sub_branch_routes=None):
        self.tree = ET.parse(xmlpath)
        self.root = self.tree.getroot()
        self.branch_map = branch_map or {}
        self.opt_routes = opt_routes or {}
        self.opt_branch_routes = opt_branch_routes or {}
        self.sub_branch_routes = sub_branch_routes or {}
        self._sub_idx = {}  # 无 Dst 外层分支按出现顺序索引进位 SUB_BRANCH_ROUTES
        self.blocks = {}       # sid -> Block
        self.lines = []        # (Line elem, info)
        for b in self.root.findall('Block'):
            sid = b.attrib['SID']
            pc = b.find('PortCounts')
            if pc is not None:
                nin, nout = int(pc.attrib['in']), int(pc.attrib['out'])
            else:
                # 引擎规则缺口修复：部分基础块 XML 不携带 PortCounts（UnitDelay/
                # RelationalOperator/DataTypeConversion/Constant/Inport/Outport），端口数按类型
                # 推断（Simulink 语义固定），否则 in_pos/out_pos 索引越界（lc10 T1 崩溃）。
                bt = b.attrib['BlockType']
                if bt == 'RelationalOperator':
                    nin, nout = 2, 1
                elif bt in ('UnitDelay', 'DataTypeConversion', 'Abs', 'Sqrt', 'Sum'):
                    nin, nout = 1, 1
                elif bt in ('Constant', 'Ground'):
                    nin, nout = 0, 1
                elif bt == 'Inport':
                    nin, nout = 0, 1
                elif bt == 'Outport':
                    nin, nout = 1, 0
                else:
                    nin = nout = 0
            blk = Block(sid, b.attrib['BlockType'], b, nin, nout, has_pc=(pc is not None))
            pp = get_p(b, 'Position')
            if pp is not None:
                blk.pos = parse_pos(pp.text)
            self.blocks[sid] = blk
        for l in self.root.findall('Line'):
            self.lines.append(l)

    def apply_positions(self, layout):
        """layout: {sid: [x1,y1,x2,y2]}"""
        for sid, pos in layout.items():
            b = self.blocks[sid]
            b.pos = pos
            set_p(b.elem, 'Position', fmt_pos(pos))

    def port_of(self, sid_port):
        """'22#in:3' / '17#out:1' → (x, y) 绝对坐标"""
        sid, port = sid_port.split('#')
        b = self.blocks.get(sid)
        if b is None:
            return None
        kind, idx = port.split(':')
        idx = int(idx) - 1
        if kind == 'in':
            return b.in_pos(idx)
        return b.out_pos(idx)

    def _route_branch(self, bch, origin, src_text):
        """递归路由分支线（嵌套分支支持）：bdst 存在 → 从 origin 路由到目标端口；
        无 Dst 的分支为次级分支点 → 按本分支 Points（相对父末点）推进 origin，子分支递归。
        分支 Points 语义：相对所属父线的末点（父 Line 末点 / 父分支末点）。"""
        bdst = get_p(bch, 'Dst')
        bpts = get_p(bch, 'Points')
        if bdst is None:
            # 次级分支点：本分支 Points（相对父末点）推进 origin，子分支递归。
            # 扩展：SUB_BRANCH_ROUTES[src] 按出现顺序提供显式路由——
            # 父线末点移动后旧 Points 会错位（如 L3 外层分支 [-320,0] 相对旧父末点），须重写。
            idx = self._sub_idx.get(src_text, 0)
            self._sub_idx[src_text] = idx + 1
            sbr = self.sub_branch_routes.get(src_text)
            route = sbr[idx] if sbr and idx < len(sbr) else None
            if route is not None:
                if bpts is None:
                    bpts = ET.SubElement(bch, 'P')
                    bpts.set('Name', 'Points')
                bpts.text = fmt_points(route)
                origin = (origin[0] + route[-1][0], origin[1] + route[-1][1])
            elif bpts is not None:
                seq = parse_pos(bpts.text)
                origin = (origin[0] + seq[-2], origin[1] + seq[-1])
            for sub in bch.findall('Branch'):
                self._route_branch(sub, origin, src_text)
            return
        dpos = self.port_of(bdst.text)
        if dpos is None:
            return
        # 分支线路由按实测端口计算 L3（垂直段在分支点列 + 水平段，末点=端口）——绝不写对角单点
        bdx = dpos[0] - origin[0]
        bdy = dpos[1] - origin[1]
        brt = self.opt_branch_routes.get((src_text, bdst.text))
        if brt is not None:
            # 显式分支路由（3 点 H-V-H：水平到沟槽列 → 垂直到目标行 → 长水平末段，末点在目标行）
            pts_txt = fmt_points(brt)
        elif bdy == 0:
            pts_txt = fmt_points([(bdx, 0)])
        elif abs(bdy) >= 30:
            # 垂直段足够长：末段锚点 B 模式（水平末段 ≥40px，末点在目标行，加载不吸收）
            pts_txt = fmt_points([(0, bdy), (bdx, 0)])
        elif bdx != 0:
            pts_txt = fmt_points([(0, bdy), (bdx, 0)])
        else:
            raise ValueError(f'cannot route branch {src_text}->{bdst.text} dx={bdx} dy={bdy}')
        if bpts is None:
            bpts = ET.SubElement(bch, 'P')
            bpts.set('Name', 'Points')
        bpts.text = pts_txt

    def rewrite_lines(self):
        """逐线重写 Points：源端口→(存点序列)→目标端口，全部正交"""
        for line in self.lines:
            src = get_p(line, 'Src')
            dst = get_p(line, 'Dst')
            if src is None:
                continue  # 无 Src 的线不动（本模型不存在）
            src_pos = self.port_of(src.text)
            if src_pos is None:
                continue
            branches = line.findall('Branch')
            if branches:
                # 有分支：父线到分支点（由设计表给定），分支点到各 Dst
                br = self.branch_map.get(src.text)
                if br is None:
                    continue
                # 扩展：BRANCH_POINTS 值可为 (分支点, 显式父线路由)——绕障碍（如 ScnState 大块）
                # 时父线须走 H-V-H 走廊，单点 [(dx,dy)] 会写出对角段；无显式路由时退化为单点（旧行为）
                if isinstance(br, tuple) and len(br) == 2 and isinstance(br[0], (tuple, list)):
                    bp, route = br
                    set_p(line, 'Points', fmt_points(route))
                else:
                    bp = br
                    set_p(line, 'Points', fmt_points([(bp[0] - src_pos[0], bp[1] - src_pos[1])]))
                # 移除父线 Dst（分支线父线无 Dst）
                if dst is not None:
                    line.remove(dst)
                for bch in branches:
                    self._route_branch(bch, bp, src.text)
                continue
            if dst is None:
                continue
            dpos = self.port_of(dst.text)
            if dpos is None:
                continue
            dx = dpos[0] - src_pos[0]
            dy = dpos[1] - src_pos[1]
            pts_elem = get_p(line, 'Points')
            opt = self.opt_routes.get((src.text, dst.text))
            if opt is not None:
                # 显式路由（标签一体化让行等）：覆盖零存点逻辑
                set_p(line, 'Points', fmt_points(opt))
            elif dy == 0:
                # L0 单段直线（零容差，用户规则）：端口行严格相等才归零零存点。
                # 旧实现用 ROW_TOLERANCE=2px 把 ±2px 行差也归零（打锯齿的成因），已废除。
                if pts_elem is not None:
                    line.remove(pts_elem)
            elif abs(dx) >= 8:
                # L3 双点显式路由：源端垂直台阶 + 末段水平，末点=目标端口。
                # 注意：此形态仅作显式绕行兜底（非端口直连）——端口直连行差≠0 必须先挪块/调
                # 状态框尺寸对齐（dy 归 0）再走 L0，严禁以 L3 台阶掩盖端口错位。
                set_p(line, 'Points', fmt_points([(0, dy), (dx, 0)]))
            else:
                raise ValueError(
                    f'cannot route {src.text}->{dst.text} dx={dx} dy={dy} '
                    f'（端口直连零容差：须调整源/目标块 Position 或状态框尺寸使 dy==0 后重跑）')

# ---------------------------------------------------------------------------
# 布局数据：由 --config 指向的项目数据模块（tools/bcm_layout.py）注入
#   CANVAS_LAYO通用 / BRANCH_POINTS / OPTIONAL_ROUTES / OPTIONAL_BRANCH_ROUTES / CHARTS / SF_LAYOUTS
# 引擎仅消费这些全局，不内嵌任何模型数据（硬编码去耦重构）
# ---------------------------------------------------------------------------
CANVAS_LAYO通用 = []
BRANCH_POINTS = {}
OPTIONAL_ROUTES = {}
OPTIONAL_BRANCH_ROUTES = {}
SUB_BRANCH_ROUTES = {}  # {父线 Src: [次级分支点路由...]}——无 Dst 外层分支的 Points 重写（按出现顺序索引）
PORT_OFFSET_OVERRIDES = {}  # {(名, 宽, 高): (inOffs, outOffs)}——改尺寸块显式公式偏移
CHARTS = []
SF_LAYO通用 = {}
LAYOUT_UNITS = []  # (key, xmlpath, 模型树路径, 说明)——逐层执行单元寻址（--only=）
CHART_EXCEPTIONS = {}  # {chart_id: {trans_ssid}}——已登记的结构例外（不可达几何豁免，报告记录+人工评审；增）

def load_config(config_path):
    """加载项目数据模块（importlib），注入引擎全局。config_path 相对工程根解析。"""
    import importlib.util
    global CANVAS_LAYOUTS, BRANCH_POINTS, OPTIONAL_ROUTES, OPTIONAL_BRANCH_ROUTES, SUB_BRANCH_ROUTES, PORT_OFFSET_OVERRIDES, CHARTS, SF_LAYOUTS, LAYOUT_UNITS, CHART_EXCEPTIONS, PORT_NEAR_MAX
    full = os.path.abspath(config_path)
    if not os.path.exists(full):
        raise FileNotFoundError(
            f'布局配置不存在: {full}\n'
            f'（用法: slx_layout.py <in.slx> <out.slx> --config=<布局数据表.py>）')
    spec = importlib.util.spec_from_file_location('layout_config', full)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    for name in ('CANVAS_LAYOUTS', 'BRANCH_POINTS', 'OPTIONAL_ROUTES',
                 'OPTIONAL_BRANCH_ROUTES', 'SUB_BRANCH_ROUTES', 'PORT_OFFSET_OVERRIDES',
                 'CHARTS', 'SF_LAYOUTS', 'LAYOUT_UNITS'):
        if not hasattr(mod, name):
            raise AttributeError(f'配置模块缺 {name}: {full}')
    CANVAS_LAYO通用 = mod.CANVAS_LAYOUTS
    BRANCH_POINTS = mod.BRANCH_POINTS
    OPTIONAL_ROUTES = mod.OPTIONAL_ROUTES
    OPTIONAL_BRANCH_ROUTES = mod.OPTIONAL_BRANCH_ROUTES
    SUB_BRANCH_ROUTES = mod.SUB_BRANCH_ROUTES
    PORT_OFFSET_OVERRIDES = mod.PORT_OFFSET_OVERRIDES
    CHARTS = mod.CHARTS
    SF_LAYO通用 = mod.SF_LAYOUTS
    LAYOUT_UNITS = mod.LAYOUT_UNITS
    CHART_EXCEPTIONS = getattr(mod, 'CHART_EXCEPTIONS', {})
    PORT_NEAR_MAX = float(getattr(mod, 'PORT_NEAR_MAX', 240.0))
    print(f'布局配置加载: {full}（画布 {len(CANVAS_LAYOUTS)}、图表 {len(CHARTS)}、单元 {len(LAYOUT_UNITS)}、例外 {len(CHART_EXCEPTIONS)}、端口就近上限 {PORT_NEAR_MAX:g}px）')

def only_units(only):
    """--only=<key[,key...]> → xmlpath 白名单（set）；None=全量。未知 key 报错退出。"""
    import sys
    if not only:
        return None
    keys = {k.strip() for k in only.split(',') if k.strip()}
    known = {u[0]: u[1] for u in LAYOUT_UNITS}
    miss = keys - set(known)
    if miss:
        print('未知单元 key: ' + ', '.join(sorted(miss)))
        print('可用单元: ' + ', '.join(sorted(known)))
        sys.exit(1)
    print('逐单元模式(--only): ' + ', '.join(sorted(keys)))
    return {known[k] for k in keys}

def apply_systems(workdir, only=None):
    for xmlpath, layout in CANVAS_LAYOUTS:
        if only is not None and xmlpath not in only:
            continue
        full = os.path.join(workdir, xmlpath)
        cv = Canvas(full, branch_map=BRANCH_POINTS,  # 去除 'system_11' 遗留硬编码：分支表配置门控，全局生效
                    opt_routes=OPTIONAL_ROUTES,
                    opt_branch_routes=OPTIONAL_BRANCH_ROUTES,
                    sub_branch_routes=SUB_BRANCH_ROUTES)
        cv.apply_positions(layout)
        cv.rewrite_lines()
        cv.tree.write(full, encoding='utf-8', xml_declaration=True)
        print(f'  变换 {xmlpath}')

# ---------------------------------------------------------------------------
# Stateflow 图表（SKILL-LAY-002）
# ---------------------------------------------------------------------------
def insert_title_gap(label):
    """SKILL-LAY-002 §2.2-3：状态名后插入空行（幂等；空行不产生代码）"""
    lines = label.split('\n')
    if len(lines) >= 2 and lines[1] != '':
        return '\n'.join(lines[:1] + [''] + lines[1:])
    return label

def fmt_int8(vals):
    return '[' + ' '.join(f'{v:g}' for v in vals) + ']'

def rewrite_chart(xmlpath, states, trans, junctions=None, maxid=None, new_trans=None):
    """states: {SSID: [x1,y1,w,h]}  trans: {SSID: dict(...)}  junctions: {tid: {j,jid,tid2}}  maxid: highWaterMark
    折线注入（SKILL-LAY-002 §3.3，结点 1-3 个）：
      - 旧式 fold=True（单结点）：junctions[ssid] = {j,jid,tid2}
      - 通用链 chain=True（扩展，n 结点）：t = dict(chain=True, jpos=[...n 个圆心],
        jids=[...n], tids2=[...n 个拆分 transition SSID], dst_state=...,
        segs=[(src8, jdst8, mid, limits), (jsrc8, jdst8, mid, limits), ..., (jsrc8, dst8, mid, limits)] 共 n+1 段，
        label=[x,y,w,h] 可选)。junction 端 intersection 由设计脚本预计算（含方向码）。
    subviewer 从 chart_<id>.xml 文件名推导（修正：旧实现硬编码 '39'，对其它 chart 错误）。
    """
    import re
    m = re.search(r'chart_(\d+)\.xml$', xmlpath)
    subviewer = m.group(1) if m else None
    tree = ET.parse(xmlpath)
    root = tree.getroot()
    for st in root.iter('state'):
        ssid = st.attrib['SSID']
        if ssid in states:
            set_p(st, 'position', fmt_sf(states[ssid]))
            lp = get_p(st, 'labelString')
            if lp is not None and lp.text:
                set_p(st, 'labelString', insert_title_gap(lp.text))

    Children = root.find('Children')
    if Children is None:
        Children = ET.SubElement(root, 'Children')

    # rewrite 非幂等修复：重复重跑（如单元③修复轮）时，上版注入的 junction 与
    # 拆分 transition 残留在 Children——新旧并存（d=0.0 重合对 / SSID 重复 / 几何错位）。
    # 清除规则：全部旧 junction + "非主键转移中引用旧 junction 的拆分 transition"
    # （主键转移 = 原始 26 条，SSID ∈ trans，保留由下述循环更新）。
    jun_ids = set()
    for j_old in list(Children.iter('junction')):
        jun_ids.add(j_old.attrib['SSID'])
        Children.remove(j_old)
    for tr_old in list(Children.iter('transition')):
        if tr_old.attrib.get('SSID') in trans or tr_old.attrib.get('SSID') in (new_trans or {}):
            continue
        refs = []
        for s in list(tr_old):
            if s.tag in ('src', 'dst'):
                ssid_p = get_p(s, 'SSID')
                if ssid_p is not None:
                    refs.append(ssid_p.text)
        if any(r in jun_ids for r in refs):
            Children.remove(tr_old)

    def make_p(parent, name, text):
        p = ET.SubElement(parent, 'P'); p.set('Name', name); p.text = text

    def make_junction(jid, jpos):
        junc = ET.SubElement(Children, 'junction', {'SSID': str(jid)})
        make_p(junc, 'position', '[%g %g 7]' % (jpos[0], jpos[1]))
        if subviewer:
            make_p(junc, 'subviewer', subviewer)
        make_p(junc, 'type', 'CONNECTIVE_JUNCTION')

    def make_split_tran(tid2, jsrc, jsrc_int, jdst, jdst_int, mid, limits):
        t2 = ET.SubElement(Children, 'transition', {'SSID': str(tid2)})
        make_p(t2, 'fontSize', '12')
        s2 = ET.SubElement(t2, 'src'); make_p(s2, 'SSID', str(jsrc))
        make_p(s2, 'intersection', fmt_int8(jsrc_int))
        d2 = ET.SubElement(t2, 'dst'); make_p(d2, 'SSID', str(jdst))
        make_p(d2, 'intersection', fmt_int8(jdst_int))
        make_p(t2, 'midPoint', fmt_sf([mid[0], mid[1]]))
        make_p(t2, 'dataLimits', fmt_sf(limits))
        if subviewer:
            make_p(t2, 'subviewer', subviewer)
        sl2 = ET.SubElement(t2, 'slide'); make_p(sl2, 'sticky', 'BOTH_STICK')

    # new_trans：全新 transition 元素（方案 A 级联链 fallthrough 边专用，扩展）
    # {新SSID: dict(src_sid, dst_sid, src_int, dst_int, mid, limits, label?, eo?)}
    for tid, ncfg in (new_trans or {}).items():
        t2 = ET.SubElement(Children, 'transition', {'SSID': str(tid)})
        make_p(t2, 'fontSize', '12')
        if ncfg.get('text'):
            make_p(t2, 'labelString', ncfg['text'])
        if ncfg.get('label'):
            make_p(t2, 'labelPosition', fmt_sf(ncfg['label']))
        s2 = ET.SubElement(t2, 'src'); make_p(s2, 'SSID', str(ncfg['src_sid']))
        make_p(s2, 'intersection', fmt_int8(ncfg['src_int']))
        d2 = ET.SubElement(t2, 'dst'); make_p(d2, 'SSID', str(ncfg['dst_sid']))
        make_p(d2, 'intersection', fmt_int8(ncfg['dst_int']))
        make_p(t2, 'midPoint', fmt_sf([ncfg['mid'][0], ncfg['mid'][1]]))
        make_p(t2, 'dataLimits', fmt_sf(ncfg['limits']))
        if ncfg.get('eo') is not None:
            make_p(t2, 'executionOrder', str(ncfg['eo']))
        if subviewer:
            make_p(t2, 'subviewer', subviewer)
        sl2 = ET.SubElement(t2, 'slide'); make_p(sl2, 'sticky', 'BOTH_STICK')

    # 旧式单结点 fold 的 junction 注入
    for tid, jcfg in (junctions or {}).items():
        make_junction(jcfg['jid'], jcfg['j'])

    for tr in root.iter('transition'):
        ssid = tr.attrib['SSID']
        if ssid not in trans:
            continue
        t = trans[ssid]
        src = tr.find('src')
        if src is not None and t.get('src_int'):
            if t.get('src_junc') is not None or t.get('src_state') is not None:
                _sid = t.get('src_junc') if t.get('src_junc') is not None else t.get('src_state')
                _ssup = src.find("P[@Name='SSID']")
                if _ssup is not None and _ssup.text != str(_sid):
                    _ssup.text = str(_sid)
            set_p(src, 'intersection', fmt_int8(t['src_int']))
        dst = tr.find('dst')
        if t.get('chain'):
            # 通用 n 结点链（扩展）：原转移 = 段0（src->j1），拆分 transition = 段1..n
            segs = t['segs']
            jids = t['jids']
            tids2 = t['tids2']
            for jid, jpos in zip(jids, t['jpos']):
                make_junction(jid, jpos)
            if dst is not None:
                dst.clear(); make_p(dst, 'SSID', str(jids[0]))
                make_p(dst, 'intersection', fmt_int8(segs[0][1]))
            set_p(tr, 'midPoint', fmt_sf([segs[0][2][0], segs[0][2][1]]))
            set_p(tr, 'dataLimits', fmt_sf(segs[0][3]))
            if t.get('label'):
                set_p(tr, 'labelPosition', fmt_sf(t['label']))
            for k in range(1, len(segs)):
                jsrc8, jdst8, mid, limits = segs[k]
                make_split_tran(tids2[k-1], jids[k-1], jsrc8,
                                t['dst_state'] if k == len(segs) - 1 else jids[k],
                                jdst8, mid, limits)
        elif t.get('fold'):
            # fold：原转移 dst 改指 junction，几何用段1（src->j）
            jc = junctions.get(ssid)
            if dst is not None:
                dst.clear(); make_p(dst, 'SSID', str(jc['jid']))
                make_p(dst, 'intersection', fmt_int8(t['jdst_int']))
            set_p(tr, 'midPoint', fmt_sf([t['mid1'][0], t['mid1'][1]]))
            set_p(tr, 'dataLimits', fmt_sf(_bb(t['src_int'][4:6], t['jdst_int'][4:6])))
            if t.get('label'):
                set_p(tr, 'labelPosition', fmt_sf(t['label']))
            # 生成拆分 transition（junction -> dst 状态，段2）
            make_split_tran(jc['tid2'], jc['jid'], t['jsrc_int'], t['dst_state'],
                            t['dst_int'], t['mid'], _bb(t['jsrc_int'][4:6], t['dst_int'][4:6]))
        else:
            if dst is not None:
                set_p(dst, 'intersection', fmt_int8(t['dst_int']))
                # 链化残留修复：重跑时原转移可能残留旧 junction dst（如方案 A
                # T97 dst=232）；直线条目提供 dst_state 时恢复状态目标（否则 [Reverse] 等
                # 条件指向结点 → 逻辑断链（maxdiff 单点 12 实测定位））。
                if t.get('dst_state'):
                    _dss = dst.find("P[@Name='SSID']")
                    if _dss is not None and _dss.text != str(t['dst_state']):
                        _dss.text = str(t['dst_state'])
            if t.get('mid'):
                set_p(tr, 'midPoint', fmt_sf([t['mid'][0], t['mid'][1]]))
            if t.get('limits'):
                set_p(tr, 'dataLimits', fmt_sf(t['limits']))
            if t.get('label'):
                set_p(tr, 'labelPosition', fmt_sf(t['label']))
        # slide mode：直线删 mode，curve 保 mode，fold/chain 删 mode
        slide = tr.find('slide')
        if slide is not None:
            mode = slide.find("P[@Name='mode']")
            if t.get('curve') and not (t.get('fold') or t.get('chain')):
                if mode is None:
                    m = ET.SubElement(slide, 'P'); m.set('Name', 'mode'); m.text = 'MIRROR_SLIDE'
            else:
                if mode is not None:
                    slide.remove(mode)

    if maxid:
        hwm = root.find("P[@Name='ssIdHighWaterMark']")
        if hwm is not None:
            hwm.text = str(maxid)
    tree.write(xmlpath, encoding='utf-8', xml_declaration=True)
    print(f'  变换 {xmlpath}')

def _bb(p1, p2, pad=2.4):
    """包围盒 dataLimits"""
    return [min(p1[0], p2[0]) - pad, max(p1[0], p2[0]) + pad,
            min(p1[1], p2[1]) - pad, max(p1[1], p2[1]) + pad]

def apply_charts(workdir, only=None):
    # CHARTS 来自配置模块（tools/bcm_layout.py）：(xmlname, states, trans, junctions, maxid)
    for chart in CHARTS:
        xmlname, states, trans, junctions, maxid = chart[:5]
        new_trans = chart[5] if len(chart) > 5 else {}
        if only is not None and xmlname not in only:
            continue
        rewrite_chart(os.path.join(workdir, xmlname),
                      states, trans, junctions=junctions, maxid=maxid, new_trans=new_trans)

# ---------------------------------------------------------------------------
# 校验（XML 级）：正交、块重叠、线穿块
# ---------------------------------------------------------------------------
def verify_systems(workdir, only=None):
    problems = []
    for xmlpath, layout in CANVAS_LAYOUTS:
        if only is not None and xmlpath not in only:
            continue
        cv = Canvas(os.path.join(workdir, xmlpath))
        # 1) 同级块矩形重叠 + 横向间距 ≥40px（垂直豁免；端口列内 Inport/Outport 对豁免）
        for sid, b in cv.blocks.items():
            if b.pos is None:
                continue
            for sid2, b2 in cv.blocks.items():
                if sid == sid2 or b2.pos is None:
                    continue
                x1, y1, x2, y2 = b.pos
                a1, c1, a2, c2 = b2.pos
                if b.type == b2.type and b.type in ('Inport', 'Outport'):
                    # R-08 补充：重叠不豁免（含端口卡-端口卡）；仅豁免 <40 间距与模块-端口距离
                    if x1 < a2 and a1 < x2 and y1 < c2 and c1 < y2:
                        problems.append(f'{xmlpath}: 端口卡重叠 {sid} x {sid2}')
                    continue
                if x1 < a2 and a1 < x2 and y1 < c2 and c1 < y2:
                    problems.append(f'{xmlpath}: 块重叠 {sid} {b.type} x {sid2} {b2.type}')
                elif y1 < c2 and c1 < y2:
                    # 水平同带（y 投影相交）：横向间距 ≥40px；y 分离豁免（垂直间距豁免）
                    dx = max(x1 - a2, a1 - x2, 0)
                    if dx < 40:
                        problems.append(f'{xmlpath}: 模块横向间距 {dx:.0f}px<40 {sid} {b.type} x {sid2} {b2.type}')
                # 模块-端口横向间距 ≥40（端口点与目标块 y 带相交时查；垂直豁免）
                for blk, other in ((b, b2), (b2, b)):
                    if blk.nin + blk.nout == 0 or blk.pos is None:
                        continue
                    for k in range(blk.nin):
                        px, py = blk.in_pos(k)
                        if not (other.pos[1] <= py <= other.pos[3]):
                            continue
                        d = max(other.pos[0] - px, px - other.pos[2], 0)
                        if d < 40:
                            problems.append(f'{xmlpath}: 模块-端口横向间距 {d:.0f}px<40 {sid}端口 x {sid2} {b2.type}')
                    for k in range(blk.nout):
                        px, py = blk.out_pos(k)
                        if not (other.pos[1] <= py <= other.pos[3]):
                            continue
                        d = max(other.pos[0] - px, px - other.pos[2], 0)
                        if d < 40:
                            problems.append(f'{xmlpath}: 模块-端口横向间距 {d:.0f}px<40 {sid}端口 x {sid2} {b2.type}')
        # 1b) R-01 端口卡就近：端口卡到其【直接连接块】的曼哈顿净距 ≤ PORT_NEAR_MAX
        #（2026-09-14 补缺：此前两侧校验器对该项只有"≥40px 下限"、无任何上限，
        #  pwr_mgr PwrMgmt 画布 6 张 Outport 卡距其驱动子系统 353~813px 一路 PASS。
        #  取边一律按连线图（line_edges），不靠几何邻近猜测；多目标扇出取最近连接块；
        #  端口卡↔端口卡不计为连接块——其间距由 R-08②-a 管制。）
        conn = {}
        for line in cv.lines:
            for sref, dref in line_edges(line):
                s_sid, d_sid = sref.split('#')[0], dref.split('#')[0]
                if s_sid == d_sid:
                    continue
                conn.setdefault(s_sid, set()).add(d_sid)
                conn.setdefault(d_sid, set()).add(s_sid)
        for sid, b in cv.blocks.items():
            if b.type not in ('Inport', 'Outport') or b.pos is None:
                continue
            gaps = []
            for oid in conn.get(sid, ()):
                ob = cv.blocks.get(oid)
                if ob is None or ob.pos is None or ob.type in ('Inport', 'Outport'):
                    continue
                gaps.append((manhattan_gap(b.pos, ob.pos), ob))
            if not gaps:
                continue
            g, ob = min(gaps, key=lambda t: t[0])
            if g > PORT_NEAR_MAX:
                problems.append(
                    f'{xmlpath}: 端口卡远离连接块 {g:.0f}px>{PORT_NEAR_MAX:g} '
                    f'{sid} {b.type} x {ob.sid} {ob.type}')
        # 2) 线正交 + 末段同行 + 穿块
        for line in cv.lines:
            src = get_p(line, 'Src')
            if src is None:
                continue
            sp = cv.port_of(src.text)
            if sp is None:
                continue
            pts = get_p(line, 'Points')
            seq = [sp]
            if pts is not None:
                for x, y in zip(parse_pos(pts.text)[::2], parse_pos(pts.text)[1::2]):
                    seq.append((seq[-1][0] + x, seq[-1][1] + y))
            dst = get_p(line, 'Dst')
            if dst is not None:
                dp = cv.port_of(dst.text)
                # 验证器缺陷修复：末存点 == 目标端口（规则 A.4 标准形态"末点=目标端口"）
                # 时再 append 会产生零长度尾段——L2 合法判别（R-06 last_h）用 seq[-1]/seq[-2] 比对
                # 该尾段得 0 → 全部合法 V→H 单弯被误判违规（atm5 T1 25 条假阳性）。
                # 语义：端口点并入折线仅用于闭合，重合即不追加。
                if dp is not None and dp != seq[-1]:
                    seq.append(dp)
            for i in range(len(seq) - 1):
                ax, ay = seq[i]; bx, by = seq[i + 1]
                # 零容差（用户规则）：非水平/垂直段一律判斜线，无 ROW_TOLERANCE 豁免
                if abs(ax - bx) > 0.5 and abs(ay - by) > 0.5:
                    problems.append(f'{xmlpath}: 斜线段 {src.text} ({ax},{ay})->({bx},{by})')
            # 端口直连错位检查（漏检修复，用户目检签发）：Src+Dst 单目标、
            # 无 Branch、无 OPTIONAL_ROUTES 显式登记 → 端口行差必须 ==0（零容差）。
            # dy≠0：零存点线渲染为斜线、存点线为直连台阶——均违反"直连 L0 单段直线"红线；
            # 旧的斜线段检查只拦对角段（正交 L 形台阶与零存点线漏检）——本检查为 L0 强校验。
            # [R-02/R-06] 豁免判别（与 verify_layout.m 同款）：跨模块让位线合法
            # L2——全程正交、方向改变 ≤2、含 V 段 ≥1、末段水平（与目标端口同行）；其余
            # （零存点斜线、多弯、垂直末段）一律违规（R-03：无 dskips 登记豁免）。
            dst_d = get_p(line, 'Dst')
            if dst_d is not None and not line.findall('Branch') \
               and (src.text, dst_d.text) not in OPTIONAL_ROUTES:
                dp_d = cv.port_of(dst_d.text)
                if dp_d is not None:
                    dy = dp_d[1] - sp[1]
                    l2ok = False
                    if len(seq) >= 2:
                        n_turn = 0; v_cnt = 0; last_dir = 0; n_seg = 0; shape_ok = True
                        for i in range(len(seq) - 1):
                            ax, ay = seq[i]; bx, by = seq[i + 1]
                            ddx, ddy = bx - ax, by - ay
                            if abs(ddx) > 0.5 and abs(ddy) > 0.5:
                                shape_ok = False; break
                            if abs(ddx) > 0.5:
                                d = 1
                            elif abs(ddy) > 0.5:
                                d = 2; v_cnt += 1
                            else:
                                continue
                            n_seg += 1
                            if n_seg > 1 and d != last_dir:
                                n_turn += 1
                            last_dir = d
                        last_h = abs(seq[-1][0] - seq[-2][0]) > 0.5
                        l2ok = shape_ok and v_cnt >= 1 and n_turn <= 2 and last_h
                    if abs(dy) > 0.5 and not l2ok:
                        kind = '零存点→渲染斜线' if pts is None else '含 Points 台阶'
                        problems.append(f'{xmlpath}: 端口直连错位 {src.text}->{dst_d.text} '
                                        f'dy={dy:.0f}px 直连须 L0 dy==0（挪块/调尺寸归零或登记显式路由；当前: {kind}）')
            # 分支线校验（含嵌套分支，补漏：旧实现仅查 Line 级 Points，
            # 嵌套分支（无 Dst 的外层 + 子分支）几何漏检——L3/L7 两级分支即此形态）
            branches = line.findall('Branch')
            if branches:
                def _check_branch(bch, origin):
                    bdst2 = get_p(bch, 'Dst')
                    bpts2 = get_p(bch, 'Points')
                    if bdst2 is None:
                        if bpts2 is not None:
                            s2 = parse_pos(bpts2.text)
                            origin = (origin[0] + s2[-2], origin[1] + s2[-1])
                        for sub in bch.findall('Branch'):
                            _check_branch(sub, origin)
                        return
                    bseq = [origin]
                    if bpts2 is not None:
                        for x, y in zip(parse_pos(bpts2.text)[::2], parse_pos(bpts2.text)[1::2]):
                            bseq.append((bseq[-1][0] + x, bseq[-1][1] + y))
                    dp = cv.port_of(bdst2.text)
                    if dp is not None:
                        bseq.append(dp)
                    for i in range(len(bseq) - 1):
                        ax, ay = bseq[i]; bx, by = bseq[i + 1]
                        if abs(ax - bx) > 0.5 and abs(ay - by) > 0.5:
                            problems.append(f'{xmlpath}: 分支斜线段 {src.text}->{bdst2.text} ({ax},{ay})->({bx},{by})')
                # 分支 Points 相对父线末点（分支点）而非源端口——无 Dst 的父线 seq[-1] 即分支点
                bp_origin = seq[-1] if pts is not None else sp
                for bch in branches:
                    _check_branch(bch, bp_origin)
        # 2b) 穿块/穿标签（块 ∪ 标签联合障碍区，零豁免）
        # 判据 = 有向交叠（线段穿入又穿出即命中），见 seg_rect_overlap。
        # 覆盖全部线的全部线段（父线 + 任意层级嵌套分支），不受 BRANCH_POINTS 门控。
        rects = []
        for sid, b in cv.blocks.items():
            if b.pos is None:
                continue
            rects.append((b.pos, '块', sid, b.type))
            lr = label_rect(b)
            if lr is not None:
                rects.append((lr, '标签', sid, b.type))
        for line in cv.lines:
            srcp = get_p(line, 'Src')
            if srcp is None:
                continue
            for p, q in line_segments(line, cv):
                for r, kind, sid, btype in rects:
                    ov = seg_rect_overlap(p, q, r)
                    if ov > CROSS_MIN_OVERLAP:
                        problems.append(
                            f'{xmlpath}: 线 {srcp.text} 穿过{kind} {sid} {btype} 交叠{ov:.0f}px')
        # 3) 分支线段：正交 + 水平段穿块（分支点 = 父线末存点；分支线以前整体跳过 → 补查）
        for line in cv.lines:
            src = get_p(line, 'Src')
            if src is None:
                continue
            branches = line.findall('Branch')
            if not branches:
                continue
            br = cv.branch_map.get(src.text) if cv.branch_map else None
            if br is None:
                continue
            for bch in branches:
                bdst = get_p(bch, 'Dst')
                bpts = get_p(bch, 'Points')
                if bdst is None or bpts is None:
                    continue
                bseq = [br]
                for x, y in zip(parse_pos(bpts.text)[::2], parse_pos(bpts.text)[1::2]):
                    bseq.append((bseq[-1][0] + x, bseq[-1][1] + y))
                dpos = cv.port_of(bdst.text)
                if dpos is not None:
                    bseq.append(dpos)
                for i in range(len(bseq) - 1):
                    ax, ay = bseq[i]; bx, by = bseq[i + 1]
                    if abs(ax - bx) > 0.5 and abs(ay - by) > 0.5:
                        problems.append(f'{xmlpath}: 分支斜线段 {src.text}->{bdst.text} ({ax},{ay})->({bx},{by})')
                # 注：本段的"分支线穿块/穿标签"检查已于 2026-09-14 上移至统一的
                # 2b) 段（line_segments 覆盖嵌套分支、不受 BRANCH_POINTS 门控），
                # 此处仅保留分支段正交性检查。
    return problems

def verify_charts(workdir, only=None):
    problems = []
    import math
    # CHARTS 来自配置模块（tools/bcm_layout.py）：(xmlname, states, trans, junctions, maxid)
    charts = []
    for chart in CHARTS:
        xmlname, states, trans, junctions, _maxid = chart[:5]
        new_trans = chart[5] if len(chart) > 5 else {}
        if only is not None and xmlname not in only:
            continue
        charts.append((os.path.join(workdir, xmlname), states, trans, junctions, new_trans))
    for xmlpath, states, trans, junctions, new_trans in charts:
        _cid = os.path.basename(xmlpath).replace('chart_', '').replace('.xml', '')
        # 补硬校验：Stateflow 层线-线共线重叠 / 轨距<8 / 线-结点<7（近邻体检发现
        # 验证器盲区——此前仅 Simulink 画布层 verify_abs 查共线，图表层无；T46/T53 共线、
        # T48 轨距6px、线距j 6px 均由此漏过）。
        _all_segsp = []   # (x1,y1,x2,y2)，平行 _seg_owner 记录归属链（缺陷修复）
        _seg_owner = []
        for _tid, _t in trans.items():
            if _t.get('src_none') or _t.get('curve'):
                continue
            if _t.get('chain'):
                for _s8, _d8, _mid, _lim in _t['segs']:
                    _all_segsp.append((_s8[4], _s8[5], _d8[4], _d8[5]))
                    _seg_owner.append(_tid)
            else:
                _all_segsp.append((_t['src_int'][4], _t['src_int'][5], _t['dst_int'][4], _t['dst_int'][5]))
                _seg_owner.append(_tid)
        for _i in range(len(_all_segsp)):
            for _k in range(_i + 1, len(_all_segsp)):
                a, b = _all_segsp[_i], _all_segsp[_k]
                if abs(a[1] - a[3]) < 0.5 and abs(b[1] - b[3]) < 0.5 and abs(a[1] - b[1]) < 0.5 and min(a[0], b[0]) - max(a[2], b[2]) > 0.5:
                    problems.append(f'{xmlpath}: 线共线(水平 y={a[1]:.0f}) 重叠 {max(a[0], b[0]):.0f}..{min(a[2], b[2]):.0f}')
                if abs(a[0] - a[2]) < 0.5 and abs(b[0] - b[2]) < 0.5 and abs(a[0] - b[0]) < 0.5 and min(a[1], b[1]) - max(a[3], b[3]) > 0.5:
                    problems.append(f'{xmlpath}: 线共线(垂直 x={a[0]:.0f}) 重叠 {max(a[1], b[1]):.0f}..{min(a[3], b[3]):.0f}')
        def _seg_line_dist(a, jx, jy):
            ax0, ay0, bx0, by0 = a
            if abs(ay0 - by0) < 0.5:
                if min(ax0, bx0) <= jx <= max(ax0, bx0): return abs(jy - ay0)
                return math.hypot(min(abs(jx - ax0), abs(jx - bx0)), abs(jy - ay0))
            if abs(ax0 - bx0) < 0.5:
                if min(ay0, by0) <= jy <= max(ay0, by0): return abs(jx - ax0)
                return math.hypot(abs(jx - ax0), min(abs(jy - ay0), abs(jy - by0)))
            # 斜段（曲线端锚段）：一般式点-线段最短距离（修 _seg_line_dist 正交假设缺陷）
            vx, vy = bx0 - ax0, by0 - ay0
            tt = ((jx - ax0) * vx + (jy - ay0) * vy) / (vx * vx + vy * vy)
            tt = max(0.0, min(1.0, tt))
            return math.hypot(jx - (ax0 + tt * vx), jy - (ay0 + tt * vy))
        for _i, _a in enumerate(_all_segsp):
            for _tid2, _t2 in trans.items():
                for _jp in (_t2.get('jpos') or ()):
                    # 本链段豁免（缺陷修复）：SKILL §7-1-3 判据为
                    # "非本链线段不得穿入结点圆"——本链段经圆缘入/出属合法形态，
                    # 且其端点即圆缘（dist=7）；旧实现全体误报 0.0px<7。
                    if _tid2 == _seg_owner[_i]:
                        continue
                    d = _seg_line_dist(_a, _jp[0], _jp[1])
                    if d < 7:
                        problems.append(f'{xmlpath}: 线({_a[0]:.0f},{_a[1]:.0f})-({_a[2]:.0f},{_a[3]:.0f}) 距结点({_jp[0]:.0f},{_jp[1]:.0f}) {d:.1f}px<7')

        # 标签-所属段距离检查（失配根治；用户目检实测标签距所属段 380~1490px）：
        # 标签矩形 5 采样点到【所属段（chain=segs[0] 原转移段；直线=src-dst）】的最小距离
        # 必须 ∈ [6,20]px（8~16 规则 ±2 容差）。
        # 标签联动硬检查（SKILL-LAY-002 §4-7 联动条款；LiEffCtrl LAB={} 缺陷暴露）：
        # 原图带 label 文本的转移，配置 trans 必须带 label 键（标签随锚点重排→显式提供）；
        # 缺失 = 旧标签位置与重排后锚点错配（执行漏洞），判 FAIL。
        try:
            _rqx = ET.parse(os.path.join(workdir, xmlpath)).getroot()
            _labeled = {tr.attrib['SSID'] for tr in _rqx.iter('transition')
                        if tr.attrib.get('SSID') and any(
                            el.tag.endswith('labelString') and (el.text or '').strip()
                            for el in tr.iter())}
        except Exception:
            _labeled = set()
        for _ss0, _t0 in trans.items():
            if _ss0 in _labeled and not _t0.get('label'):
                problems.append(f'{xmlpath}: T{_ss0} 配置缺 label 键（原图带标签转移——'
                                f'标签未随锚点重排，§4-7 联动条款）')
                continue
            if not _t0.get('label'):
                continue
            if _t0.get('chain'):
                _s_a, _s_b = _t0['segs'][0][0], _t0['segs'][0][1]
            else:
                _s_a, _s_b = _t0['src_int'], _t0['dst_int']
            _lx, _ly, _lw, _lh = _t0['label']
            _seg0 = (_s_a[4], _s_a[5], _s_b[4], _s_b[5])
            _dmin = min(_seg_line_dist(_seg0, x2, y2)
                        for x2, y2 in ((_lx, _ly), (_lx + _lw, _ly), (_lx, _ly + _lh),
                                       (_lx + _lw, _ly + _lh), (_lx + _lw / 2, _ly + _lh / 2)))
            if not (6.0 <= _dmin <= 21.0):
                _cid2 = os.path.basename(xmlpath).replace('chart_', '').replace('.xml', '')
                if _ss0 not in CHART_EXCEPTIONS.get(_cid2, ()):
                    problems.append(f'{xmlpath}: T{_ss0} 标签距所属段 {_dmin:.1f}px 超 [6,20]'
                                    f' (label={_lx:.1f},{_ly:.1f}; seg {(_s_a[4], _s_a[5])}->{(_s_b[4], _s_b[5])})')

        # 补硬校验：SSID 高水位一致性——max(全部对象 SSID) ≤ ssIdHighWaterMark。
        # 修复轮教训：maxid=180 但实际分配到 181 → Stateflow 加载报"零 SSID 对象"警告并自动修复重存。
        try:
            _rt = ET.parse(os.path.join(workdir, xmlpath))
        except Exception:
            _rt = None
        hwm_e = _rt.find("P[@Name='ssIdHighWaterMark']") if _rt is not None else None
        if hwm_e is not None:
            _si = [int(t.attrib['SSID']) for t in _rt.iter()
                   if 'SSID' in t.attrib and t.attrib['SSID'].isdigit()]
            if _si and max(_si) > int(hwm_e.text):
                problems.append(f'{xmlpath}: SSID 高水位 {int(hwm_e.text)} < 实际最高 {max(_si)}'
                                f'（加载即报"零 SSID 对象"，须提高 maxid）')
        # 写后一致性（假阳性根治，用户以磁盘真身核验揭穿）：
        # 此前 verify_charts 只对 config 内存数据表检查；若 rewrite 未生效
        # （如 trans 键类型失配 str/int），验证仍 PASS 而交付物未变 ——
        # 独立解析 WORK 中实际写出的 XML 统计，与 config 期望核对。
        if hwm_e is not None:
            _tr_xml = sum(1 for _x in _rt.iter('transition'))
            _jn_xml = sum(1 for _x in _rt.iter('junction'))
            _mm_xml = sum(1 for _p in _rt.iter('P')
                          if _p.attrib.get('Name') == 'mode' and (_p.text or '') == 'MIRROR_SLIDE')
            _mm_expect = sum(1 for _t in trans.values() if _t.get('curve'))
            # SSID 冲突硬检查（loadhierarchy.cpp 断言崩溃防再犯）：
            # ① chart 内 SSID 重复；② 与 machine 级 id（machine/chart/instance/target）冲突
            _ids_all = [t.attrib['SSID'] for t in _rt.iter()
                        if 'SSID' in t.attrib and t.attrib['SSID'].isdigit()]
            _dup = sorted({x for x in _ids_all if _ids_all.count(x) > 1})
            if _dup:
                problems.append(f'{xmlpath}: SSID 重复 {_dup}（loadhierarchy 将断言崩溃）')
            try:
                _mrt = ET.parse(os.path.join(workdir, 'simulink/stateflow/machine.xml'))
                _mids = [int(e.attrib['id']) for e in _mrt.getroot().iter()
                         if 'id' in e.attrib and str(e.attrib['id']).isdigit()]
            except Exception:
                _mids = []
            # 校验漏洞修复（LiEffCtrl chart89 崩溃归因）：machine 级共用空间此外
            # 还含各 chart 根 id（<chart id="NN">）——LiEffCtrl 上轮 junction SSID 69/89 撞
            # chart_69/chart_89 根 id 触发 loadhierarchy 断言崩溃，而旧检查只扫 machine.xml
            # （不含 chart 元素）漏判。现并入 workdir 全部 chart_*.xml 根 id（SKILL-LAY-002
            # §3 技术实现 SSID 铁律①字面语义：machine/chart/instance/target）。
            import glob as _glob
            for _cf in _glob.glob(os.path.join(workdir, 'simulink/stateflow/chart_*.xml')):
                try:
                    _crt = ET.parse(_cf)
                    _cid = _crt.getroot().get('id')
                    if _cid and str(_cid).isdigit():
                        _mids.append(int(_cid))
                except Exception:
                    pass
            _hitm = sorted({int(x) for x in _ids_all if int(x) in _mids})
            if _hitm:
                problems.append(f'{xmlpath}: SSID 与 machine 级冲突 {_hitm}（machine 级 id={_mids}）')
            # 画布屋顶约束（SKILL-LAY-002 §2.1-8，R-05）：状态/junction 包围盒不得
            # 伸入负坐标区——min(x)/min(y) < 0 = FAIL（顶部被"屋顶"截掉）；0≤min<10 = [warn]。
            for _el in _rt.iter():
                if _el.tag not in ('state', 'junction'):
                    continue
                _pp = _el.find("P[@Name='position']")
                if _pp is None or _pp.text is None:
                    continue
                try:
                    _pn = [float(v) for v in _pp.text.strip('[] ').split()]
                except ValueError:
                    continue
                _mnx, _mny = _pn[0], _pn[1]
                if _el.tag == 'junction':          # position=[cx cy r]
                    _mnx, _mny = _pn[0] - _pn[2], _pn[1] - _pn[2]
                _mn = min(_mnx, _mny)
                if _mn < 0:
                    problems.append(f'{xmlpath}: {_el.tag} SSID={_el.attrib.get("SSID")} '
                                    f'负坐标越界 min=({_mnx:.0f},{_mny:.0f})<0 '
                                    f'(SKILL-LAY-002 §2.1-8 屋顶约束 R-05, position={_pp.text})')
                elif _mn < 10:
                    print(f'[warn] {xmlpath}: {_el.tag} SSID={_el.attrib.get("SSID")} '
                          f'近上/左边缘 min=({_mnx:.0f},{_mny:.0f})∈[0,10) (R-05 边距)')
            # 期望：原转移条数 + 结点拆分新增转移（chain tids2）；junction = 各链 jpos 总数
            _cfg_tr = len(trans) + sum(len((_t.get('tids2') or ())) for _t in trans.values())                       + len({k: v for k, v in (new_trans or {}).items()})
            _cfg_j = sum(len((_t.get('jpos') or ())) for _t in trans.values()) + len(junctions or {})
            if _tr_xml != _cfg_tr:
                problems.append(f'{xmlpath}: 写后不一致 transition 元素 {_tr_xml} != 期望 {_cfg_tr}'
                                f'（rewrite 未生效——交付物保真性失败）')
            if _jn_xml != _cfg_j:
                problems.append(f'{xmlpath}: 写后不一致 junction 元素 {_jn_xml} != 期望 {_cfg_j}')
            if _mm_xml != _mm_expect:
                problems.append(f'{xmlpath}: MIRROR_SLIDE {_mm_xml} 条 != 设计声明 curve {_mm_expect} 条'
                                f'（曲线仅限引擎限制兜底并登记）')
        # ---- §2.1-x 图面惯例策略：orientation_policy 硬检查 ----
        # 状态贴顶（min>=10，与 R-05 合并）；非豁免线元素 y >= min(状态底缘)-2；
        # 豁免区（初始状态正上方带）仅默认转移；非豁免线不得以顶缘 [1 0 -1] 接入。
        if states:
            _min_sy = min(r[1] for r in states.values())
            _min_sb = min(r[1] + r[3] for r in states.values())
            if _min_sy < 10:
                problems.append(f'{xmlpath}: 图面惯例-状态未贴顶（min_y={_min_sy:.0f}<10，§2.1-x-1）')
            _def_sid = None; _def_dst = None
            for _s0, _t0 in trans.items():
                if _t0.get('src_none') and _t0.get('dst_int'):
                    _def_sid, _def_dst = _s0, _t0['dst_int']
                    break
            _zone_lab = None
            if _def_dst is not None:
                # 豁免状态 = 默认转移 dst 所在状态；豁免区 = 该状态正上方带 [y<state_y1+2]
                _dzs = None
                for _s1, _rt in states.items():
                    if float(_rt[0]) - 1 <= _def_dst[4] <= float(_rt[0]) + float(_rt[2]) + 1:
                        _dzs = _rt; break
                if _dzs is not None:
                    _zone_y = float(_dzs[1])
                else:
                    _zone_y = _def_dst[5]
                _zone_lab = 'zone_y=%.0f' % _zone_y
            # 逐转移：非豁免线元素扫描
            for _s0, _t0 in trans.items():
                if _def_sid is not None and _s0 == _def_sid:
                    continue
                _elems = []
                if _t0.get('chain'):
                    for _s8, _d8, _mdd, _ll in _t0['segs']:
                        _elems.extend([_s8, _d8])
                elif not _t0.get('src_none'):
                    _elems.extend([_t0['src_int'], _t0['dst_int']])
                def _in_band(_e):
                    # §2.1-x-4 状态带内例外：元素位于某状态矩形的 y 带内（含边锚），且 x 在状态 x±450 内
                    for _s1, _rt in states.items():
                        if _rt[1]-2 <= _e[5] <= _rt[1]+_rt[3]+2 and _rt[0]-460 <= _e[4] <= _rt[0]+_rt[2]+460:
                            return True
                    return False
                for _e in _elems:
                    if _e[5] < _min_sy + 2 and not _in_band(_e):
                        # 元素悬于状态行之上（豁免区外）——走廊应在下方
                        problems.append(f'{xmlpath}: T{_s0} 转移线在状态行上方（元素 y={_e[5]:.0f} < 状态顶 {_min_sy:.0f}+2，§2.1-x-2/3）')
                    if _e[5] < _min_sb - 2 and not _in_band(_e):
                        problems.append(f'{xmlpath}: T{_s0} 走廊未在状态下方（元素 y={_e[5]:.0f} < 状态底缘 {_min_sb:.0f}-2，§2.1-x-2）')
                    if abs(_e[5] - _min_sy) <= 2 and _e[0] == 1 and _e[1] == 0 and _e[2] == -1:
                        # 顶缘 [1 0 -1] 非豁免接入
                        problems.append(f'{xmlpath}: T{_s0} 非豁免线顶缘接入 [1 0 -1]（§2.1-x-5 主线应底缘 [3 0 1]）')
        # 状态重叠
        items = list(states.items())
        for i in range(len(items)):
            for j in range(i + 1, len(items)):
                s1, r1 = items[i]; s2, r2 = items[j]
                if r1[0] < r2[0] + r2[2] and r2[0] < r1[0] + r1[2] and \
                   r1[1] < r2[1] + r2[3] and r2[1] < r1[1] + r1[3]:
                    problems.append(f'{xmlpath}: 状态重叠 {s1} x {s2}')
        # 补硬校验：junction 圆重叠（用户目检发现——此前无任何 j-j 间距检查）。
        # 判据 = 圆心距 ≥ 2r（本引擎结点半径 r=7 → 14px；通式见 SKILL-LAY-002 §7-1，
        # 判据按 r 参数化，不绑定模型）。判定为 SKILL-LAY-002 §207 禁叠的延伸（junction 为第五类）。
        _jy = []
        for _ss, _t in trans.items():
            for _jp in (_t.get('jpos') or ()):
                _jy.append((_ss, _jp[0], _jp[1]))
        for _i in range(len(_jy)):
            for _k in range(_i + 1, len(_jy)):
                _d = math.hypot(_jy[_i][1] - _jy[_k][1], _jy[_i][2] - _jy[_k][2])
                if _d < 14:
                    problems.append(f'{xmlpath}: junction 重叠 T{_jy[_i][0]}({_jy[_i][1]:.0f},{_jy[_i][2]:.0f}) '
                                    f'x T{_jy[_k][0]}({_jy[_k][1]:.0f},{_jy[_k][2]:.0f}) d={_d:.1f}px')
        def _edge_perp(role, label, int8, other8):
            """补硬校验：状态锚出/入线段必须 90° 垂直该边（SKILL-LAY-002 §11.1）。
            _anchor_edge_problem 只查"码-锚点位置"自洽，拦不住"码对、锚点对、但段方向错"
            （修例 chart89 T53 src：码 [3 0 1]@bottom 边、锚点帖边，实际首段却水平左行）。"""
            ax, ay = int8[4], int8[5]
            bx, by = other8[4], other8[5]
            hseg = abs(bx - ax) >= abs(by - ay)
            if int8[0] in (1, 3):        # top/bottom 边：段必须竖直
                if hseg:
                    problems.append(f'{xmlpath}: T{ssid} {role}段方向违规: 码 {int8[0:3]}'
                                    f'锚({ax:.0f},{ay:.0f}) 出线水平——应为垂直（§11.1）')
            elif int8[0] in (2, 4):      # right/left 边：段必须水平
                if not hseg:
                    problems.append(f'{xmlpath}: T{ssid} {role}段方向违规: 码 {int8[0:3]}'
                                    f'锚({ax:.0f},{ay:.0f}) 出线垂直——应为水平（§11.1）')
        def _anchor_edge_problem(role, tag, int8):
            """锚点-边编码一致性（补硬校验）：方向码 [a,b,c] 声明的边
            必须与 (x,y) 在矩形上物理所在边一致，容差 2px。防 T16 src / T22 dst
            那种"锚在右缘却写左缘码 [4,-1,0]"导致出线/箭头方向反的错误漏网。
            """
            x, y = int8[4], int8[5]
            for st, r in states.items():
                near_x1 = abs(x - (r[0] + 0.0)) <= 2 and r[1] - 2 <= y <= r[1] + r[3] + 2
                near_x2 = abs(x - (r[0] + r[2])) <= 2 and r[1] - 2 <= y <= r[1] + r[3] + 2
                near_y1 = abs(y - (r[1] + 0.0)) <= 2 and r[0] - 2 <= x <= r[0] + r[2] + 2
                near_y2 = abs(y - (r[1] + r[3])) <= 2 and r[0] - 2 <= x <= r[0] + r[2] + 2
                if not (near_x1 or near_x2 or near_y1 or near_y2):
                    continue  # 锚不在该状态任意边上，试其它状态
                if int8[0] == 2 and int8[1] == 1 and near_x2:
                    pass
                elif int8[0] == 4 and int8[1] == -1 and near_x1:
                    pass
                elif int8[0] == 1 and int8[1] == 0 and near_y1:
                    pass
                elif int8[0] == 3 and int8[1] == 0 and near_y2:
                    pass
                else:
                    problems.append(
                        f'{xmlpath}: T{ssid} {role}方向码与锚点边不符 '
                        f'({tag} 点({x:.0f},{y:.0f}) 落在状态 {st} '
                        f'{[r[0], r[1], r[0] + r[2], r[1] + r[3]]} '
                        f'的码 {int8[0:3]} 与边不符)')
                break
        # 转移直线三点共线 / 曲线 mid 不压状态
        for ssid, t in trans.items():
            if t.get('chain'):
                # 通用 n 结点链（扩展）：segs = n+1 段，每段 (src8, dst8, mid, limits)
                # 段两端方向码、结点圆缘、到达方向-所在缘-方向码三方一致性逐段校验。
                jpos = t['jpos']
                jids = t['jids']
                segs = t['segs']
                jr = 7
                def _junc_side_ok(pt8, toward_pt8, jx, jy):
                    """pt8 是 junction 端锚点，toward_pt8 是线段另一端的锚点"""
                    ax, ay = toward_pt8[4], toward_pt8[5]
                    px, py = pt8[4], pt8[5]
                    a, b, c = pt8[0], pt8[1], pt8[2]
                    if abs(py - ay) > abs(px - ax):   # 竖直段
                        if py > ay:                   # 线向 j 的下方走 → 接触上缘
                            return (a == 1 and b == 0 and c == -1 and abs(py - (jy - 7)) <= 2), '上缘[1 0 -1]@y-7'
                        else:                         # 线向 j 的上方走 → 接触下缘
                            return (a == 3 and b == 0 and c == 1 and abs(py - (jy + 7)) <= 2), '下缘[3 0 1]@y+7'
                    else:                             # 水平段
                        if px > ax:                   # 线向 j 的右方走 → 接触左缘
                            return (a == 4 and b == -1 and c == 0 and abs(px - (jx - 7)) <= 2), '左缘[4 -1 0]@x-7'
                        else:                         # 线向 j 的左方走 → 接触右缘
                            return (a == 2 and b == 1 and c == 0 and abs(px - (jx + 7)) <= 2), '右缘[2 1 0]@x+7'
                for k, (s8, d8, mid, _lim) in enumerate(segs):
                    sx, sy = s8[4], s8[5]
                    dx, dy = d8[4], d8[5]
                    mx, my = mid
                    cross = (mx - sx) * (dy - my) - (my - sy) * (dx - mx)
                    if abs(cross) > 3:
                        problems.append(f'{xmlpath}: T{ssid} 链段{k+1}不共线 cross={cross:.1f}')
                    if k > 0:
                        # 段起点在 junction 圆缘 + 到达方向-所在缘-方向码一致性
                        jx, jy = jpos[k-1]
                        d = math.hypot(sx - jx, sy - jy)
                        if abs(d - jr) > 2:
                            problems.append(f'{xmlpath}: T{ssid} 链段{k+1}起点距j{k}圆心{d:.1f}px≠7')
                        ok, want = _junc_side_ok(s8, d8, jx, jy)
                        if not ok:
                            problems.append(
                                f'{xmlpath}: T{ssid} 链段{k+1}起点(j{k})方向/锚点错（应{want}，'
                                f'实际码[{s8[0]},{s8[1]},{s8[2]}]@({sx:.0f},{sy:.0f})）')
                    if k < len(segs) - 1:
                        # 段终点在 junction 圆缘 + 到达方向一致性
                        jx, jy = jpos[k]
                        d = math.hypot(dx - jx, dy - jy)
                        if abs(d - jr) > 2:
                            problems.append(f'{xmlpath}: T{ssid} 链段{k+1}终点距j{k}圆心{d:.1f}px≠7')
                        ok, want = _junc_side_ok(d8, s8, jx, jy)
                        if not ok:
                            problems.append(
                                f'{xmlpath}: T{ssid} 链段{k+1}终点(j{k})方向/锚点错（应{want}，'
                                f'实际码[{d8[0]},{d8[1]},{d8[2]}]@({dx:.0f},{dy:.0f})）')
                    for st, r in states.items():
                        if r[0] <= mx <= r[0] + r[2] and r[1] <= my <= r[1] + r[3]:
                            problems.append(f'{xmlpath}: T{ssid} 链段{k+1} midPoint({mx:.0f},{my:.0f}) 落在状态 {st} 内')
                if not t.get('src_none'):
                    _anchor_edge_problem('src', str(t['src_int']), t['src_int'])
                    _edge_perp('src', str(t['src_int']), t['src_int'], segs[0][1])
                # 校验器漏洞修复：chain 模式无顶层 dst_int（原转移 dst
                # 重指向 j1）——最终目标状态交点 = segs[-1][1]（chart89 数据同构，
                # chart89 旧验证器未查此条）。
                dlast = segs[-1][1]
                _anchor_edge_problem('dst', str(dlast), dlast)
                _edge_perp('dst', str(dlast), dlast, segs[-1][0])
                if t.get('label'):
                    lx, ly, lw, lh = t['label']
                    for st, r in states.items():
                        if lx < r[0] + r[2] and r[0] < lx + lw and ly < r[1] + r[3] and r[1] < ly + lh:
                            if ssid not in CHART_EXCEPTIONS.get(_cid, ()):
                                problems.append(f'{xmlpath}: T{ssid} 标签压状态 {st}')
                continue
            if t.get('fold'):
                # 单结点折线：段1(src->j缘) + 段2(j缘->dst) 各自三点共线；j 圆缘容差
                jc = (junctions or {}).get(ssid)
                jx, jy = jc['j']
                jr = 7
                # 段1: src锚 -> mid1 -> jdst(圆缘)
                s1 = t['src_int']; u1 = t['jdst_int']; m1x, m1y = t['mid1']
                cross1 = (m1x - s1[4]) * (u1[5] - m1y) - (m1y - s1[5]) * (u1[4] - m1x)
                if abs(cross1) > 3:
                    problems.append(f'{xmlpath}: T{ssid} 折线段1不共线 cross={cross1:.1f}')
                # 段2: jsrc(圆缘) -> mid -> dst
                s2 = t['jsrc_int']; u2 = t['dst_int']; m2x, m2y = t['mid']
                cross2 = (m2x - s2[4]) * (u2[5] - m2y) - (m2y - s2[5]) * (u2[4] - m2x)
                if abs(cross2) > 3:
                    problems.append(f'{xmlpath}: T{ssid} 折线段2不共线 cross={cross2:.1f}')
                # j 圆缘距离：jdst / jsrc 都落圆 +-2px
                for tag, pt in (('jdst', u1), ('jsrc', s2)):
                    d = math.hypot(pt[4] - jx, pt[5] - jy)
                    if abs(d - jr) > 2:
                        problems.append(f'{xmlpath}: T{ssid} {tag} 距junction圆心{d:.1f}px≠7')
                # 【补硬校验】junction 接入/出线"到达方向-所在缘-方向码"三方一致性：
                # 线从哪侧接触 junction，锚点必须落在该侧的圆缘且方向码匹配（§3.3-1 按到达方向选码）。
                # 统一语义（接入/出线一致）：锚点 py>toward.y → 上缘（接入：线从上往下到达上缘；
                # 出线：线从下往上离开上缘）；px>toward.x → 左缘。防"从上方来却接下缘/从左侧来却接右缘"
                # 的穿圆心错锚（修例：T15 jdst 下缘→上缘、T16 jdst 右缘→左缘）。
                # 方向码体系修正：竖直段 junction 端方向码用 b=0 体系 [1 0 -1]/[3 0 1]
                # （BodyCtrl 生产样本 1030+933 例证），SKILL §3.2-4 旧规则"junction 端必须 b=±1
                # [1 -1 0]/[3 1 0]"有误——b 位是 x 分量，竖直段应 c=±1。
                def _junc_side_ok(pt8, toward_pt8):
                    """pt8 是 junction 端锚点，toward_pt8 是线段另一端的锚点"""
                    ax, ay = toward_pt8[4], toward_pt8[5]
                    px, py = pt8[4], pt8[5]
                    a, b, c = pt8[0], pt8[1], pt8[2]
                    if abs(py - ay) > abs(px - ax):   # 竖直段
                        if py > ay:                   # 线向 j 的下方走 → 接触上缘
                            return (a == 1 and b == 0 and c == -1 and abs(py - (jy - 7)) <= 2), '上缘[1 0 -1]@y-7'
                        else:                         # 线向 j 的上方走 → 接触下缘
                            return (a == 3 and b == 0 and c == 1 and abs(py - (jy + 7)) <= 2), '下缘[3 0 1]@y+7'
                    else:                             # 水平段
                        if px > ax:                   # 线向 j 的右方走 → 接触左缘
                            return (a == 4 and b == -1 and c == 0 and abs(px - (jx - 7)) <= 2), '左缘[4 -1 0]@x-7'
                        else:                         # 线向 j 的左方走 → 接触右缘
                            return (a == 2 and b == 1 and c == 0 and abs(px - (jx + 7)) <= 2), '右缘[2 1 0]@x+7'
                ok1, want1 = _junc_side_ok(u1, s1)
                if not ok1:
                    problems.append(
                        f'{xmlpath}: T{ssid} jdst接入方向/锚点错（线从'
                        f'{"上方" if u1[5] > s1[5] else "下方" if u1[5] != s1[5] else "左方" if u1[4] < s1[4] else "右方"}'
                        f'来，应{want1}，实际码[{u1[0]},{u1[1]},{u1[2]}]@({u1[4]:.0f},{u1[5]:.0f})）')
                ok2, want2 = _junc_side_ok(s2, u2)
                if not ok2:
                    problems.append(
                        f'{xmlpath}: T{ssid} jsrc出线方向/锚点错（线'
                        f'应{want2}，实际码[{s2[0]},{s2[1]},{s2[2]}]@({s2[4]:.0f},{s2[5]:.0f})）')
                # mid 压状态
                for st, r in states.items():
                    for mm in ((m1x, m1y), (m2x, m2y)):
                        if r[0] <= mm[0] <= r[0] + r[2] and r[1] <= mm[1] <= r[1] + r[3]:
                            problems.append(f'{xmlpath}: T{ssid} midPoint({mm[0]:.0f},{mm[1]:.0f}) 落在状态 {st} 内')
                if not t.get('src_none'):
                    _anchor_edge_problem('src', str(t['src_int']), t['src_int'])
                    _edge_perp('src', str(t['src_int']), t['src_int'], t['jdst_int'])
                _anchor_edge_problem('dst', str(t['dst_int']), t['dst_int'])
                _edge_perp('dst', str(t['dst_int']), t['dst_int'], t['jsrc_int'])
                continue
            sx, sy = t['src_int'][4], t['src_int'][5]
            dx, dy = t['dst_int'][4], t['dst_int'][5]
            mx, my = t['mid']
            if not t.get('curve'):
                # 曲线（MIRROR_SLIDE 兜底/自环）端锚码与弧线几何由 Stateflow 引擎管理：
                # _edge_perp 的"段方向 vs 端码"判据按直线段几何计算，对引擎弧线是假阳性
                # （SKILL-LAY-002 §3-3 自环条款：锚点边框中点附近、路径对称）——豁免；
                # 锚点-边一致性（_anchor_edge_problem）仍保留（锚必须物理在声明边上）。
                if not t.get('src_none'):
                    _anchor_edge_problem('src', str(t['src_int']), t['src_int'])
                    _edge_perp('src', str(t['src_int']), t['src_int'], t['dst_int'])
                _anchor_edge_problem('dst', str(t['dst_int']), t['dst_int'])
                _edge_perp('dst', str(t['dst_int']), t['dst_int'], t['src_int'])
            if not t.get('curve'):
                cross = (mx - sx) * (dy - my) - (my - sy) * (dx - mx)
                if abs(cross) > 1:
                    problems.append(f'{xmlpath}: T{ssid} L形迁移违规（三点不共线）cross={cross:.1f}')
            # mid 不落在任何状态矩形内（曲线 mid 为引擎弧线控制点占位，仅直线/折线检查）
            if not t.get('curve'):
                for st, r in states.items():
                    if r[0] <= mx <= r[0] + r[2] and r[1] <= my <= r[1] + r[3]:
                        problems.append(f'{xmlpath}: T{ssid} midPoint 落在状态 {st} 内')
            # 标签矩形 vs 状态矩形 / 标签互叠
            if t.get('label'):
                lx, ly, lw, lh = t['label']
                for st, r in states.items():
                    if lx < r[0] + r[2] and r[0] < lx + lw and ly < r[1] + r[3] and r[1] < ly + lh:
                        if ssid not in CHART_EXCEPTIONS.get(_cid, ()):
                            problems.append(f'{xmlpath}: T{ssid} 标签压状态 {st}')
        # 补硬校验：标签 × 全部转移线段 / × 全部结点圆 不相交（§4-3 机器核对；
        # 此前只查标签×状态、标签×标签——"标签压线/压结点"漏检，用户目检发现）。
        _segs_all = []
        _jpos_all = []
        for _t in trans.values():
            if _t.get('chain'):
                for _s8, _d8, _mid, _lim in _t['segs']:
                    _segs_all.append((_s8, _d8))
                for _jp in (_t.get('jpos') or ()):
                    _jpos_all.append((_jp[0], _jp[1]))
            elif not _t.get('curve'):
                _segs_all.append((_t['src_int'], _t['dst_int']))
            # curve（引擎弧线）：端锚段为斜线，不入正交直线段压线检查（无意义判定）
        for ssid, t in trans.items():
            if not t.get('label'):
                continue
            lx, ly, lw, lh = t['label']
            # 补硬校验：标签不得超出图表可视区（T46/47/53 曾越界 x<0——"远置"真相）。
            # 修复：旧 1486/2450 为 chart89 画布硬编码；改用保守统一界
            # （状态域最大 x2=1480 → +220 余量；y2=930 → 底带 1050 + 余量）。
            _mxX = max((r[0] + r[2] for r in states.values()), default=1486.0)
            _ys = [r[1] + r[3] for r in states.values()]
            for _t in trans.values():
                for _jp in (_t.get('jpos') or ()):
                    _ys.append(_jp[1] + 7)
                if _t.get('chain'):
                    for _s8, _d8, _mdd, _ll in _t['segs']:
                        _ys.extend([_s8[5], _d8[5]])
            _mxY = max(_ys) if _ys else 2450.0
            _mxY = max(_mxY, 2450.0)
            if lx < -40 or lx + lw > _mxX + 500 or ly < -40 or ly + lh > _mxY + 500:
                problems.append(f'{xmlpath}: T{ssid} 标签越界图表区[{lx:.0f} {ly:.0f} {lx+lw:.0f} {ly+lh:.0f}]')
            _hit = None
            for _s8, _d8 in _segs_all:
                ax, ay, bx, by = _s8[4], _s8[5], _d8[4], _d8[5]
                if abs(ay - by) < 0.5:
                    if ly < ay < ly + lh and min(ax, bx) < lx + lw and lx < max(ax, bx):
                        _hit = f'线段({ax:.0f},{ay:.0f})-({bx:.0f},{by:.0f})'; break
                else:
                    if lx < ax < lx + lw and min(ay, by) < ly + lh and ly < max(ay, by):
                        _hit = f'线段({ax:.0f},{ay:.0f})-({bx:.0f},{by:.0f})'; break
            if _hit is None:
                for _jx, _jy in _jpos_all:
                    nx = max(lx, min(_jx, lx + lw)); ny = max(ly, min(_jy, ly + lh))
                    if math.hypot(_jx - nx, _jy - ny) <= 7.01:
                        _hit = f'结点({_jx:.0f},{_jy:.0f})'; break
            if _hit:
                _cid = os.path.basename(xmlpath).replace('chart_', '').replace('.xml', '')
                if ssid not in CHART_EXCEPTIONS.get(_cid, ()):
                    problems.append(f'{xmlpath}: T{ssid} 标签压{_hit}')
        # 标签互叠
        labs = [(ssid, t['label']) for ssid, t in trans.items() if t.get('label')]
        _exov = CHART_EXCEPTIONS.get(_cid, ())
        for i in range(len(labs)):
            for j in range(i + 1, len(labs)):
                a, la = labs[i]; b, lb = labs[j]
                if a in _exov or b in _exov:
                    continue
                if la[0] < lb[0] + lb[2] and lb[0] < la[0] + la[2] and \
                   la[1] < lb[1] + lb[3] and lb[1] < la[1] + la[3]:
                    problems.append(f'{xmlpath}: 标签重叠 T{a} x T{b}')
        # ===== 锚点标准等分位·分级容差（用户规则 A，XML 真身版）=====
        # 教训：config 空间检查曾被"假 PASS"（锚点按槽位步进写入磁盘而 config 里是等分位）——
        # 本检查直接解析 WORK 中写出的磁盘 XML（与写后一致性同一原则）。
        # 每状态每边 n 个锚点 → 预期等分位 k/(n+1)；偏差分级：≤6px 硬合格、
        # 6~12px 必出 [warn] 行（计入报告，不 FAIL）、>12px 未登记例外 = FAIL、
        # 已登记 CHART_EXCEPTIONS = [warn]。默认转移 t=0.25 豁免（§3.1）。
        _cid = os.path.basename(xmlpath).replace('chart_', '').replace('.xml', '')
        _ex = CHART_EXCEPTIONS.get(_cid, ())
        try:
            _art = ET.parse(os.path.join(workdir, xmlpath))
        except Exception:
            _art = None
        if _art is not None:
            _states_xml = {}   # ssid -> [x1, y1, w, h]
            for _st_e in _art.iter('state'):
                _sidp = _st_e.find("P[@Name='position']")
                if _sidp is None:
                    continue
                _vals = [float(v) for v in _sidp.text.strip('[]').split()]
                _states_xml[_st_e.attrib['SSID']] = (_vals[0], _vals[1], _vals[2], _vals[3])
            _div = {}   # (state, edge) -> [(ssid, 锚点沿边轴偏移, 边起点, 边长)]
            for _t_e in _art.iter('transition'):
                _tsid = _t_e.attrib['SSID']
                _src = _t_e.find('src')
                if _src is None or _src.find("P[@Name='SSID']") is None:
                    continue   # 默认转移豁免（src 无 SSID 引用，t=0.25 固定）
                for _sr in (_src, _t_e.find('dst')):
                    _i8 = _sr.find("P[@Name='intersection']")
                    if _i8 is None:
                        continue
                    _nums = [float(v) for v in _i8.text.strip('[]').split()]
                    _x, _y = _nums[4], _nums[5]
                    for _st, (_x1, _y1, _w, _h) in _states_xml.items():
                        if abs(_x - _x1) <= 2 and _y1 <= _y <= _y1 + _h:
                            _div.setdefault((_st, 'L'), []).append((_tsid, _y - _y1, _y1, _h)); break
                        if abs(_x - (_x1 + _w)) <= 2 and _y1 <= _y <= _y1 + _h:
                            _div.setdefault((_st, 'R'), []).append((_tsid, _y - _y1, _y1, _h)); break
                        if abs(_y - _y1) <= 2 and _x1 <= _x <= _x1 + _w:
                            _div.setdefault((_st, 'T'), []).append((_tsid, _x - _x1, _x1, _w)); break
                        if abs(_y - (_y1 + _h)) <= 2 and _x1 <= _x <= _x1 + _w:
                            _div.setdefault((_st, 'B'), []).append((_tsid, _x - _x1, _x1, _w)); break
            for (_st, _edge), _items in sorted(_div.items()):
                _n = len(_items)
                if _n < 2:
                    continue
                for _k, (_sid, _pos, _orig, _len) in enumerate(sorted(_items, key=lambda v: v[1])):
                    _exp = (_k + 1) / (_n + 1) * _len
                    _dev = abs(_pos - _exp)
                    if _dev > 12:
                        if _sid not in _ex:
                            problems.append(f'{xmlpath}: T{_sid} 锚点{_st}.{_edge} 等分位偏差 {_dev:.1f}px>12'
                                            f'（预期 {(_k + 1) * 100 / (_n + 1):.0f}% 位 {_exp:.0f}，未登记例外）')
                        else:
                            print(f'[warn] {xmlpath}: T{_sid} 锚点{_st}.{_edge} 等分位偏差 {_dev:.1f}px>12'
                                  f'（已登记 CHART_EXCEPTIONS 例外）')
                    elif _dev > 6:
                        print(f'[warn] {xmlpath}: T{_sid} 锚点{_st}.{_edge} 等分位偏差 {_dev:.1f}px（6~12 带，'
                              f'第 {_k + 1}/{_n} 位）')
    return problems

# ---------------------------------------------------------------------------
# 重打包
# ---------------------------------------------------------------------------
def repack(src_slx, dst_slx, workdir, modified):
    """重打包 .slx。为与原生 Simulink 保存方式一致，逐条目保留原 zip 的压缩方法
    （原生 .slx 的 XML 条目多为 ZIP_STORED 不压缩）；仅修改过的条目重写时
    沿用其原始压缩方法。避免把所有条目重压成 DEFLATE 导致文件体积迥异，
    造成 diff/看管工具噪音与人为误判"新模型内容变少"。
    """
    with zipfile.ZipFile(src_slx) as zin:
        names = zin.namelist()
        data = {n: zin.read(n) for n in names}
        # 记录每个条目在原生包中的压缩方法，重打包时逐条目沿用
        methods = {info.filename: info.compress_type for info in zin.infolist()}
    for m in modified:
        with open(os.path.join(workdir, m), 'rb') as f:
            data[m] = f.read()
    with zipfile.ZipFile(dst_slx, 'w') as zout:
        for n in names:
            # 沿用原生压缩方法：Stored 的仍是 Stored，Deflated 的仍是 Deflated
            zout.writestr(n, data[n], compress_type=methods.get(n, zipfile.ZIP_STORED))

def main():
    import sys
    args = sys.argv[1:]
    # 布局数据配置：默认工程根 tools/<项目数据表>.py。bcm_layout.py 为项目特化文件名
    #（换项目：改此处文件名或显式 --config=<数据表.py>；路径解析规则同上，ports.json 同理）
    config = os.path.join(PROJECT_ROOT, 'tools', 'bcm_layout.py')
    for a in list(args):
        if a.startswith('--config='):
            args.remove(a)
            config = a.split('=', 1)[1]
    load_config(config)
    # 实测端口（默认工程根 tools/ports.json）
    ports_json = os.path.join(PROJECT_ROOT, 'tools', 'ports.json')
    if '--no-ports' in args:
        args.remove('--no-ports')
        ports_json = None
    else:
        for a in list(args):
            if a.startswith('--ports='):
                args.remove(a)
                ports_json = a.split('=', 1)[1]
    # 逐单元执行：--only=<key[,key...]>，不传=全量
    only = None
    for a in list(args):
        if a.startswith('--only='):
            args.remove(a)
            only = a.split('=', 1)[1]
    only = only_units(only)
    if len(args) < 2:
        print('用法: slx_layout.py <输入.slx> <输出.slx> [--config=<布局配置.py>] [--only=<单元key,...>] [--no-ports | --ports=<文件>]')
        sys.exit(1)
    global MEASURED_OFFSETS, MEASURED_OFFSETS_FALLBACK, LABEL_META
    if ports_json:
        MEASURED_OFFSETS, MEASURED_OFFSETS_FALLBACK = load_measured_offsets(ports_json)
    else:
        MEASURED_OFFSETS = MEASURED_OFFSETS_FALLBACK = None
    LABEL_META = load_label_meta(ports_json) if ports_json else {}
    if MEASURED_OFFSETS:
        print(f'实测端口偏移覆盖: {len(MEASURED_OFFSETS)} 个块')
    src_slx, dst_slx = args[0], args[1]
    if os.path.exists(WORK):
        import shutil
        shutil.rmtree(WORK, ignore_errors=True)
    os.makedirs(WORK)
    with zipfile.ZipFile(src_slx) as z:
        z.extractall(WORK)
    print('解包完成')
    apply_systems(WORK, only)
    apply_charts(WORK, only)
    problems = verify_systems(WORK, only) + verify_charts(WORK, only) + verify_semantic_labels(WORK, src_slx, CHARTS, only)
    if problems:
        print('[LAYOUT] VERIFY FAIL (%d)' % len(problems))
        for p in problems:
            print('  -', p)
        sys.exit(2)
    print('[LAYOUT] VERIFY PASS')
    modified = [p for p, _ in CANVAS_LAYO通用 if only is None or p in only] \
             + [xmlname for xmlname, *_ in CHARTS if only is None or xmlname in only]
    repack(src_slx, dst_slx, WORK, modified)
    print(f'打包完成 -> {dst_slx}')
    # 清理本次临时解包目录（防 temp/ 堆积）
    import shutil
    shutil.rmtree(WORK, ignore_errors=True)


# ---------------------------------------------------------------------------
# 语义等价校验（方案 A 硬性闸门：主对话语义级核验教训）
# 对指定 chart：每条带标签转移按 (label, src_form, end_form) 归一化：
#   src_form / end_form = 状态名（若落在状态上）或 'J'（junction/其它）。
# end_form 沿"重定向 dst"链解析（链式复合转移的语义终点 = 末段 dst 状态）。
# 新旧（src_slx 与 workdir 修正后）集合必须一致；另输出标签边形态分布。
# ---------------------------------------------------------------------------
def _label_forms(xmlpath, states_by_sid):
    import xml.etree.ElementTree as _ET
    tree = _ET.parse(xmlpath)
    root = tree.getroot()
    jid = {}
    for j in root.iter('junction'):
        jid[j.attrib['SSID']] = True
    def form(sid):
        if sid is None:
            return 'None'
        if sid in states_by_sid:
            return 'st:' + states_by_sid[sid]
        return 'J'
    ts = []
    for tr in root.iter('transition'):
        lab = tr.find("P[@Name='labelString']")
        if lab is None or not (lab.text or '').strip():
            continue
        ssid = tr.attrib['SSID']
        src = tr.find('src'); dst = tr.find('dst')
        def sid_of(e):
            if e is None: return None
            p = e.find("P[@Name='SSID']")
            return p.text if p is not None else None
        s = sid_of(src); d = sid_of(dst)
        # 重定向 dst 链：终点 = 末段状态（若 dst 为 junction 且有唯一后续转移则追溯）
        seen = set()
        while d is not None and d in jid and d not in seen:
            seen.add(d)
            nxt = None
            for tr2 in root.iter('transition'):
                s2p = tr2.find('src')
                s2 = sid_of(s2p)
                if s2 == d and tr2.attrib['SSID'] != ssid and (sid_of(tr2.find('dst')) is not None):
                    nxt = sid_of(tr2.find('dst'))
                    break
            if nxt is None or nxt in seen:
                break
            d = nxt
        ts.append((lab.text, form(s), form(d)))
    return ts

def verify_semantic_labels(workdir, src_slx_path, charts, only=None):
    import zipfile
    problems = []
    for chart in charts:
        xmlname = chart[0]
        if only is not None and xmlname not in only:
            continue
        states = chart[1]
        _nmap = {sid: states[sid][0] and 'S_' + sid or 'S_' + sid for sid in states}
        nmap = {}
        for sid in states:
            nmap[sid] = 'S_' + sid
        # 旧（src slx）
        try:
            z = zipfile.ZipFile(src_slx_path)
            raw = z.read(xmlname).decode('utf-8')
            import tempfile as _tf, os as _os
            _f = _tf.NamedTemporaryFile('w', suffix='.xml', delete=False, encoding='utf-8', newline='')
            _f.write(raw); _f.close()
            old = sorted(_label_forms(_f.name, nmap))
            _os.unlink(_f.name)
        except Exception as e:
            problems.append(f'{xmlname}: 语义等价校验无法读取旧模型 {e}')
            continue
        new = sorted(_label_forms(_os.path.join(workdir, xmlname), nmap))
        keep = 'keep'
        old_d = {x: old.count(x) for x in set(old)}
        new_d = {x: new.count(x) for x in set(new)}
        if old_d != new_d:
            only_old = {k: v for k, v in old_d.items() if new_d.get(k) != v}
            only_new = {k: v for k, v in new_d.items() if old_d.get(k) != v}
            problems.append(f'{xmlname}: 语义等价校验不一致（标记计数差：旧独有 {only_old}；新独有 {only_new}）')
        form_old = {}
        for (lab, s, e) in old:
            form_old.setdefault((s, e), 0)
            form_old[(s, e)] += 1
        form_new = {}
        for (lab, s, e) in new:
            form_new.setdefault((s, e), 0)
            form_new[(s, e)] += 1
        print(f'{xmlname}: 标签边形态分布 新: {sorted((k, v) for k, v in form_new.items())}')
        if form_old != form_new:
            if form_old.keys() != form_new.keys():
                problems.append(f'{xmlname}: 标签边形态分布不一致（旧 {sorted(form_old)}；新 {sorted(form_new)}）')
    return problems


if __name__ == '__main__':
    main()
