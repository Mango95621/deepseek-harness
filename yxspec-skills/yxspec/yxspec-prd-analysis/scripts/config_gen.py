"""config_gen.py — PRD 流水线配置的生成 / 校验（gen-config 子命令核心）。

职责
----
把 `prd-pipeline-config.yaml` 从「人工维护文档」变为「自动生成的派生产物」：

    框架基线(config.base.yaml)  ⊕  yxspec.json 派生  ⊕  项目覆盖层(磁盘偏离值)
                              ▼
                 prd-pipeline-config.yaml（全量重生成）

设计原则
--------
- **零硬编码**：本模块只含「键路径」与「路径/命名约定」，不含任何键的**值**、
  不含任何产品形态 / 项目标识 / 后端名称。所有取值来自：
    ① config.base.yaml（框架基线，唯一框架默认值落点）
    ② project/config/yxspec.json（项目身份）
    ③ 约定探测（文件存在性）
    ④ 磁盘现存配置的偏离值（项目覆盖层）
- **纯函数**：无磁盘副作用，读写由 pipeline.cmd_gen_config 负责。
- **不丢键**：磁盘上任何偏离基线的值都会被吸收为「项目覆盖层」并在下次生成中原样保留；
  人工手改自动段不会丢失，只会被显式列出。
- **派生键权威**：yxspec.json 派生键（DERIVED_KEYS）永远以 yxspec.json 为准，
  不参与覆盖层吸收，避免陈旧值固化。

覆盖率
------
适配全部产品形态与项目：新项目零配置即可生成（product_type 由 yxspec.json 提供），
框架升级后重跑 `--write` 即自动跟进基线演进。
"""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

import yaml

# ── 路径与命名约定（非配置值）──────────────────────────────────────────────
BASE_FILENAME = "config.base.yaml"
YXSPEC_JSON = Path("project/config/yxspec.json")
CONFIG_PATH = Path("project/inputs/clarify/prd/prd-pipeline-config.yaml")

# 锚点 overlay 约定文件名（相对 config 所在目录）
ANCHOR_OVERLAY_FMT = "anchor-overlay-{project_id}.yaml"

# ── 运行历史信号（区分「首次 bootstrap」与「异常缺失」）────────────────────
# 背景：项目覆盖层（后端标定 / 证据白名单）只存在于生成文件中。若文件被误删后
# **静默**用框架默认重建，这些项目标定会无声消失（如 max_lines_per_batch 回落
# 到框架保守值 → 大文档静默漏提）。故：有运行历史却缺文件 → 视为异常，阻断。
EXTRACTED_DIR_DEFAULT = Path("project/inputs/extracted/prd")
HISTORY_MARKER = "anchor_index.json"

# ── 上次生成态快照标记（写在生成文件头部注释里，不影响 YAML 解析）──────────
# 用途：区分「项目显式覆盖」与「继承自旧基线」——没有它，框架基线升级既有默认值
# 会被静默钉死在旧值（见 extract_override 说明）。
SNAPSHOT_BEGIN = "# ── BASELINE SNAPSHOT（gen-config 内部记录，请勿手工编辑）──"
SNAPSHOT_END = "# ── END BASELINE SNAPSHOT ──"

# ── 派生契约：yxspec.json 键路径 → config 键路径 ─────────────────────────
# 这些键永远以 yxspec.json 为准（派生键权威），不参与「项目覆盖层」吸收。
#
# UF-20260921-002：`prd.product_type` / `prd.form_factor` 已**迁出**本表。
#   理由：它们是 PRD 流程专用配置（代码消费者仅 anchor_index.py），而 yxspec.json
#   是全流程共用宪法（spec_id 被 10+ 文件消费）。现改为 config.base.yaml 显式声明
#   + 项目覆盖层填值 —— 与手工维护时代的既有实践一致（见 x1-bcm 的 .bak）。
DERIVED_FROM_YXSPEC: Dict[Tuple[str, ...], Tuple[str, ...]] = {}
# 由约定探测得到的 config 键路径
DERIVED_CONVENTION_KEYS: Tuple[Tuple[str, ...], ...] = (
    ("anchor_overlay",),
)
# 全部派生键路径（权威：永远以 yxspec.json / 约定为准，不参与覆盖层吸收）
DERIVED_KEYS: Tuple[Tuple[str, ...], ...] = tuple(
    list(DERIVED_FROM_YXSPEC.values()) + list(DERIVED_CONVENTION_KEYS)
)

