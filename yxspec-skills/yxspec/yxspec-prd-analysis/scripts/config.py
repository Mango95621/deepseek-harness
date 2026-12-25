"""config.py — PRD Analysis pipeline 项目配置加载（V1.0）。

从 project/config/yxspec.json 派生 spec_id，加载 pipeline 配置 YAML，
验证路径合法性。
"""

from __future__ import annotations
import json
import os
import sys as _sys
from pathlib import Path
from typing import Any, Dict, Optional

import yaml

# GBK 乱码根治（2026-08-07）：Windows 下 Python stdout/stderr 默认 GBK，中文输出乱码。
# 所有 yxspec 脚本均 import config（as cfg_mod），此处统一 UTF-8，一处覆盖全部脚本。
for _stream in (_sys.stdout, _sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass

# ── 宪法权威路径 ──────────────────────────────────────────────────────────
YXSPEC_JSON = Path("project/config/yxspec.json")
STAGE_PREFIX = "prd"  # LD-034：命名层小写（spec_id = prd-{project_id}）

# ── 包根与 @pkg/ token 解析（LD-033：框架资源随包自包含，$CFG 中 token 原样透传）──
PKG_ROOT = Path(__file__).resolve().parent.parent


def resolve_path(v):
    """@pkg/ 前缀值 → 包内绝对路径；其余原样返回（project/* 维持 cwd 相对约定）。"""
    if isinstance(v, str) and v.startswith("@pkg/"):
        return str((PKG_ROOT / v[len("@pkg/"):]).resolve())
    return v


def _resolve_pkg_paths(obj):
    if isinstance(obj, dict):
        return {k: _resolve_pkg_paths(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_resolve_pkg_paths(v) for v in obj]
    return resolve_path(obj)

# ── 默认路径约定（锚点线 V2.0：指纹树 → 6 大板块锚点模板目录）─────────────
DEFAULT_ANCHOR_TEMPLATES = "@pkg/templates/anchor-templates"
DEFAULT_SOURCE_CATALOG = "@pkg/rules/source-catalog.yaml"
DEFAULT_PARSE_SUMMARY = "project/inputs/parse-summary.md"
DEFAULT_PARSED_DIR = "project/inputs/parsed"
DEFAULT_EXTRACTED_DIR = "project/inputs/extracted/prd"
DEFAULT_SPECS_DIR = "project/specs/prd"
DEFAULT_CONFIG_PATH = "project/inputs/clarify/prd/prd-pipeline-config.yaml"

# ── 后端模型画像（extract 参数按模型分叉）────────────────────────────────
# max_lines_per_batch = batch 总行数 × 模型注意力窗口的工程值；
# concurrency = 各后端的限流安全并发（glm 7 触发 429 → 4）。
#
# ⚠ 本表**含后端名称**，按 config.base.yaml 头部契约「不得出现后端名称」故不入基线，
#   由代码承载为框架缺省。项目可用 extract.model_overrides 追加/覆盖 max_lines。
# 2026-09-21：框架缺省由 GLM 口径（550/4）改为 **1500/7**（命令文档 Step 4/§4 约定，
#   13 文件 0 拆分）；未声明 model 时即取此值。
_MODEL_PROFILES: Dict[str, Dict[str, int]] = {
    "deepseek": {"max_lines_per_batch": 1500, "concurrency": 7},
    "glm":      {"max_lines_per_batch": 550,  "concurrency": 4},
    "claude":   {"max_lines_per_batch": 1200, "concurrency": 7},
    "weak":     {"max_lines_per_batch": 300,  "concurrency": 4},
}


def derive_spec_id() -> str:
    """从 yxspec.json 派生阶段 spec_id。

    yxspec.json 的 spec_id 是项目标识（形如 {project}-2026），
    返回完整 spec_id（形如 PRD-{project}-2026）。
    """
    if not YXSPEC_JSON.exists():
        raise FileNotFoundError(
            f"宪法文件缺失：{YXSPEC_JSON} — "
            "请先执行 yxspec-init（init 阶段 skill）"
        )
    yxspec_data = json.loads(YXSPEC_JSON.read_text(encoding="utf-8"))
    project_id = str(yxspec_data.get("spec_id", "")).strip().lower()
    if not project_id:
        raise ValueError(f"{YXSPEC_JSON} 中 spec_id 为空，请设置项目标识")
    return f"{STAGE_PREFIX}-{project_id}"


def project_id() -> str:
    """读 yxspec.json 的原始项目标识（形如 {project}-2026），不含阶段前缀。"""
    if not YXSPEC_JSON.exists():
        raise FileNotFoundError(f"宪法文件缺失：{YXSPEC_JSON}")
    yxspec_data = json.loads(YXSPEC_JSON.read_text(encoding="utf-8"))
    pid = str(yxspec_data.get("spec_id", "")).strip().lower()
    if not pid:
        raise ValueError(f"{YXSPEC_JSON} 中 spec_id 为空")
    return pid


def load_config(config_path: Optional[str] = None) -> Dict[str, Any]:
    """加载 pipeline 配置 YAML 并校验。

    Args:
        config_path: 配置文件路径，为空时使用默认路径。

    Returns:
        配置字典，含 derived spec_id / project_id / anchor_templates 等展开字段。
    """
    path = Path(config_path) if config_path else Path(DEFAULT_CONFIG_PATH)
    if not path.exists():
        # chg-config-autogen（2026-09-15）：本文件已是**派生产物**（Step 0.5 gen-config 生成），
        # 不再提示「参考 config.example.yaml 手工创建」——那会导致人工维护回归。
        _pipe = Path(__file__).with_name("pipeline.py")
        try:
            _pipe_disp = _pipe.relative_to(Path.cwd()).as_posix()
        except ValueError:  # 跨盘符/非子路径 → 回退绝对路径
            _pipe_disp = _pipe.as_posix()
        raise FileNotFoundError(
            f"配置文件不存在：{path}\n"
            f"该文件为自动生成产物（Step 0.5 gen-config），请先执行：\n"
            f"  python3 {_pipe_disp} gen-config --write\n"
            f"来源：config.base.yaml 框架基线 ⊕ project/config/yxspec.json 项目身份"
            f" ⊕ 约定探测 ⊕ 项目覆盖层"
        )

    cfg = yaml.safe_load(path.read_text(encoding="utf-8")) or {}

    # 派生 spec_id（禁止硬编码）
    cfg["_spec_id"] = derive_spec_id()
    cfg["_project_id"] = project_id()
    cfg["_config_dir"] = str(path.parent)

    # 展开路径默认值（锚点线 V2.0）
    cfg.setdefault("anchor_templates", DEFAULT_ANCHOR_TEMPLATES)
    cfg.setdefault("source_catalog", DEFAULT_SOURCE_CATALOG)
    # LD-033：@pkg token 解析（默认值与 $CFG 写入值统一在此落为包内绝对路径）
    cfg["anchor_templates"] = resolve_path(cfg.get("anchor_templates", ""))
    cfg["source_catalog"] = resolve_path(cfg.get("source_catalog", ""))
    cfg.setdefault("parse_summary", DEFAULT_PARSE_SUMMARY)
    cfg.setdefault("parsed_dir", DEFAULT_PARSED_DIR)
    cfg.setdefault("extracted_dir", DEFAULT_EXTRACTED_DIR)
    cfg.setdefault("specs_dir", DEFAULT_SPECS_DIR)
    # product_type：**不设框架缺省**（UF-20260921-002）。
    # 它与锚点模板深度绑定（决定 {product_type}-function-anchor-template.yaml 的整份
    # 选择），取错即功能域全错。原 `setdefault("product_type", "tbox")` 会在项目漏配时
    # **静默加载 tbox 模板**（对 bcm/ic 项目是灾难且零告警）。
    # 现统一置空串 —— 空值由 resolve_product_type() 抛错 / validate_config 阻断 双拦截。
    cfg.setdefault("product_type", "")

    # ── 读 yxspec.json 的 product_scope（仅描述性字段）─────────────────────
    # 职责边界（UF-20260921-002）：`product_scope.{product,in_scope,out_of_scope,note}`
    # 是**跨阶段共用**的（init 渲染 brief 识别边界 + PRD worker 判定 in/out of_scope），
    # 故保留在 yxspec.json（全流程宪法）。
    #
    # ⚠ 已移除两个 **PRD 专有**的中间层（不应寄生在共用文件中）：
    #   ① `product_scope.disabled_anchor_domains` → 改用已有的 `domain_filter.exclude`
    #      （语义等价，且是 PRD 自有配置键，无需经 yxspec.json 中转）
    #   ② `prd_pipeline_overrides` 深合并 → 该机制是 2026-08-18 为绕开「config 整文件
    #      重写丢键」而做的临时补丁；现 gen-config 已有**覆盖层吸收**
    #      （extract_override + BASELINE SNAPSHOT），项目定制键直接写
    #      prd-pipeline-config.yaml 即可，无需宪法中转。
    try:
        _yx = json.loads(YXSPEC_JSON.read_text(encoding="utf-8"))
        cfg["_product_scope"] = (_yx.get("product_scope") or {})
    except Exception:
        cfg["_product_scope"] = {}

    # ── 项目级配置段（锚点线 V2.0：指纹树 overlay 机制随树废弃，模板只读）──
    cfg.setdefault("ambiguity_overlay", [])         # 项目源矛盾（AMB 白名单）追加
    cfg.setdefault("priority_rules", [])            # 源→优先级映射表（MUST/SHOULD）
    # GQ-14 基线快照（diff 门禁/差分基线；缺省空=不启用，由项目/发布流程注入）
    cfg.setdefault("prd_baseline", "")

    # extract 配置默认值
    extract = cfg.setdefault("extract", {})
    # S9(2026-08-13): max_lines_per_batch 是**模型相关**参数（batch 总行数 × 模型注意力窗口）。
    # 默认 1500 = 命令文档 Step 4/§4 约定值（13 文件 0 拆分）。换模型 MUST 重跑校准回归
    # （看 mandatory leaf 覆盖率 + UNANCHORED 真需求是否漏提，如 C1 ALRM 中段漏教训）：
    # deepseek≈1500 / Claude≈1200 / GLM≈550 / 弱模型≈300。
    # 可通过 extract.model + extract.model_overrides 让 config 按模型自动选值，避免换模型静默漏提。
    extract.setdefault("max_lines_per_batch", 1500)
    extract.setdefault("model", "")  # 当前后端模型标识（deepseek/glm/claude/weak/...），人填
    extract.setdefault("model_overrides", {})  # {model: max_lines}，如 {"deepseek":1500,"glm":550}
    # S9: 若声明了 model 且 model_overrides 含该键，按模型覆盖 max_lines_per_batch
    _mdl = str(extract.get("model", "")).strip().lower()
    _ov = extract.get("model_overrides") or {}
    if _mdl and isinstance(_ov, dict) and _mdl in _ov:
        extract["max_lines_per_batch"] = _ov[_mdl]
    # 滑窗并发：**按后端模型分叉**（命令文档 Step 6b：deepseek 默认 7 / glm 默认 4）。
    # 默认取 7（deepseek 口径，渐进 4→7 实测无 429）；glm 后端经模型画像下调，见下。
    extract.setdefault("concurrency", 7)
    # 内置模型画像（后端相关 → 按 config.base.yaml 头部契约「不得出现后端名称」不入基线）。
    # 仅在项目**未显式声明**对应值时套用；显式值（项目覆盖层）恒优先。
    _prof = _MODEL_PROFILES.get(_mdl) or {}
    if _prof:
        if extract.get("max_lines_per_batch") == 1500:      # 仍是框架缺省 → 套用画像
            extract["max_lines_per_batch"] = _prof["max_lines_per_batch"]
        if extract.get("concurrency") == 7:                 # 同上
            extract["concurrency"] = _prof["concurrency"]

    # generate 配置默认值
    generate = cfg.setdefault("generate", {})
    generate.setdefault("block_count", 4)
    generate.setdefault("concurrency", 4)  # P0 G7: glm 后端默认 4（统一 spawn 批次）
    # U-02（FB-PRD-REGR-CONS-001/C2 裁决）：unmatched_to_body 键废弃——
    # 该键自声明起从未有 splice/render 消费点（RC2 实锤），且锚点后置化（主案 V1.2）
    # 后 UNMATCHED 路由职责移交：有归属→domain-judge 复判归锚点入正文（U-03/U-04），
    # 真 UNKNOWN→仅 A.2.3。旧键 unanchored_* 一并清理；残留键由 validate_config 报错防复活。

    # merge 配置默认值（V1.1 — 跨源冲突保双值）
    merge = cfg.setdefault("merge", {})
    # 跨源冲突判定容差：同一 anchor_id 不同源数值差超过该比例/绝对差才判冲突
    # 缺省 None = 使用框架默认（相对差 5% 或绝对差占量程 2%）
    merge.setdefault("conflict_tolerance", None)

    # domain_filter 配置默认值（V1.2 — 动态域过滤）
    domain_filter = cfg.setdefault("domain_filter", {})
    domain_filter.setdefault("include", [])  # 空列表 = 包含全部域
    domain_filter.setdefault("exclude", [])
    domain_filter.setdefault("note", "include 为空时默认加载锚点模板全部类别")

    # domain_judge 配置默认值（V1.4 — LLM 语义域判定点，锚点线判定对象=既有类别）
    domain_judge = cfg.setdefault("domain_judge", {})
    domain_judge.setdefault("batch_size", 20)              # 每批 UNMATCHED 条目数
    domain_judge.setdefault("confidence_threshold", 0.70)  # LLM 置信度 ≥ 此值 → 直接采纳
    domain_judge.setdefault("results_dir", "")             # 空 = {extracted_dir}/domain_judge_results
    domain_judge.setdefault("whitelist_overlay", [])       # 追加白名单: [{type_code, domain_code, name, description}]

    # quality_gates 配置默认值（V1.1 — GQ-5 权重与阈值，随项目可调）
    quality_gates = cfg.setdefault("quality_gates", {})
    quality_gates.setdefault("gq5_weights",
                             {"CMP": 0.20, "VER": 0.20, "CON": 0.20,
                              "TRC": 0.20, "CLR": 0.15, "PRI": 0.05})
    quality_gates.setdefault("gq5_pass_threshold", 75)
    quality_gates.setdefault("keywords_min", 5)
    quality_gates.setdefault("unconsumed_clq_fail", True)

    return cfg


def resolve_overlay_paths(cfg: Dict[str, Any], base_key: str, overlay_key: str) -> list[str]:
    """解析 base + overlay 路径序列（存在性校验由调用方/validate 处理）。

    返回 [base, *overlays]，overlay 为相对 config 目录或相对项目根。
    锚点线 V2.0：仅保留非树类 overlay（如 ambiguity_overlay）；指纹树 overlay 已随树废弃。
    """
    base = str(cfg.get(base_key, ""))
    overlays = [str(p) for p in cfg.get(overlay_key, []) if p]
    return ([base] if base else []) + overlays


def resolve_product_type(cfg: Dict[str, Any]) -> str:
    """解析 `product_type` —— **全流程唯一判定点**（UF-20260921-002）。

    为什么必须集中：`product_type` 决定功能锚点模板
    `{product_type}-function-anchor-template.yaml` 的**整份选择**。原实现有 **4 处**
    静默回落 `"tbox"`（config.py setdefault / validate_config / pipeline.py × 2），
    任一被绕过（如直接跑 build-anchor-index）都会让 bcm/ic 项目**静默加载 tbox 模板**，
    后果是功能域全错且零告警。

    故此处不提供任何缺省：空值即抛 `ValueError`，把「配置缺失」变成**显式失败**。

    Raises:
        ValueError: `product_type` 未声明或为空白。
    """
    pt = str((cfg or {}).get("product_type", "") or "").strip()
    if not pt:
        raise ValueError(
            "[CFG] product_type 未声明（必填）。它决定功能锚点模板 "
            "{product_type}-function-anchor-template.yaml 的整份选择，"
            "空值会静默加载 tbox 模板导致功能域全错。"
            "修复：在 prd-pipeline-config.yaml 声明 product_type"
            "（auto=required，Step 0.5 阻断）。")
    return pt


def validate_config(cfg: Dict[str, Any]) -> list[str]:
    """深度校验配置，返回错误列表（空列表 = 通过）。"""
    errors = []

    # 必需路径（锚点线 V2.0：锚点模板目录 + 功能模板可加载性）
    at = Path(cfg["anchor_templates"])
    if not at.exists():
        errors.append(f"锚点模板目录不存在：{at}")
    else:
        # UF-20260921-002：空 product_type 必须**报错**，不得回落 tbox。
        # 原写法 `cfg.get("product_type","tbox") or "tbox"` 会拿 tbox 模板去校验 → 假绿。
        _pt = str(cfg.get("product_type", "") or "").strip()
        if not _pt:
            errors.append(
                "product_type 未声明（必填）：它决定功能锚点模板 "
                "{product_type}-function-anchor-template.yaml 的整份选择；"
                "空值不得回落 tbox（会静默选错模板）。"
                "请在 prd-pipeline-config.yaml 填真值，或重跑 gen-config --write。")
        else:
            func_tpl = at / f"{_pt}-function-anchor-template.yaml"
            if not func_tpl.exists():
                errors.append(f"功能锚点模板不存在：{func_tpl}")
        for nfr in ("performance", "hardware", "structure", "test", "regulation"):
            p = at / f"{nfr}-anchor-template.yaml"
            if not p.exists():
                errors.append(f"NFR 锚点模板缺失：{p}")

    parse_summary = Path(cfg["parse_summary"])
    if not parse_summary.exists():
        errors.append(f"parse-summary 不存在：{parse_summary}")

    parsed_dir = Path(cfg["parsed_dir"])
    if not parsed_dir.exists() or not list(parsed_dir.glob("**/*.md")):
        errors.append(f"parsed/ 目录无 .md 文件：{parsed_dir}")

    # FB-PRD-MASTER-001/K-20（M-09）：关键语义键防丢失校验——
    # config 整文件重写曾三次丢失项目定制键（MERGE §2.4 实锤），
    # 对语义敏感键做存在性/取值校验：缺失即 error，杜绝静默丢键复发。
    _semantic_keys = (
        ("generate.render_mode", None),
        ("extract.l1_deterministic", None),
        ("extract.worker_params", None),      # K-03 红线①：Worker 可调参数映射
        ("anchor_overlay", None),             # K-AG4：overlay 路径（锚点后置化）
        ("anchor_gen.min_cluster", None),     # K-AG4：P1 簇阈值
    )
    # U-02（C2 裁决）：unmatched_to_body 键已废弃——出现在配置即报错（防复活）。
    # UNMATCHED 路由由 splice 二分逻辑承载（U-03），配置层不再有该开关。
    _deprecated_keys = ("unmatched_to_body", "unmatched_body_confidence",
                        "unanchored_to_body", "unanchored_body_confidence")
    for dep in _deprecated_keys:
        if dep in cfg or (isinstance(cfg.get("generate"), dict) and dep in cfg["generate"]):
            errors.append(f"废弃键残留：{dep}（U-02 已废弃，UNMATCHED 路由由 splice 二分承载，请从配置删除）")
    for key_path, expect in _semantic_keys:
        node = cfg
        missing = False
        for part in key_path.split("."):
            if isinstance(node, dict) and part in node:
                node = node[part]
            else:
                missing = True
                break
        if missing:
            if expect is not None:
                errors.append(f"语义键缺失：{key_path}（预期值={expect}）——config 整文件重写丢键防线，请显式补回")
            else:
                errors.append(f"配置键缺失：{key_path}")
        elif expect is not None and node != expect:
            errors.append(f"配置键 {key_path}={node} 与预期 {expect} 不符")

    return errors
