"""domains.py — PRD F 功能域规范常量（V2.0 锚点线，2026-08-29）。

演进史：
  N22/N21（2026-08-07）：14 个 F 域规范顺序三处硬编码 → 收敛进本模块。
  R-A1（2026-08-17）：硬编码改读 anchor `_meta.f_domain_spec`（中间层，需人工同步）。
  P1-3（2026-08-19）：五域归位完成 → 树物理结构 = 规范 14 域。
  P2-A1（2026-08-19）：删 `_meta.f_domain_spec` 中间层——init_from_anchor 直接从树
  物理域节点派生（code + fc + 中文名 + description）。
  V2.0（2026-08-29）：旧四级模板线废弃 → init_from_anchor_index 从功能锚点模板
  categories 派生（13 FC：id + name + description），单一真相源 = anchor-templates 模板。

域规范（排序/中文名/描述）的权威来源 = 功能锚点模板 categories[]（经
anchor_index.load_anchor_templates 加载，type_code="F" 的类别）：
  功能需求类别 > {domain_code: "01", domain_name: "TSP平台通信通道", description: ...}
本模块只做 锚点模板类别 → 内存结构 的转发，不依赖任何外部元数据节。
"""

from __future__ import annotations

import os
from typing import List, Optional

# 惰性加载状态（init_from_anchor_index 填充；未 init = 空兜底）
F_DOMAIN_ORDER: List[str] = []
F_DOMAIN_NAMES: dict = {}
F_DOMAIN_DESC: dict = {}

_LOADED: bool = False


def init_from_anchor_index(anchor_templates_dir: Optional[str],
                           product_type: str = "", overlay_path: str = "") -> bool:
    """从功能锚点模板 categories 派生域规范（V2.0 锚点线单源版）。

    ⚠ UF-20260921-002：`product_type` 默认值由 `"tbox"` 改为 `""`。
    该参数决定功能模板整份选择，隐性兜底 `"tbox"` 会让 bcm/ic 项目静默取错模板。
    调用方应传 `config.resolve_product_type(cfg)` 的返回值（空值即已在彼处抛错）。

    经 anchor_index.load_anchor_templates 加载 6 大板块模板，取 type_code="F"
    的类别（13 FC），按 domain_code（类别 id）升序排列。

    Args:
        anchor_templates_dir: 锚点模板目录（@pkg/templates/anchor-templates）
        product_type: 产品形态族（tbox/bcm/ic，选功能锚点模板）

    Returns: True=加载成功；False=目录缺失/无 F 类别（保持空兜底，不抛）。
    """
    global F_DOMAIN_ORDER, F_DOMAIN_NAMES, F_DOMAIN_DESC, _LOADED
    F_DOMAIN_ORDER, F_DOMAIN_NAMES, F_DOMAIN_DESC = [], {}, {}
    _LOADED = True
    if not anchor_templates_dir or not os.path.exists(anchor_templates_dir):
        return False
    try:
        import anchor_index
        _idx, _kw, doms, _meta = anchor_index.load_anchor_templates(
            anchor_templates_dir, product_type)
        # K-AG2c（2026-10-02）：overlay 域并入 F_DOMAIN 表（否则新域章节名回退域码显示）
        if overlay_path:
            from pathlib import Path as _P
            import yaml as _yaml
            _op = _P(overlay_path)
            if _op.exists():
                _ov = (_yaml.safe_load(_op.read_text(encoding="utf-8")) or {}).get("anchors") or {}
                _seen = {(str(d.get("type_code")), str(d.get("domain_code"))) for d in doms}
                for _e0 in _ov.values():
                    _k = (str(_e0.get("type_code", "F")), str(_e0.get("domain", "00") or "00"))
                    if _k not in _seen:
                        doms.append({"type_code": _k[0], "domain_code": _k[1],
                                     "domain_name": str(_e0.get("domain_name", "") or "Overlay 域"),
                                     "description": f"项目 overlay 域（{_e0.get('domain_name','') or _k[1]}）"})
                        _seen.add(_k)
        f_domains = [d for d in doms if d.get("type_code") == "F"]
        if not f_domains:
            return False
        # load_anchor_templates 已按 (type_order, domain_code) 升序返回，F 类别序即规范序
        F_DOMAIN_ORDER = [str(d["domain_code"]) for d in f_domains]
        F_DOMAIN_NAMES = {str(d["domain_code"]): str(d.get("domain_name", "")) for d in f_domains}
        F_DOMAIN_DESC = {str(d["domain_code"]): str(d.get("description", "") or "") for d in f_domains}
        return bool(F_DOMAIN_ORDER)
    except Exception:
        F_DOMAIN_ORDER, F_DOMAIN_NAMES, F_DOMAIN_DESC = [], {}, {}
        return False


def sort_f_domains(domains: List[str]) -> List[str]:
    """按功能模板类别 id（fc）升序排列 F 域，未知域保持原序追加。

    未 init_from_anchor_index → 保持传入原序（确定性兜底）。
    """
    seen = list(dict.fromkeys(d for d in domains if d))  # 去重保序、滤空
    if not F_DOMAIN_ORDER:
        return seen
    ordered = [d for d in F_DOMAIN_ORDER if d in seen]
    extra = [d for d in seen if d not in F_DOMAIN_ORDER]
    return ordered + extra
