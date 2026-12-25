#!/usr/bin/env python3
"""PC Twins 环境基线管理 — 记录、对比、还原、清理。

用法:
  pc_env_manager.py baseline-save  --baseline <file> [--project-root <dir>]
  pc_env_manager.py baseline-diff  --before <file> --after <file>
  pc_env_manager.py revert         --diff <file> [--project-root <dir>] [--dry-run]
  pc_env_manager.py cleanup        --baseline <file> --diff <file> [--pid-file <file>]
"""

import argparse
import os
import shutil
import subprocess
import sys
import json

# ---- 清单来源（可移植性改造 2026-09-07）----
# 项目架构不同 → 拉取清单必然不同，因此清单从 params.yaml `pc_env.pull_specs` 读，
# 本文件不再硬编码任何项目路径。新项目在 params.yaml 声明自己的清单即可接入 pc-env。
# 下方 _LEGACY_PULL_SPECS 仅为存量 示例项目 项目在 params.yaml 补键前的过渡兜底：
# 使用时会打 warning 提示迁移（stdout JSON `spec_source: "legacy_fallback"`），新项目禁止依赖。
#
# spec 字段：path（相对工程根，`/` 结尾=目录）、platform（"win"|"linux"|"all"）、
#            kind（"pull" 普通拉取物，还原=checkout HEAD（HEAD 无则物理删除）；
#                  "patch" 业务补丁文件，还原=checkout HEAD（恢复主干版本，不删除））
_LEGACY_PULL_SPECS = [
    {"path": "al/win/",                       "platform": "win",   "kind": "pull"},
    {"path": "al/api/",                       "platform": "win",   "kind": "pull"},
    {"path": "letter-shell/",                 "platform": "win",   "kind": "pull"},
    {"path": "common/fw/fw_main.c",           "platform": "win",   "kind": "pull"},
    {"path": "build.py",                      "platform": "win",   "kind": "pull"},
    {"path": "scripts/preflight-win-host.py", "platform": "win",   "kind": "pull"},
    {"path": "scripts/install-win-deps.py",   "platform": "win",   "kind": "pull"},
    {"path": "docs/Windows构建依赖清单.md",   "platform": "win",   "kind": "pull"},
    {"path": ".gitignore",                    "platform": "win",   "kind": "pull"},
    {"path": "al/linux/",                     "platform": "linux", "kind": "pull"},
    {"path": "scripts/preflight-linux-host.sh","platform": "linux","kind": "pull"},
    {"path": "Makefile",                      "platform": "all",   "kind": "pull"},
    {"path": "config/build.mk",               "platform": "all",   "kind": "pull"},
    {"path": "common/system/sys_ntp.c",       "platform": "win",   "kind": "patch"},
    {"path": "features/net/net_tcp.c",     "platform": "win",   "kind": "patch"},
]


def _find_params_file(proj):
    """从 proj 逐级向上找 project/params.yaml（工作区根约定）。

    兼容两种布局：params 在 <proj>/project/（旧布局，app_src 即工作区根）与
    params 在工作区根 project/、app_src 在 project/source/ 下。
    --project-root 语义保持"git 拉取仓根（app_src）"，params 靠探测命中工作区根。
    """
    cur = os.path.abspath(proj)
    while True:
        cand = os.path.join(cur, "project", "params.yaml")
        if os.path.isfile(cand):
            return cand
        parent = os.path.dirname(cur)
        if parent == cur:
            return None
        cur = parent


