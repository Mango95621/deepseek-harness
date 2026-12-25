"""priority_rules — 规则引擎：从 AMB 推断 CLQ severity/audience/category。

severity 三档：
- blocking    : 阻塞下游阶段（必须在 sys-elicitation 前解决）
- important   : 影响产品质量但不阻塞
- minor       : 风格/措辞/低优先级歧义

判定优先级（命中即返回，不再继续判）：
1. conflict 类别 → blocking
2. description + impact 含阻断关键词 → blocking
3. 客户分区（customer_partitions，source_path 子串命中）+ incomplete → blocking
4. 客户分区 + ambiguous → important
5. incomplete（其它分区）→ important
6. 默认 → minor

**项目事实全部外置**（config 驱动裁决）：分区→受众/类别映射、分类有序规则、阻断关键词表。
四级来源链（上一级缺失/不可解析即退下一级，全缺则退回框架内置语义默认——
控制面脚本零项目专名、零写死分区表）：

1. 显式 `--config`（可多传，按序取首个含这些键的层）
2. 产品配置 `project/config/yxspec.json` 的 `clq_priority_rules` 节
   （产品数据单源；换产品只改那一节）
3. 上游包随行的 `assets/partition-fallback.json`（byte-faithful 数据副本，
   源 `rules/partition-fallback.json` 原样搬运）
4. 框架内置语义默认 `FRAMEWORK_DEFAULTS_TABLE`（通用关键词兜底：协议/硬件/
   需求/法规等语义词，零项目专名、零具体分区名——三级来源全缺时生效，
   避免分区打标整体失效）

audience 判定为两遍命中：audience 规则先只对完整 `source_path` 命中
（源路径权威——描述文本里的语义词不改判源路径所属角色），未命中再回退对
description+impact 文本命中；仍无命中时 customer_partitions 命中兜底
"客户/PM"，最后 PM。

配置节支持两种写法（可混用，按上表逐键回退）：
- 本策略原生键：`audience_rules: [{match, audience}]` / `interface_partitions` /
  `safety_partitions` / `requirement_partitions`
- 上游 source 键：`customer_partitions` / `audience_map: [[分区, 受众]]` /
  `category_map: [[分区, 类别]]` / `category_rules: [{category, src[], desc[]}]` /
  `blocking_keywords`
"""

from __future__ import annotations

import copy
import json
import sys
from pathlib import Path

try:
    import yaml
except ImportError:  # pragma: no cover
    raise SystemExit("priority_rules 需要 PyYAML（pip install pyyaml）——分区表住产品配置的 clq_priority_rules 节")

RULES_KEY = "clq_priority_rules"

# 产品配置默认落点（与全仓约定一致；换产品只改该文件）
DEFAULT_PRODUCT_CONFIG = "project/config/yxspec.json"

_TABLE_KEYS = (
    "customer_partitions", "interface_partitions", "safety_partitions",
    "requirement_partitions", "audience_rules", "audience_map",
    "category_rules", "category_map", "blocking_keywords",
)

_ASSETS = Path(__file__).resolve().parent.parent / "assets"
FALLBACK_FILENAME = "partition-fallback.json"

# 框架内置语义默认（第四级兜底；显式 config → product.yaml → assets fallback 全缺时生效）。
# 全部为语义通用词（协议/硬件/需求/法规/结构…），零项目专名、零具体分区名，
# 适配任意项目分区结构；category_rules 的 keywords 同时放 src/desc 两个探测位
# （上游引擎语义为 src+desc 拼接文本子串命中，两位等价放置保持同一命中面）。
FRAMEWORK_DEFAULTS_TABLE = {
    "customer_partitions": [
        "客户输入", "产品需求", "需求规格", "产品规格", "开发协议", "法规", "标准",
    ],
    "audience_map": [
        {"match": ["协议", "通讯", "通信", "报文", "接口", "CAN", "RS485"],
         "audience": "客户/系统工程师"},
        {"match": ["硬件", "资源", "引脚", "GPIO", "电路"], "audience": "硬件工程师"},
        {"match": ["需求", "规格", "方案", "功能", "清单", "配置", "SOR"],
         "audience": "客户/PM"},
        {"match": ["企标", "企业标准"], "audience": "客户/标准化"},
        {"match": ["法规", "标准", "国标", "GB", "认证"], "audience": "合规/PM"},
        {"match": ["结构", "包装"], "audience": "客户/结构"},
    ],
    "category_rules": [
        {"category": "interface",
         "src": ["协议", "通讯", "通信", "报文", "接口", "CAN", "RS485",
                 "sw-if", "m2m", "mqtt", "topic", "uart"],
         "desc": ["协议", "通讯", "通信", "报文", "接口", "can", "rs485",
                  "sw-if", "m2m", "mqtt", "topic", "uart"]},
        {"category": "safety",
         "src": ["法规", "安全", "asil", "gb", "防火", "电气"],
         "desc": ["法规", "安全", "asil", "gb", "防火", "电气"]},
        {"category": "architecture",
         "src": ["sw-arch", "arch", "架构"],
         "desc": ["sw-arch", "arch", "架构"]},
        {"category": "requirement",
         "src": ["需求", "规格", "产品"],
         "desc": ["需求", "规格", "产品"]},
    ],
    "blocking_keywords": [
        "合规", "法规", "GB ", "GB_", "GB17", "GB/",
        "ASIL", "安全", "safety", "Safety",
        "加密", "鉴权", "CRC", "校验",
        "冲突", "错位", "矛盾", "互相矛盾",
        "致命", "fatal", "boot_loop",
        "拼写",
    ],
}

