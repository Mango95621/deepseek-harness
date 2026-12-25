#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""uiue_gate.py — UIUE 文档收工门控（mastergo-to-lvgl skill §8.25）

把 §8 散落的校验器串成**一道可挂提交前置的门**：一条命令跑完，统一收口到一个退出码。
逐条检查的定义、判据来源与实测依据都在 SKILL.md §8.25；本文件只做编排与收口。

检查项（顺序即依赖顺序；前 6 项为硬门，后 2 项为提示）：

  1 文档健康检查    断链 / 重名 / 尺寸 1x↔2x / 越界 / z 序        §8.2 步①     硬门：0 项
  2 拼装缺失        切片断链或打不开                              §8.18        硬门：0 个
  3 结构区残差      composite vs 效果图，非文字区均值             §8.11        硬门：≤ --struct-max
  4 全图残差        同上，整图均值                                §8.11        硬门：≤ --all-max  5 状态白名单      visible[].z ⊆ manifest.z（按 z 匹配）         §8.16/§8.17  硬门：非 BROKEN
  6 逐元素坐标      模板匹配落点 / 文字墨迹 bbox                  §8.19        硬门：退出码 0
  7 验证独立性      全屏不透明且与效果图逐像素相同 = 自证底图     §8.11/§8.23  硬门：无
  8 冗余粗筛        疑似重复层（IoU + 内容差）                    §8.22        提示：需人判

用法：
    python3 uiue_gate.py <页面目录> [--ui-root R] [--expect 效果图] [--font <ttf>]
                         [--struct-max 2] [--all-max 8] [--skip-geometry]
                         [--json <路径>] [--quiet]

产物：<页面目录>/_verify/gate.json + 控制台汇总；子检查原始输出另存
      `_verify/geometry_audit.md` / `_verify/redundancy_audit.md`。

退出码：0 = 无硬门失败（提示项可存在）；1 = 至少一项硬门失败。

验收线的屏级放宽：manifest 顶层可写
    "gate": {"struct_max": 6.5, "all_max": 8, "waiver": "底图换基线真实背景（§8.23）…"}
