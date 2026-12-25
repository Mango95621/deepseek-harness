#!/usr/bin/env python3
"""pc_gate_visualize.py — U 门禁「窗口内检测可视化」驱动器

⚠ 项目样例工具（非通用）：内置屏名中文映射（P档主页/D档行驶等）与 gear 世界
  导航假设为 示例项目 专属。换项目不迁移本文件；通用看板走 pc_pos_gate.py
  --serve（实时 HTTP 看板，屏清单来自 params）。

在 LVGL 模拟器窗口里直接完成"检测 + 看结果"（像冒烟检测那样肉眼可见）：

  对每一屏：x11 起 sim（真实窗口渲染目标屏，复用适配器配方导航）
    → 注入 DUMP 收 [DUMP] → ui_pos_detect + ui_pos_diff 得逐元素判定
    → 在窗口内逐元素画标注（GATE 层，lv_layer_top）：
        ① 白色"期望框"扫描闪过
        ② 清屏 → 彩色判定框定格：OK 绿✓ / SHIFTED 红+位移箭头Δ / MISSING 琥珀✗
    → 屏级状态条 + 停留 hold 秒 → 下一屏。

不跑自动修复、不写 spec/基线/源码——纯"真检测 + 真窗口可视化"。结果 JSON 与
headless 门禁同口径（deviations 判定），供对照。

用法：
  pc_gate_visualize.py --project-root <app_src> [--screens a b] [--hold 4] [--tol 8] [--json]
入口（等价）：pc_pos_gate.py --detect-show ...
"""
import argparse
import json
import os
import shlex
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import pc_pos_gate as gate  # noqa: E402  复用 project-root/params/路径/wsl 工具

VERDICT_CN = {"OK": "OK", "SHIFTED": "SHIFT", "MISSING": "MISS",
              "IDENTITY_MISMATCH": "MISMATCH", "IDENTITY_DUP": "DUP"}

# 屏 → 右侧 HUD 标题中文名（N 行余下整串进 sim，标题 = "U 位置门禁  <中文屏名> <进度>"）
SCREEN_CN = {
    "selfcheck": "自检", "main": "主页", "gear_p": "P档主页", "gear_d": "D档行驶",
    "charging": "充电", "password": "密码", "power_off": "关机", "cast": "投屏",
    "island_music": "灵动岛·音乐", "menu_music": "P档音乐面板",
    "upgrade": "升级", "motion_alert": "异动报警", "power_on": "上电",
}


def screen_cn(screen):
    return SCREEN_CN.get(screen, screen)


def _utf8_env():
    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"
    return env


def _log(*a):
    print("[VIS]", *a, file=sys.stderr, flush=True)


def wait_log_new(path, pos, needle, timeout):
    """等文件从 pos 之后新增含 needle 的行；返回 (新文本, 新文件大小)。"""
    end = time.time() + timeout
    while time.time() < end:
        try:
            with open(path, encoding="utf-8", errors="replace") as f:
                f.seek(pos)
                new = f.read()
            if needle in new:
                return new, os.path.getsize(path)
        except OSError:
            pass
        time.sleep(0.25)
    return None, None


def read_tail(path, pos):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            f.seek(pos)
            return f.read()
    except OSError:
        return ""


def inject(manual_path, text, gap_s=0.0):
    """追加一行命令到 sim/manual_cmd.txt（sim 轮询消费）。"""
    with open(manual_path, "ab") as f:
        f.write(text.encode("utf-8") + b"\n")
    if gap_s:
        time.sleep(gap_s)


