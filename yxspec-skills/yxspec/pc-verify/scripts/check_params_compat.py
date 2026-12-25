#!/usr/bin/env python3
"""check_params_compat.py — project/params.yaml 硬 schema 校验（issue #7/#8 决议）

用途：
  新项目/迁项目后跑一次，确认 params.yaml 同时兼容：
    - V3 swe-coding-verify-pc-v2 期望字段（pc_sim 全集）
    - 本 skill（pc-verify / 严格超集版）新增字段（pc_visual / pc_platform /
      pc_visual_pitfalls / func_suites）

退出码：
  0  schema 完全合法（pc_sim 必填 + 新字段若启用则合法）
  1  缺必填字段或类型错（hard failure）
  2  脚本错误（jsonschema 未装 / 文件缺失 / YAML 解析失败）

约束（CLAUDE.md 强制）：
  - 硬校验：必填缺 → 1；类型错 → 1；枚举值不合法 → 1
  - 默认项目根探测：向上找到含 project/ 的目录
  - 不依赖 PyYAML：与 pc_smoke_run.py / pc_build_check.py 同源的轻量 YAML 解析
  - jsonschema 是软依赖：未装则退 2 + 提示安装

用法：
  python3 tools/pc-verify/check_params_compat.py [--project-root <dir>] [--strict]
  python3 tools/pc-verify/check_params_compat.py --show-schema    # 打印 schema 并退出
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

# Windows cp936 兜底
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass

try:
    import jsonschema  # type: ignore
    _HAS_JSONSCHEMA = True
except ImportError:
    _HAS_JSONSCHEMA = False


# ====== 纯 stdlib 校验器（jsonschema 未装时启用，覆盖本 schema 用到的子集）======
# 支持 type / required / properties / items / enum / minimum / maximum / minLength / pattern
# 不支持 $ref / oneOf / anyOf / format / additionalProperties（仅作为提示透传）

class SchemaError:
    __slots__ = ("path", "message")

    def __init__(self, path: str, message: str):
        self.path = path
        self.message = message

    def __str__(self) -> str:
        return f"{self.path}: {self.message}"


def _validate(node, schema, path: str, errors: list) -> None:
    expected_type = schema.get("type")
    if expected_type:
        if not _check_type(node, expected_type):
            errors.append(SchemaError(path or "<root>",
                                      f"type {expected_type!r} expected, got "
                                      f"{type(node).__name__}={node!r}"))
            return  # 类型错就不再深入

    if "enum" in schema:
        if node not in schema["enum"]:
            errors.append(SchemaError(path or "<root>",
                                      f"value {node!r} not in enum {schema['enum']!r}"))

    if expected_type == "string":
        if "minLength" in schema and isinstance(node, str) and len(node) < schema["minLength"]:
            errors.append(SchemaError(path or "<root>",
                                      f"string length {len(node)} < minLength {schema['minLength']}"))
        if "pattern" in schema and isinstance(node, str):
            if not re.fullmatch(schema["pattern"], node):
                errors.append(SchemaError(path or "<root>",
                                          f"string {node!r} does not match pattern {schema['pattern']!r}"))

    if expected_type in ("integer", "number"):
        if "minimum" in schema and isinstance(node, (int, float)) and node < schema["minimum"]:
            errors.append(SchemaError(path or "<root>",
                                      f"value {node} < minimum {schema['minimum']}"))
        if "maximum" in schema and isinstance(node, (int, float)) and node > schema["maximum"]:
            errors.append(SchemaError(path or "<root>",
                                      f"value {node} > maximum {schema['maximum']}"))

    if expected_type == "object" and isinstance(node, dict):
        for req in schema.get("required", []):
            if req not in node:
                errors.append(SchemaError(
                    f"{path}.{req}" if path else req,
                    f"required key missing (required={schema['required']!r})"))

        for key, sub_schema in (schema.get("properties") or {}).items():
            if key in node:
                _validate(node[key], sub_schema,
                          f"{path}.{key}" if path else key, errors)

    if expected_type == "array" and isinstance(node, list):
        items_schema = schema.get("items")
        min_items = schema.get("minItems", 0)
        if len(node) < min_items:
            errors.append(SchemaError(path or "<root>",
                                      f"array length {len(node)} < minItems {min_items}"))
        if items_schema:
            for i, item in enumerate(node):
                _validate(item, items_schema, f"{path}[{i}]" if path else f"[{i}]", errors)


def _check_type(node, t: str) -> bool:
    if t == "object":
        return isinstance(node, dict)
    if t == "array":
        return isinstance(node, list)
    if t == "string":
        return isinstance(node, str)
    if t == "integer":
        # bool 是 int 的子类，需排除
        return isinstance(node, int) and not isinstance(node, bool)
    if t == "number":
        return isinstance(node, (int, float)) and not isinstance(node, bool)
    if t == "boolean":
        return isinstance(node, bool)
    if t == "null":
        return node is None
    return True


def _validate_with_stdlib(cfg: dict) -> list:
    errors: list = []
    _validate(cfg, SCHEMA, "", errors)
    return errors


# ====== 内置 schema（V3 兼容 + 本 skill 扩展）======

SCHEMA = {
    "$schema": "http://json-schema.org/draft-07/schema#",
    "title": "pc-verify params.yaml schema",
    "type": "object",
    "required": ["project", "pc_sim"],
    "properties": {
        "project": {
            "type": "object",
            "required": ["name", "root_anchor"],
            "properties": {
                "name": {"type": "string", "minLength": 1,
                         "description": "项目名（产物前缀：<name>_sim / <name>_dash）"},
                "root_anchor": {"type": "string", "minLength": 1,
                                "description": "固件根相对路径，如 application/rt-thread/<project>"},
            },
        },
        "pc_sim": {
            "type": "object",
            "required": ["search_dirs", "exe_name", "target", "build_dir", "pid_path"],
            "properties": {
                "search_dirs": {
                    "type": "array",
                    "minItems": 1,
                    "items": {"type": "string", "minLength": 1},
                    "description": "CMake file(GLOB_RECURSE APP_SRC) 扫描目录列表",
                },
                "exe_name": {"type": "string", "minLength": 1,
                             "description": "add_executable 第一参数；pc_run.py --exe 同步"},
                "target": {
                    "type": "object",
                    "required": ["win", "linux"],
                    "properties": {
                        "win": {"type": "string", "minLength": 1},
                        "linux": {"type": "string", "minLength": 1},
                    },
                },
                "root_up_levels": {"type": "integer", "minimum": 1, "maximum": 16},
                "verify_scope": {
                    # PC 验证范围（业务层目录 + 越界目录）；run skill 的 fix/越界分流按此键消费。
                    # dirs 必填（2026-09-07）：pc_build_check 已移除 历史布局回退
                    "type": "object",
                    "required": ["dirs"],
                    "properties": {
                        "dirs": {"type": "array", "minItems": 1,
                                 "items": {"type": "string", "minLength": 1}},
                        "out_of_scope_dirs": {"type": "array", "items": {"type": "string", "minLength": 1}},
                    },
                },
                "build_dir": {
                    # string 或平台 map（{win: ..., linux: ...}）二者皆可——
                    # 消费方 pc_build_check.py 对 map 按 platform 取值，分目录防
                    # Windows/WSL CMakeCache 生成器锁互踩；schema 对齐消费方契约。
                    "oneOf": [
                        {"type": "string", "minLength": 1},
                        {"type": "object",
                         "required": ["win", "linux"],
                         "properties": {
                             "win": {"type": "string", "minLength": 1},
                             "linux": {"type": "string", "minLength": 1},
                         }},
                    ],
                },
                "cmake_generator": {"type": "string"},
                "pid_path": {
                    "type": "object",
                    "required": ["win", "linux"],
                    "properties": {
                        "win": {"type": "string", "minLength": 1,
                                "description": "Windows pid 文件路径（避免 /tmp 语义不一致）"},
                        "linux": {"type": "string", "minLength": 1},
                    },
                },
                # 新增：G2/G3 用例集配置（与 V3 默认 pc-verify 不冲突）
                "func_suites": {
                    "type": "object",
                    "properties": {
                        "smoke": {
                            "type": "object",
                            "required": ["enabled"],
                            "properties": {
                                "enabled": {"type": "boolean"},
                                "env": {"type": "object"},
                                "timeout_s": {"type": "integer", "minimum": 1},
                            },
                        },
                        "inject_assert": {
                            "type": "object",
                            "required": ["enabled"],
                            "properties": {
                                "enabled": {"type": "boolean"},
                                "env": {"type": "object"},
                                "spec_file": {"type": "string"},
                                "timeout_s": {"type": "integer", "minimum": 1},
                            },
                        },
                    },
                },
            },
        },
        # 新增：像素断言节（pc_visual.enabled=true 才生效）
        "pc_visual": {
            "type": "object",
            "required": ["enabled"],
            "properties": {
                "enabled": {"type": "boolean"},
                "baseline_strategy": {"type": "string",
                                      "enum": ["frozen", "auto-update"]},
                "baseline_dir": {"type": "string"},
                "snapshot_dir": {"type": "string"},
                "ppm2png": {
                    "type": "object",
                    "properties": {
                        "tool": {"type": "string"},
                        "fallback": {"type": "string"},
                    },
                },
                "spec": {
                    "type": "object",
                    "properties": {
                        "files": {"type": "array",
                                  "items": {"type": "string", "minLength": 1}},
                    },
                },
                "bbox_tolerance": {
                    "type": "object",
                    "properties": {
                        "shift_px": {"type": "integer", "minimum": 0},
                        "color_max_delta": {"type": "integer", "minimum": 0},
                        "pixel_jitter_pct": {"type": "integer", "minimum": 0, "maximum": 100},
                    },
                },
                "flash": {
                    "type": "object",
                    "properties": {
                        "sample_count": {"type": "integer", "minimum": 1},
                        "sample_interval_ms": {"type": "integer", "minimum": 1},
                    },
                },
                "ocr": {
                    "type": "object",
                    "properties": {
                        "engine": {"type": "string"},
                        "lang": {"type": "string"},
                    },
                },
                "themes": {"type": "array",
                           "items": {"type": "string", "minLength": 1}},
            },
        },
        # 新增：U 位置门禁节（pc_pos_gate.py 消费；enabled=true 时 screens 必填——
        # 语义检查在 main() 里做（stdlib 校验器不支持条件 required））
        "pc_pos_gate": {
            "type": "object",
            "required": ["enabled"],
            "properties": {
                "enabled": {"type": "boolean"},
                "window": {"type": "boolean"},
                "screens": {"type": "array",
                            "items": {"type": "string", "minLength": 1}},
                "specs_dir": {"type": "string"},
                "adapter": {"type": "string"},
                "detect": {"type": "string", "enum": ["lvgl", "pixel"]},
                "tol": {"type": "integer", "minimum": 0},
                "iters": {"type": "integer", "minimum": 1},
                "timeout_s": {"type": "integer", "minimum": 1},
                "escalation": {"type": "object"},
            },
        },
        # 新增：工具链平台分支（30 个坑钩子）
        "pc_platform": {
            "type": "object",
            "properties": {
                "make_fallback": {"type": "object"},
                "encoding_fix": {"type": "object"},
                "defender_lock_retry": {"type": "object"},
                "residual_kill": {"type": "object"},
                "ppm_to_png_fallback": {"type": "object"},
                "git_metadata_backup": {"type": "object"},
                "lvgl_glyph_repair": {"type": "object"},
                "sim_input_data": {"type": "object"},
            },
        },
        # 新增：9 项像素专属坑钩子
        "pc_visual_pitfalls": {
            "type": "object",
            "properties": {
                "baseline_manifest": {
                    "type": "object",
                    "required": ["path", "sha_locked"],
                    "properties": {
                        "enabled": {"type": "boolean"},
                        "path": {"type": "string"},
                        "sha_locked": {"type": "boolean"},
                        "sidecar_path": {"type": "string",
                                         "description": "manifest 自身 sha 的伴随文件路径，"
                                                        "本字段是真正的 sha-lock（避免 lock_sha 内嵌鸡生蛋）"},
                        "update_policy": {"type": "string"},
                    },
                },
                "bbox_anchor": {"type": "object"},
                "font_fallback_check": {"type": "object"},
                "flash_sampling": {"type": "object"},
                "ocr_engine": {"type": "object"},
                "themes_cartesian": {"type": "object"},
                "ppm2png_encoder": {"type": "object"},
                "capture_failure_detection": {"type": "object"},
                "real_drift_reverse_check": {"type": "object"},
            },
        },
        "sop": {"type": "object"},
        "pc_env": {
            # PC Twins 拉取清单（pc_env_manager.py 消费；新项目必改，架构无关化关键键）
            "type": "object",
            "properties": {
                "pull_specs": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "required": ["path", "platform", "kind"],
                        "properties": {
                            "path": {"type": "string", "minLength": 1},
                            "platform": {"type": "string", "enum": ["win", "linux", "all"]},
                            "kind": {"type": "string", "enum": ["pull", "patch"]},
                        },
                    },
                },
            },
        },
    },
    "additionalProperties": True,  # 容忍未来新增顶层键
}


# ====== 轻量 YAML 解析（与 pc_smoke_run._load_params 同源思路）======

def _parse_yaml_simple(path: Path) -> dict:
    """零依赖 YAML 解析子集：仅支持本 skill params.yaml 用到的语法。
    支持：
      - 顶层 key: value
      - 嵌套（缩进 ≤4 表示子层；>4 表示更深层嵌套，本 schema 内不需要）
      - 列表：'- item' / '- key: value'
      - 注释：'#...' 行内或整行
      - 字符串引号 ' 或 "
      - 布尔 true/false；整数；空值 null
    """
    text = path.read_text(encoding="utf-8", errors="replace")
    lines = text.splitlines()
    # 去掉空行与全注释行
    lines = [ln for ln in lines if ln.strip() and not ln.strip().startswith("#")]

    root: dict = {}
    # 栈：[(indent, container, list_mode)]
    stack: list = [(-1, root, False)]

    for raw_line in lines:
        # 去掉行内注释
        line = raw_line.split("#", 1)[0].rstrip()
        if not line.strip():
            continue
        indent = len(line) - len(line.lstrip())
        stripped = line.strip()

        # 弹出栈直到 indent > top.indent
        while stack and indent <= stack[-1][0]:
            stack.pop()
        if not stack:
            stack = [(-1, root, False)]
        parent_indent, parent, parent_is_list = stack[-1]

        if stripped.startswith("- "):
            # 列表项
            item_body = stripped[2:].strip()
            if isinstance(parent, list):
                if item_body.startswith("{") or item_body.startswith("["):
                    # 内联 flow 结构（'- {k: v, ...}' / '- [a, b]'）→ _coerce 整体解析
                    parent.append(_coerce(item_body))
                elif ":" in item_body and not (item_body.startswith('"') or item_body.startswith("'")):
                    # '- key: value' → dict 项
                    k, _, v = item_body.partition(":")
                    k = k.strip().strip('"').strip("'")
                    v = v.strip()
                    new_item = {k: _coerce(v)}
                    parent.append(new_item)
                    stack.append((indent, new_item, False))
                else:
                    parent.append(_coerce(item_body))
            continue

        if ":" in stripped:
            k, _, v = stripped.partition(":")
            k = k.strip()
            v = v.strip()
            if not v:
                # 嵌套开始：判断是 dict 还是 list
                # 看下一行的开头
                next_nonblank = None
                for nl in lines[lines.index(raw_line) + 1:]:
                    if nl.strip() and not nl.strip().startswith("#"):
                        next_nonblank = nl
                        break
                if next_nonblank and next_nonblank.lstrip().startswith("- "):
                    new_container: object = []
                else:
                    new_container = {}
                if isinstance(parent, dict):
                    parent[k] = new_container
                stack.append((indent, new_container, isinstance(new_container, list)))
            else:
                if isinstance(parent, dict):
                    parent[k] = _coerce(v)
    return root


def _coerce(v: str):
    """字符串 → 标量 / 内联结构。
    支持：
      - 标量：int / float / bool / null / 引号字符串 / 裸字符串
      - 内联列表：'["a", "b", 1]'
      - 内联字典：'{SIM_SMOKE: "1", SIM_AUTO_EXIT: "1"}'
    """
    s = v.strip()
    sl = s.lower()
    if sl in ("true", "yes"):
        return True
    if sl in ("false", "no"):
        return False
    if sl in ("null", "~", ""):
        return None
    if (s.startswith('"') and s.endswith('"')) or (s.startswith("'") and s.endswith("'")):
        return s[1:-1]
    # 内联列表
    if s.startswith("[") and s.endswith("]"):
        inner = s[1:-1].strip()
        if not inner:
            return []
        items = _split_inline(inner)
        return [_coerce(it) for it in items]
    # 内联字典（YAML flow style）
    if s.startswith("{") and s.endswith("}"):
        inner = s[1:-1].strip()
        if not inner:
            return {}
        pairs = _split_inline(inner)
        out: dict = {}
        for p in pairs:
            if ":" not in p:
                continue
            k, _, vv = p.partition(":")
            out[k.strip().strip('"').strip("'")] = _coerce(vv)
        return out
    if re.fullmatch(r"-?\d+", s):
        return int(s)
    if re.fullmatch(r"-?\d+\.\d+", s):
        return float(s)
    return s


def _split_inline(s: str) -> list:
    """按顶层逗号 split（不算嵌套括号内的逗号）。"""
    items = []
    depth = 0
    cur = []
    for ch in s:
        if ch in "[{(":
            depth += 1
            cur.append(ch)
        elif ch in "]})":
            depth -= 1
            cur.append(ch)
        elif ch == "," and depth == 0:
            items.append("".join(cur).strip())
            cur = []
        else:
            cur.append(ch)
    if cur:
        items.append("".join(cur).strip())
    return items


# ====== 主流程 ======

def find_project_root() -> Path:
    """从脚本位置向上找含 project/ 的目录。"""
    d = Path(__file__).resolve().parent
    for _ in range(6):
        if (d / "project").is_dir():
            return d
        d = d.parent
    return Path.cwd()


def main() -> int:
    ap = argparse.ArgumentParser(
        description="params.yaml 硬 schema 校验（V3 兼容 + pc-verify 扩展）")
    ap.add_argument("--project-root", help="工程根（默认向上探测含 project/ 的目录）")
    ap.add_argument("--params", help="params.yaml 路径（默认 <root>/project/params.yaml）")
    ap.add_argument("--show-schema", action="store_true", help="打印 schema 并退出")
    args = ap.parse_args()

    if args.show_schema:
        print(json.dumps(SCHEMA, ensure_ascii=False, indent=2))
        return 0

    proj = Path(args.project_root).resolve() if args.project_root else find_project_root()
    yaml_path = Path(args.params).resolve() if args.params else proj / "project" / "params.yaml"

    if not yaml_path.is_file():
        print(f"[check_params_compat] ✗ params.yaml 不存在: {yaml_path}",
              file=sys.stderr)
        return 2

    try:
        cfg = _parse_yaml_simple(yaml_path)
    except Exception as e:
        print(f"[check_params_compat] ✗ YAML 解析失败: {e}", file=sys.stderr)
        return 2

    if _HAS_JSONSCHEMA:
        validator = jsonschema.Draft7Validator(SCHEMA)
        raw_errors = list(validator.iter_errors(cfg))
        errors = [SchemaError("/".join(str(p) for p in e.path) or "<root>",
                              e.message) for e in raw_errors]
    else:
        print("[check_params_compat] ℹ jsonschema 未装，使用纯 stdlib 校验器"
              "（pip install jsonschema 启用完整 Draft-07）", file=sys.stderr)
        errors = _validate_with_stdlib(cfg)

    # ===== 条件必填语义检查（2026-09-07 可移植性）=====
    # 与消费脚本 guard 同口径：缺这些字段时工具已不再回退 历史默认值，
    # 而是运行期 config_error——schema 阶段就拦下，把"跑一半才炸"提前为"配置期即报"。
    sem_errors: list = []
    if not ((cfg.get("pc_sim") or {}).get("verify_scope") or {}).get("dirs"):
        sem_errors.append(SchemaError(
            "pc_sim/verify_scope/dirs",
            "必填缺失（pc_build_check/pc_smoke_run 已移除历史回退，缺此键 G0 起即 config_error）"))
    pos = cfg.get("pc_pos_gate") or {}
    if pos.get("enabled", False) and not pos.get("screens"):
        sem_errors.append(SchemaError(
            "pc_pos_gate/screens",
            "enabled=true 时必填（pc_pos_gate --show/主路径已移除历史屏清单回退）"))
    errors.extend(sem_errors)

    if errors:
        print(f"[check_params_compat] ✗ {len(errors)} 项 schema 违规:",
              file=sys.stderr)
        for e in errors:
            # 语义检查构造的 path 是整段字符串（"pc_sim/verify_scope/dirs"），
            # schema 原生错误的 path 是段列表——两种形态都要正确打印
            loc = e.path if isinstance(e.path, str) else ("/".join(str(p) for p in e.path) or "<root>")
            print(f"  - {loc}: {e.message}", file=sys.stderr)
        # 兼容性提示
        if not isinstance(cfg.get("pc_sim"), dict):
            print("  💡 V3 swe-coding-verify-pc-v2 必须读 pc_sim 节；缺则整条 PC 验证链断",
                  file=sys.stderr)
        if cfg.get("pc_sim", {}).get("func_suites") is None:
            print("  💡 新增 G2/G3 子流程不会自动启用（func_suites 缺 → 默认 false）",
                  file=sys.stderr)
        if cfg.get("pc_visual", {}).get("enabled") is None:
            print("  💡 新增 V 子流程不会自动启用（pc_visual.enabled 缺 → 默认 false）",
                  file=sys.stderr)
        return 1

    print(f"[check_params_compat] ✓ {yaml_path} schema 合法")
    # 打印关键启用状态
    pc_sim = cfg.get("pc_sim", {})
    pv = cfg.get("pc_visual", {})
    pvp = cfg.get("pc_visual_pitfalls", {})
    print(f"  project.name = {cfg.get('project', {}).get('name')!r}")
    print(f"  pc_sim.exe_name = {pc_sim.get('exe_name')!r}")
    print(f"  G2 smoke enabled = {pc_sim.get('func_suites', {}).get('smoke', {}).get('enabled')}")
    print(f"  G3 assert enabled = {pc_sim.get('func_suites', {}).get('inject_assert', {}).get('enabled')}")
    print(f"  V visual enabled = {pv.get('enabled')}")
    print(f"  V baseline sha_locked = {pvp.get('baseline_manifest', {}).get('sha_locked')}")
    print(f"  V baseline lock_sha present = "
          f"{bool(pvp.get('baseline_manifest', {}).get('lock_sha'))}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
