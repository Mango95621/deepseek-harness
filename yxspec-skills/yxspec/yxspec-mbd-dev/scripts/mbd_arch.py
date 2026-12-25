#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mbd_arch.py — 统一 fail-closed 架构加载器 + 安全资产校验服务（第五轮核心）。

所有 MBD/C 混流相关脚本（mbd_contract / mbd_gate / check_mbd_ready / gate_coding_do /
freeze_rte / verify_pc_mbd / dispatch_slices 等）都必须通过本加载器读取
.arch_modules.json，不再各自 try/open。

严格 fail-closed：
  - 文件不存在 → ValueError（CLI rc=2）
  - JSON 损坏 → ValueError（rc=2）
  - modules 缺失或为空 → ValueError（rc=2）
  - module_id 或 module_name 缺失 → ValueError（rc=2）
  - 正式 module.mode 只允许 c/mbd；旧值 ai 或缺省只能经显式 legacy migration 使用，
    normal gate 中一律 rc=2（第五轮 P0-C-4：禁止静默归一化为 c）
  - implementation.mode 必须与模块 mode 清单一致（全 C=c / 全 MBD=mbd / 混合=hybrid）
  - MBD 模块必须有有效 slices（覆盖 mbd_model/c_wrapper/integration/verification）

第五轮新增（P0-C）：
  - repo_path(repo_root, rel) 路径沙箱：拒绝绝对路径/UNC/盘符相对/../逃逸/符号链接越界/通配符/NUL
  - validate_arch_assets(arch, repo_root, profile) 阶段 profile 资产校验：
      plan-post / model-post / codegen-post / verify-post / build-ready
  - planned 状态必须可追溯（status 合法值 + planned_reason + planned_evidence 可解析引用）

正式数据模型：
  - implementation.mode = c | mbd | hybrid（项目级，必须与模块清单一致）
  - module.mode = c | mbd
  - slices[] = mbd_model / c_wrapper / c_scheduler / integration / verification
  - implementation_mode 仅为兼容字段（仅 migration 命令可读写）
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import sys
from typing import Any, Dict, List, Optional, Tuple

# 正式 module.mode 合法值；ai 为旧值（仅显式 legacy migration 可用）
LEGAL_MODULE_MODES = ("c", "mbd")
LEGACY_MODULE_MODES = ("ai",)
# 项目级 implementation.mode 合法值
LEGAL_IMPL_MODES = ("c", "mbd", "hybrid")
# slice 合法类型（正式种类）
LEGAL_SLICE_TYPES = ("mbd_model", "c_wrapper", "c_scheduler", "integration", "verification")
# 每个 MBD 模块至少需要的 slice 类型
MBD_REQUIRED_SLICE_TYPES = ("mbd_model", "c_wrapper", "integration", "verification")

_SLICE_ID_RE = re.compile(r"^MOD-\d{3}:[A-Za-z0-9][A-Za-z0-9_-]*$")
_ABS_DRIVE_RE = re.compile(r"^[A-Za-z]:")
_UNC_RE = re.compile(r"^\\\\")

# 阶段 profile 定义（第五轮 §4.3）：
#   must_present  — 本阶段必须真实存在的 stage 资产
#   planned_ok    — 允许 planned 的下游 stage（不得要求其存在）
PROFILES = {
    # plan-post：plan 必须存在；其余下游只能以 planned 呈现
    "plan-post": {"must_present": ("plan",),
                  "planned_ok": ("model", "codegen", "wrapper", "integration", "verification")},
    "model-post": {"must_present": ("plan", "model"),
                   "planned_ok": ("codegen", "wrapper", "integration", "verification")},
    "codegen-post": {"must_present": ("plan", "model", "codegen", "wrapper", "integration"),
                     "planned_ok": ("verification",)},
    "verify-post": {"must_present": ("plan", "model", "codegen", "wrapper", "integration",
                                     "verification"),
                    "planned_ok": ()},
    "build-ready": {"must_present": ("plan", "model", "codegen", "wrapper", "integration"),
                    "planned_ok": ("verification",)},
}
DEFAULT_PROFILE = "codegen-post"


class ArchError(ValueError):
    """架构数据不合法（fail-closed 抛回）。"""


