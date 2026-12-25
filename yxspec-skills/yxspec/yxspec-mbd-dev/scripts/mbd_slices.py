#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""mbd_slices.py — slices 数据模型校验（第五轮：统一安全资产校验入口）。

第五轮改造（P0-C）：
  - 所有真实资产存在性/路径安全校验统一委托 mbd_arch.repo_path（路径沙箱）与
    mbd_arch.validate_arch_assets（阶段 profile），本模块不再各自拼 os.path.join；
  - 保留 validate_slices() 兼容签名（既有测试/调用方仍可用）：内部转发到
    validate_arch_assets + 汇总错误清单，语义对齐第四轮 required/planned 分层；
  - 新增 CLI --profile，默认 codegen-post（真实仓库当前阶段：下游 verification 只以
    planned 呈现，不提前阻断）。

校验 .arch_modules.json 顶层 slices[]：
  - id 唯一，且符合 topic `<MOD-xxx>:<functional-domain>`
  - module_id 存在于 modules
  - derived_from 非空
  - asset_tree 覆盖要求的 stage 且路径为合法仓库相对路径（路径沙箱拒绝
    绝对/UNC/盘符相对/../逃逸/符号链接越界/通配符/NUL）
  - 真实存在性按 profile 分层（must_present 缺失 → missing；下游只允许 planned）