放宽是**显式数值**并留痕，不是跳过检查；门控会把放宽值与理由一并打印。
"""
import argparse
import json
import os
import subprocess
import sys
from datetime import datetime

import numpy as np
from PIL import Image

HERE = os.path.dirname(os.path.abspath(__file__))
# 下面的本地 import 会在本目录生成 __pycache__，而本目录要整体 rsync 分发到各处副本 ——
# 分发 __pycache__ 既脏又会让「内容哈希比对」失效。故显式关闭字节码写入。
sys.dont_write_bytecode = True
sys.path.insert(0, HERE)
import uiue_verify as uv                      # noqa: E402  复用其 load_manifest/health_check/assemble
import state_visibility_audit as sva          # noqa: E402  复用其 audit_screen

# 自证（§8.11/§8.23）判据
SELFCERT_DIFF = 1.0        # 元素渲染结果 vs 效果图同区 mean_abs_diff 低于此值 = 逐像素同源
FULLSCREEN_FRAC = 0.90     # 「整屏」判定：元素 bbox 占画布面积比
ZERO_MEAN = 0.05           # 「恒零」提示：全图均值低于此值
STD_STRUCT = 8.0           # 信息量统计：元素自身有结构（灰度 std）才算「baked 了内容」

# 结构区验收线的默认硬线。§8.11 的目标值是 ≤2/255，但**该指标含有与文档正确性无关的
# 验证器依赖成分**：同一份 manifest 只换 @2x→1x 的重采样滤波器，结构区实测摆动 0.6–0.8/255
# （01-02 在 2.03–2.80、00-00 在 1.28–1.85，见 SKILL.md §8.25）。硬线设在依赖带之外才能
# 抓真回归（真回归量级 ≥1：03-02 丢 8 元素 → 3.376）。要按 §8.11 严格卡 2.0 用 --struct-max 2。
DEFAULT_STRUCT_MAX = 2.5
DEFAULT_ALL_MAX = 8.0


# ---------------------------------------------------------------- 工具

def run(cmd):
    """跑子检查，返回 (returncode, stdout+stderr)。"""
    p = subprocess.run(cmd, capture_output=True, text=True)
    return p.returncode, (p.stdout or "") + (p.stderr or "")


def load_shot(path, canvas):
    im = Image.open(path).convert("RGB")
    if im.size != canvas:
        im = im.resize(canvas, Image.LANCZOS)
    return np.asarray(im, dtype=np.float64)


def load_tile_rgba(path, w, h):
    im = Image.open(path).convert("RGBA")
    if im.size != (w, h):
        im = im.resize((max(w, 1), max(h, 1)), Image.LANCZOS)
    return np.asarray(im, dtype=np.float64)


# ---------------------------------------------------------------- 检查 7：验证独立性（自证）

def selfcert_audit(els, shot, canvas):
    """检出「拿效果图充底图 / 充元素」的自证（§8.11 禁止自证，§8.23 实测最严重的坑）。

    判据（高精度，只打真目标）：元素 bbox 覆盖 ≥90% 画布 **且** 全不透明 **且** 其渲染结果
    与效果图同区 mean_abs_diff < SELFCERT_DIFF。此时拼装图与效果图必然逐像素相同，
    §8.11 的拼装 diff 这条判据**完全失效**（实测 00-02/03/04 三屏都报 0.000）。

    另统计（仅打印，不判负）`opaque_match_frac`：所有「不透明 + 与效果图同区逐像素相同 +
    自身有结构」元素的面积占画布比 —— 该数值高＝这些区域的 diff 不是独立证据，
    供 §8.11 要求的「该屏 diff 不构成独立验证」声明取值。
    """
    CW, CH = canvas
    area = CW * CH
    full, info_frac = [], 0.0
    for e in els:
        f = str(e.get("file", ""))
        if not f or f.startswith("text:") or not e.get("_abs"):
            continue
        x, y, w, h = (int(e.get(k, 0)) for k in ("x", "y", "w", "h"))
        if w <= 0 or h <= 0:
            continue
        x0, y0, x1, y1 = max(x, 0), max(y, 0), min(x + w, CW), min(y + h, CH)
        if x1 <= x0 or y1 <= y0:
            continue
        try:
            tile = load_tile_rgba(e["_abs"], w, h)
        except Exception:
            continue
        sub = tile[y0 - y:y1 - y, x0 - x:x1 - x]
        if sub.size == 0:
            continue
        er = shot[y0:y1, x0:x1]
        a = (sub[..., 3:4] / 255.0)
        rgb = sub[..., :3]
        # 与「效果图本身」比对：裁切件的 rgb 即该处合成结果 → 差 0；
        # 独立来源的图层（基线底图 / 异色变体）必然有差。
        diff = float(np.abs(rgb - er).mean())
        if diff >= SELFCERT_DIFF:
            continue
        opaque = bool(np.all(sub[..., 3] >= 250))
        lum = rgb.mean(axis=2)
        std = float(lum.std()) if lum.size else 0.0
        frac = ((x1 - x0) * (y1 - y0)) / area
        if opaque and std > STD_STRUCT:
            info_frac += frac
        if opaque and frac >= FULLSCREEN_FRAC:
            full.append({"z": e.get("z"), "name": e.get("name"),
                         "bbox": [x, y, w, h], "diff": round(diff, 3),
                         "frac": round(frac, 3)})
    return {"full_screen": full, "opaque_match_frac": round(info_frac, 4)}


# ---------------------------------------------------------------- main

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("page_dir")
    ap.add_argument("--ui-root", default=None)
    ap.add_argument("--expect", default="效果图")
    ap.add_argument("--font", default=None, help="渲染 text: 元素所用 TTF（可选）")
    ap.add_argument("--struct-max", type=float, default=None,
                    help=f"结构区验收线；优先级 CLI > manifest.gate > 默认 {DEFAULT_STRUCT_MAX}"
                         "（§8.11 目标值 2；默认抬高到 2.5 的理由见脚本头注释与 SKILL.md §8.25）")
    ap.add_argument("--all-max", type=float, default=None,
                    help=f"全图验收线；优先级 CLI > manifest.gate > 默认 {DEFAULT_ALL_MAX}")
    ap.add_argument("--skip-geometry", action="store_true", help="跳过逐元素坐标校验（§8.19，约 20s+）")
    ap.add_argument("--json", default=None, help="gate.json 输出路径（默认 <产物目录>/gate.json）")
    ap.add_argument("--out", default=None,
                    help="产物目录（默认 <页面>/_verify）。**批量扫描务必指向独立目录** —— "
                         "否则会重写各屏 _verify/（部分是已跟踪文件，会污染并发会话的工作树）")
    ap.add_argument("--quiet", action="store_true")
    a = ap.parse_args()

    page = os.path.abspath(a.page_dir)
    ui_root = os.path.abspath(a.ui_root) if a.ui_root else os.path.abspath(os.path.join(page, "..", ".."))
    out_dir = os.path.abspath(a.out) if a.out else os.path.join(page, "_verify")
    os.makedirs(out_dir, exist_ok=True)
    json_path = a.json or os.path.join(out_dir, "gate.json")

    def say(*s):
        if not a.quiet:
            print(*s)

    m, els = uv.load_manifest(page, ui_root)
    screen = m.get("screen", os.path.basename(page))
    canvas = (m.get("canvas", {}).get("w", 1024), m.get("canvas", {}).get("h", 600))

    g = m.get("gate") or {}
    struct_max = (a.struct_max if a.struct_max is not None
                  else float(g.get("struct_max", DEFAULT_STRUCT_MAX)))
    all_max = (a.all_max if a.all_max is not None
               else float(g.get("all_max", DEFAULT_ALL_MAX)))
    line_src = ("CLI" if a.struct_max is not None or a.all_max is not None
                else ("manifest.gate" if g else "默认"))
    waiver = g.get("waiver")

    checks, metrics = [], {}

    def add(key, name, result, detail, **extra):
        checks.append(dict(key=key, name=name, result=result, detail=detail, **extra))

    say(f"╔═ UIUE 收工门控 — {screen}")
    say(f"║  页面 {page}")
    say(f"║  验收线 结构区 ≤{struct_max}/255 · 全图 ≤{all_max}/255（来源 {line_src}）"
        + (f" · 放宽理由：{waiver}" if waiver else ""))

    # ---- 1/2/3/4：uiue_verify 主跑（产出 composite.png / blocks.json / report.md）
    cmd = [sys.executable, os.path.join(HERE, "uiue_verify.py"), page,
           "--ui-root", ui_root, "--expect", a.expect, "--mode", "all", "--out", out_dir]
    if a.font:
        cmd += ["--font", a.font]
    rc, out = run(cmd)
    if rc != 0:
        add("verify", "uiue_verify 主跑", "FAIL", out.strip()[-400:] or f"退出码 {rc}")
        return finish(checks, metrics, screen, page, ui_root, a, json_path, line_src, waiver,
                      struct_max, all_max, say)

    # 1 健康检查：直接用库函数取值，避免解析 markdown
    issues = uv.health_check(m, els, page, ui_root)
    add("health", "文档健康检查（断链/重名/尺寸/越界/z序）", "PASS" if not issues else "FAIL",
        f"{len(issues)} 项" + ("；" + "；".join(issues[:4]) if issues else "（全过）"),
        items=issues)
    metrics["health_issues"] = issues

    # 2 拼装缺失
    _, skipped, missing = uv.assemble(els)
    miss = [f"z{e.get('z')}「{e.get('name')}」{e.get('file')}" for e in missing]
    add("missing", "拼装缺失（切片断链/打不开）", "PASS" if not miss else "FAIL",
        f"{len(miss)} 个" + ("；" + "；".join(miss[:4]) if miss else "（全过）"),
        items=miss)
    metrics["missing"] = miss
    metrics["text_elements"] = len(skipped)

    # 3/4 分区残差（§8.11）
    bj = os.path.join(out_dir, "blocks.json")
    stats, mean_all = None, None
    if os.path.exists(bj):
        d = json.load(open(bj, encoding="utf-8"))
        stats, mean_all = d.get("stats"), d.get("mean")
    metrics["stats"] = stats
    metrics["mean_all"] = mean_all

    ms = (stats or {}).get("mean_struct")
    if ms is None:
        add("struct", f"结构区残差（≤{struct_max}/255）", "SKIP",
            "结构区样本 <5%（该屏几乎全为 text: 元素），改由全图判定")
    else:
        add("struct", f"结构区残差（≤{struct_max}/255）", "PASS" if ms <= struct_max else "FAIL",
            f"{ms:.3f}/255" + (f"（本屏放宽自 {DEFAULT_STRUCT_MAX}/255）"
                               if struct_max != DEFAULT_STRUCT_MAX else ""))
    if mean_all is None:
        add("all", f"全图残差（≤{all_max}/255）", "SKIP", "未产出 blocks.json")
    else:
        add("all", f"全图残差（≤{all_max}/255）", "PASS" if mean_all <= all_max else "FAIL",
            f"{mean_all:.3f}/255")
        mt = (stats or {}).get("mean_text")
        tf = (stats or {}).get("text_frac")
        if mt is not None:
            say(f"║  文字区 {mt:.3f}/255（{tf * 100:.2f}% 面积，单列报数不设线）")

    # ---- 5 状态白名单（§8.17）
    sv = os.path.join(page, "state-visibility.json")
    if not os.path.exists(sv):
        add("state", "状态白名单（§8.17）", "SKIP", "本屏无 state-visibility.json")
    else:
        r = sva.audit_screen(sv, 0.3)
        metrics["state_visibility"] = r
        res = {"OK": "PASS", "DRIFT": "PASS", "BROKEN": "FAIL"}.get(r["status"], "WARN")
        det = f"{r['status']} 死编号 {r['dead']} 漂移 {r['shifted']} / 白名单 {r['total']}"
        if r["status"] == "DRIFT":
            det += "（快照过期但过滤行为正确，可不改）"
        if r["status"] == "BROKEN":
            det += " —— 必须按当前 manifest 重生成（§8.17 重生成口径）"
        add("state", "状态白名单（§8.17）", res, det)

    # ---- 6 逐元素坐标（§8.19）
    if a.skip_geometry:
        add("geometry", "逐元素坐标（§8.19）", "SKIP", "--skip-geometry")
    else:
        rc2, out2 = run([sys.executable, os.path.join(HERE, "element_geometry_audit.py"), page,
                         "--ui-root", ui_root, "--expect", a.expect,
                         "--composite", os.path.join(out_dir, "composite.png")])
        with open(os.path.join(out_dir, "geometry_audit.md"), "w", encoding="utf-8") as f:
            f.write(out2)
        bad = [ln for ln in out2.splitlines() if "超差" in ln and ln.startswith("**")]
        add("geometry", "逐元素坐标（§8.19）", "PASS" if rc2 == 0 else "FAIL",
            "全部落点在 ±3px 内" if rc2 == 0 else (bad[0][:200] if bad else f"退出码 {rc2}"))
        metrics["geometry_bad"] = bad

    # ---- 7 验证独立性（§8.11/§8.23）
    exp_path = os.path.join(page, f"{a.expect}.png") if a.expect in ("效果图", "拼装图") else a.expect
    if os.path.exists(exp_path):
        shot = load_shot(exp_path, canvas)
        sc = selfcert_audit(els, shot, canvas)
        metrics["selfcert"] = sc
        if sc["full_screen"]:
            first = sc["full_screen"][0]
            add("selfcert", "验证独立性（§8.11/§8.23）", "FAIL",
                f"检出 {len(sc['full_screen'])} 个整屏不透明自证底图："
                f"z{first['z']}「{first['name']}」{first['bbox']} 占画布 {first['frac']:.0%}、"
                f"与效果图同区差 {first['diff']} —— 拼装 diff 恒≈0，不构成独立验证",
                items=sc["full_screen"])
        else:
            add("selfcert", "验证独立性（§8.11/§8.23）", "PASS",
                f"无整屏自证底图；不透明且逐像素同源元素面积占 {sc['opaque_match_frac']:.1%}"
                "（该比例高＝这些区域的 diff 非独立证据，交付说明需按 §8.11 声明）")
        if mean_all is not None and mean_all < ZERO_MEAN:
            add("zero", "恒零判据提示（§8.23）", "WARN",
                f"全图 {mean_all:.4f}/255 —— 拼装与效果图几乎逐像素相同。"
                "纯色屏 + 设计切片属正常；否则请确认底图不是效果图整屏裁切")
    else:
        add("selfcert", "验证独立性（§8.11/§8.23）", "SKIP", f"参照图不存在：{exp_path}")

    # ---- 8 冗余粗筛（§8.22，仅提示）
    rc3, out3 = run([sys.executable, os.path.join(HERE, "redundancy_audit.py"), page,
                     "--ui-root", ui_root])
    with open(os.path.join(out_dir, "redundancy_audit.md"), "w", encoding="utf-8") as f:
        f.write(out3)
    n_red = out3.count("  IoU ")
    metrics["redundancy_pairs"] = n_red
    add("redundancy", "冗余粗筛（§8.22）", "WARN" if n_red else "PASS",
        f"疑似冗余对 {n_red} 组 —— 脚本只做粗筛，判据是 IoU + 语义，需人判"
        if n_red else "无疑似冗余对")

    return finish(checks, metrics, screen, page, ui_root, a, json_path, line_src, waiver,
                  struct_max, all_max, say)


def finish(checks, metrics, screen, page, ui_root, a, json_path, line_src, waiver,
           struct_max, all_max, say):
    fails = [c for c in checks if c["result"] == "FAIL"]
    verdict = "FAIL" if fails else "PASS"

    say("╠═ 检查明细")
    icon = {"PASS": "✅", "FAIL": "❌", "WARN": "⚠ ", "SKIP": "· "}
    for c in checks:
        say(f"║  {icon.get(c['result'], '?')} {c['name']} — {c['detail']}")
    say("╠═ 结果")
    say(f"║  {'❌ FAIL' if fails else '✅ PASS'}  （硬门失败 {len(fails)} 项"
        f" / 检查 {len(checks)} 项）")
    say("╚═")

    rep = {
        "screen": screen, "page": page, "ui_root": ui_root, "expect": a.expect,
        "generated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "verdict": verdict,
        "lines": {"struct_max": struct_max, "all_max": all_max,
                  "source": line_src, "waiver": waiver},
        "checks": checks, "metrics": metrics,
    }
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(rep, f, ensure_ascii=False, indent=1)
    say(f"报告 → {json_path}")
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
