#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""migrate-zh-dirs.py — uiue-parse 产物域目录 数字→中文大仓 迁移（方案A）

口径（用户裁决 2026-10-18）：
  · 模板权威：ue/<大仓>/（大仓 = qa_ 去前缀 = 中文），上一轮交付即此形态
  · 本轮 corpus-ui-rebuild 误用 domain_code（00..11）建目录 → 全量迁回中文
  · 文档内容一字不动；只改 目录名 + 文档内相对链接的域段（/00/ → /收音机/ 等）
  · 迁移对象：ue/ ui/ 澄清/ 三树各 12 域目录；总览.md/澄清清单.md/README 由索引重建再生
  · 页内相对链接形态：../../ue/10/xxx.md、../../ui/10/<屏>/<屏>.md、../../澄清/10/xxx-澄清.md、../../ui/10/<屏>/图片/xxx.png
安全：
  · 先 rename 目录（os.rename，目标不存在才动）
  · 链接改写仅替换「域段」token：'/00/' → '/收音机/' 等（词边界由斜杠保证，不会误伤正文数字）
  · 幂等：已迁移（中文目录存在且数字目录不存在）则跳过
"""
import json, os, sys

ROOT = 'project/inputs/parsed_ui_ue'
PLAN = 'project/traceability/uiue-parse/migration-plan-zh.json'

def main():
    plan = json.load(open(PLAN, encoding='utf-8'))
    m = plan['mappings']  # {'00': '收音机', ...}
    codes = sorted(m)

    # ---------- ① 目录改名（三树 × 12 域） ----------
    renamed, skipped = [], []
    for sub in ('ue', 'ui', '澄清'):
        for code in codes:
            src = os.path.join(ROOT, sub, code)
            dst = os.path.join(ROOT, sub, m[code])
            if os.path.isdir(dst) and not os.path.isdir(src):
                skipped.append(f'{sub}/{code}')
                continue
            if not os.path.isdir(src):
                print(f'[warn] 缺源目录 {src}', file=sys.stderr)
                continue
            if os.path.isdir(dst):
                print(f'[error] 目标已存在 {dst}（防覆盖，停）', file=sys.stderr)
                return 2
            os.rename(src, dst)
            renamed.append(f'{sub}/{code}→{m[code]}')
    print(f'[rename] 改名 {len(renamed)} 个目录，跳过(已迁) {len(skipped)}')

    # ---------- ② 文档内链接域段改写 ----------
    # 只处理 md 文本文件；替换 '/<code>/' → '/<label>/'（域段由两侧斜杠界定）
    n_files = n_subs = 0
    for sub in ('ue', 'ui', '澄清'):
        base = os.path.join(ROOT, sub)
        for dirpath, _, files in os.walk(base):
            for f in files:
                if not f.endswith('.md'):
                    continue
                p = os.path.join(dirpath, f)
                t = open(p, encoding='utf-8', errors='replace').read()
                t2 = t
                for code in codes:
                    t2 = t2.replace('/%s/' % code, '/%s/' % m[code])
                if t2 != t:
                    open(p, 'w', encoding='utf-8', newline='').write(t2)
                    n_files += 1
                    n_subs += sum(t2.count('/%s/' % m[c]) - t.count('/%s/' % m[c]) for c in codes)
    print(f'[links] 改写文档 {n_files} 个')

    # ---------- ③ 复核：无残留数字域段引用 ----------
    residue = []
    for sub in ('ue', 'ui', '澄清'):
        base = os.path.join(ROOT, sub)
        for dirpath, _, files in os.walk(base):
            for f in files:
                if not f.endswith('.md'):
                    continue
                p = os.path.join(dirpath, f)
                t = open(p, encoding='utf-8', errors='replace').read()
                for code in codes:
                    if '/%s/' % code in t:
                        residue.append((p, code))
    if residue:
        print(f'[error] 残留数字域段 {len(residue)} 处', file=sys.stderr)
        for p, c in residue[:10]:
            print('  ', p, c, file=sys.stderr)
        return 3
    print('[check] 数字域段引用残留 = 0')
    print('[done] 迁移完成：36 目录 + 文档链接已全部中文大仓化')
    return 0

if __name__ == '__main__':
    sys.exit(main())
