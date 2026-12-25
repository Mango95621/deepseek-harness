# ┌─────────────────────────────────────────────────────────────────────────────
# │ [yxspec 副本] 复制自旧仓 yxspec/.claude/scripts/calc_max_tasks.py
# │ 原型：多命令共享脚本（coding_batch=plan/do/verify/verify-pc 共用等）——主会话统一归位
# │ core/scripts/ops/ 后本副本退役。除头部溯源注释与 import 基点外逐字同源，见同目录 README.md。
# └─────────────────────────────────────────────────────────────────────────────
#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
calc_max_tasks.py - 根据模块复杂度与模型上下文窗口动态计算 max_tasks

基于模型上下文（默认 1M tokens）动态计算单轮可执行的 TASK 数量，
替代旧的硬编码常量，避免多轮续跑带来的重复开销。

用法:
    python3 calc_max_tasks.py \
        --plan-file project/tasks/coding-plan/coding-plan-MOD-004.md

    python3 calc_max_tasks.py \
        --plan-file project/tasks/coding-plan/coding-plan-MOD-004.md \
        --context-tokens 200000

    python3 calc_max_tasks.py \
        --plan-dir project/tasks/coding-plan/ \
        --output max_tasks_map.json
"""

import argparse
import json
import sys
from pathlib import Path
from typing import Dict, Optional

from plan_io import extract_frontmatter_yaml

# Windows 中文环境 stdout 默认 GBK，输出 ✓✗⚠ 等字符会 UnicodeEncodeError，强制 UTF-8
if hasattr(sys.stdout, 'reconfigure'):
    try:
        sys.stdout.reconfigure(encoding='utf-8')
    except Exception:
        pass


# 每类模块每 TASK 平均 token 消耗（实证值）
# - protocol 类：~15k tokens/TASK（协议字段表需要大量读取）
# - plain_logic 类：~8k tokens/TASK
# - 模型上下文窗口兜底 200,000 tokens（未检出模型时保守取值），安全预算取 80%
# - 固定开销（plan + SW-SRS + 编码规范 + self-check）：~15K tokens
# - 协议模块额外开销（协议文档全文）：~15K tokens
TOKEN_COST_PER_TASK = {
    'protocol':   15000,   # 协议/字段表密集
    'mixed':      12000,   # 混合类：业务 + 协议
    'plain_logic': 8000,   # 纯逻辑
    'pp_user':     8000,   # PP 用户
    'common':      5000,   # 公共基础设施
}

# 固定开销（tokens）：plan 文件 + SW-SRS 窗口 + 编码规范 + self-check
# 校准依据：plain_logic 每轮≈8 task 反推（overhead≈16K，取整 15K）
OVERHEAD_TOKENS = 15000

# 协议相关模块额外固定开销（tokens）：协议文档读取
# 校准依据：protocol 每轮≈3 task 反推（overhead≈19K，取整 15K）
PROTOCOL_OVERHEAD_TOKENS = 15000

# 安全预算比例：context 的 80%
BUDGET_RATIO = 0.8

# 默认模型上下文窗口（tokens）：200K，自动检测失败时的保守兜底
# （宁少不多：未识别模型按小窗口计，避免 max_tasks 超发导致上下文溢出）
DEFAULT_CONTEXT_TOKENS = 200000

# 模型名 → 上下文窗口映射（按 family / 版本号匹配，优先级从高到低）
# 匹配规则：model_name.lower() 包含 pattern → 取对应 context_tokens
_MODEL_CONTEXT_PATTERNS = [
    # 显式标记（最高优先级）：如 deepseek-v4-pro[1m]、glm-5[200k]
    ('[1m]',    1000000),
    ('[200k]',   200000),
    # Anthropic family
    ('haiku',    200000),
    ('sonnet',  1000000),
    ('opus',    1000000),
    ('fable',   1000000),
    # GLM family（版本号精确匹配优先）
    ('glm-5.2', 1000000),
    ('glm-5.1',  200000),
    ('glm-5',    200000),
    ('glm-4',    200000),
    # DeepSeek family
    ('deepseek',1000000),
]

# 环境变量候选列表（优先级从高到低）
_DETECT_ENV_VARS = (
    'CALIBER_MODEL',
    'ANTHROPIC_DEFAULT_OPUS_MODEL',
    'ANTHROPIC_DEFAULT_SONNET_MODEL',
    'ANTHROPIC_DEFAULT_HAIKU_MODEL',
    'ANTHROPIC_DEFAULT_MODEL',
)


def detect_context_tokens() -> int:
    """自动检测模型上下文窗口大小

    优先级：
    1. YXSPEC_CONTEXT_TOKENS（独立于 harness 的显式覆盖，直接给数值）
    2. Caliber / Anthropic harness 的模型名 → 按 _MODEL_CONTEXT_PATTERNS 匹配
    3. DEFAULT_CONTEXT_TOKENS（200K 保守兜底）

    也可通过 --context-tokens 显式覆盖（CLI 优先级最高）。
    """
    import os

    explicit = os.environ.get('YXSPEC_CONTEXT_TOKENS', '').strip()
    if explicit.isdigit():
        return int(explicit)

    for var in _DETECT_ENV_VARS:
        model_name = os.environ.get(var, '')
        if not model_name:
            continue
        name_lower = model_name.lower()
        for pattern, tokens in _MODEL_CONTEXT_PATTERNS:
            if pattern in name_lower:
                return tokens

    return DEFAULT_CONTEXT_TOKENS


def calc_max_tasks_for_module(frontmatter: Dict, context_tokens: int = DEFAULT_CONTEXT_TOKENS) -> int:
    """计算单个模块的 max_tasks

    基于模型上下文窗口动态计算，替代旧的硬编码常量。
    安全预算 = context_tokens × BUDGET_RATIO - 固定开销 - 协议额外开销（如有）
    max_tasks = 安全预算 // 每 TASK token 消耗

    Args:
        frontmatter: plan 文件 frontmatter 字典
        context_tokens: 模型上下文窗口大小（tokens），默认自动检测（fallback 200K）
    """
    module_type = frontmatter.get('module_type', 'plain_logic')
    _tc = frontmatter.get('task_count', 10)
    task_count = int(_tc) if _tc is not None else 10
    protocol_related = frontmatter.get('protocol_related', False)
    swr_count = len(frontmatter.get('swrs') or [])

    # 安全预算：context 的 80%
    safe_budget = int(context_tokens * BUDGET_RATIO)

    # 固定开销 + 协议额外开销
    overhead = OVERHEAD_TOKENS
    if protocol_related:
        overhead += PROTOCOL_OVERHEAD_TOKENS

    # 可用于业务 task 的 token 预算
    task_budget = max(1, safe_budget - overhead)

    # 每 task 的 token 消耗
    if protocol_related:
        per_task_cost = TOKEN_COST_PER_TASK['protocol']
    else:
        per_task_cost = TOKEN_COST_PER_TASK.get(module_type, 8000)

    # 计算 max_tasks（至少 1）
    max_tasks = max(1, task_budget // per_task_cost)

    # 小模块（task_count <= max_tasks）直接跑完
    if max_tasks >= task_count:
        return task_count

    # SWR 特别多（>= 20）微调降档：需求复杂度信号
    if swr_count >= 20:
        # 需求很多时应降低每轮任务数（降档），但不低于 1
        max_tasks = max(1, max_tasks - 2)

    return max_tasks


def calc_max_tasks_from_file(plan_file: Path, context_tokens: int = DEFAULT_CONTEXT_TOKENS) -> Optional[Dict]:
    """从 plan 文件计算 max_tasks

    Args:
        plan_file: plan 文件路径
        context_tokens: 模型上下文窗口大小（tokens），默认 200,000（200K，保守兜底）
    """
    if not plan_file.exists():
        return None

    content = plan_file.read_text(encoding='utf-8')
    frontmatter = extract_frontmatter_yaml(content)
    if not frontmatter:
        return None

    module_id = frontmatter.get('module_id', '')
    module_type = frontmatter.get('module_type', 'plain_logic')
    _tc = frontmatter.get('task_count', 10)
    task_count = int(_tc) if _tc is not None else 10
    max_tasks = calc_max_tasks_for_module(frontmatter, context_tokens)

    # 估算续跑次数
    business_tasks = sum(
        1 for t in (frontmatter.get('tasks') or [])
        if not (isinstance(t, dict) and t.get('type') in ('self-check', 'self_check'))
    )
    if business_tasks == 0:
        business_tasks = task_count  # 删 SC 后 task_count 即纯业务数
    estimated_runs = max(1, -(-business_tasks // max_tasks))  # ceiling division

    return {
        'module_id': module_id,
        'module_type': module_type,
        'task_count': task_count,
        'business_tasks': business_tasks,
        'max_tasks': max_tasks,
        'estimated_runs': estimated_runs
    }


def main():
    parser = argparse.ArgumentParser(description='动态计算 max_tasks（基于模型上下文窗口）')
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--plan-file', help='单个 plan 文件路径')
    group.add_argument('--plan-dir', help='plan 文件目录')
    parser.add_argument('--output', help='输出 JSON 文件（仅 --plan-dir 时有效）')
    parser.add_argument('--context-tokens', type=int, default=detect_context_tokens(),
                        help='模型上下文窗口大小（tokens），默认自动检测（fallback 200000）')

    args = parser.parse_args()

    if args.plan_file:
        result = calc_max_tasks_from_file(Path(args.plan_file), args.context_tokens)
        if result:
            print(result['max_tasks'])
        else:
            print(6)  # 默认值
    else:
        plan_dir = Path(args.plan_dir)
        results = {}

        _seen = {}
        for _pat in ('coding-plan-mod*.md', 'coding-plan-MOD*.md'):
            for _p in plan_dir.glob(_pat):
                _seen[str(_p).lower()] = _p
        for plan_file in sorted(_seen.values(), key=lambda x: str(x)):
            r = calc_max_tasks_from_file(plan_file, args.context_tokens)
            if r:
                results[r['module_id']] = r

        output = {
            'modules': results,
            'summary': {
                'total_modules': len(results),
                'total_estimated_runs': sum(r['estimated_runs'] for r in results.values()),
                'avg_runs_per_module': round(
                    sum(r['estimated_runs'] for r in results.values()) / len(results), 1
                ) if results else 0
            }
        }

        if args.output:
            with open(args.output, 'w', encoding='utf-8') as f:
                json.dump(output, f, indent=2, ensure_ascii=False)

        print(json.dumps(output, indent=2, ensure_ascii=False))


if __name__ == '__main__':
    main()