# ── 派生契约签名（快照漂移自检，UF-20260921-002）────────────────────────
# 写入 BASELINE SNAPSHOT；下次生成时比对，不一致即判旧快照失效（退化为迁移语义）。
# 治「改了派生映射 → 旧快照把该键磁盘值误判为继承自基线 → 静默丢弃 → required 阻断」。
DERIVED_CONTRACT_KEY = "derived_contract"


def contract_signature() -> List[str]:
    """派生契约签名 = 当前 DERIVED_KEYS 的规范化列表。"""
    return sorted(".".join(str(p) for p in path) for path in DERIVED_KEYS)

# ── 必填键（生效配置中必须存在，否则阻断）────────────────────────────────
# 与 config.py:validate_config 的 _semantic_keys 同源；此处用于「生成期」硬校验，
# 把「缺键静默走错路」前移为显式 FAIL。
REQUIRED_KEYS: Tuple[Tuple[str, ...], ...] = (
    # UF-20260921-002：原为「派生自 yxspec.json」。现由 config.base.yaml 声明空缺省，
    # 项目须在 prd-pipeline-config.yaml 填真值 —— 空串即 required_missing → RC_BLOCK。
    # 与锚点模板整份选择绑定，取错即功能域全错，故必须硬阻断。
    ("product_type",),
    ("generate", "render_mode"),
    ("extract", "l1_deterministic"),
    ("extract", "worker_params"),
    ("anchor_overlay",),                      # 派生自约定，恒发射（可为空串）
    ("anchor_gen", "min_cluster"),
)

# ── 返回码 ────────────────────────────────────────────────────────────────
RC_OK = 0        # 无漂移
RC_DRIFT = 1     # 有漂移，需 --write
RC_BLOCK = 2     # 阻断（必填缺失 / 解析失败）


# ============================================================================
# 基础工具
# ============================================================================
def _read_yaml(path: Path) -> Dict[str, Any]:
    return yaml.safe_load(path.read_text(encoding="utf-8")) or {}


def deep_merge(base: Any, overlay: Any) -> Any:
    """递归深合并：overlay 覆盖 base，dict 逐层合并，其余整体替换。"""
    if not isinstance(overlay, dict):
        return copy.deepcopy(overlay)
    out = copy.deepcopy(base) if isinstance(base, dict) else {}
    for k, v in overlay.items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = deep_merge(out[k], v)
        else:
            out[k] = copy.deepcopy(v)
    return out


def flatten(obj: Any, prefix: Tuple[str, ...] = ()) -> Dict[Tuple[str, ...], Any]:
    """把嵌套 dict 展平为 {键路径 tuple: 叶子值}。"""
    if isinstance(obj, dict):
        out: Dict[Tuple[str, ...], Any] = {}
        for k, v in obj.items():
            out.update(flatten(v, prefix + (str(k),)))
        return out
    return {prefix: obj}


def project_root() -> Path:
    """项目根：CWD 优先（单仓基线、宿主 cwd 即仓根），否则向上找含 project/ 的祖先。"""
    cwd = Path.cwd()
    if (cwd / "project").is_dir():
        return cwd
    p = Path(__file__).resolve()
    for parent in p.parents:
        if (parent / "project").is_dir():
            return parent
    return cwd


def base_path() -> Path:
    """框架基线路径（与本模块同目录）。"""
    return Path(__file__).resolve().parent / BASE_FILENAME


def has_run_history(root: Optional[Path] = None, project_id: str = "") -> bool:
    """项目是否已有 PRD 运行历史（= 配置文件不应无故缺失）。

    判据与 gate 的 W9 冷启动检测同源：extracted 目录下存在 anchor_index.json
    或 verify-*.json。仅用路径约定，不依赖配置自身（此时配置正缺失）。
    """
    r = Path(root) if root else project_root()
    ext = r / EXTRACTED_DIR_DEFAULT
    if not ext.is_dir():
        return False
    if (ext / HISTORY_MARKER).exists():
        return True
    if project_id and (ext / f"verify-{project_id}.json").exists():
        return True
    return bool(list(ext.glob("verify-*.json")))


