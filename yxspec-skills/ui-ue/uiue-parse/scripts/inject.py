#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""inject（M19 渲染期动态生成）—— 固化 uiue-parse 的 11 步拓扑序列，纯发纸机。

本文件由 core/scripts/render.py 的 gen_inject() 从 step-flow.yaml 拓扑生成，勿手改。
重新生成：python3 core/scripts/render.py uiue-parse --emit-skill
运行时仅 stdlib；读各 step cell 的 SKILL.md/rendered.md（--emit-steps 产物）发纸，
标准包模式（结构探测：__file__ 向上有 steps/ + scripts/，core/scripts/pack.py 产物）改读
steps/<name>.md，游标/遥测落 YXSPEC_WORKSPACE（缺省 cwd）——包本体只读可搬迁、零标记文件。
不做任何 pre/post/产物校验（门控由 step 自己在 SKILL 首尾自判）。
游标策略：发纸成功才写游标（产物缺失不推进，--next 重试不跳步）；DONE 幂等保持；
裸调用（无 --reset/--next/--goto）= 复发当前步不推进。
执行遥测（Run Ledger）：每次发放/推进自动把 run_start/step_open/step_close/run_end 写入
project/traceability/<stage>/trace.jsonl（每步开关步时间、skill 路径、run 标识；与 .run_id 同源）；
YXSPEC_TRACE_DIR 可改落点；记录失败只警告不阻断发纸。
"""
from __future__ import annotations

import argparse
import datetime
import json
import os
import sys
import time
from pathlib import Path

STAGE = "uiue-parse"
GROUP = "ui-ue"
CELL_DIR = "steps/commands/ui-ue/uiue-parse/steps"
STEPS = [("gate-check", "SKILL.md"), ("acquire-credentials", "SKILL.md"), ("scan-screens", "SKILL.md"), ("topology-check", "SKILL.md"), ("export-frames", "SKILL.md"), ("build-ui-corpus", "SKILL.md"), ("build-ue-docs", "SKILL.md"), ("build-clarify", "SKILL.md"), ("resolve-clarify", "SKILL.md"), ("build-index", "SKILL.md"), ("complete-gate", "SKILL.md")]


def _locate_roots():
    """定位（技能根, 工作区根, 是否标准包）。

    包模式：__file__ 向上含 steps/ + scripts/ → 技能根 = 该目录（包只读）；
    工作区 = YXSPEC_WORKSPACE 或 cwd（游标/遥测落用户工作区）。仓模式：向上含 core/+steps/ →
    技能根 = 仓根；工作区 = 自仓根向上找 project/（M58：project 与仓平级；YXSPEC_WORKSPACE 优先）。
    """
    _p = Path(__file__).resolve()
    for _anc in (_p.parent, *_p.parents):
        if (_anc / "steps").is_dir() and (_anc / "scripts").is_dir():
            _ws = os.environ.get("YXSPEC_WORKSPACE")
            return _anc, (Path(_ws).resolve() if _ws else Path.cwd()), True
        if (_anc / "core").is_dir() and (_anc / "steps").is_dir():
            _ws = os.environ.get("YXSPEC_WORKSPACE")
            if _ws:
                return _anc, Path(_ws).resolve(), False
            for _w in (_anc, *_anc.parents):        # M58：project/ 与仓平级——向上探测工作区
                if (_w / "project").is_dir():
                    return _anc, _w, False
            return _anc, _anc, False                 # 兜底：独立克隆无工作区（游标/遥测落仓内 gitignored 区）
    raise RuntimeError("root not found (no pack structure / core+steps)")


ROOT, WORKSPACE, PACKED = _locate_roots()   # ROOT=发纸正文根；WORKSPACE=游标/遥测/运行产物根
INJECT_DIR = WORKSPACE / "project" / "runtime" / "inject"


def _body_path(name, suffix):
    """step 正文：仓模式 = step cell 的 SKILL.md；包模式 = steps/<name>.md。"""
    if PACKED:
        return ROOT / "steps" / (name + ".md")
    return ROOT / CELL_DIR / name / suffix


def _cursor_path(state_file: str | None) -> Path:
    if state_file:
        p = Path(state_file)
        return p if p.is_absolute() else (WORKSPACE / p)
    return INJECT_DIR / f"{STAGE}.cursor"


def _read_cursor(path: Path) -> str | None:
    if not path.exists():
        return None
    val = path.read_text(encoding="utf-8").strip()
    return val or None


def _write_cursor(path: Path, name: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(name, encoding="utf-8")


# ── 执行遥测（Run Ledger 层）：步进机自动把每步发放/完成时间戳写入 trace.jsonl，零 agent 依赖。
# YXSPEC_TRACE_DIR 可整体改落点（测试隔离用）；记录失败只警告不阻断发纸。
def _trace_dir() -> Path:
    base = os.environ.get("YXSPEC_TRACE_DIR")
    return Path(base) / STAGE if base else WORKSPACE / "project" / "traceability" / STAGE


def _now_ms() -> int:
    return int(time.time() * 1000)


def _run_id() -> str:
    rid_file = _trace_dir() / ".run_id"
    try:
        if rid_file.exists():
            # utf-8-sig：.run_id 可能带宿主侧 BOM（命令起始段 shell 写入）——透明吃掉，
            # 否则 BOM 会随 run 值进 trace.jsonl；本函数下方**写**回仍用 utf-8（不产 BOM）。
            val = rid_file.read_text(encoding="utf-8-sig").strip()
            if val:
                return val
        rid = "RUN-" + time.strftime("%Y%m%d-%H%M%S")
        rid_file.parent.mkdir(parents=True, exist_ok=True)
        rid_file.write_text(rid, encoding="utf-8")
        return rid
    except OSError:
        return "unknown"


def _trace(rec: dict) -> None:
    try:
        rec = dict({"ts": datetime.datetime.now().isoformat(timespec="milliseconds")}, **rec)
        d = _trace_dir()
        d.mkdir(parents=True, exist_ok=True)
        with open(d / "trace.jsonl", "a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    except OSError as e:
        print(f"[trace] 写入失败（不影响发纸）: {e}", file=sys.stderr)


def _meta_path(state_file: str | None) -> Path:
    cur = _cursor_path(state_file)
    return cur.parent / (cur.name + ".meta")


def _load_meta(state_file: str | None) -> dict:
    try:
        p = _meta_path(state_file)
        if p.exists():
            return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        pass
    return {}


def _save_meta(state_file: str | None, meta: dict) -> None:
    try:
        p = _meta_path(state_file)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    except OSError:
        pass


def _ensure_ws_junctions() -> None:
    """包模式：把工作区根各 cell 资产根 junction 指向本包（幂等；防上一命令残留指向）。

    step 正文的工作区根相对路径（assets/... / scripts/... / templates/... / references/...）依赖这四根
    junction；换命令不换链会 FileNotFoundError 或读到别包资产。四类同为「cell 资产」在包根的落地形态
    （templates/<cap>-<impl>/、references/<cap>-<impl>/），缺任一根则 step 正文里对应形态的 CLI 参数
    或 Read 路径在运行期解析不到（历史缺口：只挂了两根，templates/references 形态必然 FileNotFoundError）。
    只换 junction/symlink 链接本体，真实文件/目录拒绝动（同 link_skills 安全约定）；仓模式不动；
    任何失败只警告不阻断（发纸本身不依赖 junction）。
    """
    if not PACKED:
        return
    for _name in ('scripts', 'templates', 'assets', 'references', 'prompts', 'rules', 'host'):
        _src = ROOT / _name
        if not _src.is_dir():
            continue
        _dst = WORKSPACE / _name
        try:
            _want = os.path.realpath(_src)
            # 链接判据必须用 lexists：**悬挂**链接时 exists() 与 is_symlink() 双双为假
            # （junction 本就不是 symlink；目标没了 exists() 也假），旧写法会把它当成
            # 「路径不存在」直接走到 mklink → 目录已存在 → rc=1 → 只警告不阻断，
            # 于是永久停在死链上。pack_clear 之后只重打单条命令就是这个状态：四根全指向
            # 已清空的 dist，正文里所有工作区根相对路径解析不到（正是本函数要终结的故障类）。
            if os.path.lexists(_dst):
                _is_link = os.path.islink(_dst) or (
                    os.name == "nt" and bool(
                        getattr(os.lstat(_dst), "st_file_attributes", 0) & 0x400))
                if not _is_link:
                    print(f"[junction] {_dst} 是真实文件/目录，跳过自动指向（请人工处理）",
                          file=sys.stderr)
                    continue
                if os.path.realpath(_dst) == _want:
                    continue                      # 已指向本包，幂等零动作
                if os.path.islink(_dst):
                    os.unlink(_dst)               # 目录 symlink：POSIX 下 rmdir 会 ENOTDIR
                else:
                    os.rmdir(_dst)                # junction → 只删链接本体
            _dst.parent.mkdir(parents=True, exist_ok=True)
            if os.name == "nt":
                import subprocess as _sp
                _r = _sp.run(["cmd", "/c", "mklink", "/J", str(_dst), str(_src)],
                             capture_output=True)
                if _r.returncode:
                    raise OSError(f"mklink rc={_r.returncode}")
            else:
                os.symlink(_src, _dst, target_is_directory=True)
        except OSError as _e:
            print(f"[junction] {_dst} -> {_src} 指向失败（只警告不阻断）: {_e}",
                  file=sys.stderr)


def _emit(idx: int, name: str, suffix: str) -> int:
    body_p = _body_path(name, suffix)
    if not body_p.exists():
        _hint = "包体缺正文（steps/），请重新打包" if PACKED else \
            f"未生成，请重跑 `python3 core/scripts/render.py uiue-parse --emit-skill`"
        print(f"=== MISSING: {name} 正文缺存（{_hint}）: {body_p} ===")
        return 2
    body = body_p.read_text(encoding="utf-8")
    print(f"=== STEP {idx}: {name} ===")
    print(body)
    return 0


def run(state_file: str | None, reset: bool, _next: bool, goto: str | None) -> int:
    name_to_idx = {n: i for i, (n, _s) in enumerate(STEPS)}
    cur_name = _read_cursor(_cursor_path(state_file))
    meta = _load_meta(state_file)

    def close_open() -> None:
        op = meta.get("open")
        if op:
            _trace({"event": "step_close", "run": meta.get("run", "unknown"),
                    "seq": op.get("seq"), "node": op.get("node"),
                    "duration_ms": _now_ms() - op.get("ts_ms", _now_ms())})
            meta["open"] = None

    def open_step(idx: int, name: str) -> None:
        _trace({"event": "step_open", "run": meta.get("run", "unknown"),
                "seq": idx, "node": name,
                "skill": _body_path(name, "SKILL.md").relative_to(ROOT).as_posix()})
        meta["open"] = {"seq": idx, "node": name, "ts_ms": _now_ms()}
        _save_meta(state_file, meta)

    if reset:
        rid = _run_id()
        meta.update({"run": rid, "run_start_ms": _now_ms(), "open": None})
        _trace({"event": "run_start", "run": rid, "stage": STAGE, "steps": len(STEPS)})
        _save_meta(state_file, meta)
        target = 0
    elif goto:
        if goto not in name_to_idx:
            print(f"=== HALT ===\n  ✘ 跳转目标未在 flow 中: {goto!r}（{STAGE}）")
            return 1
        close_open()   # 离开当前步（--goto 本身是当前步完成的声明）
        target = name_to_idx[goto]
    elif cur_name == "DONE":
        # DONE 幂等保持：--next/裸调用不回卷重开一轮（重跑用 --reset，防误触整轮重来）
        print("=== DONE ===")
        print(f"flow 完成：{STAGE} 全部 step 已发放（共 {len(STEPS)}）。")
        return 0
    else:
        cur_idx = name_to_idx.get(cur_name) if cur_name else None
        if cur_name and cur_idx is None:
            print("=== 重置 ===")   # 游标名不在 flow（flow 改名/损坏）→ 从头
            target = 0
        elif _next or cur_idx is None:
            target = cur_idx + 1 if cur_idx is not None else 0
        else:
            target = cur_idx          # 裸调用 = 复发当前步不推进（上下文丢失时重读本步）
    if target >= len(STEPS):
        close_open()
        _trace({"event": "run_end", "run": meta.get("run", "unknown"),
                "total_ms": (_now_ms() - meta["run_start_ms"]) if meta.get("run_start_ms") else None,
                "status": "done"})
        _save_meta(state_file, meta)
        print("=== DONE ===")
        print(f"flow 完成：{STAGE} 全部 step 已发放（共 {len(STEPS)}）。")
        _write_cursor(_cursor_path(state_file), "DONE")
        return 0
    replay = (not reset and cur_name is not None and name_to_idx.get(cur_name) == target)
    if not replay:
        close_open()   # 离开当前步（--next/--goto 即完成声明；裸复发不动计时）
    rc = _emit(target, *STEPS[target])
    if rc == 0:   # 发纸成功才写游标——SKILL.md 缺失时游标不动，重渲染后 --next 不跳步
        _write_cursor(_cursor_path(state_file), STEPS[target][0])
        if not replay:
            open_step(target, STEPS[target][0])
    else:
        _trace({"event": "emit_failed", "run": meta.get("run", "unknown"),
                "target": STEPS[target][0]})
    _save_meta(state_file, meta)
    return rc


def main(argv=None) -> int:
    for _s in (sys.stdout, sys.stderr):   # Windows 控制台 GBK 兜底：step 正文含 ⚠ 等非 GBK 字符不崩
        if hasattr(_s, "reconfigure"):
            _s.reconfigure(encoding="utf-8", errors="replace")
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--state-file", default=None, help=f"游标状态文件（默认 project/runtime/inject/uiue-parse.cursor）")
    ap.add_argument("--stage", default=None, help="冗余校验：与本 inject 固化 STAGE 一致才放行（防调错 stage 的 inject 文件）")
    act = ap.add_mutually_exclusive_group()
    act.add_argument("--reset", action="store_true", help="清游标 → 给 Step 0")
    act.add_argument("--next", action="store_true", help="游标+1 → 给下一步；最后给 DONE")
    act.add_argument("--goto", default=None, metavar="NAME", help="设计内跳转")
    args = ap.parse_args(argv)
    if args.stage and args.stage != STAGE:
        print(f"=== HALT ===\n  ✘ --stage {args.stage!r} 与本注入脚本固化的 {STAGE!r} 不符（调错 stage 的 inject）")
        return 1
    _ensure_ws_junctions()
    return run(args.state_file, args.reset, args.next, args.goto)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
