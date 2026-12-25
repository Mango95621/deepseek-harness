#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# ┌─────────────────────────────────────────────────────────────────────────────
# │ [yxspec 副本] 复制自旧仓 yxspec/.claude/scripts/auto_resolve.py
# │ 原型：多命令共享脚本——主会话统一归位 core/scripts/ops/ 后本副本退役。
# │ 除头部溯源注释与 import 基点外逐字同源，见同目录 README.md。
# └─────────────────────────────────────────────────────────────────────────────
"""
auto_resolve.py - advisory unresolved 自动决议

扫描 plan 文件中 severity=advisory（已含 proposed_default）的 unresolved 项，
自动应用 proposed_default，写入 resolution[]。
blocking / blocking_for_TASK-* 一律由用户在步骤 12 拍板（proposed_default 仅作参考）。

用法:
    # 处理单个 plan 文件
    python3 auto_resolve.py \
        --plan-file project/tasks/coding-plan/coding-plan-MOD-005.md

    # 处理全部 plan 文件
    python3 auto_resolve.py \
        --plan-dir project/tasks/coding-plan/ \
        --dry-run  # 仅预览，不写入
"""

import argparse
import json
import re
import sys
from datetime import datetime
from pathlib import Path
from typing import Dict

# 复用 plan_io 权威 frontmatter reader（消除第二套 reader，--- 分隔格式）
from plan_io import extract_frontmatter_yaml, read_index

# Windows 中文环境 stdout 默认 GBK，输出 ✓✗⚠ 等字符会 UnicodeEncodeError，强制 UTF-8
if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass



class UnresolvedItem:
    def __init__(self, data: Dict):
        self.id = data.get('id', '')
        self.severity = data.get('severity', '')
        self.description = data.get('description', '')
        self.proposed_default = data.get('proposed_default', '')
        self.status = data.get('status', 'pending')
        self.blocking_for = data.get('blocking_for', '')
        self._fau = bool(data.get('followup_arch_update'))

    def is_auto_resolvable(self) -> bool:
        """判断是否可自动决议。

        advisory(有 default) → 自动 accept；其余（blocking / blocking_for_TASK-*）
        一律不自动决议，由步骤 12 用户拍板。blocking_for_TASK 的 proposed_default
        语义是「参考值 / A-B 候选」而非「建议 accept」，自动放行会绕过 W6-X1/W6-X2
        的强制人工决议（见 plan-worker-mod-prompt.md W6-X1/W6-X2）。
        """
        if self.status == 'resolved':
            return False
        if not self.proposed_default:
            return False
        if self.severity == 'advisory':
            return True
        return False

    def to_resolution(self) -> Dict:
        """生成 resolution 条目，字段名与 plan_io.write_resolution 输出格式一致"""
        return {
            'id': self.id,
            'decision': self.proposed_default,
            'decision_type': 'auto_default',
            'action': '(auto_resolve) accept proposed_default',
            'decided_at': datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
            'decided_by': 'auto',
            'followup_arch_update': bool(self._fau),
        }


def write_frontmatter(content: str, new_frontmatter_str: str) -> str:
    """将新的 frontmatter 写回文件内容（--- 分隔格式）

    用函数 repl（lambda）避免 re.sub 把替换字符串当模板解析——frontmatter
    含 plan 文本（done_check/description/路径），其中反斜杠会被 re.sub 误判为
    非法 escape（如 \\i → re.error: bad escape）。函数 repl 原样返回替换值。
    """
    pattern = re.compile(r'^---\n.*?\n---\n', re.DOTALL | re.MULTILINE)
    return pattern.sub(lambda m: f'---\n{new_frontmatter_str}\n---\n', content, count=1)


def auto_resolve_plan(plan_file: Path, dry_run: bool = False) -> Dict:
    """对单个 plan 文件执行自动决议"""
    content = plan_file.read_text(encoding='utf-8')
    frontmatter = extract_frontmatter_yaml(content)

    if frontmatter is None:
        return {'file': str(plan_file), 'status': 'skip', 'reason': 'no_frontmatter'}

    unresolved_list = frontmatter.get('unresolved', [])
    resolution_list = frontmatter.get('resolution', [])

    if not unresolved_list:
        return {'file': str(plan_file), 'status': 'skip', 'reason': 'no_unresolved'}

    resolved_ids = {r.get('id') for r in resolution_list if r.get('id')}

    auto_resolved = []
    still_blocking = []

    for item_data in unresolved_list:
        item = UnresolvedItem(item_data)
        if item.id in resolved_ids:
            continue  # 已决议，跳过
        if item.is_auto_resolvable():
            resolution = item.to_resolution()
            auto_resolved.append(resolution)
            item_data['status'] = 'resolved'
        elif item.severity.startswith('blocking'):
            still_blocking.append(item.id)

    result = {
        'file': str(plan_file),
        'module_id': frontmatter.get('module_id', '?'),
        'auto_resolved': len(auto_resolved),
        'still_blocking': still_blocking,
        'status': 'ok'
    }

    if auto_resolved and not dry_run:
        # 更新 frontmatter
        resolution_list.extend(auto_resolved)
        frontmatter['resolution'] = resolution_list

        # 序列化回 YAML
        import yaml
        new_yaml_str = yaml.dump(
            frontmatter,
            allow_unicode=True,
            default_flow_style=False,
            sort_keys=False,
            width=99999,  # 避免默认 width=80 把长行强制换行，与 assemble-plan 紧凑格式一致
        ).rstrip()
        new_content = write_frontmatter(content, new_yaml_str)
        plan_file.write_text(new_content, encoding='utf-8')
        result['written'] = True

    return result


