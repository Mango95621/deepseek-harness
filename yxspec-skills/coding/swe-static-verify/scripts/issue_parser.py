"""解析 cppcheck XML 原始报告，按规则过滤，生成修复计划 JSON。

读取 analysis.xml（原始 cppcheck XML，非翻译版），
按 --fix-types / --fix-rules / --exclude-rules 过滤，
附加 fix_guidance，按源文件分组，输出 fix-plan.json。
"""
import argparse
import fnmatch
import json
import pathlib
import sys
import xml.etree.ElementTree as ET
from datetime import datetime


def load_fix_config(config_path):
    """加载 fix_rules.json，返回 always_exclude_rules 集合和 fix_guidance 字典。"""
    p = pathlib.Path(config_path)
    if not p.exists():
        print(f'警告: fix_rules.json 不存在 ({config_path})，使用空配置')
        return set(), {}
    with open(p, encoding='utf-8') as f:
        cfg = json.load(f)
    return set(cfg.get('always_exclude_rules', [])), cfg.get('fix_guidance', {})


def rule_matches(rule_id, patterns):
    """判断 rule_id 是否匹配 patterns 列表（支持 * 通配符）。"""
    if not patterns or patterns == ['*']:
        return True
    for pat in patterns:
        if fnmatch.fnmatch(rule_id, pat):
            return True
    return False


def get_fix_guidance(rule_id, fix_guidance_map):
    """从 fix_guidance 映射中查找对应规则的修复指引，无匹配则用 default。"""
    if rule_id in fix_guidance_map:
        return fix_guidance_map[rule_id]
    # 支持前缀匹配（如 misra-c2012-* 的通用描述）
    for pattern, guidance in fix_guidance_map.items():
        if pattern != 'default' and fnmatch.fnmatch(rule_id, pattern):
            return guidance
    return fix_guidance_map.get('default', '根据 cppcheck 提示修复该问题')


def parse_xml(xml_path):
    """解析 cppcheck XML，返回所有 error 节点的结构化列表。"""
    try:
        tree = ET.parse(xml_path)
    except ET.ParseError as e:
        print(f'错误: XML 解析失败: {e}')
        sys.exit(1)

    root = tree.getroot()
    errors = []

    for error in root.iter('error'):
        rule_id = error.get('id', '')
        severity = error.get('severity', '')
        msg = error.get('msg', '')
        verbose = error.get('verbose', msg)

        # 收集所有 location 节点（取第一个作为主位置）
        locations = error.findall('location')
        if not locations:
            # 无位置信息的问题（如 toomanyconfigs）也收录
            errors.append({
                'rule': rule_id,
                'severity': severity,
                'message': msg,
                'verbose': verbose,
                'file': '',
                'line': 0,
                'column': 0,
            })
            continue

        loc = locations[0]
        file_path = loc.get('file', '')
        line = int(loc.get('line', 0))
        column = int(loc.get('column', 0))

        errors.append({
            'rule': rule_id,
            'severity': severity,
            'message': msg,
            'verbose': verbose,
            'file': file_path,
            'line': line,
            'column': column,
        })

    return errors


def is_tmp_path(file_path):
    """判断路径是否属于 .tmp/ 临时目录（编码转换副本）。"""
    parts = pathlib.PurePosixPath(file_path.replace('\\', '/')).parts
    return '.tmp' in parts


def normalize_original_path(file_path, src_dirs):
    """
    将 .tmp/ 副本路径还原为原始源文件路径。
    .tmp/<src_dir_name>/<relative> → <src_dir>/<relative>
    若无法还原，返回 None（应被跳过）。
    """
    p = pathlib.PurePosixPath(file_path.replace('\\', '/'))
    parts = list(p.parts)
    try:
        tmp_idx = parts.index('.tmp')
    except ValueError:
        return file_path  # 不在 .tmp 下，直接返回

    # .tmp 之后的第一段是 src_dir 的目录名
    if tmp_idx + 1 >= len(parts):
        return None
    src_dir_name = parts[tmp_idx + 1]
    relative_parts = parts[tmp_idx + 2:]

    # 在 src_dirs 中找到对应的原始目录
    for src_dir in src_dirs:
        sd = pathlib.Path(src_dir)
        if sd.name == src_dir_name:
            original = sd / pathlib.Path(*relative_parts) if relative_parts else sd
            return str(original).replace('\\', '/')

    # 找不到对应原始目录：用启发式还原（去掉 .tmp/<name>/ 前缀）
    if relative_parts:
        return '/'.join(relative_parts)
    return None