_WARNED: set[str] = set()


def _warn(msg: str) -> None:
    if msg not in _WARNED:
        _WARNED.add(msg)
        print(f"[priority_rules] {msg}", file=sys.stderr)


def _read_yaml(path: Path) -> dict:
    try:
        data = yaml.safe_load(path.read_text(encoding="utf-8"))
    except OSError:
        return {}
    except yaml.YAMLError as e:
        _warn(f"{path} 不可解析（{e}）——退回下一级规则来源")
        return {}
    return data if isinstance(data, dict) else {}


def _flatten(raw: dict) -> dict:
    """把一层原始配置压平为规则表（兼容原生键、source 键与 source 的 clarify_partitions 节）。"""
    if not isinstance(raw, dict):
        return {}
    table: dict = {}
    # source 形态：project/config/yxspec.json 的 clarify_partitions 节（优先级最高）
    for section_key in ("clarify_partitions", RULES_KEY):
        section = raw.get(section_key)
        if isinstance(section, dict):
            table.update(section)
    for key in _TABLE_KEYS:                      # 顶层直写同名键也认
        if isinstance(raw.get(key), (list, dict)):
            table.setdefault(key, raw[key])
    return {k: v for k, v in table.items() if v}


def _load_rules(config_paths: list[str] | None = None) -> dict:
    """四级来源链：显式 --config → 产品配置 → 上游 fallback 资产 → 框架内置 FRAMEWORK_DEFAULTS_TABLE（全缺不空表，见模块头）。"""
    candidates: list[Path] = []
    for raw in (config_paths or []):
        if raw and str(raw).strip():
            candidates.append(Path(str(raw).strip()))
    p = Path(DEFAULT_PRODUCT_CONFIG)
    if p.exists():
        candidates.append(p)

    for path in candidates:
        if not path.exists():
            _warn(f"{path} 缺失——跳过该级规则来源")
            continue
        if path.suffix.lower() in (".yaml", ".yml"):
            table = _flatten(_read_yaml(path))
        else:
            try:
                table = _flatten(json.loads(path.read_text(encoding="utf-8")))
            except (OSError, json.JSONDecodeError) as e:
                _warn(f"{path} 不可解析（{e}）——退回下一级规则来源")
                continue
        if table:
            return table
        _warn(f"{path} 无规则键——退回下一级规则来源")

    fallback = _ASSETS / FALLBACK_FILENAME
    if fallback.exists():
        try:
            data = json.loads(fallback.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return _flatten(data)
        except (OSError, json.JSONDecodeError) as e:
            _warn(f"{fallback} 不可解析（{e}）")

    _warn("显式 config / 产品配置 / fallback 资产三级来源均不可用——"
          "退回框架内置语义默认（FRAMEWORK_DEFAULTS_TABLE 通用关键词基线）")
    return copy.deepcopy(FRAMEWORK_DEFAULTS_TABLE)


def _pairs(value, cast=None) -> tuple:
    out = []
    for item in value if isinstance(value, list) else []:
        if isinstance(item, dict):
            a = item.get("match") or item.get("pattern") or item.get("src")
            b = item.get("audience") or item.get("category") or item.get("value")
            if isinstance(a, list):
                for one in a:
                    out.append((str(one), str(b)))
            elif a is not None and b is not None:
                out.append((str(a), str(b)))
        elif isinstance(item, (list, tuple)) and len(item) >= 2:
            out.append((str(item[0]), str(item[1])))
        elif cast is not None:
            out.append(cast(item))
    return tuple(out)


def _strs(value) -> tuple:
    return tuple(str(x) for x in value) if isinstance(value, list) else ()


def _category_rules(value) -> tuple:
    return tuple(r for r in (value if isinstance(value, list) else []) if isinstance(r, dict))


def build_rules(config_paths: list[str] | None = None) -> dict:
    """把来源链压平成运行时规则表（run.py 启动时调一次，也可被测试直接调用）。"""
    table = _load_rules(config_paths)
    audience = _pairs(table.get("audience_rules")) or _pairs(table.get("audience_map"))
    category_rules = _category_rules(table.get("category_rules"))
    category_map = _pairs(table.get("category_map"))
    return {
        "customer_partitions": _strs(table.get("customer_partitions")),
        "audience_rules": audience,
        "category_rules": category_rules,
        "category_map": category_map,
        "interface_partitions": _strs(table.get("interface_partitions")),
        "safety_partitions": _strs(table.get("safety_partitions")),
        "requirement_partitions": _strs(table.get("requirement_partitions")),
        "blocking_keywords": _strs(table.get("blocking_keywords")),
    }


DEFAULT_RULES = build_rules(None)


def configure(config_paths: list[str] | None = None) -> dict:
    """按显式 config 路径重建规则表（--config 传入；空则维持默认来源链）。"""
    global DEFAULT_RULES
    if config_paths:
        DEFAULT_RULES = build_rules(config_paths)
    return DEFAULT_RULES


def _hit_keyword(text: str) -> bool:
    return any(k in text for k in DEFAULT_RULES["blocking_keywords"])


def infer_severity(amb: dict) -> str:
    cat = (amb.get("category") or "").lower()
    src = amb.get("source_path") or ""
    text = (amb.get("description") or "") + " " + (amb.get("impact") or "")
    # 客户分区按 source_path 子串命中（超集兼容旧顶层分区精确匹配：
    # 顶层分区名必然是自身 source_path 的前缀子串）
    customer_doc = any(p in src for p in DEFAULT_RULES["customer_partitions"])

    if cat == "conflict":
        return "blocking"
    if _hit_keyword(text):
        return "blocking"
    if customer_doc and cat == "incomplete":
        return "blocking"
    if customer_doc and cat == "ambiguous":
        return "important"
    if cat == "incomplete":
        return "important"
    return "minor"


def infer_audience(amb: dict) -> str:
    """推断提问对象：两遍命中——audience 规则先只对完整 source_path 命中
    （源路径权威：描述文本里的语义词不改判源路径所属角色，如硬件资源表描述
    含总线词不应判给系统工程师），未命中再回退对 description+impact 文本命中；
    仍无命中时 customer_partitions 命中兜底"客户/PM"；全未命中 → PM。
    """
    src = amb.get("source_path") or ""
    text = (amb.get("description") or "") + " " + (amb.get("impact") or "")
    for match, audience in DEFAULT_RULES["audience_rules"]:
        if match in src:
            return audience
    for match, audience in DEFAULT_RULES["audience_rules"]:
        if match in text:
            return audience
    if any(p in src for p in DEFAULT_RULES["customer_partitions"]):
        return "客户/PM"
    return "PM"


def infer_category(amb: dict) -> str:
    """推断 CLQ 一级类别（requirement / interface / safety / architecture / other）。

    与 source 引擎逐条同序：先按有序 category_rules（src/desc 两位探测，命中即返回），
    再按 category_map 兜底，再按原生 *_partitions 键启发，最后 other。
    """
    src = amb.get("source_path") or ""
    desc = (amb.get("description") or "").lower()
    for rule in DEFAULT_RULES["category_rules"]:
        if any(str(p) in src for p in rule.get("src", []) if isinstance(p, str)):
            return str(rule.get("category") or "other")
        if any(str(p) in desc for p in rule.get("desc", []) if isinstance(p, str)):
            return str(rule.get("category") or "other")
    for pattern, category in DEFAULT_RULES["category_map"]:
        if pattern in src:
            return category
    if any(p in src for p in DEFAULT_RULES["interface_partitions"]):
        return "interface"
    if any(p in src for p in DEFAULT_RULES["safety_partitions"]):
        return "safety"
    if any(p in src for p in DEFAULT_RULES["requirement_partitions"]):
        return "requirement"
    return "other"


def summarize_severity(items: list[dict]) -> dict:
    out = {"blocking": 0, "important": 0, "minor": 0}
    for it in items:
        out[it.get("severity", "minor")] += 1
    return out
