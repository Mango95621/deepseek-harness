#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""resolve 策略（provides: scope）—— sqt-scaffold 前置件/门控 + 本轮作用域。

旧单体「Runtime binding + Gate 0~3 + 参数契约」三节收编为一个策略 cell：
  Gate 0 spec_id 配置读取（禁止硬编码/文件名反推）
  Gate 1 AUTO_TEST_ROOT 工具链就位性判定（缺失 → 降级 + pending 登记，不阻塞）
  作用域（旧 --asset / --mapping / --rescan）落 scope.json，供各生成步消费
  业务路径基线（旧六个常量）→ strategy.yaml config，本脚本一律经 --xxx 收参，零硬编码路径。

自包含：仅标准库（不 import core/、不 import 同 cell 其它模块），参数全部 required。
输出协议：stdout 一行 JSON（成功 {"ok": true, …}，失败 {"ok": false, "error": …} 且非零退出码）。
退出码：0 成功放行；2 硬阻塞（工作区/project 缺失）——停步上报，不得 --next。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

__version__ = "sqt-scaffold/preflight/resolve v1"

# 旧参数契约的合法取值（--asset 枚举；越界即参数错误，不静默吞）
ASSET_CHOICES = ("inventory", "capability-api", "step-capability", "field-mapping", "all")
# Gate 1 关键脚本（相对 auto_test_root）：两者任一缺失 → 工具链未就位（降级）
TOOLCHAIN_SCRIPTS = (
    "gen_code/render_step_capability.py",
    "gen_code/sync_api.py",
)


def emit(obj: dict, rc: int = 0) -> int:
    print(json.dumps(obj, ensure_ascii=False, default=str))
    return rc


def fail(code: str, message: str, rc: int = 2, **details) -> int:
    return emit({"ok": False, "error": {"code": code, "message": message, **details}}, rc)


def parse_spec_id(config_path: Path) -> tuple[str | None, str]:
    """读 spec_id —— 只认顶层键 `spec_id: <值>`（引号可省）。

    旧 Gate 0 纪律逐字保留：禁止硬编码、禁止从文件名反推；读不到返回 (None, 'missing')。
    只读消费（不创建配置）：配置件的产出方是建区流程，本流程不代建。
    """
    if not config_path.is_file():
        return None, "missing"
    try:
        text = config_path.read_text(encoding="utf-8-sig")
    except OSError as exc:                                  # 文件在但读不动 → 视为不可得
        return None, f"unreadable: {exc.__class__.__name__}"
    # 兼容 YAML（spec_id: v）与 JSON（"spec_id": "v"）两种顶层键写法；值在行尾注释前截断
    m = re.search(r'^[ \t]*"?spec_id"?\s*[:=]\s*["\' ]*([^"\'\r\n#,}]+)', text, re.MULTILINE)
    if not m:
        return None, "key-absent"
    value = m.group(1).strip()
    return (value, "ok") if value else (None, "empty")