"""
from __future__ import annotations

import os
import re
import sys
from typing import Any, Dict, List, Optional

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)
from mbd_arch import (  # noqa: E402
    DEFAULT_PROFILE,
    PROFILES,
    ArchError,
    repo_path,
    resolve_repo_root,
    validate_arch_assets,
)

REQUIRED_STAGES = ("plan", "model", "codegen", "wrapper", "integration", "verification")
_SLICE_ID_RE = re.compile(r"^MOD-\d{3}:[A-Za-z0-9][A-Za-z0-9_-]*$")


def validate_slices(arch: Dict[str, Any], repo_root: str = None,
                    stage_policy: Optional[Dict[str, str]] = None,
                    strict: bool = True,
                    profile: str = DEFAULT_PROFILE) -> List[str]:
    """校验 slices[]，返回错误字符串清单（空=通过）。

    第五轮语义（统一经 validate_arch_assets + 路径沙箱）：
      - 结构错误（id 唯一/格式、module_id 归属、derived_from、asset_tree 完整）本地校验；
      - 真实存在性与路径安全委托 mbd_arch.validate_arch_assets(profile)；
      - 任何绝对路径/UNC/盘符相对/../逃逸/符号链接越界/通配符/NUL → 错误；
      - 非法 stage status / planned 元数据缺失 → 错误；
      - profile 之外的 stage 视为错误（例如 model-post 不允许 verification required）。
    """
    errs: List[str] = []
    modules = _modules_by_id(arch)
    slices = arch.get("slices")
    if slices is None:
        mbd_exists = any(m.get("mode") in ("mbd",) for m in modules.values())
        if mbd_exists:
            return ["存在 mbd 模块但无 slices（追溯断链）"]
        return errs
    if not isinstance(slices, list):
        return ["slices 必须为数组"]

    seen: set = set()
    for i, s in enumerate(slices):
        label = f"slices[{i}]"
        if not isinstance(s, dict):
            errs.append(f"{label}: 切片项必须为对象")
            continue
        sid = s.get("id", "")
        if not sid:
            errs.append(f"{label}: 缺 id")
        elif sid in seen:
            errs.append(f"{label}: id 重复（唯一性违反）: {sid}")
        elif not _SLICE_ID_RE.match(sid):
            errs.append(f"{label}: id 非法格式（期望 <MOD-xxx>:<functional-domain>）: {sid!r}")
        seen.add(sid)

        mid = s.get("module_id")
        if not mid:
            errs.append(f"{label}: 缺 module_id")
        elif mid not in modules:
            errs.append(f"{label}: module_id 不存在于 modules: {mid}")

        dsrc = s.get("derived_from")
        if not isinstance(dsrc, list) or not dsrc:
            errs.append(f"{label}: derived_from 必须为非空 list（追溯断链）")

        tree = s.get("asset_tree")
        if not isinstance(tree, dict):
            errs.append(f"{label}: asset_tree 必须为 dict")
            continue
        for stage in REQUIRED_STAGES:
            if stage not in tree:
                errs.append(f"{label}: asset_tree 缺 stage「{stage}」")
        for stage, path in tree.items():
            if not isinstance(path, str) or not path:
                errs.append(f"{label}: asset_tree.{stage} 路径为空")
                continue
            # 路径沙箱：绝对/UNC/盘符相对/../逃逸/符号链接越界/通配符/NUL → 错误
            if repo_root:
                ok, norm = repo_path(repo_root, path)
                if not ok:
                    errs.append(f"{label}: asset_tree.{stage} 非法路径: {path}（{norm}）")
            else:
                if re.match(r"^[A-Za-z]:[\\/]", path):
                    errs.append(f"{label}: asset_tree.{stage} 含绝对路径"
                                f"（禁止硬编码本机路径）: {path}")
                if "*" in path:
                    errs.append(f"{label}: asset_tree.{stage} 含通配符 *"
                                f"（禁止通配符接口/推断目录）: {path}")

    # 真实存在性 + 阶段 profile（统一服务；repo_root 缺失时跳过存在性）
    if repo_root:
        try:
            res = validate_arch_assets(arch, repo_root=repo_root, profile=profile)
        except ArchError as e:
            errs.append(f"资产校验异常: {e}")
            return errs
        if strict:
            errs.extend(res["errors"])
        else:
            errs.extend(e for e in res["errors"])
    return errs


def _modules_by_id(arch: Dict[str, Any]) -> Dict[str, Any]:
    mods = arch.get("modules") or []
    if isinstance(mods, dict):
        mods = list(mods.values())
    return {m.get("module_id"): m for m in mods if isinstance(m, dict) and m.get("module_id")}


if __name__ == "__main__":
    import argparse
    import json

    from cli_io import cli_emit, ensure_utf8_stdio, print_json

    ensure_utf8_stdio()  # P1-2：Windows 管道（GBK）与 PowerShell（UTF-8）解码错配修复
    ap = argparse.ArgumentParser(
        description="slices data-model validator (R5: unified sandbox + stage profile)")
    ap.add_argument("arch", nargs="?", default="project/tasks/coding-plan/.arch_modules.json",
                    help=".arch_modules.json path")
    ap.add_argument("--repo-root", default=".",
                    help="repo root for real asset existence check (mandatory for main gates)")
    ap.add_argument("--profile", choices=sorted(PROFILES), default=DEFAULT_PROFILE,
                    help="stage profile（默认 codegen-post：下游 verification 只以 planned 呈现）")
    ap.add_argument("--json", action="store_true", help="JSON output")
    args = ap.parse_args()
    try:
        repo_root = os.path.abspath(args.repo_root) if args.repo_root else None
        with open(args.arch, encoding="utf-8") as f:
            arch = json.load(f)
        errs = validate_slices(arch, repo_root=repo_root, profile=args.profile)
    except (OSError, ValueError) as e:
        cli_emit(f"[mbd_slices] ERROR: {e}", stream=sys.stderr)
        sys.exit(2)
    if args.json:
        # ensure_ascii=True：纯 ASCII JSON，任何管道/GBK 控制台都可 json.loads（P1-2）
        res = {"schema": "yxspec.slices/v1", "ok": not errs, "errors": errs,
               "repo_root": repo_root}
        try:
            res.update({k: validate_arch_assets(arch, repo_root=repo_root,
                                                profile=args.profile)[k]
                        for k in ("checked_stages", "present", "planned", "missing")})
        except ArchError as e:
            res["errors"].append(str(e))
            res["ok"] = False
        print_json(res)
    else:
        if errs:
            cli_emit("[mbd_slices] BLOCK:\n" + "\n".join(f"  - {e}" for e in errs),
                     stream=sys.stderr)
            sys.exit(2)
        cli_emit("[mbd_slices] PASS")
    sys.exit(0 if not errs else 2)
