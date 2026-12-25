#!/usr/bin/env python3
"""pc_migrate_check.py — 新项目迁移/接入 pc-verify 六组链路的自检命令.

用途：把 sim-contract.md §5 的"逐组小步验证"前置为一条静态探测命令——
params schema + 六组前置物存在性逐项报告，输出"缺什么"清单。
不做运行时探测（不编译/不起进程）；sim 侧协议实现是否正确仍需逐组实跑。

检查项（按组）：
  cfg   params.yaml 存在 + schema 校验（复用 check_params_compat，含条件必填语义）
  env   pc_env.pull_specs 声明（缺失 → 吃 legacy 布局回退，warn）
  G0    pc_sim 必填字段 + 平台目录 + 构建入口（CMakeLists.txt / Makefile）
  G1    g1_keywords.txt 存在且非空（plan 阶段产物；无则提示先跑 verify plan）
  U     enabled=true 时：screens 非空 + specs_dir 逐屏 json + adapter 存在
        （渲染配方 ui_autotune_screens.yaml 与 fixmaps 仅 warn，不阻塞）
  G2    enabled=true 时：平台目录存在（sim 侧 SIM_SMOKE 协议只能实跑验证，info）
  G3    enabled=true 时：spec_file（相对 platform_dir）存在
  V     enabled=true 时：spec.files 逐文件存在 + themes 声明；
        baseline 缺失不算失败（新项目预期 NO_BASELINE → 绿灯自冻结 SOP，
        见 pc-verify SKILL §6），以 info 报告并指路

退出码:
  0  无 MISS（WARN/INFO 不阻塞）
  1  存在 MISS
  2  用法错误 / params.yaml 不存在

用法:
  python tools/pc-verify/pc_migrate_check.py --project-root <工程根> [--json]
"""

import argparse
import json
import sys
from pathlib import Path

# 同目录复用 check_params_compat 的解析器与 schema（单一源，防双源漂移）
sys.path.insert(0, str(Path(__file__).resolve().parent))
import check_params_compat as _cpc  # noqa: E402


def _r(root: Path, rel: str) -> Path:
    """params 相对路径解析（rel 为空返回 root 占位，由调用方判 MISS）。"""
    return (root / rel).resolve() if rel else root / "<unset>"


