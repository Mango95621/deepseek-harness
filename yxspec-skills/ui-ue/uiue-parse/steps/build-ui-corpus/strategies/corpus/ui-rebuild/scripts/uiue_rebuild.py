#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
uiue_rebuild.py — 按修正规则重建(无 _meta/_work,备注命名,共用元素去重)
用法: python uiue_rebuild.py --export <export_all> --anno <anno_map.json> --out <测试3>

⚠ 覆盖铁律：本脚本写 ue/<域>/<屏>.md 骨架与 澄清/<域>/<屏>-澄清.md 时**不比对旧内容、直接覆盖**。
  A7/A8 之后（澄清已生成/已回填、ue 已填充）**禁止对同一产物树重跑**——重跑 = 清空回填留痕（违 node-flow §五闭环留痕硬规则）。
  只允许：A6 阶段首次建树，或对全新导出目录重建。补/改单屏请改对应文件，勿整树重跑。
"""
import argparse, json, re, shutil, subprocess, sys, hashlib
from pathlib import Path
from collections import defaultdict

sys.stdout.reconfigure(encoding='utf-8', errors='replace')

def clean(s): return re.sub(r'[\\/:*?"<>|\x00-\x1f]', '_', str(s or '')).strip()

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
        rows.append(f"| {e.get('name','')} | {e.get('type','')} | `图片/{f}` | ({e.get('x',0)},{e.get('y',0)}) | {e.get('w',0)}x{e.get('h',0)} |  |")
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
    a = ap.parse_args()

    export = Path(a.export)
    out = Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    # 清旧内容（不删根目录，避免 Windows 文件锁）
    for sub in ('ui','ue'):
        if (out/sub).exists():
            shutil.rmtree(out/sub, ignore_errors=True)

    anno = json.loads(Path(a.anno).read_text(encoding='utf-8'))
    names = {f['id'].replace(':','_'): f['name'] for f in json.loads(Path(a.names).read_text(encoding='utf-8'))['frames']}

    # ---- 1) NN-NN 命名(来自备注) ----
    pat = re.compile(r'【(\d{1,2})-(\d{1,2})】\s*(.+)')
    screens = []  # {safe_id, deliverable, domain, screen_code, orig, anno}
    unmapped = []
    seen_names = set()
    for s in anno:
        safe_id = s['screenId'].replace(':','_')
        if not (export / safe_id).is_dir(): continue
        txt = s.get('annoText','')
        m = pat.match(txt)
        if m:
            dn, sn, nm = m.group(1).zfill(2), m.group(2).zfill(2), clean(m.group(3).strip())
            dl = f'{dn}-{sn}{nm}'
            if dl in seen_names:
                # 重名: 加后缀 _2 _3 保留备注命名，进澄清标注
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

    # 无备注/不匹配的,用画板序号做 fallback 命名(标注进澄清)
    board_order = []
    for s in anno:
        b = s.get('board','')
        if b and b not in board_order: board_order.append(b)
    fb_idx = 0
    for u in unmapped:
        b = next((s.get('board','') for s in anno if s['screenId'].replace(':','_')==u['safe_id']), '')
        bi = board_order.index(b) if b in board_order else len(board_order)
        dn = f'{bi:02d}'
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
        src = export / s['safe_id']
        dn, dl = s['domain'], s['deliverable']
        sc = out / 'ui' / dn / dl
        sc.mkdir(parents=True, exist_ok=True)
        screen_dirs[dl] = sc
        # 拷图片+效果图
        if (src/'图片').is_dir(): shutil.copytree(src/'图片', sc/'图片')
        if (src/'效果图.png').is_file(): shutil.copy2(src/'效果图.png', sc/'效果图.png')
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

    # ---- 3) 共用元素去重(保守: 仅 icon_/Telltale_ 等组件名, 同名+同类型+同尺寸, ≥2屏) ----
    common_dir = out/'ui'/'_common'/'elements'
    common_dir.mkdir(parents=True, exist_ok=True)
    # 扫全屏 manifest 找共用
    elem_map = defaultdict(list)  # (name,type,w,h) → [(deliverable, file)]
    COMPONENT_PAT = re.compile(r'^(icon_|Telltale_|ic_|btn_|img_)', re.I)
    for dl, mf in all_manifests.items():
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
    # 同号不同名）时按出现顺序追加 _2/_3… 后缀，保证 ue 文档 / 澄清页头 / 元素 eid 三方一致且全域唯一。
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
        sc_rel = f'../../ui/{dn}/{dl}/{dl}.md'
        L = [f'# {dl}\n']
        L.append(f'> **关联 UI**：[{dl}]({sc_rel})　**总览**：[总览](../../总览.md)<br>\n')
        L.append(f'> 标识：`UE_P{dn}_{s["uep_seq"]}` · page：`{dl}` · 域：`{dn}`\n')
        L.append(f'> 屏幕 1024×600。本屏 {len(els)} 元素单元。\n')
        L.append(f'<一句话界面说明> 🟨\n\n')
        L.append('## 一、界面分区\n\n| 分区 | 代表元素 | 坐标 | 尺寸 | 内容 | 语义/动态性 🟨 |\n| --- | --- | --- | --- | --- | --- |\n| （待填） | | | | | |\n\n')
        L.append('## 二、可见元素\n\n| 元素id | 名称 | 类型 | 坐标 | 尺寸 | 图片/资源 | 语义/动态性 🟨 |\n| --- | --- | --- | --- | --- | --- | --- |\n')
        for i, e in enumerate(els, 1):
            eid = f'UE_P{dn}_{s["uep_seq"]}_e{i:03d}'
            img = e.get('file','')
            shared_flag = ' 🔗共用' if e.get('shared') else ''
            L.append(f"| `{eid}` | {e.get('name','')}{shared_flag} | {e.get('type','')} | ({e.get('x',0)},{e.get('y',0)}) | {e.get('w',0)}x{e.get('h',0)} | {img} |  |\n")
        L.append('\n## 三、显示条件 🟨\n\n| 元素/状态 | 条件 | 来源 |\n| --- | --- | --- |\n\n')
        L.append('## 四、用户操作 🟨\n\n| 前置 | 操作 | 结果 |\n| --- | --- | --- |\n\n')
        L.append('## 五、界面形态 🟨\n\n## 六、界面跳转 🟨\n\n| 去向 | 条件 |\n| --- | --- |\n\n')
        L.append('## 七、溯源\n\n- MasterGo 真实导出\n\n')
        L.append('## 八、元素动态与状态说明 🟨\n\n### 8.1 动态一览\n\n| 元素 | 类型 | 条件 | 动作 |\n| --- | --- | --- | --- |\n\n### 8.2 状态与场景\n\n### 8.3 待确认\n\n')
        L.append('## 待确认 🟨\n\n| # | 对象 | 缺什么 | 给谁 |\n| --- | --- | --- | --- |\n')
        (ud/f'{dl}.md').write_text('\n'.join(L)+'\n', encoding='utf-8')
        # ---- 每屏澄清文件 澄清/<域>/<屏>-澄清.md（一屏一份 · A/B/C 形态；模板权威 = references/uiue-clarify-template.md） ----
        # 现役澄清骨架：A 屏级开放项 / B 进入与流转澄清 / C 元素澄清（静态装饰归并一行不问）；一律落 澄清/<域NN>/，禁落 ue/
        VAL = re.compile(r'\d|%|km|KW|Trip|ODO|续航|电量|里程|车速|温度|电压|电流', re.I)
        ICON = re.compile(r'^(icon_|Telltale_|ic_|btn_|img_)', re.I)
        DECW = re.compile(r'^(bg|背景|蒙版|遮罩|路径|矩形|椭圆|描边|装饰)', re.I)
        STATICT = re.compile(r'^(km|%|KW|Trip|ODO|P|挡|单位|标题)$', re.I)
        decor, state, value, undef = [], [], [], []
        for i, e in enumerate(els, 1):
            nm = (e.get('name','') or '').strip(); ty = (e.get('type','') or '')
            if not nm or DECW.match(nm) or ty in ('RECTANGLE', 'ELLIPSE', 'PEN', 'BACKGROUND'):
                if nm: decor.append(nm)
                continue
            if ty == 'INSTANCE' or ICON.match(nm):
                state.append((nm, ty))
            elif ty == 'TEXT':
                if VAL.search(nm):
                    value.append((nm, ty))
                elif STATICT.match(nm):
                    decor.append(nm)
                else:
                    undef.append((nm, ty))
            else:
                undef.append((nm, ty))
        q = [f'# {dl} · 澄清清单', '', f'> 屏：`{dl}` ｜ 域：`{dn}` ｜ 标识：`UE_P{dn}_{s["uep_seq"]}`',
             f'> 关联：UE→`../../ue/{dn}/{dl}.md` · UI→`../../ui/{dn}/{dl}/{dl}.md` · 效果图→`../../ui/{dn}/{dl}/效果图.png`',
             '> 屏型：规范屏（A7 按实际改：重复帧 · alias→主屏 / 非交付 out_of_scope）',
             '> 用法：A 为待工业设计/需求回填开放项（维度 D1–D15，模板与方法见 `references/uiue-clarify-template.md（本包内，LD-037）`）；答毕写回 ue 正文并销账。', '',
             '## A. 本屏开放项', '',
             '> 屏级待答项。条目语法 `**Y<n>｜[D<d> · X<x>｜负责人]** **<标题>**：<问题正文>`；`[D? · X?]` 为占位，A7 按模板 §四 维度登记表填实际维度号（新维度先登记再扩号）。答毕写回 ue 正文并销账（open → answered）。', '']
        no = [0]
        def _open(head, body):
            no[0] += 1
            q.append(f'**Y{no[0]}｜[D? · X?｜工业设计＋需求]** **{head}**：{body}')
            q.append('　　答：')
            q.append('　　> 状态：⏳ 待工业设计/需求回填 ｜ 依据：')
            q.append('')
        if s.get('fallback'):
            _open('命名待确认',
                  f'现交付名 `{dl}`（原始帧名 `{s.get("orig","")}`/备注 `{s.get("anno","")}`）→ 请给 域号-屏号-屏名')
        nc = next((x.get('nodeCount', 0) for x in anno if x['screenId'].replace(':','_') == s['safe_id']), 0)
        if nc > len(els) > 0 and len(els) < nc * 0.5:
            _open('isUnit 折叠确认',
                  f'MCP 元素树 {nc} 节点 vs 导出 {len(els)}（{round(len(els)/nc*100,1)}%）→ 折叠是否过重，哪些真缺？')
        q += ['## B. 进入与流转澄清', '',
              '**B1｜进入本屏（含开机/挡位/状态/按键触发、自动进入）？** 确认正文已述，缺口请补。',
              '　　答：', '',
              '**B2｜离开去向与返回（含自动跳转/超时/结束）？** 确认正文已述，缺口请补。',
              '　　答：', '',
              '**B3｜与其它屏/浮层同现时的顺序与打断优先级（若适用）？**',
              '　　答：', '']
        q += ['## C. 元素澄清（按 ue 正文「二、可见元素」语义单元逐条；可直接回填该表行）', '',
              '> 表行锚（ue §二 2.x 分组标题）由 A7 按正文补全；图不逐条贴链，经页头 UI 链接 / ue 表行点开。', '']
        if decor:
            q.append(f'> 静态装饰已归并 {len(decor)} 片（归并一行，无需逐片回答）：{", ".join(decor[:5])}{"…" if len(decor)>5 else ""}')
            q.append('')
        cn = [0]
        def _celm(nm, ty, ask):
            cn[0] += 1
            q.append(f'**C{cn[0]}｜「{nm}」（{ty}）**：{ask}')
            q.append('　　答：')
            q.append('　　> 状态：⏳ 待工业设计/需求回填 ｜ 依据：')
            q.append('')
        for nm, ty in state:
            _celm(nm, ty, '图标点亮/显隐条件与对应整车状态或信号？正文已述则确认，未述请补。')
        for nm, ty in value:
            _celm(nm, ty, '数值：含义/单位/数据源/异常显示？正文已述则确认，未述请补。')
        for nm, ty in undef:
            _celm(nm, ty, '语义：静态 or 动态？正文已述则确认，未述请补。')
        cld = out / '澄清' / dn
        cld.mkdir(parents=True, exist_ok=True)
        (cld / f'{dl}-澄清.md').write_text(re.sub(r'\n{3,}', '\n\n', '\n'.join(q)) + '\n', encoding='utf-8')

    # ---- 5) 总览 ----
    domains_sorted = sorted(set(s['domain'] for s in screens))
    ov = [f'# UIUE 分屏总览（{len(screens)} 屏 · {len(domains_sorted)} 域）\n']
    ov.append(f'> 命名规则：`域NN-屏NN+屏名`（来自 MasterGo 备注 `【NN-NN】屏名`）；共用元素在 `ui/_common/`。\n\n')
    ov.append('## 域总表\n\n| 域 | 屏数 | UI | UE |\n| --- | --- | --- | --- |\n')
    for dn in domains_sorted:
        cnt = sum(1 for s in screens if s['domain']==dn)
        ov.append(f'| {dn} | {cnt} | [ui](./ui/{dn}) | [ue](./ue/{dn}) |\n')
    ov.append('\n## 逐屏索引\n\n| 交付名 | 域 | UI | UE | 备注 |\n| --- | --- | --- | --- | --- |\n')
    for s in sorted(screens, key=lambda x: (x['domain'], x['screen_code'])):
        fallback = ' ⚠fallback' if s.get('fallback') else ''
        ov.append(f"| {s['deliverable']} | {s['domain']} | [UI](./ui/{s['domain']}/{s['deliverable']}/{s['deliverable']}.md) | [UE](./ue/{s['domain']}/{s['deliverable']}.md) |{fallback}\n")
    (out/'总览.md').write_text(''.join(ov)+'\n', encoding='utf-8')

    # ---- 6) 澄清清单.md = 顶层索引（一屏一份澄清在 澄清/<域NN>/；契约禁一锅炖，逐屏问答由 A7 产出） ----
    idx = ['# UIUE 澄清清单 · 索引（每屏一份澄清在 澄清/<域>/<屏>-澄清.md）\n',
           f'> 共 {len(screens)} 屏；共用元素 {shared_count} 组 → `ui/_common/`。回填逐屏销账。\n\n']
    for s in sorted(screens, key=lambda x:(x['domain'],x['screen_code'])):
        tag = ' ⚠命名待确认' if s.get('fallback') else ''
        idx.append(f"- [{s['deliverable']}{tag}](./澄清/{s['domain']}/{s['deliverable']}-澄清.md)\n")
    (out/'澄清清单.md').write_text(''.join(idx), encoding='utf-8')

    # ---- 7) README ----
    (out/'README.md').write_text(
        f'# UIUE 分屏双文档\n\n'
        f'- {len(domains_sorted)} 域 / {len(screens)} 屏\n'
        f'- 命名: 域NN-屏NN+屏名（来自 MasterGo 备注）\n'
        f'- 共用元素: ui/_common/elements/（{shared_count} 组去重）\n'
        f'- ui/ = 视觉/坐标/资源；ue/ = 界面事实\n'
        f'- 澄清清单 = 待工业设计部/需求回填项\n', encoding='utf-8')

    # ---- 8) _总览.html ----
    subprocess.run([sys.executable, str(Path(a.scripts_dir)/'mg_overview.py'), '--src', str(out/'ui')], capture_output=True)

    print(f'OK: {len(domains_sorted)} 域 / {len(screens)} 屏 / 共用元素 {shared_count} 组 → {out}')

if __name__ == '__main__':
    main()
