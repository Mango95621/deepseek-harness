#!/usr/bin/env python3
"""模块候选映射的项目侧覆盖（defect-report · context/build cell helper）。

三级权威链（详见 references/rules/module-map.md）：

  ① SW-ARCH §6 运行时解析  —— `find_module_candidates.load_arch_modules()`，文档可读时的唯一权威；
  ② 项目侧覆盖表（本模块）  —— `project/config/defect-module-map.json`，存在即优先；
  ③ 内置兜底表            —— `find_module_candidates.py` 的 PATH_TO_MODULE / KEYWORD_TO_MODULE / ARCH_MODULES。

本模块只做「读覆盖表 + 提供 override 语义」这一件机械事，**不做关键词匹配、不重实现候选打分**
（那两件事的唯一实现在 find_module_candidates.py）。覆盖表缺失 = 返回空覆盖（消费端按三级链自然回落到 ③），
不报错不停摆——对齐 guide 03「策略间零依赖：消费者必须对文件缺失自足」。

覆盖表 schema（与 `assets/defect-module-map.json` 同形，各键可选）：

    {
      "arch_modules":    {"MOD-004": {"module_name": "...", "parent_req_ids": ["SYS-..."]}},
      "path_to_module":  [["features/tl_mqtt", "MOD-004"]],
      "keyword_to_module": [["MQTT", "MOD-004"]]
    }

语义：`path_to_module` 项按**前置插入**（长路径优先，越具体越先命中）；`arch_modules` 逐键覆盖；
`keyword_to_module` 同前置插入。仅覆盖、不删除——删除某条兜底需在项目侧把该项映射到期望值。
"""
from __future__ import annotations

import json
from pathlib import Path


def load_override(path: str | Path | None) -> dict:
    """读项目侧模块映射覆盖表；缺失/不可解析/非对象 → 返回空覆盖（降级不报错）。"""
    if not path:
        return {}
    p = Path(path)
    if not p.is_file():
        return {}
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def merged_maps(override: dict, path_to_module: list, keyword_to_module: list,
                arch_modules: dict) -> tuple[list, list, dict]:
    """把覆盖表并入内置兜底表：覆盖项前置（长路径/更具体关键词优先），arch_modules 逐键覆盖。"""
    ov_paths = [tuple(x) for x in (override.get("path_to_module") or []) if isinstance(x, (list, tuple)) and len(x) == 2]
    ov_kws = [tuple(x) for x in (override.get("keyword_to_module") or []) if isinstance(x, (list, tuple)) and len(x) == 2]
    ov_arch = override.get("arch_modules") or {}
    merged_arch = {**arch_modules, **ov_arch} if isinstance(ov_arch, dict) else dict(arch_modules)
    return (ov_paths + list(path_to_module), ov_kws + list(keyword_to_module), merged_arch)