# ============================================================================
# 三源加载
# ============================================================================
def load_base(path: Optional[Path] = None) -> Dict[str, Any]:
    """读框架基线 config.base.yaml。缺失 → 空 dict（由 REQUIRED_KEYS 兜底报错）。"""
    p = Path(path) if path else base_path()
    return _read_yaml(p) if p.exists() else {}


def load_yxspec(root: Optional[Path] = None) -> Dict[str, Any]:
    """读项目宪法文件 yxspec.json。缺失 → 空 dict（product_type 必填校验会阻断）。"""
    r = Path(root) if root else project_root()
    p = r / YXSPEC_JSON
    if not p.exists():
        return {}
    try:
        return json.loads(p.read_text(encoding="utf-8")) or {}
    except Exception:
        return {}


def _dig(obj: Any, path: Iterable[str]) -> Any:
    cur = obj
    for part in path:
        if isinstance(cur, dict) and part in cur:
            cur = cur[part]
        else:
            return None
    return cur


def derive_profile(cfg: Dict[str, Any], root: Optional[Path] = None) -> Dict[str, Any]:
    """从 yxspec.json + 约定探测派生 config 键（零硬编码，全产品通用）。

    - DERIVED_FROM_YXSPEC：直接取 yxspec.json 的键路径
    - anchor_overlay：约定文件名存在则发射其相对项目根路径，否则发射空串
      （空串是合法「无 overlay」值；link 存在性由 anchor-gen-apply 自行判定）

    注：overlay 的探测目录恒为**约定的 config 目录**（CONFIG_PATH.parent），
    不随 `--out` 变化 —— 否则 `--out` 到别处会静默丢 overlay（幂等性破坏）。
    """
    r = Path(root) if root else project_root()
    config_dir = r / CONFIG_PATH.parent
    out: Dict[str, Any] = {}

    for src_path, dst_path in DERIVED_FROM_YXSPEC.items():
        val = _dig(cfg, src_path)
        if val is not None and str(val).strip() != "":
            _set_path(out, dst_path, val)

    # 约定探测：anchor-overlay-{project_id}.yaml
    project_id = str(cfg.get("spec_id") or "").strip()
    overlay_rel = ""
    if project_id:
        candidate = config_dir / ANCHOR_OVERLAY_FMT.format(project_id=project_id)
        if candidate.exists():
            overlay_rel = candidate.relative_to(project_root()).as_posix()
    _set_path(out, ("anchor_overlay",), overlay_rel)

    return out


def _set_path(doc: Dict[str, Any], path: Tuple[str, ...], value: Any) -> None:
    """按键路径写入嵌套 dict（就地）。"""
    cur = doc
    for part in path[:-1]:
        nxt = cur.get(part)
        if not isinstance(nxt, dict):
            nxt = {}
            cur[part] = nxt
        cur = nxt
    cur[path[-1]] = value