def run_one_screen(proj, cfg, engine, screen, idx, total, hold, tol, manual_cmd,
                   dump_dir, out_json=None, forward=True):
    """单屏：起窗口 sim → 检测 → GATE 标注 → 停留 → 关窗。返回屏结果 dict。"""
    ui_detect = os.path.join(engine, "ui_pos_detect.py")
    ui_diff = os.path.join(engine, "ui_pos_diff.py")
    specs_dir = gate._resolve_path(proj, cfg.get("specs_dir", "project/posgate/specs"))
    adapter = gate._resolve_path(proj, cfg.get("adapter", "pc_sim/scripts/ui_autotune_adapter.sh"))
    spec_path = os.path.join(specs_dir, f"{screen}.json")

    if not os.path.isfile(spec_path):
        _log(f"({idx}/{total}) {screen}: spec 缺失 {spec_path} → 跳过")
        return {"screen": screen, "result": "config_error", "ok": 0, "shifted": 0, "missing": 0}

    os.makedirs(dump_dir, exist_ok=True)
    simlog_win = os.path.join(dump_dir, f"{screen}.log")
    dump_win = os.path.join(dump_dir, f"{screen}.dump.txt")
    done_win = os.path.join(dump_dir, f"{screen}.done")
    det_win = os.path.join(dump_dir, f"{screen}.detected.json")
    dev_win = os.path.join(dump_dir, f"{screen}.deviations.json")
    gate_win = os.path.join(dump_dir, f"{screen}.gate")
    if os.path.exists(done_win):
        os.remove(done_win)
    if os.path.exists(gate_win):
        os.remove(gate_win)

    # —— 起 sim（窗口 x11，复用适配器配方到屏，保持等 done flag）——
    _log(f"({idx}/{total}) {screen}: 启动窗口渲染…")
    adapter_wsl = gate._wsl_path(adapter)
    simlog_wsl = gate._wsl_path(simlog_win)
    done_wsl = gate._wsl_path(done_win)
    gate_wsl = gate._wsl_path(gate_win)
    inner = ("cd {} && UI_SDL_DRIVER=x11 UI_DETSHOW=1 UI_DONE_FLAG={} "
             "SIM_GATE_FILE={} bash -c \". {} && autotune_show {} {}\"").format(
        shlex.quote(gate._wsl_path(proj)),
        shlex.quote(done_wsl),
        shlex.quote(gate_wsl),
        shlex.quote(adapter_wsl),
        screen, shlex.quote(simlog_wsl))
    proc = subprocess.Popen(["wsl", "bash", "-lc", inner],
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True, encoding="utf-8", errors="replace")
    # 等 ready 哨兵（适配器导航完成、页面已显示、sim 保持运行）
    ready = False
    st = time.time()
    while time.time() - st < 300:
        line = proc.stdout.readline()
        if not line:
            break
        if "detshow: ready" in line:
            ready = True
            break
    if not ready:
        _log(f"({idx}/{total}) {screen}: 页面未就绪/窗口启动失败 → 跳过")
        proc.kill()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            pass
        return {"screen": screen, "result": "failed", "ok": 0, "shifted": 0, "missing": 0,
                "reason": "窗口页面未就绪"}

    _log(f"({idx}/{total}) {screen}: 页面就位，注入 DUMP 检测…")
    # —— DUMP → 检测（慢盘/x11 覆盖层异步建对象 → 静置后重试 2 次）——
    time.sleep(4.0)
    new = None
    base = os.path.getsize(simlog_win) if os.path.exists(simlog_win) else 0
    for attempt in range(1, 3):
        inject(manual_cmd, "GATE msg " + f"DUMP 注入({attempt}/2)...", 0.1)
        inject(manual_cmd, "DUMP")
        new, base = wait_log_new(simlog_win, base, "[DUMP]", 75)
        if new is not None:
            break
        base = os.path.getsize(simlog_win) if os.path.exists(simlog_win) else 0
        time.sleep(2.0)
    if new is None:
        _log(f"({idx}/{total}) {screen}: [DUMP] 未回 → 跳过")
        inject(manual_cmd, "GATE msg " + f"({idx}/{total}) {screen}: DUMP 超时", 0.3)
        open(done_win, "w").close()
        proc.wait(timeout=30)
        return {"screen": screen, "result": "failed", "reason": "[DUMP] 超时",
                "ok": 0, "shifted": 0, "missing": 0}
    # 首采可能抓到空块（stdbuf/慢盘偶发）→ detect 失败时再补一次 DUMP，仍失败才判失败
    lines = [ln for ln in new.splitlines() if "[DUMP]" in ln]
    for _cap in range(1, 3):
        if lines:
            with open(dump_win, "w", encoding="utf-8") as f:
                f.write("\n".join(lines) + "\n")
            r = subprocess.run([sys.executable, ui_detect, "--spec", spec_path,
                                "--dump", dump_win, "--out", det_win],
                               capture_output=True, text=True, encoding="utf-8",
                               errors="replace", env=_utf8_env())
            if r.returncode == 0:
                break
            _log(f"({idx}/{total}) {screen}: detect 失败（第{_cap}采）{r.stderr[-160:]}")
        # 空块/失败：等一拍重投 DUMP
        inject(manual_cmd, "GATE msg 重新注入 DUMP...", 0.1)
        time.sleep(2.0)
        base = os.path.getsize(simlog_win) if os.path.exists(simlog_win) else 0
        inject(manual_cmd, "DUMP")
        new, _nb = wait_log_new(simlog_win, base, "[DUMP]", 75)
        lines = [ln for ln in (new or "").splitlines() if "[DUMP]" in ln] if new else []
    else:
        r = None
    if r is None or r.returncode != 0:
        _log(f"({idx}/{total}) {screen}: detect 反复失败 → 跳过")
        inject(manual_cmd, "GATE msg " + f"({idx}/{total}) {screen}: 检测失败", 0.3)
        open(done_win, "w").close()
        proc.wait(timeout=30)
        return {"screen": screen, "result": "failed", "reason": "detect 失败(重采后)",
                "ok": 0, "shifted": 0, "missing": 0}
    r = subprocess.run([sys.executable, ui_diff, "--spec", spec_path,
                        "--detected", det_win, "--tol", str(tol),
                        "--out", dev_win],
                       capture_output=True, text=True, encoding="utf-8",
                       errors="replace", env=_utf8_env())
    if r.returncode != 0:
        _log(f"({idx}/{total}) {screen}: diff 失败 {r.stderr[-300:]}")
        open(done_win, "w").close()
        proc.wait(timeout=30)
        return {"screen": screen, "result": "failed", "reason": "diff 失败",
                "ok": 0, "shifted": 0, "missing": 0}
    dev = json.load(open(dev_win, encoding="utf-8"))
    items = dev.get("deviations", [])
    n_ok = sum(1 for d in items if d.get("verdict") == "OK" and not d.get("optional"))
    n_shift = sum(1 for d in items if d.get("verdict") == "SHIFTED" and not d.get("optional"))
    n_miss = sum(1 for d in items if d.get("verdict") in ("MISSING", "IDENTITY_MISMATCH", "IDENTITY_DUP")
             and not d.get("optional"))
    _log(f"({idx}/{total}) {screen}: 检测 OK={n_ok} SHIFTED={n_shift} MISSING={n_miss} "
         f"（共 {len(items)}）→ 窗口标注中…")

    # x11 慢渲染下对象异步晚建/动画未定格 → 缺失或偏移较多时补采重检（最多 3 轮），取更全的一轮。
    # 基线屏在 headless 门禁均收敛，故窗口下的 SHIFTED/MISSING 多为时机问题 → 补采后应归零。
    recap_rounds = 0
    best = {"items": items, "ok": n_ok, "shift": n_shift, "miss": n_miss,
            "score": n_miss * 1000 + n_shift}
    recap_hit = (n_miss >= 1) or (n_shift > 0)
    while recap_hit and recap_rounds < 3:
        recap_rounds += 1
        inject(manual_cmd, f"GATE msg 补采{recap_rounds}: 等对象就绪...", 0.1)
        time.sleep(3.0)
        base = os.path.getsize(simlog_win) if os.path.exists(simlog_win) else 0
        inject(manual_cmd, "DUMP")
        new, _nb = wait_log_new(simlog_win, base, "[DUMP]", 75)
        if new is None:
            break
        lines2 = [ln for ln in new.splitlines() if "[DUMP]" in ln]
        if not lines2:
            break
        with open(dump_win, "w", encoding="utf-8") as f:
            f.write("\n".join(lines2) + "\n")
        r = subprocess.run([sys.executable, ui_detect, "--spec", spec_path,
                            "--dump", dump_win, "--out", det_win],
                           capture_output=True, text=True, encoding="utf-8",
                           errors="replace", env=_utf8_env())
        if r.returncode != 0:
            break
        r = subprocess.run([sys.executable, ui_diff, "--spec", spec_path,
                            "--detected", det_win, "--tol", str(tol), "--out", dev_win],
                           capture_output=True, text=True, encoding="utf-8",
                           errors="replace", env=_utf8_env())
        if r.returncode != 0:
            break
        items = json.load(open(dev_win, encoding="utf-8")).get("deviations", [])
        n_ok = sum(1 for d in items if d.get("verdict") == "OK" and not d.get("optional"))
        n_shift = sum(1 for d in items if d.get("verdict") == "SHIFTED" and not d.get("optional"))
        n_miss = sum(1 for d in items
                     if d.get("verdict") in ("MISSING", "IDENTITY_MISMATCH", "IDENTITY_DUP")
                     and not d.get("optional"))
        _log(f"({idx}/{total}) {screen}: 补采{recap_rounds} OK={n_ok} SHIFTED={n_shift} "
             f"MISSING={n_miss}")
        # 只保留更优的一轮（缺失+偏移更少），避免抓到"更早"状态反而变差
        score = n_miss * 1000 + n_shift
        if score < best["score"]:
            best.update(items=items, ok=n_ok, shift=n_shift, miss=n_miss, score=score)
        if n_miss == 0 and n_shift == 0:
            recap_hit = False
        else:
            recap_hit = (n_miss >= 1) or (n_shift > 0)
    # 标注用最佳一轮
    items = best["items"]; n_ok = best["ok"]; n_shift = best["shift"]; n_miss = best["miss"]

    # —— 窗口 GATE 标注（红框：期望扫描 → 判定定格；右侧 HUD 实时进度/统计）——
    # 注意：窗口内文案只用 ASCII（LVGL 默认字体无 CJK 字形，中文会变乱码）。
    # HUD 在检测/补采全部完成后再建——dump 会遍历 lv_layer_top，若提前建会把
    # "U-GATE …" HUD 文本抓进对象树 → 污染冻结/检测。
    def ibox(b, verdict, label, gap=0.12):
        x, y, w, h = (int(round(b[k])) for k in ("x", "y", "w", "h"))
        inject(manual_cmd, f"GATE rect {x} {y} {max(w, 2)} {max(h, 2)} {verdict} {label}", gap)

    # 判定框定格：SIM_GATE_SHOW —— 写结果文件 <screen>.gate，sim 主线程每帧推进一个元素
    # 画框+计数（绕开 manual_cmd 注入 ~25 条上限 → 全量 + 逐条实时动画）。
    # 只标注非 optional 元素：optional(电量条/低电图标/底部单位/值等)仅观测不画框不计数，
    # 窗口与 HUD 口径 = gate 放行口径（如 gear_p 55），避免"多检测"观感。
    draw = [d for d in items if not d.get("optional")]
    n_items = max(len(draw), 1)
    gate_lines = [f"N {n_items} {screen_cn(screen)} 屏{idx}/{total}"]
    done = ok = sh = mi = 0
    for d in draw:
        v = d.get("verdict")
        eid = d.get("id", "?")
        act = d.get("actual")
        exp = d.get("expected") or {}
        if v == "OK":
            if act:
                x, y, w, h = (int(round(act[k])) for k in ("x", "y", "w", "h"))
                gate_lines.append(f"R {x} {y} {max(w, 2)} {max(h, 2)} 0 {eid}")
            ok += 1
            tag = "OK"
        elif v == "SHIFTED":
            if act:
                x, y, w, h = (int(round(act[k])) for k in ("x", "y", "w", "h"))
                gate_lines.append(f"R {x} {y} {max(w, 2)} {max(h, 2)} 1 {eid}")
            if act and exp:
                ex, ey = exp["x"] + exp.get("w", 0) / 2.0, exp["y"] + exp.get("h", 0) / 2.0
                ax, ay = act["x"] + act.get("w", 0) / 2.0, act["y"] + act.get("h", 0) / 2.0
                gate_lines.append(f"A {int(ex)} {int(ey)} {int(ax)} {int(ay)}")
            sh += 1
            tag = "偏移"
        elif v == "MISSING":
            if exp.get("x") is not None:
                gate_lines.append(f"R {int(exp['x'])} {int(exp['y'])} "
                                  f"{int(exp.get('w', 10))} {int(exp.get('h', 10))} 2 {eid} MISS")
            mi += 1
            tag = "缺失"
        else:  # 身份问题
            b = act or exp
            if b:
                x, y, w, h = (int(round(b[k])) for k in ("x", "y", "w", "h"))
                gate_lines.append(f"R {x} {y} {max(w, 2)} {max(h, 2)} 3 "
                                  f"{eid} {VERDICT_CN.get(v, v)}")
            mi += 1
            tag = "身份"
        done += 1
        _log(f"({idx}/{total}) {screen}: 判定 {done}/{n_items}  {tag:<2} {eid:<24} "
             f"累计 OK={ok} 偏移={sh} 缺失={mi}")
    with open(gate_win, "w", encoding="utf-8") as gf:
        gf.write("\n".join(gate_lines) + "\n")
    # 等 sim 主线程画完（打 [GATE] show done）
    st_w = time.time()
    while time.time() - st_w < 240:
        try:
            if "[GATE] show done" in open(simlog_win, encoding="utf-8",
                                          errors="replace").read():
                break
        except OSError:
            pass
        if proc.poll() is not None:
            break
        time.sleep(0.3)
    time.sleep(min(hold, 1.5))   # OK/元素满(全部判定完)后短暂定格即结束本页，自动下一页

    # —— 收尾：done flag → 适配器关窗 → 下一屏（屏末全清含 HUD）——
    inject(manual_cmd, "GATE reset", 0.3)
    with open(done_win, "w") as f:
        f.write("done\n")
    try:
        proc.wait(timeout=60)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=10)

    result = {"screen": screen, "result": "converged" if (n_shift == 0 and n_miss == 0)
              else "unconverged",
              "ok": n_ok, "shifted": n_shift, "missing": n_miss, "total": len(items)}
    _log(f"({idx}/{total}) {screen}: 展示完成 → 结果 {result['result']} "
         f"OK={n_ok} SHIFTED={n_shift} MISSING={n_miss}")
    return result