def load_pull_specs(proj):
    """从 proj 向上探测 project/params.yaml 读 pc_env.pull_specs；缺位回退 legacy 清单。

    返回 (specs, spec_source)，spec_source ∈ {"params", "legacy_fallback"}。
    显式空清单（`pull_specs: []` 内联 / `pull_specs:` 块式零项）合法——返回
    ([], "params")，含义"平台层自包含、无可拉取"，不回退 legacy（回退仅限未声明）。
    行解析（不依赖 PyYAML），与 pc_smoke_run._load_params 同口径：冒号 + 行尾内联
    `{k: v, ...}` 或列表项 `- {path: ..., platform: ..., kind: ...}`。
    """
    def _fallback(reason: str):
        print(f"[pc_env] ⚠ {reason}，回退 legacy 专用清单——新项目必须声明 "
              "pc_env.pull_specs（init_pc_verify.sh 可生成骨架），禁止依赖回退值",
              file=sys.stderr)
        return _LEGACY_PULL_SPECS, "legacy_fallback"

    path = _find_params_file(proj)
    if path is None:
        return _fallback(f"params.yaml 不可读（{os.path.abspath(proj)} 起向上无 project/params.yaml）")
    try:
        with open(path, encoding="utf-8") as f:
            text = f.read()
    except OSError:
        return _fallback(f"params.yaml 不可读: {path}")

    # 定位 pc_env: 节下的 pull_specs: 列表（二级缩进 key + 三级缩进列表项）
    in_pc_env = False
    in_pull_specs = False
    pull_specs_declared = False
    specs = []
    spec_re = None
    import re
    item_re = re.compile(
        r'^\s*-\s*\{? *path:\s*(?P<path>[^,}]+),\s*'
        r'platform:\s*(?P<platform>[^,}]+),\s*'
        r'kind:\s*(?P<kind>[^,}]+)\s*\}?\s*(?:#.*)?$')
    for line in text.splitlines():
        stripped = line.rstrip()
        m = re.match(r'^(\S[^:]*):\s*(?:#.*)?$', stripped)
        top = re.match(r'^([A-Za-z_][A-Za-z0-9_]*):\s*(?:#.*)?$', stripped)
        if top:
            in_pc_env = (top.group(1) == "pc_env")
            in_pull_specs = False
            continue
        if in_pc_env:
            if re.match(r'^\s{2}pull_specs:\s*\[\]\s*(?:#.*)?$', stripped):
                return [], "params"          # 内联显式空：平台层自包含，无可拉取
            if re.match(r'^\s{2}pull_specs:\s*(?:#.*)?$', stripped):
                in_pull_specs = True
                pull_specs_declared = True
                continue
            if in_pull_specs:
                if re.match(r'^\S', stripped):          # 顶层键 → 节结束
                    in_pc_env = False
                    in_pull_specs = False
                    continue
                mi = item_re.match(stripped)
                if mi:
                    specs.append({
                        "path": mi.group("path").strip().strip('"\''),
                        "platform": mi.group("platform").strip().strip('"\''),
                        "kind": mi.group("kind").strip().strip('"\''),
                    })
    if specs:
        return specs, "params"
    if pull_specs_declared:
        return [], "params"                  # 块式显式空（键下零列表项）
    return _fallback("pc_env.pull_specs 未声明")


# 兼容旧名：模块级调用点已全部改为经 load_pull_specs 取清单
PULL_SPECS = None


def specs_for_platform(platform, specs=None):
    """返回该平台需拉取的 spec（含 platform=='all'）；specs 缺省时用 legacy。"""
    if specs is None:
        specs = _LEGACY_PULL_SPECS
    return [s for s in specs if s["platform"] in (platform, "all")]


def baseline_paths(platform, specs=None):
    """baseline-save 用的去重排序路径集。"""
    return sorted({s["path"] for s in specs_for_platform(platform, specs)})


def is_patch_path(path, specs):
    """该路径是否业务补丁（还原策略 = checkout HEAD，不删除）。"""
    return any(s["path"] == path and s["kind"] == "patch" for s in specs)


def run(cmd, cwd=None):
    """执行命令，cmd 为 list[str]（shell=False，跨平台一致）。
    不接受 str（避免 shlex 对 Windows 路径反斜杠的转义陷阱）。ISSUE-COMP-002"""
    if isinstance(cmd, str):
        raise TypeError("run() 只接受 list[str]；旧 str 调用须显式改造为 list")
    return subprocess.run(cmd, shell=False, capture_output=True, text=True,
                          encoding='utf-8', errors='replace', cwd=cwd)


def cmd_baseline_save(args):
    """记录当前 git 跟踪的 PC 相关文件列表。"""
    proj = args.project_root or os.getcwd()
    specs, spec_source = load_pull_specs(proj)
    os.makedirs(os.path.dirname(args.baseline) or ".", exist_ok=True)

    all_files = []
    for path in baseline_paths(args.platform, specs):
        r = run(['git', 'ls-files', '--', path], cwd=proj)
        if r.stdout.strip():
            all_files.extend(r.stdout.strip().splitlines())

    all_files = sorted(set(all_files))
    with open(args.baseline, "w", encoding="utf-8") as f:
        f.write("\n".join(all_files) + "\n")

    print(json.dumps({"status": "ok", "file_count": len(all_files),
                      "spec_source": spec_source,
                      "baseline": args.baseline}))
    return 0


def cmd_baseline_diff(args):
    """对比拉取前后基线，输出新增文件列表（拉取引入的）。"""
    def read_lines(p):
        if not os.path.exists(p):
            return set()
        with open(p, encoding="utf-8") as f:
            return set(line.strip() for line in f if line.strip())

    before = read_lines(args.before)
    after = read_lines(args.after)

    # 拉取前不存在、拉取后存在的 → 需要还原的
    added = sorted(after - before)
    # 拉取前就存在 → 不需要还原（当前分支本就有的）
    pre_existing = sorted(before & after)
    # 拉取前存在但拉取后消失 → 被删除的（罕见，记录）
    removed = sorted(before - after)

    result = {
        "added": added,
        "pre_existing": pre_existing,
        "removed": removed,
        "added_count": len(added),
        "pre_existing_count": len(pre_existing),
        "removed_count": len(removed),
    }
    print(json.dumps(result, ensure_ascii=False))
    return 0