def probe_toolchain(auto_test_root: Path, scripts: tuple[str, ...]) -> dict:
    """Gate 1：工具链就位性（目录存在 + 关键脚本逐个存在）。缺失清单即 pending 项来源。"""
    root_exists = auto_test_root.is_dir()
    missing = [rel for rel in scripts if not (auto_test_root / rel).is_file()]
    return {
        "auto_test_root": str(auto_test_root),
        "auto_test_root_exists": root_exists,
        "required_scripts": list(scripts),
        "missing_scripts": missing,
        "ready": bool(root_exists and not missing),
    }


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="resolve", description="sqt-scaffold 前置件/门控 + 本轮作用域")
    ap.add_argument("--workspace-root", default=".", help="工作区根（宿主 cwd 即仓根；缺省 .）")
    ap.add_argument("--asset", default="all", choices=list(ASSET_CHOICES),
                    help="本轮作用域（旧 --asset）：inventory 只盘点不生成；all 全链")
    ap.add_argument("--mapping", default="", help="(field-mapping) 指定映射对 ID，如 MP-01；空=扫全部获批对")
    ap.add_argument("--rescan", action="store_true", help="(field-mapping) 强制重跑协议对发现（默认复用台账）")
    ap.add_argument("--config", required=True, help="spec_id 配置件（唯一来源）")
    ap.add_argument("--raw-dir", required=True, help="协议 SOR 原始输入目录")
    ap.add_argument("--parsed-dir", required=True, help="原始文档解析结果树（通用检索根）")
    ap.add_argument("--protocols-dir", required=True, help="结构化协议元数据目录（可缺）")
    ap.add_argument("--tp-dir", required=True, help="三类资产产出目录")
    ap.add_argument("--auto-test-root", required=True, help="跨项目测试载体根（可缺 → 降级）")
    ap.add_argument("--extracted-dir", required=True, help="field-mapping 初稿中间产物区")
    ap.add_argument("--runtime-dir", required=True, help="运行态留痕目录（游标/作用域/待批准件）")
    ap.add_argument("--knowledge-index", required=True, help="检索索引（可缺 → 回退直接检索）")
    ap.add_argument("--out", required=True, help="scope.json 落点（本步产物）")
    args = ap.parse_args(argv)

    ws = Path(args.workspace_root).resolve()
    project_dir = ws / "project"
    if not project_dir.is_dir():
        return fail("WORKSPACE_ROOT_NOT_FOUND",
                    "工作区根下无 project/ 目录——单仓基线，宿主 cwd 必须是仓根", 2,
                    workspace_root=str(ws), expected=str(project_dir))

    config_path = ws / args.config
    raw_dir = ws / args.raw_dir
    parsed_dir = ws / args.parsed_dir
    protocols_dir = ws / args.protocols_dir
    tp_dir = ws / args.tp_dir
    auto_test_root = ws / args.auto_test_root
    extracted_dir = ws / args.extracted_dir
    runtime_dir = ws / args.runtime_dir
    knowledge_index = ws / args.knowledge_index

    spec_id, spec_state = parse_spec_id(config_path)
    toolchain = probe_toolchain(auto_test_root, TOOLCHAIN_SCRIPTS)
    warnings: list[dict] = []
    if spec_id is None:
        # Gate 0 硬失败：spec_id 不可得则产物命名与全链绑定无从建立
        return fail("SPEC_ID_UNAVAILABLE",
                    "spec_id 不可得（唯一来源 = 配置件的顶层 spec_id 键；禁止硬编码/文件名反推）", 2,
                    config=str(config_path), reason=spec_state)
    if not toolchain["ready"]:
        warnings.append({
            "code": "AUTO_TEST_TOOLCHAIN_NOT_READY",
            "message": "auto_test 工具链未就位：capability-api 降级继续（sync_api 校验记 pending）"
                       "；step-capability 记 WARNING 继续（骨架生成不依赖工具链，机器半本就延后）",
            "missing_scripts": toolchain["missing_scripts"],
            "auto_test_root_exists": toolchain["auto_test_root_exists"],
        })
    if not knowledge_index.is_file():
        warnings.append({
            "code": "KNOWLEDGE_INDEX_MISSING",
            "message": "检索索引缺失——SOR 定位回退直接检索",
            "path": str(knowledge_index),
        })
    for label, path in (("raw_dir", raw_dir), ("protocols_dir", protocols_dir),
                        ("parsed_dir", parsed_dir)):
        if not path.is_dir():
            warnings.append({"code": "INPUT_SOURCE_ABSENT", "message": f"{label} 不存在",
                             "path": str(path)})

    scope = {
        "ok": True,
        "generated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "workspace_root": str(ws),
        "spec_id": spec_id,
        "spec_id_source": args.config,
        "asset": args.asset,
        "mapping": args.mapping,
        "rescan": bool(args.rescan),
        "paths": {
            "tp_dir": args.tp_dir,
            "raw_dir": args.raw_dir,
            "protocols_dir": args.protocols_dir,
            "parsed_dir": args.parsed_dir,
            "auto_test_root": args.auto_test_root,
            "extracted_dir": args.extracted_dir,
            "runtime_dir": args.runtime_dir,
            "knowledge_index": args.knowledge_index,
            "config": args.config,
        },
        "toolchain": toolchain,
        "knowledge_index_present": knowledge_index.is_file(),
        "sor_sources": {
            "raw_dir_present": raw_dir.is_dir(),
            "protocols_dir_present": protocols_dir.is_dir(),
            "parsed_dir_present": parsed_dir.is_dir(),
        },
        "warnings": warnings,
        "blockers": [],
        "note": "本步只做前置件判定与作用域登记，不生成任何资产；inventory 作用域下能力手册生成步"
                "由用户裁决是否继续（盘点报告即结论）。",
    }
    out_path = ws / args.out
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(scope, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    scope["scope_file"] = str(out_path)
    scope["warning_count"] = len(warnings)
    scope["pending_count"] = len(toolchain["missing_scripts"])
    return emit(scope, 0)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