def main():
    ap = argparse.ArgumentParser(description="U 门禁窗口内检测可视化（LVGL sim 标注）")
    ap.add_argument("--project-root", help="工程根（app_src）")
    ap.add_argument("--screens", nargs="+", help="只跑指定屏（默认 params pc_pos_gate.screens）")
    ap.add_argument("--hold", type=float, default=4.0, help="每屏标注后停留秒数（默认 4）")
    ap.add_argument("--tol", type=int, default=None, help="判定容差 px（默认 params tol=8）")
    ap.add_argument("--json", action="store_true", help="stdout 输出 JSON 结果")
    args = ap.parse_args()

    proj = args.project_root or gate.find_project_root()
    cfg = gate._load_pos_gate_params(proj)
    engine = gate._engine_dir()
    screens = args.screens or cfg.get("screens") or []
    tol = args.tol if args.tol is not None else int(cfg.get("tol", 8))

    out = {"group": "U", "mode": "detect_visualize", "screens": [], "summary": None}
    if engine is None or not screens:
        out.update(result="config_error",
                   reason="engine 缺失或 pc_pos_gate.screens 为空")
        print(json.dumps(out, ensure_ascii=False) if args.json
              else f"[pc_gate_visualize] {out['reason']}")
        return 2

    manual_cmd = os.path.join(proj, "sim", "manual_cmd.txt")
    dump_dir = os.path.join(proj, "sim", "ui-visualize")
    os.makedirs(dump_dir, exist_ok=True)

    _log(f"可视化驱动器：{len(screens)} 屏 / hold={args.hold}s / tol=±{tol}px — "
         f"桌面将逐屏弹真实 sim 窗口并画检测框")
    results = []
    for idx, screen in enumerate(screens, 1):
        r = run_one_screen(proj, cfg, engine, screen, idx, len(screens),
                           args.hold, tol, manual_cmd, dump_dir)
        results.append(r)
    conv = [r for r in results if r.get("result") == "converged"]
    out.update(screens=results,
               result="passed" if len(conv) == len(results) and results else "failed",
               summary={"total": len(results), "converged": len(conv),
                        "ok": sum(r.get("ok", 0) for r in results),
                        "shifted": sum(r.get("shifted", 0) for r in results),
                        "missing": sum(r.get("missing", 0) for r in results)})
    if args.json:
        print(json.dumps(out, ensure_ascii=False, indent=2))
    else:
        print(f"[pc_gate_visualize] {out['result']} — "
              f"{out['summary']['converged']}/{out['summary']['total']} 屏全绿"
              f"（OK={out['summary']['ok']} SHIFTED={out['summary']['shifted']} "
              f"MISSING={out['summary']['missing']}）")
    return 0


if __name__ == "__main__":
    sys.exit(main())
