#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# ⚠ 历史预览工具（vNext 骨架先行版，产出含 澄清清单.md）。澄清子系统已于 2026-10-23 撤销，
#   现役流程不调用本脚本；保留仅供历史参考，禁止在现役产物树上运行。
"""
uiue_vnext_build.py — vNext 骨架构建器（确定性，供先看效果/澄清）

把 mg 语料（corpus/<域NN-名>/<屏名>/{<屏名>.md, manifest.json, 图片/…}）聚合为
vNext 产物树（对齐 uiue-output-contract.md，产物唯一根 parsed_ui_ue 的布局）：

    <out>/
      ├── 总览.md            域总表 + N 屏 ui↔ue 双向索引（UE_P/page id）
      ├── README.md
      ├── ui/<域>/<屏>/       UI 屏文档（拷贝原 <屏>.md 并插页头 ui↔ue/总览 链）+ manifest
      │   └── _common/elements/<uid>/   共用组件实例（本版只产出 dedup 候选，见 _meta）
      ├── ue/<域>/<屏>.md     逐屏 UE 骨架（一~八 + 待确认；语义/动态/显示条件/操作=澄清项）
      ├── UE_*.md             只读导航索引（域/主题视图，不作链接载体）
      ├── 澄清清单.md          需 工业设计部/需求 填/回填 的全部待确认汇总
      └── _meta/              机检中间件（element_dedup_candidates.json 等）

当前为“骨架/澄清先行”版：不复制图片（仅 md/manifest），去重按候选报告不自动并入
（manifest 暂无 componentId，宁少并勿误并 → 待 mg 导出补 componentId 后启用真去重）。
元素级稳定 id：<UE_P>_e<z索引3位>（按 manifest 序，z 稳定）；SWE.1 可据此锚到元素。
"""
from __future__ import annotations

import argparse
import json
import re
import shutil
import sys
from datetime import datetime
from pathlib import Path

NOW = datetime.now().strftime('%Y-%m-%d %H:%M:%S')

# 域层文件/目录名跳过（保留“<NN>-<名>”目录为域；域内只取“<屏>”目录）
DOMAIN_SKIP = {'_common', '_总览_thumb', '图标'}
FILE_AT_DOMAIN = {'交互说明.md', 'README.md', '_QA_report.json', '_总览.html'}
SPEC_MD_AT_ROOT = re.compile(r'^.*\.md$')


def _now():
    return NOW


def list_screens(src: Path):
    """corpus 布局：src/<域NN-名>/<屏名>/…（兼容扁平 src/<屏名>）。"""
    domains = {}
    for d in sorted([x for x in src.iterdir() if x.is_dir()]):
        if d.name in DOMAIN_SKIP or d.name.startswith('_'):
            continue
        screens = []
        for s in sorted(x for x in d.iterdir() if x.is_dir() and not x.name.startswith('_')):
            if any((s / n).exists() for n in ('manifest.json',)) or (s / f'{s.name}.md').exists():
                screens.append(s)
        if screens:
            domains[d.name] = screens
    return domains


def assign_ids(domains):
    """UE_P 机读 id：按域名排序、域内屏名排序，全局递增（域 NN 取文件夹前两字符）。"""
    mapping = {}
    seq = 0
    for dname in sorted(domains):
        nn = dname[:2]
        for s in sorted(domains[dname], key=lambda p: p.name):
            mapping[s] = {'ue_p': f'UE_P{nn}_{seq:02d}', 'nn': nn, 'seq': seq, 'domain': dname}
            seq += 1
    return mapping


def read_manifest(scr):
    m = scr / 'manifest.json'
    if not m.is_file():
        return {'screen': scr.name, 'frameId': '', 'elements': [], 'stats': {}}
    return json.loads(m.read_text(encoding='utf-8'))


def screen_md_text(scr):
    p = scr / f'{scr.name}.md'
    return p.read_text(encoding='utf-8') if p.is_file() else ''


