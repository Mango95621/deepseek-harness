#!/usr/bin/env python3
"""pc_gate_tour.py — U 门禁「单窗口连续巡览」驱动器

⚠ 项目样例工具（非通用）：屏序列（gear_p/gear_d/F2~F5 覆盖层）、中文屏名、
  build_linux/pc_sim 路径均为 示例项目 专属。换项目不迁移本文件，
  按新项目屏导航协议重写（通用入口是 pc_pos_gate.py --show，屏清单来自 params）。

把 detect-show 的"每屏独立起 sim"升级为"一次 sim、一个窗口、逐屏切页标注"：
  开机动画只第一屏前面有 → 自检页冻结标注 → 放行 → P 档(gear_p) → D 档(gear_d)
  → 回 P 档 → F2充电 / F3密码 / F4关机 / F5投屏（叠加屏间 F1 清覆盖层）
  → 灵动岛音乐 → P 档音乐面板 → 升级 / 异动（条件覆盖层）→ 退出。

依赖 sim 侧已就绪的连续巡览原语（app_src，本会话新增）：
  · SIM_HOLD_SELFCHECK + SIM_HOLD_RELEASE   自检页冻结/放行（boot 序列内，仅开场一次）
  · GATE show <gate 文件>                   每屏：清旧框+HUD 计数复位，改读新结果文件
    由 sim 主线程逐帧推进（SIM_GATE_SHOW）→ 全量 + 右侧 HUD 逐条实时 + 满即停
  · PAGE:X（gear F1 清 F-覆盖层） / ISLAND:hide / SIM_TOUR_QUIT 退出文件

逐屏流程（本驱动器，单 simlog 连续读取，游标推进）：
  注入切页 → 等 simlog 导航确认行 → settle → 注入 DUMP 收 [DUMP] 对象树
    → ui_pos_detect + ui_pos_diff 得逐元素判定（含补采 keep-best）
    → 写 <screen>.gate（只标非 optional 必要元素）→ 注入 GATE show <file>
    → 等 [GATE] show done（框全画、HUD 实时 +1、OK 满即停）→ 停留 hold 秒
    → GATE clear（默认清上一屏框）→ 下一页
最后一屏标注完 → 写 SIM_TOUR_QUIT 文件 → sim 自关窗口。

用法：
  pc_gate_tour.py --project-root <app_src> [--screens a b] [--hold 3] [--tol 8] [--json]
入口（等价）：pc_pos_gate.py --tour ...
注：--screens 是"只标注这些屏"（页面状态链仍完整走一遍以达后续屏）。
"""
import argparse
import glob
import json
import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pc_pos_gate as gate          # noqa: E402  复用 project-root/params/路径/wsl 工具
import pc_gate_visualize as gv      # noqa: E402  复用 inject / VERDICT_CN

VERDICT_CN = gv.VERDICT_CN


def _log(*a):
    print("[TOUR]", *a, file=sys.stderr, flush=True)


# ---- 页面状态链：链上每一屏的状态推进（不跳过，跳过只省标注不省导航） ----
# steps: [ (cmd, wait_needle) | ("_freeze", ...) | ("_release", ...) ]
# "_freeze" = 等 sim 自检动画完成并冻结（boot 序列天然到达）
# "_release" = 写 SIM_HOLD_RELEASE 放行文件 → 等 P 档就位
CHAIN = [
    {"screen": "selfcheck",   "steps": [("_freeze", "冻结自检页")]},
    {"screen": "gear_p",      "steps": [("_release", "自检完成 → P 档完整版主页")]},
    {"screen": "gear_d",      "steps": [("PAGE:D", "档位切换 gear=4 → page=d_gear")]},
    {"screen": "charging",    "steps": [("PAGE:P", "档位切换 gear=0 → page=pgear"),
                                        ("PAGE:C", "PAGE:C 充电页覆盖层")]},
    {"screen": "password",    "steps": [("PAGE:X", "PAGE:X 覆盖层清场"),
                                        ("PAGE:W", "PAGE:W 密码页覆盖层")]},
    {"screen": "power_off",   "steps": [("PAGE:X", "PAGE:X 覆盖层清场"),
                                        ("PAGE:O", "PAGE:O 关机页覆盖层")]},
    {"screen": "cast",        "steps": [("PAGE:X", "PAGE:X 覆盖层清场"),
                                        ("PAGE:S", "PAGE:S 投屏页覆盖层")]},
    {"screen": "island_music","steps": [("PAGE:X", "PAGE:X 覆盖层清场"),
                                        ("ISLAND:music", "ISLAND:music 灵动岛·音乐")]},
    {"screen": "menu_music",  "steps": [("ISLAND:hide", "ISLAND:hide 灵动岛隐藏"),
                                        ("MENU:music", "MENU:music → 音乐 面板")]},
    {"screen": "upgrade",     "steps": [("PAGE:U", "PAGE:U 升级页覆盖层")]},
    {"screen": "motion_alert","steps": [("PAGE:T", "PAGE:T 异动报警页覆盖层")]},
]