class PathSandboxError(ArchError):
    """路径逃逸/非法路径（稳定错误码 PATH_ESCAPE / ABSOLUTE_PATH / UNC_PATH /
    DRIVE_RELATIVE_PATH / WILDCARD / NUL_BYTE / SYMLINK_ESCAPE）。"""


# ---------------- 路径沙箱（第五轮 §4.2） ----------------

def resolve_repo_root(root: Optional[str], cwd: Optional[str] = None) -> str:
    """把 repo root canonicalize 为绝对路径。不存在/为空 → ArchError。"""
    base = os.path.abspath(os.path.normpath(root or ".") if root else (cwd or os.getcwd()))
    if not os.path.isdir(base):
        raise ArchError(f"repo_root 不存在或不可达: {root!r}（resolve 后 {base}）")
    return base


def repo_path(repo_root: str, rel: str, *, must_exist: bool = False,
              file_or_dir: bool = True) -> Tuple[str, str]:
    """路径沙箱解析：候选路径 → 规范化仓库相对路径。

    返回 (ok, normalized_rel)。失败时 ok=False，normalized_rel 为稳定错误码：
      PATH_ESCAPE / ABSOLUTE_PATH / UNC_PATH / DRIVE_RELATIVE_PATH / WILDCARD /
      NUL_BYTE / SYMLINK_ESCAPE / ASSET_MISSING

    规则（第五轮 §4.2）：
      - 拒绝 `C:\\...`、`C:foo`（盘符相对）、`\\\\server\\share`（UNC）
      - 拒绝 `..` 逃逸（join+resolve 后不在 repo_root 内）
      - 拒绝 resolve 后越界的符号链接/junction
      - 拒绝通配符 * 与 NUL 字节
      - 返回规范化仓库相对路径（正斜杠、不以 .\\ 开头）
    """
    if not isinstance(rel, str) or not rel:
        return False, "ASSET_MISSING"
    if "\x00" in rel:
        return False, "NUL_BYTE"
    if "*" in rel or "?" in rel:
        return False, "WILDCARD"
    if re.match(r"^[A-Za-z]:", rel):
        # 盘符绝对 `C:\...` 或盘符相对 `C:foo` 一律拒绝
        return False, "ABSOLUTE_PATH" if re.match(r"^[A-Za-z]:[\\/]", rel) else "DRIVE_RELATIVE_PATH"
    if re.match(r"^\\\\", rel):
        return False, "UNC_PATH"
    if re.match(r"^[\\/]", rel) or re.match(r"^[A-Za-z]:", rel):
        return False, "ABSOLUTE_PATH"
    base = os.path.abspath(os.path.normpath(repo_root))
    joined = os.path.abspath(os.path.normpath(os.path.join(base, rel)))
    if not (joined == base or joined.startswith(base + os.sep)):
        return False, "PATH_ESCAPE"
    try:
        rj = os.path.realpath(joined)
    except OSError:
        rj = joined
    rb = os.path.realpath(base)
    if not (rj == rb or rj.startswith(rb + os.sep)):
        return False, "SYMLINK_ESCAPE"
    if must_exist and not (os.path.isfile(joined) or (file_or_dir and os.path.isdir(joined))):
        return False, "ASSET_MISSING"
    norm = os.path.relpath(joined, base).replace(os.sep, "/")
    return True, norm


# ---------------- 读取与加载 ----------------

def _read_json(path: str) -> Dict[str, Any]:
    if not path or not os.path.isfile(path):
        raise ArchError(f".arch_modules.json 文件不存在：{path}")
    try:
        with open(path, encoding="utf-8") as f:
            d = json.load(f)
    except (OSError, ValueError, json.JSONDecodeError) as e:
        raise ArchError(f".arch_modules.json 损坏/非法 JSON：{path}（{e}）") from e
    if not isinstance(d, dict):
        raise ArchError(f".arch_modules.json 根节点必须是对象：{path}")
    return d


