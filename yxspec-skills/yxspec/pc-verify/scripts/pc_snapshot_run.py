#!/usr/bin/env python3
"""pc_snapshot_run.py — V 像素断言的快照产制入口（scenes × themes 批跑产图）

背景（2026-09-07 链路缺口收敛）：pc_visual_check.py 只做比对不产图；run skill 步骤 3d-0
调本脚本按场景×主题批跑 sim 产图，归档为消费端命名约定后供 V 组使用。
此前该层不存在（示例项目 的 <exe>__<scene>__<n>.ppm 为历史人工产物，生产者缺失）。

产图机制（复用既有能力，不重写渲染导航）：
  逐场景调项目侧 ui-autotune 适配器（params.yaml pc_pos_gate.adapter，默认
  pc_sim/scripts/ui_autotune_adapter.sh）的 autotune_snapshot <screen> <out.ppm>——
  配方来自 pc_sim/scripts/ui_autotune_screens.yaml（每屏 env + steps 注入序列），
  适配器负责起 sim / 导航到目标屏 / SIM_SHOT_ON_INJECT 抓帧。

主题维度（如实降级）：
  sim 若提供主题切换入口（如 SIM_THEME 环境变量，经 --theme-env 指定键名），逐主题
  透传入适配器环境重跑；项目未实现主题入口时（示例项目 现状），非首主题自动 SKIP 并在
  结果中如实标注 theme_entry=absent —— 禁止假跑（同一套 default 图复制改名冒充多主题）。

归档命名（消费端 pc_visual_check._find_snapshot 契约）：
  <out_dir>/<theme>/<exe_name>__<scene>__<n>.ppm   （exe_name 取 params.yaml pc_sim.exe_name）

用法（run skill 步骤 3d-0 / 手动重建基线均走此入口）：
  python3 pc_snapshot_run.py --project-root <app_src> \
      --scenes-dir project/scenes --themes default theme_1 theme_2 \
      --out-dir pc_verify_out/snap [--only-scene cast] [--theme-env SIM_THEME] [--json]

退出码：0=全部成功；1=部分场景失败（失败清单见 JSON，对应 V 断言按 NO_BASELINE 处理）；
        2=配置错误（sim exe / 适配器 / 配方缺失）。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except (AttributeError, ValueError):
        pass


def find_project_root(start: Path) -> Path:
    """向上探测含 project/ 的工程根（与 pc_smoke_run 同策略）。"""
    d = start.resolve()
    for _ in range(6):
        if (d / "project").is_dir():
            return d
        if d.parent == d:
            break
        d = d.parent
    return Path.cwd()


def load_params(proj: Path) -> dict:
    """读 project/params.yaml 的 pc_sim 键（行解析子集，不依赖 PyYAML）。"""
    path = proj / "project" / "params.yaml"
    out: dict = {}
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return out
    in_sim = False
    for line in text.splitlines():
        s = line.split("#", 1)[0].rstrip()
        top = re.match(r"^([A-Za-z_][A-Za-z0-9_]*):\s*$", s)
        if top:
            in_sim = (top.group(1) == "pc_sim")
            continue
        if not in_sim:
            continue
        m = re.match(r"^\s{2}([a-z_]+):\s*(.*)$", s)
        if m:
            v = m.group(2).strip().strip('"').strip("'")
            if v:
                out[m.group(1)] = v
    return out


def scene_ids(scenes_dir: Path, only: str | None) -> list[str]:
    """scenes 目录 → scene_id 清单（yaml 顶层 scene_id 优先，缺省取文件名去后缀）。"""
    ids = []
    for f in sorted(scenes_dir.glob("*.yaml")):
        if f.name.startswith("_"):
            continue
        sid = None
        try:
            for line in f.read_text(encoding="utf-8", errors="replace").splitlines():
                m = re.match(r"^scene_id:\s*(\S+)\s*(?:#.*)?$", line.strip())
                if m:
                    sid = m.group(1)
                    break
        except OSError:
            continue
        ids.append(sid or f.stem)
    if only:
        ids = [i for i in ids if i == only]
    return ids


def _is_windows() -> bool:
    return os.name == "nt"


def adapter_snapshot(adapter: str, work_root: Path, screen: str, out_ppm: Path,
                     extra_env: dict, timeout_s: int, wsl_distro: str | None,
                     work_root_wsl: str) -> tuple[int, str]:
    """调适配器 autotune_snapshot 产一张图。返回 (rc, stderr_tail)。

    适配器是 source 型函数库（ui_pos_loop.sh 同款用法）：bash -c 内 source 后调
    autotune_snapshot <screen> <out>。
    - Windows 主机：必须经 `wsl -d <distro>` 调 WSL bash（Git Bash 无 /mnt 语义、
      跑不了 sim ELF——本轮实跑踩坑）。adapter/work_root 路径须转 /mnt/<盘>/ 形态。
    - Linux 主机：直接 bash。
    产物存在性由调用方双重校验。
    """
    env = os.environ.copy()
    env.update(extra_env)
    # 2026-09-08 修两处实跑 bug：
    # ① wsl.exe 传参会撕裂嵌套引号（"$(dirname "x")" → unexpected EOF）——改单层引号；
    # ② out_ppm 是相对 work_root 的路径而 cwd=None——适配器 WORK_ROOT/SHOTS_DIR 依赖
    #   cwd 推导，须显式 cd 并把 out 绝对化（/ 拼接，WSL 侧路径）。
    out_abs = out_ppm if os.path.isabs(str(out_ppm)) else f"{work_root_wsl}/{out_ppm}".replace("//", "/")
    out_dir = out_abs.rsplit("/", 1)[0] or "/"
    script = (
        f'set -e; cd "{work_root_wsl}"; . "{adapter}"; '
        f'mkdir -p "{out_dir}"; '
        f'autotune_snapshot "{screen}" "{out_abs}"'
    )
    if _is_windows():
        if not wsl_distro:
            return 5, "Windows 主机须指定 --wsl <发行版>（适配器需 WSL bash；Git Bash 不可用）"
        cmd = ["wsl", "-d", wsl_distro, "--", "bash", "-c", script]
        cwd = None                       # wsl.exe 的 cwd 语义不可靠，路径已在 script 内绝对化
    else:
        cmd = ["bash", "-c", script]
        cwd = str(work_root)
    r = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True,
                       encoding="utf-8", errors="replace", timeout=timeout_s)
    # 产物校验：out_ppm 是相对 work_root 的 str（两侧通用），由调用方按 staging 实体校验
    if r.returncode != 0:
        tail = (r.stderr or "").strip().splitlines()[-3:]
        return r.returncode, " | ".join(tail)
    return 0, ""
    tail = (r.stderr or "").strip().splitlines()[-3:]
    return r.returncode, " | ".join(tail)


def to_wsl_path(p: Path) -> str:
    """Windows 盘符路径 → /mnt/<盘>/... （WSL 侧 bash 用）。"""
    s = str(p).replace("\\", "/")
    m = re.match(r"^([A-Za-z]):/(.*)$", s)
    if m:
        return f"/mnt/{m.group(1).lower()}/{m.group(2)}"
    return s


def main() -> int:
    ap = argparse.ArgumentParser(description="V 快照产制入口：scenes × themes 批跑产图归档")
    ap.add_argument("--project-root", help="工程根（默认向上探测含 project/ 的目录）")
    ap.add_argument("--scenes-dir", default="project/scenes", help="场景目录（相对工程根）")
    ap.add_argument("--themes", nargs="+", default=["default"], help="主题列表（笛卡尔覆盖）")
    ap.add_argument("--out-dir", default="pc_verify_out/snap", help="快照输出根（相对工程根；按主题建子目录）")
    ap.add_argument("--only-scene", help="只跑指定场景（子集诊断）")
    ap.add_argument("--theme-env", default=None,
                    help="主题切换环境变量名（如 SIM_THEME）；缺省=项目无主题入口，非首主题 SKIP")
    ap.add_argument("--adapter", help="ui-autotune 适配器路径（默认 params pc_pos_gate.adapter 或 pc_sim/scripts/ui_autotune_adapter.sh）")
    ap.add_argument("--wsl", default=None,
                    help="Windows 主机必填：WSL 发行版名（适配器/sim 需 WSL bash；Git Bash 不可用）。Linux 主机忽略")
    ap.add_argument("--timeout-per-scene", type=int, default=180, help="单场景产图超时秒（默认 180）")
    ap.add_argument("--frames", type=int, default=1, help="每场景产图帧数 n（flash 断言需 >1 时配合 sim 侧连拍）")
    ap.add_argument("--json", action="store_true", help="stdout 输出 JSON")
    ap.add_argument("--out", help="结果 JSON 落盘路径")
    args = ap.parse_args()

    proj = Path(args.project_root).resolve() if args.project_root else find_project_root(Path(__file__))
    params = load_params(proj)
    exe_name = params.get("exe_name", "sim")
    adapter = args.adapter or proj / "pc_sim" / "scripts" / "ui_autotune_adapter.sh"
    adapter = Path(adapter)
    work_root = proj / "pc_sim"
    scenes_dir = proj / args.scenes_dir
    out_root = proj / args.out_dir

    result: dict = {
        "tool": "pc_snapshot_run", "project_root": str(proj),
        "scenes_dir": str(scenes_dir), "out_dir": str(out_root),
        "exe_name": exe_name, "themes": args.themes,
        "theme_entry": "env:" + args.theme_env if args.theme_env else "absent",
        "scenes": [], "summary": {},
    }

    # 配置预检（rc=2 快速失败）
    if not adapter.is_file():
        result.update(status="config_error", reason=f"适配器不存在: {adapter}")
        print(json.dumps(result, ensure_ascii=False, indent=1))
        return 2
    recipe_yaml = work_root / "scripts" / "ui_autotune_screens.yaml"
    if not recipe_yaml.is_file():
        result.update(status="config_error", reason=f"渲染配方不存在: {recipe_yaml}")
        print(json.dumps(result, ensure_ascii=False, indent=1))
        return 2

    scenes = scene_ids(scenes_dir, args.only_scene)
    if not scenes:
        result.update(status="config_error", reason=f"无场景可跑: {scenes_dir}")
        print(json.dumps(result, ensure_ascii=False, indent=1))
        return 2

    failed: list[dict] = []
    done = 0
    skipped_theme = 0
    for theme in args.themes:
        theme_dir = out_root / theme
        if args.themes.index(theme) > 0 and not args.theme_env:
            # 无主题切换入口：非首主题如实 SKIP（禁止复制 default 图冒充）
            skipped_theme += len(scenes)
            for sc in scenes:
                result["scenes"].append({"scene": sc, "theme": theme,
                                         "result": "skipped_no_theme_entry"})
            continue
        theme_dir.mkdir(parents=True, exist_ok=True)
        extra_env = {args.theme_env: theme} if args.theme_env else {}
        # Windows 主机：bash 内路径全部转 /mnt/ 形态（工作根 + 适配器）
        work_root_wsl = to_wsl_path(work_root)
        adapter_wsl = to_wsl_path(adapter)
        for sc in scenes:
            ok_all_frames = True
            last_err = ""
            for n in range(1, args.frames + 1):
                final_ppm = theme_dir / f"{exe_name}__{sc}__{n}.ppm"
                # adapter 在 bash（可能 WSL）内跑：产物先落 work_root 下 staging
                # （bash 侧相对路径，最稳），归档移动由 python 侧完成
                staging = work_root / "snap_staging"
                staging.mkdir(parents=True, exist_ok=True)
                stage_ppm = staging / f"{exe_name}__{sc}__{n}.ppm"
                stage_rel = os.path.relpath(stage_ppm, work_root)
                try:
                    rc, err = adapter_snapshot(adapter_wsl, work_root_wsl, sc, stage_rel,
                                               extra_env, args.timeout_per_scene,
                                               args.wsl, work_root_wsl)
                except subprocess.TimeoutExpired:
                    rc, err = 4, f"超时（>{args.timeout_per_scene}s）"
                if rc != 0 or not stage_ppm.exists() or stage_ppm.stat().st_size == 0:
                    ok_all_frames = False
                    last_err = err or f"rc={rc}"
                    if stage_ppm.exists() and stage_ppm.stat().st_size == 0:
                        stage_ppm.unlink()
                    if final_ppm.exists():
                        final_ppm.unlink()
                    break
                # staging → 归档（python 侧移动，路径形态无跨系统问题）
                shutil.move(str(stage_ppm), str(final_ppm))
            entry = {"scene": sc, "theme": theme,
                     "result": "ok" if ok_all_frames else "failed",
                     **({} if ok_all_frames else {"error": last_err}),
                     "file": final_ppm.name if ok_all_frames else None}
            result["scenes"].append(entry)
            if ok_all_frames:
                done += 1
            else:
                failed.append(entry)

    result["summary"] = {
        "total": len(scenes) * len(args.themes),
        "produced": done,
        "failed": len(failed),
        "skipped_no_theme_entry": skipped_theme,
    }
    result["status"] = "ok" if not failed else "partial"
    if args.out:
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        Path(args.out).write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=1))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