def run_checks(root: Path) -> list:
    """返回 [{group, item, status(ok|miss|warn|info), detail}] 列表。"""
    out = []

    def add(group, item, status, detail=""):
        out.append({"group": group, "item": item, "status": status, "detail": detail})

    yaml_path = root / "project" / "params.yaml"
    if not yaml_path.is_file():
        add("cfg", "params.yaml", "miss", str(yaml_path))
        return out
    add("cfg", "params.yaml", "ok", str(yaml_path))

    try:
        cfg = _cpc._parse_yaml_simple(yaml_path)
    except Exception as e:  # noqa: BLE001 — 解析失败整体报 miss
        add("cfg", "YAML 解析", "miss", str(e))
        return out

    # schema + 条件必填语义（与 check_params_compat.main 同口径）
    errors = _cpc._validate_with_stdlib(cfg)
    if not ((cfg.get("pc_sim") or {}).get("verify_scope") or {}).get("dirs"):
        errors.append("pc_sim/verify_scope/dirs 必填缺失")
    pos = cfg.get("pc_pos_gate") or {}
    if pos.get("enabled", False) and not pos.get("screens"):
        errors.append("pc_pos_gate/screens enabled=true 时必填")
    add("cfg", "schema 校验", "ok" if not errors else "miss",
        "; ".join(str(e) for e in errors) if errors else f"{yaml_path} 合法")

    pc_sim = cfg.get("pc_sim") or {}
    pc_env = cfg.get("pc_env") or {}
    pc_visual = cfg.get("pc_visual") or {}

    # ---- env：pc_env.pull_specs ----
    if pc_env.get("pull_specs"):
        add("env", "pc_env.pull_specs", "ok", f"{len(pc_env['pull_specs'])} 项拉取物已声明")
    else:
        add("env", "pc_env.pull_specs", "warn",
            "未声明 → pc-env 走 legacy 布局回退清单，新项目必须按自身 PC twins 布局声明")

    # ---- G0：必填字段 + 平台目录 + 构建入口 ----
    for key in ("exe_name", "search_dirs", "target", "build_dir"):
        if not pc_sim.get(key):
            add("G0", f"pc_sim.{key}", "miss", "4 必改字段之一缺失（init_pc_verify.sh 生成后需填实）")
        else:
            add("G0", f"pc_sim.{key}", "ok")
    platform_dir = pc_sim.get("platform_dir") or ""
    if platform_dir:
        pd = _r(root, platform_dir)
        if pd.is_dir():
            add("G0", f"platform_dir({platform_dir})", "ok", str(pd))
            build_entries = [p.name for p in (pd / "CMakeLists.txt", pd / "Makefile") if p.is_file()]
            add("G0", "构建入口", "ok" if build_entries else "miss",
                f"{pd} 下 {'/'.join(build_entries)}" if build_entries else
                f"{pd} 下无 CMakeLists.txt / Makefile（params.pc_sim.target 指向的构建入口）")
        else:
            add("G0", f"platform_dir({platform_dir})", "miss", f"目录不存在: {pd}")
    else:
        anchor = (cfg.get("project") or {}).get("root_anchor") or ""
        if not anchor:
            add("G0", "root_anchor", "miss", "project.root_anchor 与 pc_sim.platform_dir 均未声明")
        else:
            ap = _r(root, anchor)
            add("G0", f"root_anchor({anchor})", "ok" if ap.is_dir() else "miss",
                "ok" if ap.is_dir() else f"目录不存在: {ap}")

    # ---- G1：g1_keywords.txt ----
    # plan 阶段产物入批次目录；此处探测默认批次目录与 coding-verify-pc 兼容路径
    kw_candidates = [
        root / "project" / "tasks" / "coding-verify-pc" / "g1_keywords.txt",
    ]
    tasks_dir = root / "project" / "tasks"
    if tasks_dir.is_dir():
        kw_candidates += sorted(tasks_dir.glob("coding-*/verify-pc/g1_keywords.txt"))
    kw_hit = next((p for p in kw_candidates if p.is_file() and p.read_text(encoding="utf-8",
                   errors="replace").strip()), None)
    if kw_hit:
        add("G1", "g1_keywords.txt", "ok", str(kw_hit))
    else:
        add("G1", "g1_keywords.txt", "info",
            "未找到非空关键词文件——正常：由 verify plan 阶段派生（勿手抄其它项目日志行）")

    # ---- U：位置门禁资产 ----
    if pos.get("enabled", False):
        screens = pos.get("screens") or []
        specs_dir = _r(root, pos.get("specs_dir") or "")
        if screens:
            add("U", "screens 声明", "ok", f"{len(screens)} 屏")
            for sc in screens:
                sp = specs_dir / f"{sc}.json"
                add("U", f"spec {sc}", "ok" if sp.is_file() else "miss",
                    "ok" if sp.is_file() else f"缺 {sp}（须源于 UI/UE 设计坐标，sim-contract §2.1）")
        else:
            add("U", "screens 声明", "miss", "enabled=true 但 screens 为空")
        adapter = _r(root, pos.get("adapter") or "")
        add("U", "adapter", "ok" if adapter.is_file() else "miss",
            "ok" if adapter.is_file() else f"缺 {adapter}（项目侧须实现 autotune_* 接口）")
        recipe = _r(root, platform_dir or "pc_sim") / "scripts" / "ui_autotune_screens.yaml"
        add("U", "渲染配方", "warn" if not recipe.is_file() else "ok",
            "ok" if recipe.is_file() else f"未见 {recipe}（逐屏 env+steps 序列）")
        fixmaps = _r(root, "project/posgate/fixmaps")
        add("U", "fixmaps 目录", "warn" if not fixmaps.is_dir() else "ok",
            "ok" if fixmaps.is_dir() else "缺 project/posgate/fixmaps/（SHIFTED 自动修复时才需要）")
    else:
        add("U", "pc_pos_gate.enabled", "info", "false/缺省 → U 组跳过（G2/G3/V 不受其前置门控）")

    # ---- G2/G3：func_suites ----
    suites = pc_sim.get("func_suites") or {}
    pd_root = _r(root, platform_dir) if platform_dir else root
    for mode, group in (("smoke", "G2"), ("inject_assert", "G3")):
        sc = suites.get(mode) or {}
        if str(sc.get("enabled", "false")).lower() in ("true", "yes", "1"):
            add(group, "enabled", "ok")
            add(group, "sim 侧协议", "info",
                "SIM_SMOKE/SIM_INJECT_ASSERT 环境变量 + 退出码 + JSON 行输出为运行时契约，"
                "静态探测无法验证——按 sim-contract.md §1 实现后逐组实跑")
            if group == "G3":
                sf = sc.get("spec_file") or ""
                sfp = _r(pd_root, sf)
                add("G3", f"spec_file({sf})", "ok" if sfp.is_file() else "miss",
                    "ok" if sfp.is_file() else f"缺 {sfp}（相对 platform_dir）")
        else:
            add(group, "enabled", "info", "false/缺省 → 跳过（报告标 n/a）")

    # ---- V：像素断言资产 ----
    if str(pc_visual.get("enabled", "false")).lower() in ("true", "yes", "1"):
        add("V", "enabled", "ok")
        spec_files = ((pc_visual.get("spec") or {}).get("files")) or []
        if not spec_files:
            add("V", "pc_visual.spec.files", "miss", "enabled=true 但未声明 spec 文件")
        for sf in spec_files:
            sfp = _r(root, sf)
            add("V", f"spec {sf}", "ok" if sfp.is_file() else "miss",
                "ok" if sfp.is_file() else f"缺 {sfp}（bbox 从 posgate 派生，色值按设计补 expect）")
        themes = pc_visual.get("themes") or ["default"]
        add("V", "themes 声明", "ok", f"{len(themes)} 主题：{', '.join(map(str, themes))}")
        bdir = _r(root, pc_visual.get("baseline_dir") or "")
        manifest = bdir / "baseline_manifest.json"
        if manifest.is_file():
            add("V", "baseline manifest", "ok", str(manifest))
        else:
            add("V", "baseline", "info",
                "无冻结基线（新项目预期 NO_BASELINE）→ 功能链全绿后走「绿灯自冻结」SOP："
                "cp 快照入 baseline_dir + --refresh-manifest-sha（pc-verify SKILL §6）")
        if platform_dir:
            snap = _r(root, platform_dir) / (pc_visual.get("snapshot_dir") or "")
            add("V", "snapshot_dir", "info",
                f"{snap}（由 pc_snapshot_run.py 现产；Windows 主机须 --wsl <发行版>）")
    else:
        add("V", "pc_visual.enabled", "info", "false/缺省 → 跳过（报告标 n/a）")

    return out