def normalize_mode(m_id: str, raw, *, allow_legacy: bool = False) -> str:
    """module.mode 归一化。

    - allow_legacy=False（normal gate 默认）：ai 或缺省 → 抛 ArchError（P0-C-4，
      禁止静默回退为 c，MBD 门禁不得被绕过）；
    - allow_legacy=True（显式 migration 命令 / --allow-legacy-migration）：ai → c，
      缺省 → c，并应输出 machine-readable migration warning。
    """
    if raw is None:
        if allow_legacy:
            return "c"
        raise ArchError(f"module {m_id} 缺 mode（正式 schema 必须显式声明 c|mbd；"
                        f"旧数据请显式执行 migration）")
    if not isinstance(raw, str):
        raise ArchError(f"module {m_id} 的 mode 非法（非字符串）：{raw!r}")
    if raw == "ai":
        if allow_legacy:
            return "c"
        raise ArchError(f"module {m_id} 的 mode=ai 为旧值（正式 schema 只允许 c/mbd；"
                        f"旧数据请显式执行 migration）")
    if raw not in LEGAL_MODULE_MODES:
        raise ArchError(f"module {m_id} 的 mode 非法: {raw!r}（合法: c/mbd）")
    return raw


def _validate_slices_for_mbd(modules: List[Dict[str, Any]],
                             slices: List[Dict[str, Any]]) -> List[str]:
    """为每个 MBD 模块校验 slice 完整性与类型合法性。返回错误串（空=通过）。"""
    errs: List[str] = []
    mbd_mids = {m["module_id"] for m in modules if m.get("mode") == "mbd"}
    if not mbd_mids:
        return errs
    seen: set = set()
    for s in slices or []:
        if not isinstance(s, dict):
            errs.append("slices 项必须为对象")
            continue
        sid = s.get("id", "")
        if sid in seen:
            errs.append(f"slice id 重复: {sid}")
        seen.add(sid)
        stype = s.get("type")
        if stype and stype not in LEGAL_SLICE_TYPES:
            errs.append(f"slice {sid} 非法 type: {stype!r}（合法: {LEGAL_SLICE_TYPES}）")
    for mid in sorted(mbd_mids):
        types_for_mod = {s.get("type") for s in (slices or []) if s.get("module_id") == mid}
        missing = [t for t in MBD_REQUIRED_SLICE_TYPES if t not in types_for_mod]
        if missing:
            errs.append(f"MBD 模块 {mid} 缺必备 slice，无法完整 RTE 闭环: {missing}")
    return errs


def load_arch_modules(path: str, *, require_mbd_slices: bool = True,
                      allow_legacy: bool = False,
                      ) -> List[Dict[str, Any]]:
    """加载并校验 .arch_modules.json，返回归一化后的 modules（module.mode ∈ {c, mbd}）。

    Raises:
        ArchError: 缺文件 / 坏 JSON / modules 缺失或为空 / module_id 或 module_name 缺失 /
                   非法/缺失/legacy mode（allow_legacy=False）/ MBD 模块缺 slices /
                   implementation.mode 与模块清单不一致。

    allow_legacy=False（默认）时 ai/缺省 mode → rc=2（第五轮 P0-C-4）。
    allow_legacy=True 供显式 migration 命令/--allow-legacy-migration 使用。
    """
    d = _read_json(path)
    mods_raw = d.get("modules")
    if isinstance(mods_raw, dict):
        mods_raw = list(mods_raw.values())
    if not isinstance(mods_raw, list) or not mods_raw:
        raise ArchError(f".arch_modules.json modules 缺失或为空：{path}")
    # 顶层一致性（第五轮 §4.1）：implementation.mode 与模块清单一致
    _validate_impl_consistency(d, allow_legacy=allow_legacy)
    modules = []
    for m in mods_raw:
        if not isinstance(m, dict):
            raise ArchError(f"module 项必须为对象：{path}")
        mid = m.get("module_id")
        if not mid:
            raise ArchError(f"module 缺 module_id：{path}")
        if not m.get("module_name"):
            raise ArchError(f"module {mid} 缺 module_name")
        norm = dict(m)
        norm["mode"] = normalize_mode(mid, m.get("mode"), allow_legacy=allow_legacy)
        norm["module_source"] = norm["mode"]  # 同步归一化 module_source
        modules.append(norm)
    if require_mbd_slices:
        slices = d.get("slices")
        errs = _validate_slices_for_mbd(modules, slices)
        if errs:
            raise ArchError("; ".join(errs[:5]))
    return modules