# ============================================================================
# 项目覆盖层提取
# ============================================================================
def extract_override(
    disk: Dict[str, Any],
    generated: Dict[str, Any],
    prev_generated: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """从磁盘配置中提取「项目覆盖层」= 磁盘值相对**上次生成态**偏离的叶子路径。

    - 逐**叶子**比较（不是整棵子树），保证只吸收真正改动的键
    - 派生键路径（DERIVED_KEYS）排除在外 —— 它们永远以 yxspec.json 为准
    - 磁盘有、参照态没有的键 → 也算覆盖（防丢键）

    参照态 `prev_generated`（上次的 base⊕derived，由文件内 BASELINE SNAPSHOT 记录）：
    - 有快照 → 只有「相对上次生成态的改动」才算项目覆盖。
      这使得**框架基线升级默认值**能真正生效：项目未显式改过的键会跟随新基线，
      而不是被当作覆盖钉死在旧值。
    - 无快照（首次迁移/旧版文件）→ 退化为「相对当前生成的偏离」，
      即把现存手改值原样吸收为覆盖层（迁移语义，零丢失）。
    """
    ref = prev_generated if prev_generated is not None else generated
    disk_flat = flatten(disk)
    ref_flat = flatten(ref)
    override_flat: Dict[Tuple[str, ...], Any] = {}

    for path, val in disk_flat.items():
        if _is_derived(path):
            continue  # 派生键权威，不吸收
        if path not in ref_flat or ref_flat[path] != val:
            override_flat[path] = val

    out: Dict[str, Any] = {}
    for path, val in override_flat.items():
        _set_path(out, path, val)
    return out


def extract_snapshot(text: str) -> Optional[Dict[str, Any]]:
    """从配置文本中解析 BASELINE SNAPSHOT（上次生成态）。无 → None。"""
    if SNAPSHOT_BEGIN not in text or SNAPSHOT_END not in text:
        return None
    body = text.split(SNAPSHOT_BEGIN, 1)[1].split(SNAPSHOT_END, 1)[0]
    lines = []
    for line in body.splitlines():
        s = line.strip()
        if not s:
            continue
        if s.startswith("#"):
            s = s[1:]
            if s.startswith(" "):
                s = s[1:]
        lines.append(s)
    if not lines:
        return None
    try:
        return yaml.safe_load("\n".join(lines)) or {}
    except Exception:
        return None


def _is_derived(path: Tuple[str, ...]) -> bool:
    """判断某叶子键路径是否属于派生键（含其子树）。"""
    for dk in DERIVED_KEYS:
        if len(path) >= len(dk) and tuple(path[: len(dk)]) == tuple(dk):
            return True
    return False


# ============================================================================
# 生成
# ============================================================================
def build_config_doc(
    cfg: Optional[Dict[str, Any]] = None,
    base: Optional[Dict[str, Any]] = None,
    disk: Optional[Dict[str, Any]] = None,
    root: Optional[Path] = None,
    config_path: Optional[Path] = None,
    prev_generated: Optional[Dict[str, Any]] = None,
) -> Tuple[Dict[str, Any], Dict[str, Any], Dict[str, Any]]:
    """合成生效配置。

    Returns:
        (doc, override, generated)
        doc       — 最终生效配置（写盘内容）
        override  — 本次识别出的项目覆盖层
        generated — base ⊕ derived（未含覆盖层，供漂移比对与快照记录）

    `prev_generated`：上次生成态（自磁盘快照解析）。None = 首次/无快照 → 迁移语义。
    """
    r = Path(root) if root else project_root()
    cp = Path(config_path) if config_path else (r / CONFIG_PATH)

    base = base if base is not None else load_base()
    cfg = cfg if cfg is not None else load_yxspec(r)

    if disk is None:
        if cp.exists():
            text = cp.read_text(encoding="utf-8")
            disk = yaml.safe_load(text) or {}
            if prev_generated is None:
                prev_generated = extract_snapshot(text)
        else:
            disk = {}

    # 派生契约漂移防护（UF-20260921-002）：
    # 快照记录的是「上次 base ⊕ derived 生成态」。若 DERIVED_FROM_YXSPEC /
    # DERIVED_CONVENTION_KEYS 发生变化（如某键不再派生），旧快照会把该键的磁盘值
    # 误判为「继承自基线」（ref==disk ⇒ 不计项目覆盖）而**丢弃**，导致 doc 回落到
    # base 空值 + required_missing 阻断，而磁盘真值仍在 —— 表现为「只改了个派生
    # 映射，项目配置却全线告警」。
    # 契约签名不一致 ⇒ 判旧快照失效，退化为「迁移语义」（disk 相对当前 generated
    # 求覆盖层），值不丢。
    # ⚠ 必须在 disk/prev_generated 装载**之后**、且**不依赖**上面那个分支是否命中 ——
    #   check() 会预先装好两者再传进来（不走 disk is None 分支）。
    # 快照无该字段（旧版文件）→ 视为可信，保持既有语义（不强制作废）。
    if prev_generated is not None and \
            prev_generated.get(DERIVED_CONTRACT_KEY) not in (None, contract_signature()):
        prev_generated = None

    derived = derive_profile(cfg, r)
    generated = deep_merge(base, derived)
    override = extract_override(disk, generated, prev_generated) if disk else {}
    doc = deep_merge(generated, override)
    return doc, override, generated


# ============================================================================
# 校验
# ============================================================================
def check_required(doc: Dict[str, Any]) -> List[str]:
    """必填键硬校验（生成期前移，替代「缺键静默走默认」）。"""
    errors: List[str] = []
    for path in REQUIRED_KEYS:
        val = _dig(doc, path)
        if val is None or (isinstance(val, str) and val.strip() == "" and path != ("anchor_overlay",)):
            errors.append(".".join(path))
    return errors


def check(
    root: Optional[Path] = None,
    config_path: Optional[Path] = None,
    accept_defaults: bool = False,
) -> Tuple[int, Dict[str, Any]]:
    """漂移检查 + 必填校验。

    Returns:
        (rc, report)
        rc = RC_OK(0) 无漂移 / RC_DRIFT(1) 有漂移 / RC_BLOCK(2) 阻断
    """
    r = Path(root) if root else project_root()
    cp = Path(config_path) if config_path else (r / CONFIG_PATH)

    report: Dict[str, Any] = {
        "config_path": str(cp),
        "base_path": str(base_path()),
        "exists": cp.exists(),
        "override_keys": [],
        "drift_keys": [],
        "required_missing": [],
        "errors": [],
    }

    if not base_path().exists():
        report["errors"].append(f"框架基线缺失：{base_path()}")
        return RC_BLOCK, report

    disk: Dict[str, Any] = {}
    prev_generated: Optional[Dict[str, Any]] = None
    if cp.exists():
        try:
            _text = cp.read_text(encoding="utf-8")
            disk = yaml.safe_load(_text) or {}
            prev_generated = extract_snapshot(_text)
        except Exception as e:
            report["errors"].append(f"配置解析失败：{e}")
            return RC_BLOCK, report

    try:
        doc, override, _generated = build_config_doc(
            root=r, config_path=cp, disk=disk, prev_generated=prev_generated)
    except Exception as e:
        report["errors"].append(f"生成失败：{e}")
        return RC_BLOCK, report

    report["override_keys"] = sorted(".".join(p) for p in flatten(override))

    if not cp.exists():
        # 异常缺失防护：项目已有运行历史却缺配置文件 → 拒绝静默重建。
        # 项目覆盖层（后端标定 / 证据白名单）只存在于该文件中，静默重建 = 无声丢标定。
        _pid = str((load_yxspec(r) or {}).get("spec_id") or "")
        if has_run_history(r, _pid) and not accept_defaults:
            report["errors"].append(
                "配置文件缺失，但项目已有 PRD 运行历史 → 拒绝静默重建"
                "（会丢失项目覆盖层：后端标定 / 证据白名单等）")
            report["errors"].append(
                "恢复：从版本库或备份取回该文件；确需以框架默认重建，"
                "请显式加 --accept-defaults（当前所有偏离基线的项目标定将丢失）")
            report["required_missing"] = check_required(doc)
            return RC_BLOCK, report
        # 首次生成（bootstrap）——算漂移，需 --write
        report["drift_keys"] = ["<file-missing>"]
        missing = check_required(doc)
        report["required_missing"] = missing
        return (RC_BLOCK if missing else RC_DRIFT), report

    missing = check_required(doc)
    report["required_missing"] = missing

    disk_flat = flatten(disk)
    doc_flat = flatten(doc)
    drift = sorted(
        ".".join(p)
        for p in set(disk_flat) | set(doc_flat)
        if disk_flat.get(p) != doc_flat.get(p)
    )
    report["drift_keys"] = drift

    if missing:
        return RC_BLOCK, report
    return (RC_DRIFT if drift else RC_OK), report


# ============================================================================
# 渲染
# ============================================================================
_HEADER = """\
# ============================================================================
# prd-pipeline-config.yaml — PRD Analysis Pipeline 配置
# ============================================================================
#
# ⚠️ 本文件由 `pipeline.py gen-config` **自动生成**，非人工维护文档。
#
#   生成输入：① 框架基线 {base}
#             ② 全流程宪法 project/config/yxspec.json（spec_id / naming_version /
#                product_scope 描述性字段；**不含** PRD 专有配置）
#             ③ 约定探测 anchor-overlay-{{project_id}}.yaml
#             ④ 本文件现存值中「偏离框架基线」的部分（项目覆盖层，见下）
#
#   改什么：全流程身份（spec_id / naming_version） → project/config/yxspec.json
#           框架默认值 → {base}
#           本项目特有调参（**含 PRD 专有的 product_type / form_factor**） → 直接改本文件
#             （下次生成会被吸收为覆盖层并原样保留）
#           ⚠ UF-20260921-002：product_type / form_factor 原从 yxspec.json 派生，
#             因属 PRD 流程专用（消费者仅 anchor_index.py）已迁入本文件。
#
#   校验/重生：python3 {pipe} gen-config --check [--json]
#              python3 {pipe} gen-config --write
# ============================================================================

# 生成时间：{ts}
# 项目覆盖键（偏离框架基线，自动识别；手改本文件的任意键都会出现在这里）：
{override_lines}
"""


def render_yaml(doc: Dict[str, Any], meta: Dict[str, Any]) -> str:
    """渲染最终配置文件（单一 YAML 映射，无重复键）。

    结构：注释头 → BASELINE SNAPSHOT（注释）→ 正文 YAML。
    快照以注释承载，既不参与解析（单映射、无重复键），又可供下次生成区分
    「项目显式覆盖」与「继承自旧基线」。
    """
    override_keys = meta.get("override_keys") or []
    lines = "\n".join(f"#   - {k}" for k in override_keys) if override_keys else "#   （无）"
    header = _HEADER.format(
        base=meta.get("base_rel", BASE_FILENAME),
        pipe=meta.get("pipe_rel", "pipeline.py"),
        ts=meta.get("ts", ""),
        override_lines=lines,
    )

    snapshot_doc = meta.get("snapshot") or {}
    snap_body = yaml.safe_dump(
        snapshot_doc, allow_unicode=True, sort_keys=False, default_flow_style=False, width=98
    )
    snap_block = "\n".join(
        ("# " + ln).rstrip() for ln in snap_body.splitlines()
    )
    snapshot = f"{SNAPSHOT_BEGIN}\n{snap_block}\n{SNAPSHOT_END}\n"

    body = yaml.safe_dump(
        doc, allow_unicode=True, sort_keys=False, default_flow_style=False, width=100
    )
    return header + "\n" + snapshot + "\n" + body


# ============================================================================
# 供 pipeline.cmd_gen_config 消费的便捷入口
# ============================================================================
def generate_text(root: Optional[Path] = None, config_path: Optional[Path] = None,
                  ts: str = "", accept_defaults: bool = False) -> Tuple[int, str, Dict[str, Any]]:
    """生成完整文件文本。

    Returns:
        (rc, text, report) —— rc 语义同 check()
    """
    rc, report = check(root=root, config_path=config_path, accept_defaults=accept_defaults)
    # RC_BLOCK 分两类，处置相反（UF-20260921-002）：
    #   ⓐ 资源级（errors 非空）：基线缺失 / 宪法缺失 / 「缺文件但项目有运行历史」守卫
    #      → **不落盘**（此时写出任何东西都是错的）
    #   ⓑ 内容级（仅 required_missing）：如 product_type 尚未填
    #      → **仍要落盘**！否则 bootstrap 死锁：用户必须先拿到文件才能填值，
    #        而不落盘就永远没有文件可填（本项目 product_type 迁出 yxspec.json 派生后
    #        首次暴露出该死锁）。阻断由 `--check` 的 rc=2 表达，不靠「不产出」表达。
    if rc == RC_BLOCK and report.get("errors"):
        return rc, "", report

    r = Path(root) if root else project_root()
    cp = Path(config_path) if config_path else (r / CONFIG_PATH)
    doc, override, generated = build_config_doc(root=r, config_path=cp)
    report["override_keys"] = sorted(".".join(p) for p in flatten(override))
    # 记录本次生成态（base ⊕ derived）；附带派生契约签名供下次漂移自检。
    # ⚠ 签名只进快照、不进 doc —— 否则会被当成真配置键写进生成文件。
    report["snapshot"] = dict(generated)
    report["snapshot"][DERIVED_CONTRACT_KEY] = contract_signature()
    try:
        report["base_rel"] = base_path().relative_to(r).as_posix()
    except ValueError:
        report["base_rel"] = base_path().name
    report["ts"] = ts
    return RC_OK, render_yaml(doc, report), report
