# -*- coding: utf-8 -*-
# ┌─────────────────────────────────────────────────────────────────────────────
# │ [yxspec 副本] 复制自旧仓 yxspec/.claude/scripts/helpers/module_id.py
# │ 原型：多命令共享脚本（coding_batch=plan/do/verify/verify-pc 共用等）——主会话统一归位
# │ core/scripts/ops/ 后本副本退役。除头部溯源注释与 import 基点外逐字同源，见同目录 README.md。
# └─────────────────────────────────────────────────────────────────────────────
# -*- coding: utf-8 -*-
"""module_id.py — 模块 ID 格式约定（单一事实源）

集中定义 yxspec 全流程的模块 ID 格式（MOD-NNN），供需要判定/提取/校验模块 ID
的脚本共享，避免同一格式正则散落多处。

约定（与 scan_arch.py allocate_next_mod_id 等历史用法一致）：
  - 前缀 "MOD-"
  - 3 位十进制编号（零填充），如 MOD-001 / MOD-035
"""

import re

#: 完整匹配模块 ID 的正则（锚定首尾）。用于"这个字符串是不是一个模块 ID"的判定。
MODULE_ID_RE = re.compile(r'^MOD-\d{3}$')

#: 子串匹配模块 ID 的正则（不锚定）。用于从 prose 文本中提取模块 ID 标注。
MODULE_ID_SEARCH_RE = re.compile(r'MOD-\d{3}')


def is_module_id(value):
    """判定 value 是否为模块 ID 形态（MOD-NNN）。非 str / None → False。"""
    return bool(value) and isinstance(value, str) and bool(MODULE_ID_RE.match(value))