def _validate_impl_consistency(d: Dict[str, Any], *, allow_legacy: bool = False) -> None:
    """implementation.mode 必须与 module mode 清单一致（第五轮 §4.1 顶层一致性）。

    全 C → c / 全 MBD → mbd / 混合 → hybrid。正式字段缺失时：有 legacy
    implementation_mode → 显式告警（不阻断，但由 migration 处理）；两者皆无 →
    由模块清单推导。
    """
    mods_raw = d.get("modules")
    if isinstance(mods_raw, dict):
        mods_raw = list(mods_raw.values())
    if not isinstance(mods_raw, list) or not mods_raw:
        return  # modules 校验由调用方负责
    kinds = set()
    for m in mods_raw:
        if not isinstance(m, dict):
            continue
        mid = m.get("module_id") or "?"
        kinds.add(normalize_mode(mid, m.get("mode"), allow_legacy=allow_legacy))
    has_c, has_mbd = "c" in kinds, "mbd" in kinds
    derived = "hybrid" if (has_c and has_mbd) else ("mbd" if has_mbd else "c")

    impl = d.get("implementation")
    formal = impl.get("mode") if isinstance(impl, dict) else None
    if formal:
        if formal not in LEGAL_IMPL_MODES:
            raise ArchError(f"implementation.mode 非法: {formal!r}（合法: {LEGAL_IMPL_MODES}）")
        if formal != derived:
            raise ArchError(
                f"implementation.mode={formal!r} 与模块清单不一致（应为 {derived!r}，"
                f"依据 module.mode 清单推导）。修正 implementation.mode 或模块 mode，"
                f"禁止不一致混流。")
        return
    legacy = d.get("implementation_mode")
    if legacy in LEGAL_IMPL_MODES:
        if legacy != derived:
            raise ArchError(
                f"legacy implementation_mode={legacy!r} 与模块清单不一致（应为 {derived!r}）")
        print(f"[mbd_arch] MIGRATE-WARN: {d.get('arch_file') or 'arch'} 缺正式 "
              f"implementation.mode，仅存在 legacy implementation_mode={legacy!r}——"
              f"请迁移为 implementation={{'mode': ...}}（本字段将弃用）", file=sys.stderr)
        return
    if legacy is not None:
        raise ArchError(f"legacy implementation_mode 非法: {legacy!r}（合法: {LEGAL_IMPL_MODES}）")


def derive_implementation_mode(arch_or_raw: Dict[str, Any]) -> str:
    """从 arch dict 推导项目级 implementation.mode=c|mbd|hybrid（与模块清单一致）。"""
    if not isinstance(arch_or_raw, dict):
        raise ArchError("implementation.mode 推导失败：arch 必须为对象")
    impl = arch_or_raw.get("implementation")
    formal = impl.get("mode") if isinstance(impl, dict) else None
    if formal:
        if formal not in LEGAL_IMPL_MODES:
            raise ArchError(f"implementation.mode 非法: {formal!r}（合法: {LEGAL_IMPL_MODES}）")
        return formal
    legacy = arch_or_raw.get("implementation_mode")
    if legacy in LEGAL_IMPL_MODES:
        return legacy
    mods_raw = arch_or_raw.get("modules")
    if isinstance(mods_raw, dict):
        mods_raw = list(mods_raw.values())
    if not isinstance(mods_raw, list) or not mods_raw:
        raise ArchError("implementation.mode 无法推导：modules 缺失或为空")
    kinds = set()
    for m in mods_raw:
        if not isinstance(m, dict):
            continue
        mid = m.get("module_id") or "?"
        raw = m.get("mode") or m.get("module_source")
        kinds.add(normalize_mode(mid, raw))
    has_c, has_mbd = "c" in kinds, "mbd" in kinds
    if has_c and has_mbd:
        return "hybrid"
    if has_c:
        return "c"
    if has_mbd:
        return "mbd"
    raise ArchError("implementation.mode 无法推导：无任何模块")