def doc_header(ue_p, domain, screen, kind):
    """kind='ui'：文档在 ui/<域>/<屏>/，页头 → 关联UE + 总览；kind='ue'：在 ue/，→ 关联UI + 总览。"""
    if kind == 'ui':
        ue_link = f'../../ue/{domain}/{screen.name}.md'
        ui_link = None
    else:
        ui_link = f'../../ui/{domain}/{screen.name}/{screen.name}.md'
        ue_link = None
    peer = f'[关联 UE]({ue_link})' if ue_link else f'[关联 UI]({ui_link})'
    peer_word = 'UE' if ue_link else 'UI'
    return (f'> **{peer_word}**：{peer}　**总览**：[总览](../../总览.md)<br>\n'
            f'> 标识：`{ue_p}` · page：`{screen.name}` · 域：`{domain}`\n')


def build_ue_skeleton(ue_p, domain, screen, manifest, md_text):
    els = manifest.get('elements', [])
    L = []
    L.append(f'# {screen.name}\n')
    L.append(doc_header(ue_p, domain, screen, 'ue'))
    L.append(f'> 屏幕 1024×600，左上角为原点。坐标为屏幕绝对坐标。本屏共 {len(els)} 个元素单元。\n')
    L.append(f'<一句话界面说明>　🟨 待工业设计部填\n')
    # 一、界面分区
    L.append('## 一、界面分区\n\n<ASCII 布局示意待填>　🟨\n\n| 分区 | 代表元素 | 坐标 | 尺寸 | 内容 | 语义/动态性要点 🟨 |\n| --- | --- | --- | --- | --- | --- |\n| （按功能组划分） | | | | | |\n')
    # 二、可见元素（自动：manifest 元素清单 + 稳定 id）
    L.append('## 二、可见元素\n\n| 元素id | 名称 | 类型 | 坐标 | 尺寸 | 图片/资源 | 语义/动态性 🟨 |\n| --- | --- | --- | --- | --- | --- | --- |\n')
    for i, e in enumerate(els, 1):
        eid = f'{ue_p}_e{i:03d}'
        img = e.get('file', '')
        L.append(f"| `{eid}` | {e.get('name','')} | {e.get('type','')} | ({e.get('x',0)},{e.get('y',0)}) | {e.get('w',0)}x{e.get('h',0)} | {img} |  |\n")
    L.append('\n')
    # remark / 屏内 UE 线索：提取 md 里“屏内可识别的 UE 线索”段作为备注候选
    clue = re.search(r'### 屏内可识别的 UE 线索.*?(?=\n## |\Z)', md_text, re.S)
    if clue:
        L.append('### 组件内文本/线索（取自屏 md，作元素备注候选）🟦\n\n' + clue.group(0).strip() + '\n')
    L.append('## 三、显示条件　🟨\n\n| 元素/状态 | 显示条件 | 触发来源 |\n| --- | --- | --- |\n\n')
    L.append('## 四、用户操作　🟨\n\n| 前置条件 | 操作 | 结果 |\n| --- | --- | --- |\n\n')
    L.append('## 五、界面形态　🟨\n\n<各状态/模式形态>\n\n')
    L.append('## 六、界面跳转　🟨\n\n| 去向 | 触发条件 | 备注 |\n| --- | --- | --- |\n\n')
    L.append('## 七、溯源\n\n- 源：语料 <域>/<屏>（manifest + 屏.md）　🟦\n\n')
    L.append('## 八、元素动态与状态说明　🟨\n\n### 8.1 元素动态一览\n\n| 元素 | 动态类型 | 条件/取值来源 | 动作/显示 |\n| --- | --- | --- | --- |\n\n### 8.2 状态与场景说明\n\n### 8.3 说明（示意元素与待确认点）\n\n')
    L.append('## 待确认\n\n| # | 对象 | 缺什么/问什么 | 给谁 |\n| --- | --- | --- | --- |\n')
    # 默认澄清项
    L.append(f'| 1 | `{ue_p}` | 一句话界面说明 | 工业设计部 |\n')
    L.append(f'| 2 | `{ue_p}` §一 | 界面分区与语义/动态性 | 工业设计部 |\n')
    L.append(f'| 3 | `{ue_p}` §二 | 各元素“语义/动态性”列 | 工业设计部 |\n')
    L.append(f'| 4 | `{ue_p}` §三~六 | 显示条件/操作/形态/跳转 | 工业设计部 |\n')
    L.append(f'| 5 | `{ue_p}` §八 | 元素动态与状态说明 | 工业设计部 |\n')
    return '\n'.join(L) + '\n'


