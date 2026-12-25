# [yxspec 副本] 复制自旧仓 yxspec/.claude/skills/swe-coding-do-spawn/scripts/shared_file_groups.py
# swe-coding-do stage 自包含副本：策略 cell 随迁（单命令独占脚本）；归位/退役随主会话统一裁决。
#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""shared_file_groups.py — 扫待执行模块 plan 的 task target_files，输出被 ≥2 模块
共享的文件及涉事模块（供 swe-coding-do-spawn 步骤 7.7 序列化 spawn，避免并发
改同一文件）。

判定完全基于 target_files 交集，不预设任何"配置文件"路径特征——任何被多个模块 task
触及的文件都视为共享，涉事模块互斥（不得同批并行 spawn）。

用法:
    python3 shared_file_groups.py --index-file project/tasks/coding-plan/coding-plan-index.md \
        --modules MOD-004 MOD-006 MOD-007
"""
import argparse
import json
import sys
from pathlib import Path

try:
    import yaml
except ImportError:
    yaml = None


def _nnn(module_id):
    digits = ''.join(c for c in module_id if c.isdigit())
    return digits.zfill(3) if digits else module_id


def _load_target_files_regex(fm):
    """yaml 不可用时的正则兜底：抓 target_files 段内的列表项。"""
    files = set()
    in_tf = False
    for line in fm.splitlines():
        s = line.strip()
        if s.startswith('target_files:'):
            in_tf = True
            continue
        if in_tf:
            if s.startswith('- '):
                val = s[2:].strip().strip('"').strip("'")
                if val:
                    files.add(val)
            elif s and not s.startswith('-'):
                in_tf = False
    return files


def _load_target_files(plan_file):
    """读 plan frontmatter 内全部 task 的 target_files 并集（排序去重）。任何异常返回空。"""
    p = Path(plan_file)
    if not p.is_file():
        return []
    try:
        text = p.read_text(encoding='utf-8')
    except OSError:
        return []
    if text.startswith('---'):
        end = text.find('\n---', 3)
        fm = text[3:end] if end != -1 else ''
    else:
        fm = ''
    if not fm:
        return []
    if yaml is None:
        return sorted(_load_target_files_regex(fm))
    try:
        data = yaml.safe_load(fm) or {}
    except yaml.YAMLError:
        return sorted(_load_target_files_regex(fm))
    files = set()
    if isinstance(data, dict):
        tasks = data.get('tasks')
        if isinstance(tasks, list):
            for tk in tasks:
                if not isinstance(tk, dict):
                    continue
                for f in (tk.get('target_files') or []):
                    if isinstance(f, str) and f.strip():
                        files.add(f.strip())
    return sorted(files)


def main():
    ap = argparse.ArgumentParser(description='扫模块 plan target_files 输出共享文件互斥组')
    ap.add_argument('--index-file', default='project/tasks/coding-plan/coding-plan-index.md',
                    help='INDEX 文件，从中读 modules[].plan_file（v4.1 §5.2 不硬编码）')
    ap.add_argument('--modules', nargs='*', default=[])
    args = ap.parse_args()

    _SCRIPTS = Path(__file__).resolve().parents[3] / 'scripts'
    if str(_SCRIPTS) not in sys.path:
        sys.path.insert(0, str(_SCRIPTS))
    from plan_io import read_index
    data = read_index(args.index_file)
    plan_by_mid = {m.get('module_id'): m.get('plan_file')
                   for m in (data.get('modules') or [])}

    mod_files = {}
    unknown_modules = []
    # --modules 既接受空格分隔（argparse nargs='*'），也拆逗号分隔 token（"MOD-001,MOD-002"）——
    # 不拆逗号会整串查不到 plan，静默输出空 shared_files（假阴性 → 共享文件互斥失效并发写）
    for mid in (part for tok in args.modules for part in tok.split(',')):
        mid = mid.strip()
        if not mid:
            continue
        pf = plan_by_mid.get(mid)
        if not pf or not Path(pf).exists():
            unknown_modules.append(mid)
            continue
        files = _load_target_files(Path(pf))
        if files:
            mod_files[mid] = files
    if unknown_modules:
        print(f"warning: modules not in INDEX or plan_file missing: "
              f"{sorted(set(unknown_modules))}", file=sys.stderr)

    # file → {modules}
    file_to_mods = {}
    for mid, files in mod_files.items():
        for f in files:
            file_to_mods.setdefault(f, set()).add(mid)

    # 共享文件：被 ≥2 模块触及
    shared_files = {f: sorted(m) for f, m in file_to_mods.items() if len(m) >= 2}

    result = {
        'shared_files': shared_files,
        'unknown_modules': sorted(set(unknown_modules)),
        'conflict_modules': sorted(set(m for mods in shared_files.values() for m in mods)),
        'hint': 'conflict_modules 内共享同一文件的模块不得同批并行 spawn（见 SKILL.md 7.7）',
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    sys.exit(main())
