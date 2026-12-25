# ┌─────────────────────────────────────────────────────────────────────────────
# │ [yxspec 副本] 复制自旧仓 yxspec/.claude/scripts/validate_result.py
# │ 原型：多命令共享脚本（coding_batch=plan/do/verify/verify-pc 共用等）——主会话统一归位
# │ core/scripts/ops/ 后本副本退役。除头部溯源注释与 import 基点外逐字同源，见同目录 README.md。
# └─────────────────────────────────────────────────────────────────────────────
#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""validate_result.py — coding-result-MOD*.md schema 校验

result 文件为裸 YAML（无 markdown frontmatter 分隔符）。本工具用于：
- worker 在 Step 5-1 写完 result 文件后自验（M5）
- 编排器在 do 阶段失败副作用回滚扫描时识别合法/非法 result（M5）

CLI:
  validate_result.py <result_file>

输出（stdout JSON）：
  {valid: bool, errors: [str, ...], file_path: str}

退出码：
  0 - 校验通过
  1 - 校验失败（schema 错误）
  2 - 文件不存在 / 解析失败
"""

import argparse
import json
import re
import sys
from pathlib import Path

if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass

try:
    import yaml
except ImportError:
    print(
        json.dumps({'error': 'PyYAML not installed; pip install pyyaml'},
                   ensure_ascii=False),
        file=sys.stderr,
    )
    sys.exit(2)


VALID_SELF_CHECK = {'passed', 'failed', 'partial'}
DATETIME_RE = re.compile(r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$')
MODULE_ID_RE = re.compile(r'^MOD-?\d+$')

# 协议加固模式判定字段（任一存在视为协议加固模式）
PROTOCOL_HARDEN_FIELDS = ('read_protocol_docs', 'protocol_topic_coverage')


def _strip_md_intro(text):
    """容错：剥掉文件开头可能存在的 markdown 标题/前置说明，
    直到遇到第一个 'key:' 形态的 YAML 行。"""
    lines = text.split('\n')
    yaml_start = 0
    for i, ln in enumerate(lines):
        s = ln.strip()
        if not s:
            continue
        # 标题、引用、列表项不算 YAML
        if s.startswith('#') or s.startswith('>') or s.startswith('-'):
            continue
        # 形如 key: value
        if re.match(r'^[A-Za-z_][\w_]*\s*:', s):
            yaml_start = i
            break
    return '\n'.join(lines[yaml_start:])


def check_format_strict(text):
    """strict 模式格式检查：coding-result 必须为裸 YAML。

    A-9：统一 result 为裸 YAML。_strip_md_intro 的多格式容错（```yaml 围栏 / ---
    frontmatter / 裸 YAML）仅作过渡期向后兼容；--strict 收紧新写入——首行 --- 或
    文本含 ``` 代码围栏即违规。返回违规描述列表（空=合规）。
    """
    issues = []
    lines = text.splitlines()
    first = next((ln for ln in lines if ln.strip()), "")
    if first.strip() == "---":
        issues.append(
            "frontmatter_delimiter: 文件以 --- 开头（应为裸 YAML，删除 frontmatter 分隔符）"
        )
    fence_lines = [i + 1 for i, ln in enumerate(lines) if ln.strip().startswith("```")]
    if fence_lines:
        issues.append(
            f"yaml_fence: 含 markdown 代码围栏（行 {fence_lines[:3]}），应为裸 YAML，删除围栏"
        )
    return issues


def parse_result(path):
    text = path.read_text(encoding='utf-8')
    yaml_text = _strip_md_intro(text)
    try:
        data = yaml.safe_load(yaml_text)
        return data, None
    except yaml.YAMLError as e:
        return None, f'YAML parse error: {e}'


def validate(data):
    errors = []
    if not isinstance(data, dict):
        errors.append('top-level not a YAML mapping')
        return errors

    # 必填字段
    for f in ('module_id', 'module_name', 'self_check',
              'coding_done_at', 'source_files'):
        if f not in data:
            errors.append(f'missing required field: {f}')

    # 字段类型/取值
    mid = data.get('module_id')
    if isinstance(mid, str) and not MODULE_ID_RE.match(mid):
        errors.append(f'module_id format invalid: {mid!r} (expected MOD-?\\d+)')

    sc = data.get('self_check')
    if sc is not None and sc not in VALID_SELF_CHECK:
        errors.append(
            f'self_check invalid: {sc!r} (expected one of {sorted(VALID_SELF_CHECK)})'
        )

    cda = data.get('coding_done_at')
    # partial 时允许 coding_done_at == '-' 或类似占位（保留 worker 现有约定）
    if cda is not None and isinstance(cda, str):
        if cda != '-' and not DATETIME_RE.match(cda):
            errors.append(
                f'coding_done_at format invalid: {cda!r} (expected YYYY-MM-DD HH:MM:SS or "-")'
            )

    sf = data.get('source_files')
    if sf is not None:
        if not isinstance(sf, list) or not sf:
            errors.append('source_files: expected non-empty list')
        elif not all(isinstance(x, str) and x.strip() for x in sf):
            errors.append('source_files: each item must be non-empty string')

    # partial 时额外必填
    if sc == 'partial':
        if 'completed_tasks' not in data:
            errors.append('self_check=partial, missing required field: completed_tasks')
        else:
            ct = data['completed_tasks']
            if not isinstance(ct, list) or not all(isinstance(x, str) for x in ct):
                errors.append('completed_tasks: expected list of strings')
        if 'next_task' not in data:
            errors.append('self_check=partial, missing required field: next_task')
        else:
            nt = data['next_task']
            if not isinstance(nt, str) or not nt.strip():
                errors.append('next_task: expected non-empty string')

    # 协议加固模式校验（任一协议字段出现即要求两者同时完整）
    has_read_docs = 'read_protocol_docs' in data
    has_coverage = 'protocol_topic_coverage' in data
    if has_read_docs or has_coverage:
        if not has_read_docs:
            errors.append(
                'protocol-harden mode: missing read_protocol_docs (must accompany protocol_topic_coverage)'
            )
        else:
            rpd = data['read_protocol_docs']
            if not isinstance(rpd, list):
                errors.append('read_protocol_docs: expected list of string paths')
            elif sc != 'failed' and not rpd:
                # passed/partial 场景下协议加固 worker 必须实际读过协议原文
                errors.append(
                    'read_protocol_docs: empty list under protocol-harden mode '
                    'with self_check != failed'
                )
        if not has_coverage:
            errors.append(
                'protocol-harden mode: missing protocol_topic_coverage (must accompany read_protocol_docs)'
            )
        else:
            cov = data['protocol_topic_coverage']
            if not isinstance(cov, dict):
                errors.append('protocol_topic_coverage: expected mapping')
            else:
                for k in ('expected', 'found', 'rate'):
                    if k not in cov:
                        errors.append(f'protocol_topic_coverage.{k}: required field missing')
                if 'expected' in cov and not isinstance(cov.get('expected'), list):
                    errors.append('protocol_topic_coverage.expected: expected list')
                if 'found' in cov and not isinstance(cov.get('found'), list):
                    errors.append('protocol_topic_coverage.found: expected list')
                if 'rate' in cov and not isinstance(cov.get('rate'), str):
                    errors.append('protocol_topic_coverage.rate: expected string (e.g. "50%")')

    # fix_summary 互斥：仅 fix_context 修复模式下存在（worker prompt 含 fix_context 时）
    # schema 无法直接判断 prompt 有无 fix_context，按"非空 fix_summary 必须是字符串列表"校验
    if 'fix_summary' in data:
        fs = data['fix_summary']
        if not isinstance(fs, list):
            errors.append('fix_summary: expected list (empty list allowed for non-fix mode)')
        elif fs and not all(isinstance(x, str) for x in fs):
            errors.append('fix_summary: each item must be string')

    # failed_at_task 仅在 failed / partial 时合法（可选字段，但 passed 时非空视为脏数据）
    if 'failed_at_task' in data:
        fat = data['failed_at_task']
        if not isinstance(fat, str):
            errors.append('failed_at_task: expected string')
        elif sc == 'passed' and fat.strip():
            errors.append(
                f'failed_at_task is set ({fat!r}) but self_check=passed; '
                'must be empty string when no failure occurred'
            )

    return errors


def main():
    parser = argparse.ArgumentParser(description='Validate coding-result-MOD*.md schema')
    parser.add_argument('result_file')
    parser.add_argument('--strict', action='store_true',
                        help='收紧格式：coding-result 必须为裸 YAML（拒绝 ```yaml 围栏 / --- frontmatter）')
    args = parser.parse_args()

    p = Path(args.result_file)
    if not p.exists():
        out = {'valid': False,
               'errors': [f'file not found: {args.result_file}'],
               'file_path': str(p)}
        print(json.dumps(out, ensure_ascii=False))
        # 错误数组同步走 stderr，便于上层脚本通过 2>&1 / 2> 单独抓取
        print(json.dumps({'errors': out['errors']}, ensure_ascii=False),
              file=sys.stderr)
        sys.exit(2)

    # strict 格式检查（A-9）：裸 YAML 强制，围栏/frontmatter 即违规
    format_errors = check_format_strict(p.read_text(encoding='utf-8')) if args.strict else []

    data, err = parse_result(p)
    if err:
        out = {'valid': False, 'errors': [err] + format_errors, 'file_path': str(p)}
        print(json.dumps(out, ensure_ascii=False))
        print(json.dumps({'errors': out['errors']}, ensure_ascii=False),
              file=sys.stderr)
        sys.exit(2)

    errors = validate(data) + format_errors
    out = {'valid': not errors, 'errors': errors, 'file_path': str(p)}
    print(json.dumps(out, ensure_ascii=False))
    if errors:
        print(json.dumps({'errors': errors}, ensure_ascii=False),
              file=sys.stderr)
    sys.exit(0 if not errors else 1)


if __name__ == '__main__':
    main()