def wait_marker(path, pos, needle, timeout, proc=None):
    """等文件自 pos 之后新增含 needle 的字节文本；返回 (new_text, new_size)。
    每轮把 pos 推进到当前文件尾（下一 marker 只看增量）；proc 退出则提前失败。"""
    end = time.time() + timeout
    while time.time() < end:
        try:
            with open(path, "rb") as f:
                f.seek(pos)
                data = f.read()
        except OSError:
            data = b""
        txt = data.decode("utf-8", errors="replace")
        if needle in txt:
            try:
                npos = os.path.getsize(path)
            except OSError:
                npos = pos + len(data)
            return txt, npos
        if proc is not None and proc.poll() is not None:
            return None, pos
        time.sleep(0.25)
    return None, pos


_INJ_SEQ = [0]


def inject(manual_dir, text, gap_s=0.0):
    """每命令一个唯一编号文件 sim/manual_inj_%06d.txt（临时名 + os.replace 原子落位）。

    sim 每帧扫描 manual_inj_*.txt 按名序执行后**删除**（sim_manual_poll_inj）：
    新命令 = 全新文件 → 不存在"覆盖同一路径"的 TOCTOU/半行/截断竞态，命令 100% 消费。
    （manual_cmd append/截断 与 manual_inject 原地 os.replace 两条通道实测在 /mnt/d
    偶发吞命令，nav/GATE show 曾致窗口在密码屏干等 90s。）
    """
    _INJ_SEQ[0] += 1
    body = text if text.endswith("\n") else text + "\n"
    base = "manual_inj_%06d.txt" % _INJ_SEQ[0]
    tmp = os.path.join(manual_dir, base + ".tmp")
    tgt = os.path.join(manual_dir, base)
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(body)
    for _try in range(10):
        try:
            os.replace(tmp, tgt)
            break
        except OSError:
            time.sleep(0.35)
    else:
        os.replace(tmp, tgt)              # 最后再试一次，仍失败则抛给上层
    if gap_s:
        time.sleep(gap_s)


def _run_detect_diff(engine, spec_path, dump_file, det_file, dev_file, tol):
    ui_detect = os.path.join(engine, "ui_pos_detect.py")
    ui_diff = os.path.join(engine, "ui_pos_diff.py")
    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"
    r = subprocess.run([sys.executable, ui_detect, "--spec", spec_path,
                        "--dump", dump_file, "--out", det_file],
                       capture_output=True, text=True, encoding="utf-8",
                       errors="replace", env=env)
    if r.returncode != 0:
        return None, f"detect 失败: {r.stderr[-200:]}"
    r = subprocess.run([sys.executable, ui_diff, "--spec", spec_path,
                        "--detected", det_file, "--tol", str(tol), "--out", dev_file],
                       capture_output=True, text=True, encoding="utf-8",
                       errors="replace", env=env)
    if r.returncode != 0:
        return None, f"diff 失败: {r.stderr[-200:]}"
    try:
        dev = json.load(open(dev_file, encoding="utf-8"))
    except (OSError, ValueError) as e:
        return None, f"deviations.json 解析失败: {e}"
    return dev, None


def _counts(items):
    n_ok = sum(1 for d in items if d.get("verdict") == "OK" and not d.get("optional"))
    n_sh = sum(1 for d in items if d.get("verdict") == "SHIFTED" and not d.get("optional"))
    n_mi = sum(1 for d in items
               if d.get("verdict") in ("MISSING", "IDENTITY_MISMATCH", "IDENTITY_DUP")
               and not d.get("optional"))
    return n_ok, n_sh, n_mi