def main() -> int:
    ap = argparse.ArgumentParser(
        description="新项目迁移/接入 pc-verify 六组链路的静态自检（params + 前置物存在性）")
    ap.add_argument("--project-root", help="工程根（默认向上探测含 project/ 的目录）")
    ap.add_argument("--json", action="store_true", help="JSON 输出（供编排器消费）")
    args = ap.parse_args()

    root = (Path(args.project_root).resolve() if args.project_root
            else _cpc.find_project_root())
    results = run_checks(Path(root))

    miss = [r for r in results if r["status"] == "miss"]
    warn = [r for r in results if r["status"] == "warn"]

    if args.json:
        print(json.dumps({"project_root": str(root),
                          "summary": {"ok": sum(1 for r in results if r["status"] == "ok"),
                                      "miss": len(miss), "warn": len(warn),
                                      "info": sum(1 for r in results if r["status"] == "info")},
                          "checks": results}, ensure_ascii=False, indent=2))
        return 1 if miss else 0

    icons = {"ok": "✓", "miss": "✗", "warn": "⚠", "info": "ℹ"}
    cur = None
    for r in results:
        if r["group"] != cur:
            cur = r["group"]
            print(f"\n[{cur}]")
        line = f"  {icons[r['status']]} {r['item']}"
        if r["detail"] and r["status"] != "ok":
            line += f" — {r['detail']}"
        elif r["detail"] and r["status"] == "ok":
            line += f" — {r['detail']}"
        print(line)
    print(f"\n[pc_migrate_check] {root}")
    print(f"  ok={sum(1 for r in results if r['status'] == 'ok')} "
          f"miss={len(miss)} warn={len(warn)} "
          f"info={sum(1 for r in results if r['status'] == 'info')}")
    if miss:
        print("  结论：存在缺项（上述 ✗）；补齐后重跑本命令，再按 sim-contract.md §5 逐组实跑")
        return 1
    print("  结论：静态前置物齐备；sim 侧协议正确性需逐组实跑验证（G0 → G1/S1 → U → G2 → G3 → V）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