def element_sharing(domains, mapping):
    """跨屏相同叶子(icon)候选：按图片文件名(去 z 前缀)归并出现屏数。无 componentId → 仅候选。"""
    fam = {}
    for s, info in mapping.items():
        man = read_manifest(s)
        for e in man.get('elements', []):
            f = e.get('file', '')
            m = re.search(r'z\d+_([^_/]+)_', f)
            fam_key = (e.get('type'), e.get('name'), m.group(1) if m else f)
            fam.setdefault(fam_key, []).append(str(s))
    cand = {k: v for k, v in fam.items() if len(set(v)) >= 2}
    return cand


def main():
    ap = argparse.ArgumentParser(description='uiue vNext 骨架构建（先看效果/澄清）')
    ap.add_argument('--src', required=True, help='语料根（corpus/<域>/<屏>/…）')
    ap.add_argument('--out', required=True, help='输出根（建议桌面，勿放项目）')
    ap.add_argument('--domain-filter', default=None, help='只跑指定域（逗号分隔，如 00首页,03充电）')
    a = ap.parse_args()

    src = Path(a.src)
    out = Path(a.out)
    domains_all = list_screens(src)
    if a.domain_filter:
        keep = {x.strip() for x in a.domain_filter.split(',')}
        domains = {k: v for k, v in domains_all.items() if k in keep}
    else:
        domains = domains_all
    if not domains:
        sys.exit('未发现域/屏，检查 --src')
    mapping = assign_ids(domains)

    for sub in ('ui', 'ue', '_meta'):
        (out / sub).mkdir(parents=True, exist_ok=True)
    (out / 'ui' / '_common' / 'elements').mkdir(parents=True, exist_ok=True)

    total_screens = 0
    clarify_items = []
    all_ues = []
    for s, info in mapping.items():
        total_screens += 1
        domain = info['domain']
        ue_p = info['ue_p']
        man = read_manifest(s)
        md = screen_md_text(s)

        # ui/<域>/<屏>/：拷贝原 <屏>.md（插页头）+ manifest（不复制图片，本版仅看效果/澄清）
        udir = out / 'ui' / domain / s.name
        udir.mkdir(parents=True, exist_ok=True)
        ui_doc = md
        if ui_doc and ui_doc.startswith('#'):
            lines = ui_doc.split('\n')
            head = lines[0]
            # 原 md 可能是“# 【00-00首页】”式
            rest = '\n'.join(lines[1:])
            ui_doc = head + '\n' + doc_header(ue_p, domain, s, 'ui') + rest
        (udir / f'{s.name}.md').write_text(ui_doc, encoding='utf-8')
        shutil.copyfile(s / 'manifest.json', udir / 'manifest.json')
        # 拷贝每屏图片与效果图（骨架产物含图，UI 屏文档的 图片/z###.png 引用才可解析）
        if (s / '图片').is_dir():
            shutil.copytree(s / '图片', udir / '图片', dirs_exist_ok=True)
        for img in ('效果图.png', '真实渲染.png', '校验图.png', '对照_组装vs真实.png'):
            if (s / img).is_file():
                shutil.copy2(s / img, udir / img)

        # ue/<域>/<屏>.md
        ue_text = build_ue_skeleton(ue_p, domain, s, man, md)
        ud = out / 'ue' / domain
        ud.mkdir(parents=True, exist_ok=True)
        (ud / f'{s.name}.md').write_text(ue_text, encoding='utf-8')
        all_ues.append((s, info, man))
        clarify_items.append((ue_p, f'语义/动态/显示条件/操作/跳转/§八 待工业设计部填'))

    # 总览
    ov = [f'# UIUE 分屏双文档总览（vNext 骨架 · {total_screens} 屏）\n',
          f'> 生成时间：{_now()}　·　本版未复制图片（仅 md/manifest）；去重为候选、待 componentId。\n',
          '\n## 一、域总表\n\n| 域 | 屏数 | ui | ue |\n| --- | --- | --- | --- |\n']
    for dname in sorted(domains):
        screens = [s for s, info in mapping.items() if info['domain'] == dname]
        ov.append(f"| {dname} | {len(screens)} | [ui](./ui/{dname}) | [ue](./ue/{dname}) |\n")
    ov.append('\n## 二、逐屏索引（ui ↔ ue 双向）\n\n| UE_P | 屏 | 域 | UI | UE |\n| --- | --- | --- | --- | --- |\n')
    for s, info in mapping.items():
        ov.append(f"| `{info['ue_p']}` | {s.name} | {info['domain']} | "
                  f"[UI](./ui/{info['domain']}/{s.name}/{s.name}.md) | "
                  f"[UE](./ue/{info['domain']}/{s.name}.md) |\n")
    (out / '总览.md').write_text(''.join(ov), encoding='utf-8')

    # README
    (out / 'README.md').write_text(
        f'# uiue vNext 骨架\n\n生成 {NOW}，{len(domains)} 域 / {total_screens} 屏。\n'
        f'布局对齐契约（产物唯一根 parsed_ui_ue）：ui/（视觉）、ue/（逐屏界面事实）、总览.md。\n'
        f'图片未复制（先看效果/澄清）；真去重待 mg 导出补 componentId 后启用。\n', encoding='utf-8')

    # UE_* 只读导航索引（域/主题视图，不链接载体）——这里按域生成一行式导航
    idx = ['# UE_* 只读导航索引（域/主题视图，不作链接/注入载体）\n',
           '> 链接单元 = ue/<域>/<屏>.md（见 总览.md 索引）。\n\n| 域 | 屏数 | 入口 |\n| --- | --- | --- |\n']
    for dname in sorted(domains):
        idx.append(f"| {dname} | {len([1 for s, i in mapping.items() if i['domain']==dname])} | [ue/{dname}](./ue/{dname}) |\n")
    (out / 'UE_索引.md').write_text(''.join(idx), encoding='utf-8')

    # 澄清清单
    cl = ['# UIUE 澄清清单（vNext · 待工业设计部/需求回填）\n',
          f'> 生成 {NOW}；命中权威层见每项。共 {len(clarify_items)} 条默认待确认（回填后重跑可销账）。\n\n']
    for ue_p, why in clarify_items:
        cl.append(f'- {ue_p}：{why}（权威层：④格式 / 语义待产品口径）\n')
    (out / '澄清清单.md').write_text(''.join(cl), encoding='utf-8')

    # dedup 候选 + 聚合摘要
    cand = element_sharing(domains, mapping)
    meta = {
        'domains': sorted(domains),
        'total_screens': total_screens,
        'generated_ue': [i['ue_p'] for _, i in mapping.items()],
        'dedup_candidates': {f'{k[0]}|{k[1]}|{k[2]}': len(set(v)) for k, v in list(cand.items())[:40]},
        'dedup_candidate_count': len(cand),
        'note': 'manifest 无 componentId：候选为 type/name/icon 归一，需 mg 导出补 componentId 后确认并入 _common（宁少并勿误并）',
    }
    (out / '_meta' / 'element_dedup_candidates.json').write_text(
        json.dumps(meta, ensure_ascii=False, indent=1), encoding='utf-8')

    print(f'OK: {len(domains)} 域 / {total_screens} 屏 → {out}')
    print(f'    UE_* 逐屏 {len(all_ues)}；dedup 候选 {len(cand)} 组（待确认）')


if __name__ == '__main__':
    main()