def annotate_screen(proc, proj, engine, screen, spec_path, tol, manual_cmd,
                    dump_dir, simlog, gate_file, hold, idx, total, pos):
    """在已就位的当前屏上：DUMP → detect/diff → 写 gate 文件 → GATE show 标注。
    返回 (result_dict, pos)；检测失败返回 result=retry（由调用方决定）。"""
    ui_dump = os.path.join(dump_dir, f"tour_{screen}.dump.txt")
    det_file = os.path.join(dump_dir, f"tour_{screen}.detected.json")
    dev_file = os.path.join(dump_dir, f"tour_{screen}.deviations.json")
    gate_wsl = gate._wsl_path(gate_file)
    if os.path.exists(gate_file):
        os.remove(gate_file)

    def _fail(reason):
        return {"screen": screen, "result": "failed", "reason": reason,
                "ok": 0, "shifted": 0, "missing": 0}, pos

    # ---- DUMP → detect（等 [DUMP] END 完整树；空块/失败自动重投，最多 2 次） ----
    def _dump_lines(new):
        return [ln for ln in new.splitlines()
                if ln.startswith("[DUMP]") and "BEGIN" not in ln and "END" not in ln]

    dump_ok = False
    for attempt in range(1, 3):
        inject(manual_cmd, f"GATE msg DUMP 注入({attempt}/2)...", 0.1)
        inject(manual_cmd, "DUMP")
        new, npos = wait_marker(simlog, pos, "[DUMP] END", 90, proc)
        if new is None:
            return _fail("DUMP 超时")
        pos = npos
        lines = _dump_lines(new)
        if not lines:
            time.sleep(1.5)
            continue
        with open(ui_dump, "w", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")
        dev, err = _run_detect_diff(engine, spec_path, ui_dump, det_file, dev_file, tol)
        if dev is not None:
            dump_ok = True
            break
        _log(f"({idx}/{total}) {screen}: 第{attempt}采 detect 失败 {err}")
        time.sleep(1.5)
    if not dump_ok:
        return _fail("detect 失败(重采后)")
    items = dev.get("deviations", [])
    ok, sh, mi = _counts(items)
    _log(f"({idx}/{total}) {screen}: 检测 OK={ok} SHIFTED={sh} MISSING={mi}（共 {len(items)}）")

    # ---- 补采 keep-best（x11 异步晚建/动画定格晚 → 缺/偏多时最多 3 轮） ----
    best = {"items": items, "ok": ok, "sh": sh, "mi": mi,
            "score": mi * 1000 + sh}
    recap_rounds = 0
    while (mi >= 1 or sh > 0) and recap_rounds < 3:
        recap_rounds += 1
        inject(manual_cmd, f"GATE msg 补采{recap_rounds}: 等对象就绪...", 0.1)
        time.sleep(2.5)
        inject(manual_cmd, "DUMP")
        new, npos = wait_marker(simlog, pos, "[DUMP] END", 90, proc)
        if new is None:
            break
        pos = npos
        lines2 = _dump_lines(new)
        if not lines2:
            break
        with open(ui_dump, "w", encoding="utf-8") as f:
            f.write("\n".join(lines2) + "\n")
        dev2, err = _run_detect_diff(engine, spec_path, ui_dump, det_file, dev_file, tol)
        if dev2 is None:
            break
        items = dev2.get("deviations", [])
        ok, sh, mi = _counts(items)
        _log(f"({idx}/{total}) {screen}: 补采{recap_rounds} OK={ok} SHIFTED={sh} MISSING={mi}")
        score = mi * 1000 + sh
        if score < best["score"]:
            best.update(items=items, ok=ok, sh=sh, mi=mi, score=score)
        if mi == 0 and sh == 0:
            break
    items = best["items"]; ok = best["ok"]; sh = best["sh"]; mi = best["mi"]

    # ---- 写 gate 结果文件（只非 optional：窗口/HUD 口径 = gate 放行口径） ----
    draw = [d for d in items if not d.get("optional")]
    n_items = max(len(draw), 1)
    gate_lines = [f"N {n_items} {gv.screen_cn(screen)} 屏{idx}/{total}"]
    done = 0
    for d in draw:
        v = d.get("verdict")
        eid = d.get("id", "?")
        act = d.get("actual")
        exp = d.get("expected") or {}
        if v == "OK":
            if act:
                x, y, w, h = (int(round(act[k])) for k in ("x", "y", "w", "h"))
                gate_lines.append(f"R {x} {y} {max(w, 2)} {max(h, 2)} 0 {eid}")
            tag = "OK"
        elif v == "SHIFTED":
            if act:
                x, y, w, h = (int(round(act[k])) for k in ("x", "y", "w", "h"))
                gate_lines.append(f"R {x} {y} {max(w, 2)} {max(h, 2)} 1 {eid}")
            if act and exp:
                ex, ey = exp["x"] + exp.get("w", 0) / 2.0, exp["y"] + exp.get("h", 0) / 2.0
                ax, ay = act["x"] + act.get("w", 0) / 2.0, act["y"] + act.get("h", 0) / 2.0
                gate_lines.append(f"A {int(ex)} {int(ey)} {int(ax)} {int(ay)}")
            tag = "偏移"
        elif v == "MISSING":
            if exp.get("x") is not None:
                gate_lines.append(f"R {int(exp['x'])} {int(exp['y'])} "
                                  f"{int(exp.get('w', 10))} {int(exp.get('h', 10))} 2 {eid} MISS")
            tag = "缺失"
        else:
            b = act or exp
            if b:
                x, y, w, h = (int(round(b[k])) for k in ("x", "y", "w", "h"))
                gate_lines.append(f"R {x} {y} {max(w, 2)} {max(h, 2)} 3 "
                                  f"{eid} {VERDICT_CN.get(v, v)}")
            tag = "身份"
        done += 1
        _log(f"({idx}/{total}) {screen}: 判定 {done}/{n_items}  {tag:<2} {eid:<24} "
             f"累计 OK={ok} 偏移={sh} 缺失={mi}")
    with open(gate_file, "w", encoding="utf-8") as gf:
        gf.write("\n".join(gate_lines) + "\n")

    # ---- GATE show <file> → sim 主线程逐帧标注 → 等 show done ----
    # manual_cmd 偶发"半行截断竞态"丢命令 → 先等 [CMD] ack 确认消费，没消费才重发
    #（不重发可避免重复 GATE show 复位正在画的动画；确认后再等 show done 收口）。
    ack_ok = False
    for _send in range(1, 4):
        inject(manual_cmd, f"GATE show {gate_wsl}")
        new, npos = wait_marker(simlog, pos, "[MANUAL] GATE show", 40, proc)
        if new is not None:
            pos = npos
            ack_ok = True
            break
        _log(f"({idx}/{total}) {screen}: GATE show 未消费（第{_send}次发送）→ 重发")
    if not ack_ok:
        return _fail("GATE show 未消费(3 次重发)")
    new, npos = wait_marker(simlog, pos, "[GATE] show done", 240, proc)
    if new is None:
        return _fail("GATE show 未完成（标注超时）")
    pos = npos
    time.sleep(min(hold, 3.0))          # 到满定格片刻 → 自动下一页
    inject(manual_cmd, "GATE clear", 0.2)   # 默认清上一屏框（HUD 留到下一屏 N 行复位）
    result = {"screen": screen, "result": "converged" if (sh == 0 and mi == 0)
              else "unconverged",
              "ok": ok, "shifted": sh, "missing": mi, "total": len(items)}
    _log(f"({idx}/{total}) {screen}: 巡览完成 → {result['result']} "
         f"OK={ok} SHIFTED={sh} MISSING={mi}")
    return result, pos


def run_tour(proj, cfg, engine, screens, hold, tol, manual_cmd, dump_dir,
             simlog, release_flag, quit_flag, want_json):
    specs_dir = gate._resolve_path(proj, cfg.get("specs_dir", "project/posgate/specs"))
    results = []
    ordered = [c["screen"] for c in CHAIN]
    do = set(screens)

    # 清场：legacy manual_cmd.txt 清空；命令通道 = sim/manual_inj_*.txt（残留清掉防开机误执行）
    if os.path.exists(manual_cmd):
        os.remove(manual_cmd)
    open(manual_cmd, "w").close()
    manual_cmd = os.path.join(proj, "sim")     # 之后 manual_cmd = manual_inj 命令目录
    for pat in ("manual_inj_*.txt", "manual_inj_*.tmp", "manual_inject.txt", "manual_inject.txt.tmp"):
        for old in glob.glob(os.path.join(manual_cmd, pat)):
            try:
                os.remove(old)
            except OSError:
                pass
    for p in (simlog, release_flag, quit_flag):
        if os.path.exists(p):
            os.remove(p)
    for s in ordered:
        gp = os.path.join(dump_dir, f"tour_{s}.gate")
        if os.path.exists(gp):
            os.remove(gp)

    sim_bin = os.path.join(proj, "pc_sim", "build_linux", "pc_sim")
    if not os.path.isfile(sim_bin):
        _log(f"sim 缺失: {sim_bin}")
        return 2, results
    inner = ("cd {wproj} && UI_SDL_DRIVER=x11 SIM_GEAR=1 SIM_HOLD_SELFCHECK=1 "
             "SIM_HOLD_RELEASE={rel} SIM_TOUR_QUIT={quit} "
             "exec stdbuf -oL -eL {bin} > {log} 2>&1").format(
        wproj=gate._wsl_path(proj),
        rel=gate._wsl_path(release_flag),
        quit=gate._wsl_path(quit_flag),
        bin=gate._wsl_path(sim_bin),
        log=gate._wsl_path(simlog))
    _log(f"启动连续巡览 sim（单窗口）：{ordered}（标注 {sorted(do)}）…")
    proc = subprocess.Popen(["wsl", "bash", "-lc", inner])
    pos = 0

    try:
        for ci, c in enumerate(CHAIN, 1):
            screen = c["screen"]
            sel = screen in do
            _log(f"({ci}/{len(CHAIN)}) {screen}: 推进页面状态…")
            for cmd, needle in c["steps"]:
                if cmd == "_freeze":
                    new, npos = wait_marker(simlog, pos, needle, 300, proc)
                    if new is None:
                        _log(f"({ci}/{len(CHAIN)}) {screen}: 冻结自检页超时/sim 退出 → 中止")
                        return 3, results
                    pos = npos
                    _log(f"({ci}/{len(CHAIN)}) {screen}: 自检页已冻结（仅开场一次）")
                    continue
                if cmd == "_release":
                    open(release_flag, "w").close()     # 放行 → P 档完整版
                    new, npos = wait_marker(simlog, pos, needle, 60, proc)
                    if new is None:
                        _log(f"({ci}/{len(CHAIN)}) {screen}: 放行超时/sim 退出 → 中止")
                        return 3, results
                    pos = npos
                    continue
                # /mnt/d 慢盘上叠加页创建（图片加载）会阻塞 sim 主线程数十秒 →
                # 导航 ack 可能迟到。首投耐心 90s；未确认才重发（重发对 PAGE:X/P/D/
                # C/W/O/S（创建均幂等）与 ISLAND/MENU 安全；U/T 偶发双叠由 recap 兜底）。
                inject(manual_cmd, cmd)
                new, npos = wait_marker(simlog, pos, needle, 90, proc)
                if new is None:
                    _log(f"({ci}/{len(CHAIN)}) {screen}: 导航 '{cmd}' 90s 未确认 → 重发一次")
                    inject(manual_cmd, cmd)
                    new, npos = wait_marker(simlog, pos, needle, 90, proc)
                    if new is None:
                        _log(f"({ci}/{len(CHAIN)}) {screen}: 导航 '{cmd}' 仍失败 → 中止")
                        return 3, results
                pos = npos
            time.sleep(1.2)          # 与 detect-show 适配器同 settle：对象布局/渲染静置

            if not sel:
                continue
            spec_path = os.path.join(specs_dir, f"{screen}.json")
            if not os.path.isfile(spec_path):
                _log(f"({ci}/{len(CHAIN)}) {screen}: spec 缺失 {spec_path} → 跳过")
                results.append({"screen": screen, "result": "config_error",
                                "ok": 0, "shifted": 0, "missing": 0})
                continue
            gate_file = os.path.join(dump_dir, f"tour_{screen}.gate")
            r, pos = annotate_screen(proc, proj, engine, screen, spec_path, tol,
                                     manual_cmd, dump_dir, simlog, gate_file,
                                     hold, ci, len(CHAIN), pos)
            results.append(r)
            if r["result"] == "failed":
                # 单屏瞬时失败：重试一次（页面状态仍在，重新走该屏标注）
                _log(f"({ci}/{len(CHAIN)}) {screen}: 首次失败 → 单屏重试…")
                time.sleep(1.0)
                r2, pos = annotate_screen(proc, proj, engine, screen, spec_path, tol,
                                          manual_cmd, dump_dir, simlog, gate_file,
                                          hold, ci, len(CHAIN), pos)
                if r2["result"] != "failed":
                    results[-1] = r2
                else:
                    _log(f"({ci}/{len(CHAIN)}) {screen}: 重试仍失败（{r2.get('reason')}）")
    finally:
        # 收尾：全部屏走完（无论成败）→ 退出文件关窗（best-effort，不因清理失败炸掉主流程）
        try:
            inject(manual_cmd, "GATE reset", 0.3)
        except OSError:
            pass
        try:
            open(quit_flag, "w").close()
        except OSError:
            pass
        try:
            proc.wait(timeout=30)
        except subprocess.TimeoutExpired:
            subprocess.run(["wsl", "bash", "-lc", "pkill -f pc_sim 2>/dev/null || true"])
            proc.wait(timeout=10)
    return 0, results


def main():
    ap = argparse.ArgumentParser(description="U 门禁单窗口连续巡览（一次 sim、逐屏切页标注）")
    ap.add_argument("--project-root", help="工程根（app_src）")
    ap.add_argument("--screens", nargs="+", help="只标注这些屏（默认 params pc_pos_gate.screens 全集）")
    ap.add_argument("--hold", type=float, default=3.0, help="每屏 OK 满后停留秒数（默认 3）")
    ap.add_argument("--tol", type=int, default=None, help="判定容差 px（默认 params tol=8）")
    ap.add_argument("--json", action="store_true", help="stdout 输出 JSON 结果")
    args = ap.parse_args()

    proj = args.project_root or gate.find_project_root()
    cfg = gate._load_pos_gate_params(proj)
    engine = gate._engine_dir()
    all_screens = cfg.get("screens") or []
    screens = args.screens or all_screens
    tol = args.tol if args.tol is not None else int(cfg.get("tol", 8))
    if engine is None or not screens:
        print("[pc_gate_tour] config_error: engine 缺失或 pc_pos_gate.screens 为空")
        return 2
    if not set(screens).issubset(set(cfg.get("screens") or [])):
        print("[pc_gate_tour] config_error: --screens 含非 params 屏，须在", cfg.get("screens"))
        return 2

    manual_cmd = os.path.join(proj, "sim", "manual_cmd.txt")
    dump_dir = os.path.join(proj, "sim", "ui-visualize")
    os.makedirs(dump_dir, exist_ok=True)
    simlog = os.path.join(dump_dir, "tour.log")
    release_flag = os.path.join(dump_dir, "tour_release.flag")
    quit_flag = os.path.join(dump_dir, "tour_quit.flag")

    _log(f"连续巡览：单窗口 1 次开机（自检冻结标注）→ 逐屏切页标注 {len(screens)} 屏 "
         f"(hold={args.hold}s tol=±{tol}px)，完成自动关窗")
    rc, results = run_tour(proj, cfg, engine, screens, args.hold, tol,
                           manual_cmd, dump_dir, simlog, release_flag,
                           quit_flag, args.json)
    conv = [r for r in results if r.get("result") == "converged"]
    out = {"group": "U", "mode": "tour",
           "screens": results,
           "result": "passed" if (results and len(conv) == len(results)) else
                     ("failed" if results else "aborted"),
           "summary": {"total": len(results), "converged": len(conv),
                       "ok": sum(r.get("ok", 0) for r in results),
                       "shifted": sum(r.get("shifted", 0) for r in results),
                       "missing": sum(r.get("missing", 0) for r in results)}}
    if args.json:
        print(json.dumps(out, ensure_ascii=False, indent=2))
    else:
        print(f"[pc_gate_tour] {out['result']} — "
              f"{out['summary']['converged']}/{out['summary']['total']} 屏全绿"
              f"（OK={out['summary']['ok']} SHIFTED={out['summary']['shifted']} "
              f"MISSING={out['summary']['missing']}）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