def cmd_revert(args):
    """还原拉取引入的文件。

    两种模式：
    - ``--platform <win|linux>``（推荐）：对拉取清单（params.yaml `pc_env.pull_specs`，
      缺位回退 legacy 内置清单）全量还原——业务文件
      ``git checkout HEAD``，setup 新增的未跟踪文件/目录物理删除。不依赖 baseline-diff，
      规避"业务分支已跟踪 PC twins 文件 → diff added=0 → 漏还原"的设计缺陷
      （setup 仅覆盖内容时 baseline 只记路径检测不到内容变化）。
    - ``--diff <file>``（兼容旧路径）：仅还原 ``diff.added`` 列表。
    """
    proj = args.project_root or os.getcwd()
    specs, spec_source = load_pull_specs(proj)

    # 模式 1：platform 全量还原（推荐，不依赖 baseline-diff）
    if getattr(args, "platform", None):
        reverted, failed, warn_patches = [], [], []
        for spec in specs_for_platform(args.platform, specs):
            fpath = spec["path"]
            if is_patch_path(fpath, specs):
                warn_patches.append(fpath)
            r = run(['git', 'checkout', 'HEAD', '--', fpath], cwd=proj)
            if r.returncode == 0:
                reverted.append({"file": fpath, "action": "git-checkout-HEAD", "kind": spec["kind"]})
                continue
            # HEAD 无此路径 = setup 新增的未跟踪文件/目录 → 物理删除（跨平台）
            abs_path = os.path.join(proj, fpath)
            if os.path.isdir(abs_path):
                shutil.rmtree(abs_path, ignore_errors=True)
                reverted.append({"file": fpath, "action": "rmtree"})
            elif os.path.exists(abs_path):
                try:
                    os.remove(abs_path)
                    reverted.append({"file": fpath, "action": "os-remove"})
                except OSError as e:
                    failed.append({"file": fpath, "error": str(e)})
            else:
                reverted.append({"file": fpath, "action": "already-gone"})
        result = {"status": "ok" if not failed else "partial", "mode": "platform",
                  "platform": args.platform, "spec_source": spec_source,
                  "reverted": reverted,
                  "reverted_count": len(reverted), "failed": failed, "warn_patches": warn_patches}
        print(json.dumps(result, ensure_ascii=False))
        if warn_patches:
            print(f"WARNING: 以下业务补丁文件已还原为 HEAD 版本，请人工检查: {', '.join(warn_patches)}",
                  file=sys.stderr)
        return 0 if not failed else 1

    # 模式 2：diff 兼容（旧路径）
    if not args.diff or not os.path.exists(args.diff):
        print(json.dumps({"status": "error",
                          "reason": "revert 需要 --platform <win|linux> 或存在的 --diff <file>"}))
        return 1

    with open(args.diff, encoding="utf-8") as f:
        diff = json.load(f)

    added = diff.get("added", [])
    reverted = []
    skipped = []
    failed = []
    warn_patches = []

    for fpath in added:
        # 业务补丁文件 — 特殊处理：还原为 HEAD 版本（放弃 PC 兼容补丁）
        if is_patch_path(fpath, specs):
            warn_patches.append(fpath)
            if args.dry_run:
                skipped.append({"file": fpath, "reason": "business_patch_would_revert"})
            else:
                r = run(['git', 'checkout', 'HEAD', '--', fpath], cwd=proj)
                if r.returncode == 0:
                    reverted.append({"file": fpath, "note": "业务补丁已还原为 HEAD 版本"})
                else:
                    failed.append({"file": fpath, "error": r.stderr.strip()})
            continue

        if args.dry_run:
            skipped.append({"file": fpath, "reason": "dry_run"})
            continue

        # 尝试 git checkout 还原，失败则用 os.remove 物理删除（跨平台，无 Git Bash 依赖）
        r = run(['git', 'checkout', 'HEAD', '--', fpath], cwd=proj)
        if r.returncode == 0:
            reverted.append({"file": fpath, "action": "git-checkout"})
        else:
            abs_path = os.path.join(proj, fpath)
            try:
                os.remove(abs_path)
                reverted.append({"file": fpath, "action": "os-remove"})
            except OSError as e:
                failed.append({"file": fpath, "error": f"checkout: {r.stderr.strip()}; os.remove: {e}"})

    result = {
        "status": "ok" if not failed else "partial",
        "reverted": reverted,
        "reverted_count": len(reverted),
        "skipped": skipped,
        "failed": failed,
        "warn_patches": warn_patches,
    }
    print(json.dumps(result, ensure_ascii=False))
    if warn_patches:
        print(f"WARNING: 以下业务补丁文件已还原为 HEAD 版本，请人工检查: {', '.join(warn_patches)}",
              file=sys.stderr)
    return 0 if not failed else 1