def build_fix_plan(errors, fix_types, fix_rules, exclude_rules,
                   always_exclude, fix_guidance_map, src_dirs, round_num):
    """
    过滤 errors，构建按文件分组的修复计划。
    返回 (issues_by_file, stats)。
    """
    fix_types_set = set(fix_types)
    fix_rule_patterns = fix_rules  # list of patterns，可含 *
    exclude_patterns = list(always_exclude) + list(exclude_rules)

    issues_by_file = {}
    total = 0
    fixable = 0
    skip = 0
    fix_id_counter = 1

    for err in errors:
        total += 1
        rule_id = err['rule']
        severity = err['severity']
        file_path = err['file']

        # 过滤：在 always_exclude 或 --exclude-rules 中的规则跳过
        if rule_matches(rule_id, exclude_patterns):
            skip += 1
            continue

        # 过滤：severity 不在 fix_types 中的跳过
        if severity not in fix_types_set:
            skip += 1
            continue

        # 过滤：不匹配 fix_rules 的跳过
        if not rule_matches(rule_id, fix_rule_patterns):
            skip += 1
            continue

        # 跳过无文件路径的问题
        if not file_path:
            skip += 1
            continue

        # 将 .tmp/ 路径还原为原始路径
        if is_tmp_path(file_path):
            original = normalize_original_path(file_path, src_dirs)
            if original is None:
                skip += 1
                continue
            file_path = original

        fixable += 1
        fix_id = f'FIX-R{round_num}-{fix_id_counter:03d}'
        fix_id_counter += 1

        if file_path not in issues_by_file:
            issues_by_file[file_path] = {'issue_count': 0, 'issues': []}

        issues_by_file[file_path]['issues'].append({
            'id': fix_id,
            'line': err['line'],
            'column': err['column'],
            'severity': severity,
            'rule': rule_id,
            'message': err['message'],
            'fix_guidance': get_fix_guidance(rule_id, fix_guidance_map),
        })
        issues_by_file[file_path]['issue_count'] += 1

    # 按问题数降序排列（优先修复问题多的文件）
    issues_by_file = dict(
        sorted(issues_by_file.items(), key=lambda x: x[1]['issue_count'], reverse=True)
    )

    stats = {
        'total_issues': total,
        'fixable_count': fixable,
        'skip_count': skip,
        'files_affected': len(issues_by_file),
    }
    return issues_by_file, stats


def print_summary(stats, issues_by_file):
    """打印供 SKILL.md 解析的标准输出行，以及人类可读的摘要表格。"""
    print(f'PARSE_OK=true')
    print(f'FIXABLE={stats["fixable_count"]}')
    print(f'SKIP={stats["skip_count"]}')
    print(f'TOTAL={stats["total_issues"]}')
    print(f'FILES={stats["files_affected"]}')

    if stats['fixable_count'] > 0:
        print('\n--- 修复计划摘要（按文件） ---')
        print(f'{"文件":<50} {"问题数":>6}  {"主要规则"}')
        print('-' * 80)
        for file_path, data in issues_by_file.items():
            rule_counts = {}
            for issue in data['issues']:
                rule_counts[issue['rule']] = rule_counts.get(issue['rule'], 0) + 1
            top_rules = ', '.join(
                f'{r}({n})' for r, n in sorted(rule_counts.items(), key=lambda x: -x[1])[:3]
            )
            short_path = pathlib.Path(file_path).name
            print(f'{short_path:<50} {data["issue_count"]:>6}  {top_rules}')
        print('-' * 80)
        print(f'合计: {stats["fixable_count"]} 个可修复问题，涉及 {stats["files_affected"]} 个文件')
    else:
        print('\n无可修复问题（当前 fix-types/fix-rules 配置下）')


def main():
    parser = argparse.ArgumentParser(description='解析 cppcheck XML，生成修复计划')
    parser.add_argument('--xml', required=True, help='analysis.xml 路径')
    parser.add_argument('--fix-types', default='error,warning',
                        help='要修复的 severity，逗号分隔（error/warning/style/performance/portability）')
    parser.add_argument('--fix-rules', default='*',
                        help='要修复的规则，逗号分隔，支持 * 通配符，默认全部')
    parser.add_argument('--exclude-rules', default='',
                        help='从修复中排除的规则，逗号分隔')
    parser.add_argument('--config', default='',
                        help='fix_rules.json 路径（含 always_exclude_rules 和 fix_guidance）')
    parser.add_argument('--src', default='',
                        help='原始源码目录，逗号分隔（用于还原 .tmp/ 路径为原始路径）')
    parser.add_argument('--round', type=int, default=1,
                        help='当前轮次编号（用于生成 FIX-ID 前缀）')
    parser.add_argument('--output', required=True, help='输出 fix-plan.json 路径')
    args = parser.parse_args()

    xml_path = pathlib.Path(args.xml)
    if not xml_path.exists():
        print(f'错误: XML 文件不存在: {xml_path}')
        sys.exit(1)

    # 加载配置
    config_path = args.config or str(
        pathlib.Path(__file__).parent.parent / 'configs' / 'fix_rules.json'
    )
    always_exclude, fix_guidance_map = load_fix_config(config_path)

    # 解析参数
    fix_types = [t.strip() for t in args.fix_types.split(',') if t.strip()]
    fix_rules = [r.strip() for r in args.fix_rules.split(',') if r.strip()] or ['*']
    exclude_rules = [r.strip() for r in args.exclude_rules.split(',') if r.strip()]
    src_dirs = [s.strip() for s in args.src.split(',') if s.strip()]

    # 解析 XML
    print(f'解析 XML: {xml_path}')
    errors = parse_xml(xml_path)
    print(f'共解析 {len(errors)} 个问题条目')

    # 构建修复计划
    issues_by_file, stats = build_fix_plan(
        errors, fix_types, fix_rules, exclude_rules,
        always_exclude, fix_guidance_map, src_dirs, args.round
    )

    # 输出 JSON
    output_path = pathlib.Path(args.output)
    output_path.parent.mkdir(parents=True, exist_ok=True)

    plan = {
        'round': args.round,
        'xml_source': str(xml_path),
        'scan_time': datetime.now().strftime('%Y-%m-%d %H:%M:%S'),
        'fix_types': fix_types,
        'fix_rules': fix_rules,
        'exclude_rules': list(exclude_rules) + list(always_exclude),
        'stats': stats,
        'issues_by_file': issues_by_file,
    }

    with open(output_path, 'w', encoding='utf-8') as f:
        json.dump(plan, f, ensure_ascii=False, indent=2)

    print(f'\n修复计划已写入: {output_path}')
    print_summary(stats, issues_by_file)


if __name__ == '__main__':
    main()