def get_mbd_modules(arch_or_raw: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """返回 mode==mbd 的模块（模块已归一化 mode=c/mbd）。读失败/非法 → 抛 ArchError。"""
    return [m for m in arch_or_raw if isinstance(m, dict) and m.get("mode") == "mbd"]


def check_pure_c_only(modules_raw: Any, *, allow_legacy: bool = False) -> Tuple[bool, str]:
    """纯 C 判定：modules 全部归一化为 c → (True, '')；否则 (False, 原因)。"""
    kinds = set()
    for m in modules_raw or []:
        if not isinstance(m, dict):
            continue
        mid = m.get("module_id") or "?"
        kinds.add(normalize_mode(mid, m.get("mode") or m.get("module_source"),
                                 allow_legacy=allow_legacy))
    if "mbd" in kinds:
        return False, "存在 mbd 模块"
    return True, ""


# ---------------- 阶段 profile 资产校验（第五轮 §4.3/4.4） ----------------

STAGE_ORDER = ("plan", "model", "codegen", "wrapper", "integration", "verification")
LEGAL_STAGE_STATUS = ("required", "planned")


def _planned_meta_errors(s: Dict[str, Any], stage: str, rel: str) -> List[str]:
    """planned 状态必须可追溯（第五轮 §4.4）：status 合法 + reason 非空 + evidence 可解析。"""
    errs: List[str] = []
    ss = s.get("stage_status")
    if ss is not None and not isinstance(ss, dict):
        errs.append(f"slice {s.get('id')} stage_status 必须为对象")
        return errs
    if isinstance(ss, dict) and stage in ss:
        st = ss[stage]
        if st not in LEGAL_STAGE_STATUS:
            errs.append(f"slice {s.get('id')} stage_status.{stage}={st!r} 非法"
                        f"（合法: {LEGAL_STAGE_STATUS}）")
    reason = s.get("planned_reason") or {}
    if not isinstance(reason, dict) or not reason.get(stage):
        errs.append(f"slice {s.get('id')} planned 但 planned_reason.{stage} 为空"
                    f"（planned 必须说明为什么仍未交付）")
    evid = s.get("planned_evidence")
    if not isinstance(evid, list) or not evid:
        errs.append(f"slice {s.get('id')} planned 但 planned_evidence 为空"
                    f"（必须引用计划/任务书/issue 文件）")
    return errs


def _evidence_has_stage_ref(evid_paths: List[str], s: Dict[str, Any], stage: str,
                            repo_root: str) -> bool:
    """evidence 至少包含匹配 module_id 和 stage 的引用或 frontmatter（§4.4）。"""
    mid = s.get("module_id") or ""
    for rel in evid_paths:
        ok, norm = repo_path(repo_root, rel, must_exist=True)
        if not ok:
            continue
        full = os.path.join(os.path.abspath(repo_root), norm.replace("/", os.sep))
        try:
            text = open(full, encoding="utf-8", errors="replace").read(4096)
        except OSError:
            continue
        if mid in text and stage in text:
            return True
    return False


def validate_arch_assets(arch: Dict[str, Any], repo_root: str = ".",
                         profile: str = DEFAULT_PROFILE,
                         ) -> Dict[str, Any]:
    """阶段 profile 资产校验（第五轮 §4.3 唯一入口）。

    返回：
      {
        ok, profile, checked_stages, present, planned, missing, errors,
        present_but_planned, repo_root
      }

    - 本阶段 must_present 的 stage：资产必须真实存在，否则 missing；
    - 下游 planned_ok 的 stage：只允许 planned 状态（missing + planned 可追溯 → planned，
      不阻断也不报告 PASS）；planned 元数据不完整 → errors；
    - planned 的 stage 资产实际存在 → present_but_planned（要求人工升级状态或说明）；
    - 任何绝对路径/UNC/../逃逸/符号链接越界/非法 stage status → errors。
    """
    base = resolve_repo_root(repo_root)
    if profile not in PROFILES:
        raise ArchError(f"未知 profile: {profile!r}（合法: {sorted(PROFILES)}）")
    pdef = PROFILES[profile]
    errs: List[str] = []
    present: List[str] = []
    planned: List[str] = []
    missing: List[str] = []
    present_but_planned: List[str] = []
    checked: List[str] = []

    slices = arch.get("slices")
    if not isinstance(slices, list) or not slices:
        return {"ok": False, "profile": profile, "checked_stages": [],
                "present": [], "planned": [], "missing": [],
                "present_but_planned": [], "errors": ["slices 缺失或为空（追溯断链）"],
                "repo_root": base}

    for s in slices:
        if not isinstance(s, dict):
            errs.append("slices 项必须为对象")
            continue
        sid = s.get("id") or "?"
        tree = s.get("asset_tree")
        if not isinstance(tree, dict):
            errs.append(f"slice {sid}: asset_tree 必须为 dict")
            continue
        ss = s.get("stage_status")
        if ss is not None and not isinstance(ss, dict):
            errs.append(f"slice {sid}: stage_status 必须为对象")
            ss = {}
        ss = ss or {}
        # 非法 stage status（§4.4：status 唯一合法值 required|planned）→ 阻断
        for st, v in ss.items():
            if st not in STAGE_ORDER:
                errs.append(f"slice {sid}: stage_status 含未知 stage {st!r}")
            elif v not in LEGAL_STAGE_STATUS:
                errs.append(f"slice {sid}: stage_status.{st}={v!r} 非法"
                            f"（合法: {LEGAL_STAGE_STATUS}）")
        for stage in STAGE_ORDER:
            rel = tree.get(stage)
            if not isinstance(rel, str) or not rel:
                continue
            checked.append(f"{sid}:{stage}")
            ok, norm = repo_path(base, rel)
            if not ok:
                errs.append(f"slice {sid}: asset_tree.{stage} 非法路径 {rel!r} → {norm}")
                continue
            exists = os.path.isfile(os.path.join(base, norm.replace("/", os.sep))) or \
                os.path.isdir(os.path.join(base, norm.replace("/", os.sep)))
            if stage in pdef["must_present"]:
                if not exists:
                    missing.append(f"{sid}:{stage}（{norm}）")
                    errs.append(f"slice {sid}: asset_tree.{stage} 指向不存在: {norm}")
                else:
                    present.append(f"{sid}:{stage}")
                continue
            # 下游 stage：只允许 planned（不要求存在）
            if stage not in pdef["planned_ok"]:
                errs.append(f"slice {sid}: stage {stage} 不在 profile {profile} 范围"
                            f"（must={pdef['must_present']} planned={pdef['planned_ok']}）")
                continue
            if exists:
                # 下游资产已存在：检查是否声明 planned（存在但 planned → 人工确认）
                if ss.get(stage) == "planned":
                    present_but_planned.append(f"{sid}:{stage}（{norm}）")
                    # planned 元数据始终要校验（即使资产存在）
                    errs.extend(_planned_meta_errors(s, stage, norm))
                else:
                    present.append(f"{sid}:{stage}")
                continue
            # 不存在：planned 必须可追溯
            if ss.get(stage) == "planned":
                planned.append(f"{sid}:{stage}")
                errs.extend(_planned_meta_errors(s, stage, norm))
                evid = s.get("planned_evidence")
                if not _evidence_has_stage_ref(list(evid or []), s, stage, base):
                    errs.append(f"slice {sid}: planned_evidence 无匹配 module_id/stage 引用: "
                                f"{list(evid or [])[:2]}")
            else:
                missing.append(f"{sid}:{stage}（{norm}）")
                errs.append(f"slice {sid}: asset_tree.{stage} 指向不存在且未声明 planned: {norm}")
    return {
        "ok": not errs,
        "profile": profile,
        "checked_stages": sorted(set(checked)),
        "present": sorted(set(present)),
        "planned": sorted(set(planned)),
        "missing": sorted(set(missing)),
        "present_but_planned": sorted(set(present_but_planned)),
        "errors": errs,
        "repo_root": base,
    }


def _is_stage_planned(s: Dict[str, Any], stage: str) -> bool:
    ss = s.get("stage_status")
    return isinstance(ss, dict) and ss.get(stage) == "planned"


# ---------------- 哈希工具（供证据/verify-pc 使用） ----------------

def sha256_file(path: str) -> str:
    """文件 SHA-256（不存在 → 空串）。"""
    try:
        h = hashlib.sha256()
        with open(path, "rb") as f:
            for chunk in iter(lambda: f.read(65536), b""):
                h.update(chunk)
        return h.hexdigest()
    except OSError:
        return ""


# ---------------- 共享路径解析（UF-20260913-006） ----------------
# 历史教训：`.arch_modules.json` 与 MIL runner 的路径曾在 **三处各自硬编码**为并行仓
# 布局（`project/tasks/coding-plan/.arch_modules.json`、`project/tools/matlab/mil_run.m`），
# 与本仓实际布局（`project/tasks/coding-<batch>/plan/`、`yxspec/tools/matlab/`）不符——
# 同一缺陷以同样形态反复出现（run_mil_batch / verify_pc_mbd ×2 / host_compile_mbd）。
# 统一收敛到本模块，调用方一律经这两个函数取路径，禁止再各自拼路径。

_ARCH_REL_CANDIDATES = (
    "project/tasks/coding-{batch}/plan/.arch_modules.json",   # 本仓布局（按批次）
    "project/tasks/coding-plan/.arch_modules.json",           # 兼容旧/并行仓布局
)
_MIL_RUNNER_REL_CANDIDATES = (
    "yxspec/tools/matlab/mil_run.m",                          # 本仓布局
    "project/tools/matlab/mil_run.m",                         # 兼容旧/并行仓布局
)


def current_batch(root: str) -> str:
    """经 coding_batch.py current-batch 反查当前批次号（如 20260910-001）；失败返回 ''。"""
    import plan_from_arch_subprocess
    script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "coding_batch.py")
    if not os.path.isfile(script):
        return ""
    try:
        r = subprocess.run([sys.executable, script, "current-batch", "--root", str(root)],
                           capture_output=True, text=True, timeout=60,
                           encoding="utf-8", errors="replace")
    except Exception:
        return ""
    if r.returncode != 0:
        return ""
    lines = [ln.strip() for ln in (r.stdout or "").splitlines() if ln.strip()]
    return lines[-1] if lines else ""