def cmd_cleanup(args):
    """清理临时基线文件和 PID 文件。"""
    removed = []
    for f in [args.baseline, args.diff, args.pid_file]:
        if f and os.path.exists(f):
            os.remove(f)
            removed.append(f)

    print(json.dumps({"status": "ok", "removed": removed}))
    return 0


def _resolve_source(platform, proj):
    """本地分支优先，否则 origin/ 远程分支。"""
    branch = f"develop/platform/{platform}"
    if run(['git', 'show-ref', '--verify', '--quiet', f'refs/heads/{branch}'], cwd=proj).returncode == 0:
        return branch
    if run(['git', 'show-ref', '--verify', '--quiet', f'refs/remotes/origin/{branch}'], cwd=proj).returncode == 0:
        return f"origin/{branch}"
    return None


def cmd_setup(args):
    proj = args.project_root or os.getcwd()
    specs, spec_source = load_pull_specs(proj)
    if spec_source == "params" and not specs:
        # 显式空清单（pull_specs: []）：平台层自包含工程，无需平台分支与拉取
        print(json.dumps({"status": "ok", "source": None, "spec_source": spec_source,
                          "pulled": [], "failed": [],
                          "note": "pc_env.pull_specs 显式为空（平台层自包含），无可拉取"},
                         ensure_ascii=False))
        return 0
    source = _resolve_source(args.platform, proj)
    if source is None:
        print(json.dumps({"status": "error",
                          "reason": f"分支 develop/platform/{args.platform} 本地与 origin 均不存在"}))
        return 1
    pulled, failed = [], []
    for spec in specs_for_platform(args.platform, specs):
        r = run(['git', 'checkout', source, '--', spec["path"]], cwd=proj)
        (pulled if r.returncode == 0 else failed).append(
            {"path": spec["path"], **({} if r.returncode == 0 else {"error": r.stderr.strip()})})
        # ISSUE-COMP-006: 拉入后立即 unstage，降低 fix loop 误 commit 风险。
        # PC 新增文件(HEAD 无)→回未跟踪被 .gitignore 忽略；业务原有文件→回 M(需 pathspec commit 约束,见 SKILL.md)。
        run(['git', 'reset', '-q', '--', spec["path"]], cwd=proj)
    print(json.dumps({"status": "ok" if not failed else "partial",
                      "source": source, "spec_source": spec_source,
                      "pulled": pulled, "failed": failed}, ensure_ascii=False))
    return 0 if not failed else 1


def main():
    parser = argparse.ArgumentParser(description="PC Twins 环境基线管理")
    sub = parser.add_subparsers(dest="command")

    p_save = sub.add_parser("baseline-save")
    p_save.add_argument("--baseline", required=True)
    p_save.add_argument("--project-root")
    p_save.add_argument("--platform", default="win")

    p_diff = sub.add_parser("baseline-diff")
    p_diff.add_argument("--before", required=True)
    p_diff.add_argument("--after", required=True)

    p_revert = sub.add_parser("revert")
    p_revert.add_argument("--diff", required=False)
    p_revert.add_argument("--platform", default=None,
                          help="全量还原模式：win|linux（推荐，对拉取清单全量 checkout HEAD+删新增；清单=params.yaml pc_env.pull_specs，缺位回退内置）")
    p_revert.add_argument("--project-root")
    p_revert.add_argument("--dry-run", action="store_true")

    p_clean = sub.add_parser("cleanup")
    p_clean.add_argument("--baseline")
    p_clean.add_argument("--diff")
    p_clean.add_argument("--pid-file")

    p_setup = sub.add_parser("setup")
    p_setup.add_argument("--platform", default="win")
    p_setup.add_argument("--project-root")

    args = parser.parse_args()
    if not args.command:
        parser.print_help()
        return 1

    handlers = {
        "baseline-save": cmd_baseline_save,
        "baseline-diff": cmd_baseline_diff,
        "revert": cmd_revert,
        "cleanup": cmd_cleanup,
        "setup": cmd_setup,
    }
    return handlers[args.command](args)


if __name__ == "__main__":
    sys.exit(main())
