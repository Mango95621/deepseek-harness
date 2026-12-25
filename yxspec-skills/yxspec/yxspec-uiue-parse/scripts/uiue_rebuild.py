#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
uiue_rebuild.py — 按修正规则重建(无 _meta/_work,备注命名,共用元素去重)
用法: python uiue_rebuild.py --export <export_all> --anno <anno_map.json> --out <测试3>

⚠ 覆盖铁律：本脚本写 ue/<域>/<屏>.md 骨架时**不比对旧内容、直接覆盖**。
  A7/A8 之后（ue 已填充）**禁止对同一产物树重跑**——重跑 = 清空填充内容。
  只允许：A6 阶段首次建树，或对全新导出目录重建。补/改单屏请改对应文件，勿整树重跑。
"""
import argparse, json, os, re, shutil, subprocess, sys, hashlib
from pathlib import Path
from collections import defaultdict

sys.stdout.reconfigure(encoding='utf-8', errors='replace')

def clean(s): return re.sub(r'[\\/:*?"<>|\x00-\x1f]', '_', str(s or '')).strip()


def _w(p):
    """Windows 长路径串：`\\\\?\\` + 全反斜杠绝对路径（突破 260 字符上限：导出端 Node 能写入超长路径，Python 常规
    API 却读不到——实测切片全路径 263 字符时 copytree 报 WinError 3）。
    ⚠ 必须是**字符串且全程反斜杠**：MSYS2 版 Python 的 os.sep='/'，pathlib / os.path.join 会拼出正斜杠，
    `\\\\?\\` 前缀遇正斜杠即失效，所以长路径下的拼接一律用本模块的 `_wj`，不用 Path / os.path.join。非 Windows 原样。"""
    if os.name != 'nt':
        return str(p)
    s = os.path.abspath(str(p)).replace('/', '\\')
    return s if s.startswith('\\\\?\\') else '\\\\?\\' + s


def _wj(base, name):
    return base + ('\\' if os.name == 'nt' else '/') + name


def _lp(p):
    """兼容旧调用：返回普通 Path（目录级路径一般不超长；超长风险在文件级，由 _copy_dir / _rm_tree 处理）。"""
    return Path(p)


def _copy_dir(src, dst):
    """逐文件拷贝一层目录（切片目录是平铺的），长路径安全。"""
    sw, dw = _w(src), _w(dst)
    os.makedirs(dw, exist_ok=True)
    for name in os.listdir(sw):
        if os.path.isfile(_wj(sw, name)):
            shutil.copy2(_wj(sw, name), _wj(dw, name))


def _rm_tree(p):
    """递归删除目录，长路径安全（rmtree 内部用 os.path.join 拼正斜杠，遇超长文件会删不掉）。"""
    root = _w(p)
    if not os.path.isdir(root):
        return

    def rm(d):
        for name in os.listdir(d):
            q = _wj(d, name)
            if os.path.isdir(q) and not os.path.islink(q):
                rm(q)
            else:
                os.remove(q)
        os.rmdir(d)
    try:
        rm(root)
    except OSError as e:
        print(f'[rebuild] 清理 {p} 未完全成功：{e}', file=sys.stderr)


def screens_from_name_map(name_map, anno, export):
    """以定名步 name_map.json 为**唯一命名来源**（契约 §一·A 现行命名）：
    大仓目录 = `qa_` 层名原样；小仓 = `<域NN>-<屏NN>` + `qb_` 层名原样；UE_P 用域号/屏号。"""
    anno_by_id = {x['screenId']: x for x in anno}
    out = []
    for s in name_map.get('screens', []):
        sid = s['screen_nodeId']
        safe_id = sid.replace(':', '_')
        if not _lp(export / safe_id).is_dir():
            continue
        dl = clean(f"{s['domain_code']}-{s['screen_code']}{s['screen_name']}")
        out.append({'safe_id': safe_id, 'deliverable': dl, 'domain': clean(s['domain_name']),
                    'uep_dom': s['domain_code'], 'screen_code': s['screen_code'],
                    'orig': s['screen_name'], 'anno': (anno_by_id.get(sid) or {}).get('annoText', '') or s.get('anno', ''),
                    'fallback': s.get('screen_code_src') != 'screen-annotation'})
    return out

def gen_screen_doc(els_json, sc, dl):
    """直接用 mg_exportapi 的 elements.json(idx→file) 生成 UI屏文档+manifest，保证 元素↔图 对齐。
    els_json: {elements:[{idx,file,name,type,x,y,w,h,nodeId}]}（file 相对 图片/ 目录）
    """
    els = sorted(els_json.get('elements', []), key=lambda e: int(e.get('idx', 0)))
    ANNO = re.compile(r'^组件\s*\d+$')  # 黄圈+数字 标注(规则: 标注剔除)
    els = [e for e in els if not (e.get('type') == 'INSTANCE' and ANNO.match((e.get('name') or '').strip()))]
    man = {'screen': dl, 'source': 'mg_exportapi', 'elements': []}
    rows = []
    for e in els:
        f = e.get('file', '')
        man['elements'].append({
            'name': e.get('name',''), 'type': e.get('type',''),
            'x': e.get('x',0), 'y': e.get('y',0), 'w': e.get('w',0), 'h': e.get('h',0),
            'z': int(e.get('idx', 0)) + 1, 'nodeId': e.get('nodeId',''),
            'file': f,  # 相对 图片/
        })
        # MasterGo 一手数据透传：组件变体状态（集合/本帧取值/全部取值）与文本元素的显示文字
        if e.get('variant'):
            man['elements'][-1]['variant'] = e['variant']
        if e.get('text') not in (None, ''):
            man['elements'][-1]['text'] = e['text']
        if e.get('font'):
            man['elements'][-1]['font'] = e['font']   # 文本字体 7 字段（MasterGo 文本样式/填充/对齐）
        # 方案 2 / 屏外豁免标记透传：bgRef=弹窗背景参考（还原时不画，只对照效果图）；offscreen=设计本意的屏外内容（滚动/分页）；srcName=设计稿原名
        for k in ('bgRef', 'offscreen', 'srcName'):
            if e.get(k):
                man['elements'][-1][k] = e[k]
        _note = '背景参考（弹窗叠在该页面上；还原时不画，仅对照效果图）' if e.get('bgRef') else ('屏外内容（滚动列表后续项/分页，设计本意）' if e.get('offscreen') else '')
        rows.append(f"| {e.get('name','')} | {e.get('type','')} | `图片/{f}` | ({e.get('x',0)},{e.get('y',0)}) | {e.get('w',0)}x{e.get('h',0)} | {_note} |")
    md = f"# 【{dl}】\n\n> 元素图片由 MasterGo API 真实导出；坐标/尺寸 = 文档真实节点；共 {len(els)} 元素单元\n\n| 名称 | 类型 | 图片 | 坐标 | 尺寸 | 说明 |\n| --- | --- | --- | --- | --- | --- |\n" + '\n'.join(rows) + '\n'
    (sc / f'{dl}.md').write_text(md, encoding='utf-8')
    (sc / 'manifest.json').write_text(json.dumps(man, ensure_ascii=False, indent=1), encoding='utf-8')
    return man


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--export', required=True)
    ap.add_argument('--anno', required=True)
    ap.add_argument('--names', required=True, help='full_frames.json')
    ap.add_argument('--out', required=True)
    ap.add_argument('--scripts-dir', default=str(Path(__file__).resolve().parent))
    ap.add_argument('--name-map', default='', help='定名步 corpus/_meta/name_map.json；给出即以它为唯一命名来源（现役），'
                    '缺省走旧「备注【NN-NN】/画板出现序」推名（遗留，会与定名步分叉）')
    ap.add_argument('--legacy-common', action='store_true',
                    help='遗留：启用共用元素去重写 ui/_common/（契约已取消该机制，缺省关闭）')
    a = ap.parse_args()

    export = Path(a.export)
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    # 清旧内容（不删根目录，避免 Windows 文件锁）
    for sub in ('ui', 'ue'):
        if (out/sub).exists():
            _rm_tree(out/sub)

    anno = json.loads(Path(a.anno).read_text(encoding='utf-8'))
    names = {f['id'].replace(':','_'): f['name'] for f in json.loads(Path(a.names).read_text(encoding='utf-8'))['frames']}

    # ---- 0) 域目录名 = 中文大仓标签（qa_ 去前缀；模板权威 `ue/<大仓>/`，V5.0 修正：
    #      此前用备注编号/画板序号产数字目录，与模板及上轮交付形态分叉，2026-10-06 曾事后改名补救、
    #      未修源码致重跑复发——本版直接以 board(画板名=大仓名) 为域目录名，编号仅作屏号/UE_P 标识） ----
    def _dom_dir(board: str) -> str:
        return clean(board)

    # ---- 1) 命名：现役 = 定名步 name_map（唯一来源）；无 name_map 时走下方遗留推名 ----
    pat = re.compile(r'【(\d{1,2})-(\d{1,2})】\s*(.+)')
    screens = []  # {safe_id, deliverable, domain, screen_code, orig, anno}
    unmapped = []
    seen_names = set()
    if a.name_map:
        screens = screens_from_name_map(json.loads(Path(a.name_map).read_text(encoding='utf-8')), anno, export)
    for s in ([] if a.name_map else anno):
        safe_id = s['screenId'].replace(':','_')
        if not (export / safe_id).is_dir(): continue
        txt = s.get('annoText','')
        m = pat.match(txt)
        if m:
            dn, sn, nm = _dom_dir(s.get('board','')), m.group(1).zfill(2), clean(m.group(2).strip() + m.group(3).strip())
            dl = f'{dn}-{sn}{nm}'
            if dl in seen_names:
                # 重名: 加后缀 _2 _3 保留备注命名（记入 name_report needs_clarify 名单）
                n = 2
                while f'{dl}_{n}' in seen_names: n += 1
                dl = f'{dl}_{n}'
                seen_names.add(dl)
                screens.append({'safe_id': safe_id, 'deliverable': dl, 'domain': dn, 'screen_code': sn,
                              'orig': s['screenName'], 'anno': txt, 'dup': True})
            else:
                seen_names.add(dl)
                screens.append({'safe_id': safe_id, 'deliverable': dl, 'domain': dn, 'screen_code': sn, 'orig': s['screenName'], 'anno': txt})
        else:
            unmapped.append({'safe_id': safe_id, 'orig': s['screenName'], 'reason': 'no_anno_or_format', 'anno': txt})

    # 无备注/不匹配的,用画板(中文大仓)内出现序做屏号 fallback 命名(记入 name_report needs_clarify 名单)
    board_order = []
    for s in anno:
        b = s.get('board','')
        if b and b not in board_order: board_order.append(b)
    fb_idx = 0
    for u in unmapped:
        b = next((s.get('board','') for s in anno if s['screenId'].replace(':','_')==u['safe_id']), '')
        bi = board_order.index(b) if b in board_order else len(board_order)
        dn = _dom_dir(b)
        existing = [x for x in screens if x['domain']==dn]
        sn = f'{len(existing):02d}'
        dl = f'{dn}-{sn}{clean(u["orig"])}'
        if dl not in seen_names:
            seen_names.add(dl)
            screens.append({'safe_id': u['safe_id'], 'deliverable': dl, 'domain': dn, 'screen_code': sn,
                          'orig': u['orig'], 'anno': u.get('anno',''), 'fallback': True})
        fb_idx += 1

    # ---- 2) 构建每屏(语料+UI文档) ----
    mg_md = Path(a.scripts_dir) / 'mg_md.py'
    all_manifests = {}  # deliverable → elements 列表(供去重)
    screen_dirs = {}    # deliverable → Path
    for s in screens:
        # 源/目的一律走长路径前缀：切片名长 + 工作区深时全路径会超 260 字符
        src = _lp(export / s['safe_id'])
        dn, dl = s['domain'], s['deliverable']
        sc = _lp(out / 'ui' / dn / dl)
        sc.mkdir(parents=True, exist_ok=True)
        screen_dirs[dl] = sc
        # 拷图片+效果图
        if (src/'图片').is_dir(): _copy_dir(src/'图片', sc/'图片')
        if (src/'效果图.png').is_file(): shutil.copy2(_w(src/'效果图.png'), _w(sc/'效果图.png'))
        # .export.json
        imgd = sc/'图片'
        if imgd.is_dir():
            items = []
            for p in sorted(imgd.glob('*.png'), key=lambda x: int(m.group(1)) if (m:=re.match(r'z(\d+)_',x.name)) else 10**9):
                mm = re.match(r'z(\d+)_', p.name)
                items.append({'idx': int(mm.group(1)) if mm else len(items)+1, 'file': p.name})
            if items: (imgd/'.export.json').write_text(json.dumps(items, ensure_ascii=False), encoding='utf-8')
        # 直接生成 UI 屏文档+manifest（idx→file 对齐，不用 mg_md 的位置配图）
        ej = src / 'elements.json'
        if ej.exists():
            els_json = json.loads(ej.read_text(encoding='utf-8'))
            mfd = gen_screen_doc(els_json, sc, dl)
        else:
            mfd = {'screen': dl, 'elements': []}
        all_manifests[dl] = mfd

    # ---- 3) 共用元素去重（遗留，契约 2026-09-10 已取消；仅 --legacy-common 时启用）----
    shared_count = 0
    if not a.legacy_common:
        _rm_tree(out/'ui'/'_common')   # 清掉旧轮遗留，避免门禁 no_common_dir 必挂
    common_dir = out/'ui'/'_common'/'elements'
    if a.legacy_common:
        common_dir.mkdir(parents=True, exist_ok=True)
    # 扫全屏 manifest 找共用
    elem_map = defaultdict(list)  # (name,type,w,h) → [(deliverable, file)]
    COMPONENT_PAT = re.compile(r'^(icon_|Telltale_|ic_|btn_|img_)', re.I)
    for dl, mf in (all_manifests.items() if a.legacy_common else []):
        for e in mf.get('elements', []):
            nm, ty = e.get('name',''), e.get('type','')
            w, h = e.get('w',0), e.get('h',0)
            f = e.get('file','') or e.get('_file','')
            if not f: continue
            if COMPONENT_PAT.match(nm) and w > 0:
                elem_map[(nm,ty,w,h)].append((dl, f))
    # 共用组 → _common（PNG 文件级引用 + 清单）
    shared_count = 0
    shared_map = {}  # (nm,ty,w,h) → common PNG 相对路径
    inventory = ['# 共用元素清单\n\n| 元素名 | 类型 | 尺寸 | PNG 文件 | 出现屏数 | 引用路径 |\n| --- | --- | --- | --- | --- | --- |\n']
    for key, occurrences in sorted(elem_map.items()):
        unique_screens = set(o[0] for o in occurrences)
        if len(unique_screens) < 2: continue
        nm, ty, w, h = key
        uid = re.sub(r'[^\w\-]', '_', f'{nm}_{w}x{h}')[:60]
        cdir = common_dir / uid
        cdir.mkdir(parents=True, exist_ok=True)
        png_name = None
        for dl, f in occurrences:
            # elements.json 的 file 相对 图片/ 目录
            src_png = screen_dirs[dl] / '图片' / f
            if src_png.exists():
                dst = cdir / src_png.name
                if not dst.exists(): shutil.copy2(src_png, dst)
                png_name = src_png.name
                break
        if not png_name: continue
        # 引用路径 = 从屏目录到 _common PNG 文件的相对路径
        shared_map[key] = f'../_common/elements/{uid}/{png_name}'
        shared_count += 1
        inventory.append(f'| {nm} | {ty} | {w}x{h} | {png_name} | {len(unique_screens)} | `ui/_common/elements/{uid}/{png_name}` |\n')
    if a.legacy_common:
        (out/'ui'/'_common'/'共用元素清单.md').write_text('\n'.join(inventory)+'\n', encoding='utf-8')

    # 回写 manifest + 屏 md 里的共用元素引用(双链)
    for dl, mf in all_manifests.items():
        sc = screen_dirs[dl]
        modified = False
        for e in mf.get('elements', []):
            nm, ty = e.get('name',''), e.get('type','')
            w, h = e.get('w',0), e.get('h',0)
            key = (nm, ty, w, h)
            if key in shared_map:
                old_file = e.get('file','')
                e['_file_orig'] = old_file
                e['file'] = shared_map[key]  # 双链到 _common
                e['shared'] = True
                modified = True
        if modified:
            (sc/'manifest.json').write_text(json.dumps(mf, ensure_ascii=False, indent=1), encoding='utf-8')
        # 屏 md 中的图片引用替换
        mdf = sc/f'{dl}.md'
        if mdf.exists():
            txt = mdf.read_text(encoding='utf-8')
            for (nm,ty,w,h), rel in shared_map.items():
                # 替换 `图片/zNNN_名.png` → 共用相对路径
                pat_img = re.compile(r'图片/z\d+_' + re.escape(nm) + r'\.png')
                txt = pat_img.sub(rel, txt)
            mdf.write_text(txt, encoding='utf-8')

    # ---- 4) UE 逐屏骨架 ----
    # ⚠ 本骨架仅为 A7 初始脚手架：现役 UE 八节结构/表列/语义-动态性口径/元素级锚定（表行锚+元素名、无 eid 列）/待确认（由澄清+§八.3承载、不单列章）=
    #    references/uiue-ue-template.md；A7 按该模板重构表列（归并静态装饰组、去 eid 列、补语义/动态性）并逐屏填充。
    # UE_P 唯一化（契约 §二"每屏一个机读 id"）：同域 screen_code 重复（变体屏 _2/_3、
    # 同号不同名）时按出现顺序追加 _2/_3… 后缀，保证 ue 文档页头 / 元素 eid 两方一致且全域唯一。
    _uep_seen = {}
    for s in screens:
        key = (s['domain'], s['screen_code'])
        k = _uep_seen.get(key, 0) + 1
        _uep_seen[key] = k
        s['uep_seq'] = s['screen_code'] if k == 1 else f"{s['screen_code']}_{k}"
    for s in screens:
        dn, dl = s['domain'], s['deliverable']
        ud = out/'ue'/dn
        ud.mkdir(parents=True, exist_ok=True)
        mf = all_manifests.get(dl, {})
        els = mf.get('elements', [])
        # 五节骨架（模板权威 = templates/uiue-ue-template.md）：坐标/尺寸/类型/图片不进 ue，元素列只放 manifest 名
        ui_dir = f'../../ui/{dn}/{dl}'
        L = [f'# {dl}\n']
        L.append(f'> **关联 UI**：[{dl}]({ui_dir}/{dl}.md) · [效果图]({ui_dir}/效果图.png)　'
                 f'**总览**：[总览](../../总览.md)\n')
        L.append(f'> 标识：`UE_P{s.get("uep_dom", dn)}_{s["uep_seq"]}` · 域：`{s.get("uep_dom", dn)}` · 本屏 {len(els)} 元素单元\n')
        L.append(f'<一句话界面说明> 🟨\n\n')
        L.append('## 一、界面分区\n\n| 分区 | 包含元素 | 作用 🟨 |\n| --- | --- | --- |\n| （待填） | | |\n\n')
        # 表头与元素行必须同一段（L 以 '\n' 连接，拆成多项会在行间插空行把表打断）
        L.append('## 二、可见元素\n\n### 2.1 （按功能组分组） 🟨\n\n| 元素 | 语义与显示规则 🟨 |\n| --- | --- |\n'
                 + ''.join(f"| {e.get('name','')} |  |\n" for e in els))
        L.append('\n## 三、显示条件 🟨\n\n| 元素/状态 | 条件 | 来源 |\n| --- | --- | --- |\n\n')
        L.append('## 四、用户操作 🟨\n\n| 前置 | 操作 | 结果 |\n| --- | --- | --- |\n\n'
                 '### 事件（非用户主动触发）\n\n| 事件 | 触发源 | 本屏响应 | 依据 |\n| --- | --- | --- | --- |\n\n')
        L.append('## 五、界面跳转 🟨\n\n| 去向 | 条件 |\n| --- | --- |\n\n')
        (ud/f'{dl}.md').write_text('\n'.join(L)+'\n', encoding='utf-8')

    # ---- 5) 总览 ----
    domains_sorted = sorted(set(s['domain'] for s in screens),
                            key=lambda d: (board_order.index(d) if d in board_order else 999))
    ov = [f'# UIUE 分屏总览（{len(screens)} 屏 · {len(domains_sorted)} 域）\n']
    ov.append(f'> 命名规则：`<中文大仓>-<屏NN><屏名>`（域目录 = MasterGo 画板名 = qa_ 中文大仓；屏号来自备注 `【NN-NN】`）；共用元素在 `ui/_common/`。\n\n')
    ov.append('## 域总表\n\n| 域 | 屏数 | UI | UE |\n| --- | --- | --- | --- |\n')
    for dn in domains_sorted:
        cnt = sum(1 for s in screens if s['domain']==dn)
        ov.append(f'| {dn} | {cnt} | [ui](./ui/{dn}) | [ue](./ue/{dn}) |\n')
    ov.append('\n## 逐屏索引\n\n| 交付名 | 域 | UI | UE | 备注 |\n| --- | --- | --- | --- | --- |\n')
    for s in sorted(screens, key=lambda x: (x['domain'], x['screen_code'])):
        fallback = ' ⚠fallback' if s.get('fallback') else ''
        ov.append(f"| {s['deliverable']} | {s['domain']} | [UI](./ui/{s['domain']}/{s['deliverable']}/{s['deliverable']}.md) | [UE](./ue/{s['domain']}/{s['deliverable']}.md) |{fallback}\n")
    (out/'总览.md').write_text(''.join(ov)+'\n', encoding='utf-8')


    # ---- 7) README ----
    (out/'README.md').write_text(
        f'# UIUE 分屏双文档\n\n'
        f'- {len(domains_sorted)} 域 / {len(screens)} 屏\n'
        f'- 命名: 域NN-屏NN+屏名（来自 MasterGo 备注）\n'
        f'- 共用元素: ui/_common/elements/（{shared_count} 组去重）\n'
        f'- ui/ = 视觉/坐标/资源；ue/ = 界面事实\n'
        f'- 未定事实在 ue 正文原位以〔待确认〕标记\n', encoding='utf-8')

    # （_总览.html 已于 2026-09-11 退役，mg_overview.py 不再调用）

    print(f'OK: {len(domains_sorted)} 域 / {len(screens)} 屏 / 共用元素 {shared_count} 组 → {out}')

if __name__ == '__main__':
    main()