def resolve_arch_modules(root: str, explicit: Optional[str] = None) -> Tuple[str, str]:
    """解析 `.arch_modules.json` 绝对路径。返回 (path, err)；err 非空表示失败。

    约定（UF-20260913-006）：
      - `explicit` 给定 → **只认它**（相对路径按 root 解析）；不存在即报**该路径**，
        不回退到候选——否则调用方以为参数生效、实际读的是别处。
      - 未给定 → 按候选顺序探测：当前批次 plan 目录 → 旧布局。
      - 全部落空 → 返回尝试过的全部路径，便于调用方原样上报。
    """
    rootp = os.path.abspath(str(root))
    if explicit:
        p = explicit if os.path.isabs(explicit) else os.path.join(rootp, explicit)
        p = os.path.normpath(p)
        if os.path.isfile(p):
            return p, ""
        return "", f"指定的 --arch-modules 不存在: {explicit}"
    tried: List[str] = []
    batch = current_batch(rootp)
    cands = ([c.format(batch=batch) for c in _ARCH_REL_CANDIDATES if "{batch}" in c]
             if batch else []) + [c for c in _ARCH_REL_CANDIDATES if "{batch}" not in c]
    for rel in cands:
        p = os.path.normpath(os.path.join(rootp, rel))
        tried.append(p)
        if os.path.isfile(p):
            return p, ""
    return "", ("未找到 .arch_modules.json，已尝试: " + "; ".join(tried)
                + "（请用 --arch-modules 显式指定）")