def extract_index_modules(index_file: Path):
    """从 coding-plan-index.md 提取模块 ID 集合（复用 plan_io.read_index 权威 reader，
    兼容 header YAML 与 legacy 表格两种形态）。

    返回 (module_ids, error)；error 非空表示 INDEX 不可读/不可解析。
    """
    try:
        data = read_index(str(index_file))
        mods = data.get('modules') or []
        ids = {m.get('module_id') for m in mods if isinstance(m, dict) and m.get('module_id')}
        if not ids:
            return None, 'modules[] empty'
        return ids, ''
    except FileNotFoundError:
        return None, 'file not found'
    except Exception as e:  # noqa: BLE001
        return None, str(e)


def plan_file_module_id(plan_file: Path):
    """从 plan 文件名提取模块 ID（coding-plan-mod-018.md / coding-plan-MOD-018.md → MOD-018）。"""
    m = re.match(r'coding-plan-(?:mod|MOD)-?(\d+)\.md', plan_file.name)
    return f"MOD-{int(m.group(1)):03d}" if m else ''


def main():
    parser = argparse.ArgumentParser(
        description='advisory unresolved 自动决议（blocking / blocking_for_TASK-* 留步骤 12 用户拍板）')
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--plan-file', help='单个 plan 文件路径')
    group.add_argument('--plan-dir', help='plan 文件目录（处理全部）')
    parser.add_argument('--index-file', default='',
                        help='coding-plan-index.md 路径；目录模式下与 plan 文件集对账（缺省从 plan-dir 上层推导）')
    parser.add_argument('--allow-partial', action='store_true',
                        help='INDEX 对账发现缺模块时仅警告不阻断（默认 rc=3 硬失败）')
    parser.add_argument('--dry-run', action='store_true', help='仅预览，不写入')
    parser.add_argument('--quiet', action='store_true',
                        help='抑制 stderr 警告输出（管道安全模式）')

    args = parser.parse_args()

    results = []
    index_ids, plan_ids = None, set()  # 目录模式 INDEX 对账结果（--plan-file 模式不适用）

    if args.plan_file:
        plan_file = Path(args.plan_file)
        if not plan_file.exists():
            print(json.dumps({'error': f'文件不存在: {plan_file}'}))
            sys.exit(1)
        results.append(auto_resolve_plan(plan_file, dry_run=args.dry_run))
    else:
        plan_dir = Path(args.plan_dir)
        _seen = {}
        for _pat in ('coding-plan-mod*.md', 'coding-plan-MOD*.md'):
            for _p in plan_dir.glob(_pat):
                _seen[str(_p).lower()] = _p

        # ISSUE-04：INDEX 完备性对账（入口处，先于任何决议写入）——plan 文件集须覆盖
        # INDEX 声明的全部模块，防收口脚本缺陷导致 23 模块仅 6 plan 时静默漏处理
        index_path = Path(args.index_file) if args.index_file else (plan_dir.parent / 'coding-plan-index.md')
        index_ids, idx_err = extract_index_modules(index_path)
        plan_ids = {plan_file_module_id(p) for p in _seen.values()} - {''}
        if index_ids is None:
            if args.index_file:
                print(json.dumps({'error': f'INDEX 不可读: {index_path} ({idx_err})'}))
                sys.exit(1)
            print(f"⚠ INDEX not found at {index_path} ({idx_err}); "
                  f"plan completeness check skipped（可传 --index-file 指定）", file=sys.stderr)
        else:
            missing = sorted(index_ids - plan_ids)
            if missing:
                print(f"⚠ INDEX declares {len(index_ids)} modules but only {len(plan_ids)} plan files found; "
                      f"missing: {', '.join(missing)} — re-run assemble for missing modules before resolve",
                      file=sys.stderr)
                print(json.dumps({'index_completeness': {
                    'index_module_count': len(index_ids),
                    'plan_file_count': len(plan_ids),
                    'missing_modules': missing,
                }}, ensure_ascii=False))
                if not args.allow_partial:
                    sys.exit(3)

        for plan_file in sorted(_seen.values(), key=lambda x: str(x)):
            results.append(auto_resolve_plan(plan_file, dry_run=args.dry_run))

    # 汇总输出
    total_resolved = sum(r.get('auto_resolved', 0) for r in results)
    still_blocking_all = []
    for r in results:
        for bid in r.get('still_blocking', []):
            still_blocking_all.append(f"{r['module_id']}.{bid}")

    summary = {
        'dry_run': args.dry_run,
        'plans_processed': len([r for r in results if r['status'] == 'ok']),
        'total_auto_resolved': total_resolved,
        'still_blocking_count': len(still_blocking_all),
        'still_blocking': still_blocking_all,
        'details': results
    }
    # ISSUE-04：对账结果入汇总（目录模式且 INDEX 可读时）
    if args.plan_dir and index_ids is not None:
        summary['index_module_count'] = len(index_ids)
        summary['plan_file_count'] = len(plan_ids)
        summary['missing_modules'] = sorted(index_ids - plan_ids)

    print(json.dumps(summary, indent=2, ensure_ascii=False))

    # 提示步骤 11 未自动决议的 blocking 项（进步骤 12 分流；--quiet 抑制）
    if still_blocking_all and not args.quiet:
        print(f"\n⚠️  以下 {len(still_blocking_all)} 个 blocking unresolved 留步骤 12 分流：",
              file=sys.stderr)
        print("    （模块级 blocking 有 default → 自动 accept；blocking_for_TASK-* / 无 default → 人工拍板）",
              file=sys.stderr)
        for bid in still_blocking_all:
            print(f"  - {bid}", file=sys.stderr)


if __name__ == '__main__':
    main()
