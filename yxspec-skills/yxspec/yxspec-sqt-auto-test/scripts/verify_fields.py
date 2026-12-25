#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
verify_fields.py — 协议字段使用情况验证（C5）

从 fields.json 规约中读取字段清单，在运行时日志中逐一检查每个字段是否被使用。

用法：
  # 嵌入式（使用 logs/trace.txt）
  python3 verify_fields.py --latest \
      --spec project/tasks/coding-verify/fields/tl_mqtt_fields.json \
      --json > project/tasks/coding-verify/fields/tl_mqtt_fields_result.json

  # PC（指定日志文件）
  python3 verify_fields.py \
      --log project/tasks/coding-verify-pc/run.log \
      --spec project/tasks/coding-verify-pc/fields/tl_mqtt_fields.json \
      --json > project/tasks/coding-verify-pc/fields/tl_mqtt_fields_result.json

退出码：
  0 = pass：所有字段至少命中一次
  1 = partial：超过一半字段命中（50% ~ 100%）
  2 = fail：少于一半字段命中
  3 = spec_error：spec 文件不存在或 JSON 解析失败
  4 = skipped：无 spec 文件（路径不存在），正常跳过
"""

import argparse
import json
import re
import sys
from pathlib import Path

# Windows 控制台 UTF-8
if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')

SCRIPT_DIR = Path(__file__).parent.resolve()
LOG_DIR = SCRIPT_DIR.parent / 'logs'
LOG_FILE = LOG_DIR / 'trace.txt'


def load_log(log_file: Path):
    if not log_file.exists():
        return None
    return log_file.read_text(encoding='utf-8', errors='replace')


def build_search_patterns(field: dict) -> list:
    """
    为字段构建用于日志 grep 的搜索模式列表。
    优先使用 field.search_hints（worker 从源码日志模板提取的具体 pattern），
    fallback 到 field.name 直接搜索。
    返回 list[str]，每个元素是 regex pattern。
    """
    patterns = []

    # 1. aliases（来自 worker 从 MDG §5.6 + 源码 LOG_INFO 推断的英文别名）
    for alias in field.get('aliases', []):
        if alias:
            # 别名通常是英文 token，构造 word boundary 匹配避免误命中
            patterns.append(r'\b' + re.escape(alias) + r'\b')

    # 2. fallback：字段名本身（中文直接 grep；英文也作为字面匹配补充）
    name = field.get('name', '')
    if name:
        patterns.append(re.escape(name))

    return patterns


def search_field_in_log(log_text: str, field: dict) -> dict:
    """
    在日志文本中搜索字段，返回命中结果。
    {
      "used": bool,
      "hit_count": int,
      "sample": str | null,      # 第一条命中行（截断到 120 字符）
      "matched_pattern": str | null
    }
    """
    patterns = build_search_patterns(field)
    total_hits = 0
    first_sample = None
    matched_pattern = None

    for pat in patterns:
        try:
            rx = re.compile(pat, re.IGNORECASE)
        except re.error:
            # 正则非法时退化为字面搜索
            rx = re.compile(re.escape(pat), re.IGNORECASE)

        for line in log_text.splitlines():
            if rx.search(line):
                total_hits += 1
                if first_sample is None:
                    first_sample = line.strip()[:120]
                    matched_pattern = pat

    return {
        'used': total_hits > 0,
        'hit_count': total_hits,
        'sample': first_sample,
        'matched_pattern': matched_pattern
    }


def run_verify(spec_file: Path, log_file: Path, as_json: bool):
    # 检查 spec 文件
    if not spec_file.exists():
        if as_json:
            print(json.dumps({'verdict': 'skipped', 'reason': 'spec file not found',
                               'spec_file': str(spec_file)}, ensure_ascii=False, indent=2))
        else:
            print(f'[C5] SKIPPED: spec file not found: {spec_file}')
        return 4

    try:
        spec = json.loads(spec_file.read_text(encoding='utf-8'))
    except Exception as e:
        if as_json:
            print(json.dumps({'verdict': 'spec_error', 'reason': str(e)}, ensure_ascii=False, indent=2))
        else:
            print(f'[C5] SPEC_ERROR: {e}')
        return 3

    # 检查日志文件
    log_text = load_log(log_file)
    if log_text is None:
        if as_json:
            print(json.dumps({'verdict': 'spec_error', 'reason': f'log file not found: {log_file}'},
                             ensure_ascii=False, indent=2))
        else:
            print(f'[C5] ERROR: log file not found: {log_file}')
        return 3

    module_id = spec.get('module_id', '')
    module_name = spec.get('module_name', '')
    fields = spec.get('fields', [])

    if not fields:
        result = {
            'module_id': module_id,
            'module_name': module_name,
            'verdict': 'skipped',
            'reason': 'no fields in spec',
            'summary': {'total': 0, 'used': 0, 'unused': 0}
        }
        if as_json:
            print(json.dumps(result, ensure_ascii=False, indent=2))
        else:
            print(f'[C5] SKIPPED: no fields defined in spec for {module_name}')
        return 4

    # 逐字段验证
    field_results = []
    used_count = 0

    for field in fields:
        hit = search_field_in_log(log_text, field)
        if hit['used']:
            used_count += 1

        field_results.append({
            'name': field.get('name', ''),
            'section': field.get('section', ''),
            'line_range': field.get('line_range', []),
            'used': hit['used'],
            'hit_count': hit['hit_count'],
            'sample': hit['sample'],
            'matched_pattern': hit['matched_pattern']
        })

    total = len(fields)
    unused_count = total - used_count
    use_ratio = used_count / total if total > 0 else 0.0

    # 判定 verdict
    if use_ratio == 1.0:
        verdict = 'pass'
        exit_code = 0
    elif use_ratio >= 0.5:
        verdict = 'partial'
        exit_code = 1
    else:
        verdict = 'fail'
        exit_code = 2

    result = {
        'module_id': module_id,
        'module_name': module_name,
        'verdict': verdict,
        'fields': field_results,
        'summary': {
            'total': total,
            'used': used_count,
            'unused': unused_count,
            'use_ratio': round(use_ratio, 2)
        }
    }

    if as_json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        # 人类可读摘要
        print(f'[C5] {module_name} 字段验证 {verdict.upper()}: {used_count}/{total} 字段使用')
        for fr in field_results:
            status = '✅' if fr['used'] else '❌'
            print(f'  {status} [{fr["section"]}] {fr["name"]}  hits={fr["hit_count"]}  '
                  f'sample={fr["sample"] or "-"}')

    return exit_code


def main():
    parser = argparse.ArgumentParser(description='C5 协议字段使用情况验证')
    log_group = parser.add_mutually_exclusive_group()
    log_group.add_argument('--latest', action='store_true',
                           help='使用 logs/trace.txt（嵌入式默认日志）')
    log_group.add_argument('--log', type=Path,
                           help='指定日志文件路径（PC 验证）')
    parser.add_argument('--spec', type=Path, required=True,
                        help='fields.json 规约文件路径')
    parser.add_argument('--json', dest='as_json', action='store_true',
                        help='以 JSON 格式输出结果')
    args = parser.parse_args()

    # 确定日志文件
    if args.latest:
        log_file = LOG_FILE
    elif args.log:
        log_file = args.log
    else:
        # 默认使用 trace.txt
        log_file = LOG_FILE

    sys.exit(run_verify(args.spec, log_file, args.as_json))


if __name__ == '__main__':
    main()