def resolve_mil_runner(root: str) -> Tuple[str, str]:
    """解析 MIL runner（`mil_run.m`）绝对路径。返回 (path, err)。"""
    rootp = os.path.abspath(str(root))
    for rel in _MIL_RUNNER_REL_CANDIDATES:
        p = os.path.normpath(os.path.join(rootp, rel))
        if os.path.isfile(p):
            return p, ""
    return "", ("未找到 mil_run.m，已尝试: "
                + "; ".join(os.path.normpath(os.path.join(rootp, r))
                            for r in _MIL_RUNNER_REL_CANDIDATES))


# MBD 证据「文件名 + kind」的**单一契约源**（UF-20260913-010）。
#
# 历史教训：MIL/SIL/ERT 结果文件的名字与 kind 曾在**三个文件里各写一份**且互不一致——
#   生产者 mil_run.m 恒写 `sprintf('%s-mil-result.json')`（丢掉 mode，大小写固定小写 mil）；
#   调用方 run_mil_batch.py 却按 `f"{model}-{mode}-result.json"` 大写拼名去找；
#   消费者 verify_pc_mbd.py 又按小写 `-sil-result.json` / `-ert-codegen-result.json`
#   去找并校验 `kind ∈ {mil, sil, ert}`。
# 后果有两层：① SIL/ERT 证据**永远取不到**（生产方写 A、找方读 B、验收方读 C）；
# ② 任何 SIL/ERT 运行都会把**同模块的 MIL 证据覆盖掉**（写盘名恒定含 mil）。
# 现统一收敛到本表：生产/调用/消费三方一律经 evidence_filename() / evidence_kind()，
# 禁止再各自拼名。mil 一项与历史文件名逐字相同，存量证据不受影响。
EVIDENCE_MODE_MAP: Dict[str, Dict[str, str]] = {
    "mil": {"suffix": "-mil-result.json", "kind": "mil"},
    "SIL": {"suffix": "-sil-result.json", "kind": "sil"},
    "ERT": {"suffix": "-ert-codegen-result.json", "kind": "ert"},
}


def _evidence_spec(mode: str) -> Dict[str, str]:
    spec = EVIDENCE_MODE_MAP.get(mode)
    if spec is None:
        raise ArchError(f"未知 MIL 模式 {mode!r}（合法: {sorted(EVIDENCE_MODE_MAP)}）")
    return spec


def evidence_filename(model_name: str, mode: str) -> str:
    """MIL/SIL/ERT 结果文件名（fail-closed：未知 mode 报错，不静默回落）。"""
    return f"{model_name}{_evidence_spec(mode)['suffix']}"


def evidence_kind(mode: str) -> str:
    """MIL/SIL/ERT 证据的 `kind` 字段值（小写，供 verify_pc_mbd 校验）。"""
    return _evidence_spec(mode)["kind"]


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


# ---------------- CLI ----------------
def _cli() -> int:
    import argparse
    ap = argparse.ArgumentParser(description="统一 fail-closed 架构加载器 + 资产校验服务")
    ap.add_argument("--arch-modules", required=True, help=".arch_modules.json 路径")
    ap.add_argument("--mode", choices=["load", "impl", "mbd", "check", "assets"], default="load",
                    help="load=校验加载 | impl=打印 implementation.mode | mbd=列出 mbd 模块 | "
                         "check=纯 C 判定 | assets=阶段 profile 资产校验")
    ap.add_argument("--profile", choices=sorted(PROFILES), default=DEFAULT_PROFILE,
                    help="assets 模式阶段 profile")
    ap.add_argument("--repo-root", default=".", help="仓库根（assets 模式真实存在性基准）")
    ap.add_argument("--allow-legacy-migration", action="store_true",
                    help="显式 legacy migration：ai/缺省 mode 归一化为 c（仅迁移用）")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()
    from cli_io import cli_emit, ensure_utf8_stdio, print_json
    ensure_utf8_stdio()
    try:
        raw = _read_json(args.arch_modules)
        modules = load_arch_modules(args.arch_modules,
                                    allow_legacy=args.allow_legacy_migration)
        if args.mode == "impl":
            mode = derive_implementation_mode(raw)
            print_json({"implementation": {"mode": mode}}) if args.json else print(mode)
            return 0
        if args.mode == "mbd":
            mbd = get_mbd_modules(modules)
            if args.json:
                print_json([{"module_id": m["module_id"], "module_name": m["module_name"]}
                            for m in mbd])
            else:
                for m in mbd:
                    print(f"{m['module_id']}\t{m['module_name']}")
            return 0
        if args.mode == "check":
            is_c, reason = check_pure_c_only(raw.get("modules"),
                                             allow_legacy=args.allow_legacy_migration)
            if args.json:
                print_json({"pure_c": is_c, "reason": reason})
            else:
                print("pure_c" if is_c else f"not_pure_c: {reason}")
            return 0 if is_c else 2
        if args.mode == "assets":
            res = validate_arch_assets(raw, repo_root=args.repo_root, profile=args.profile)
            if args.json:
                print_json(res)
            else:
                for e in res["errors"]:
                    cli_emit(f"  - {e}", stream=sys.stderr)
            return 0 if res["ok"] else 2
        print_json({"ok": True, "module_count": len(modules)}) if args.json else \
            print(f"arch ok: {len(modules)} modules")
        return 0
    except ArchError as e:
        cli_emit(f"[mbd_arch] BLOCK: {e}", stream=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(_cli())
