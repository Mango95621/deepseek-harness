#!/usr/bin/env python3
"""ui_pos_diff.py — 偏差分析（ui-autotune 引擎 第3步）

输入：spec.json + detected.json + --tol → 输出偏差报告（markdown + JSON）。
逐元素：dx/dy（锚点差，屏幕像素）、dw/dh（尺寸差）、判定：
  OK / SHIFTED / MISSING / IDENTITY_MISMATCH（位置对但图/文错）/ IDENTITY_DUP（重影）。

身份判定依据 detected.json（--dump LVGL 通道，detect 同仓输出）：
  - 元素声明 src/text 身份且未命中时，detect 输出 near（槽位附近占位对象）。占位对象
    同类、尺寸相近（≤3×期望、≥期望/3，即 ±200% 量级，杜绝目标被删后大背景冒充小图标）、
    中心落在容差内 → IDENTITY_MISMATCH；否则 MISSING（真缺失）。
  - 屏级重影：detected.identity.src_counts（目录限定尾）中某 src 实际实例数 >
    spec 声明频次（= 声明该 src 的元素数；共享资源如双胎压各自一条、不受影响）→ IDENTITY_DUP。
IDENTITY_MISMATCH / IDENTITY_DUP 都算不收敛，且不触发坐标自动修复（坐标改不了资源/频次），
由 loop 报 exit 1 等人工核。

用法：
  ui_pos_diff.py --spec spec.json --detected detected.json --out deviations.json
  ui_pos_diff.py --spec spec.json --detected detected.json --tol 8 --md report.md

deviations.json：
  {"screen":..., "tol":8, "deviations":[
    {"id":..., "expected_anchor":{"x":..,"y":..}, "actual_anchor":{"x":..,"y":..},
     "dx":0,"dy":7,"dw":..,"dh":..,"verdict":"SHIFTED","found":true,
     "expected":{...}, "actual":{...}},
    {"id":..., "verdict":"IDENTITY_MISMATCH", "reason":"...", ...},
    {"id":..., "verdict":"IDENTITY_DUP", "reason":"...", ...}
  ], "summary":{ok,shifted,missing,mismatch,dup,total}}
"""
import argparse
import json
import re
import sys


def _src_tail(src):
    """图片 src 的目录限定尾（与 ui_pos_detect._src_tail 同口径）：取 /rodata/img/ 之后相对路径，
    使 bg/ 与 status/ 同名资源各自独立计数。无该前缀退化为整串。"""
    m = re.search(r"(?:^|/)rodata/img/(.+)$", src)
    if m:
        return m.group(1)
    m = re.search(r"/img/(.+)$", src)
    if m:
        return m.group(1)
    return src


def anchor_pt(box, anchor):
    """按锚点类型取比较点：top-left = 框左上角；center = 框质心。
    文本标签的 w/h 由内容自动尺寸，开发者坐标语义是左上角 (x,y) → 默认 top-left。"""
    if anchor == "center":
        return {"x": box["x"] + box.get("w", 0) / 2.0, "y": box["y"] + box.get("h", 0) / 2.0}
    return {"x": box["x"], "y": box["y"]}


def main():
    ap = argparse.ArgumentParser(description="ui-autotune 偏差分析")
    ap.add_argument("--spec", metavar="FILE", required=True)
    ap.add_argument("--detected", metavar="FILE", required=True)
    ap.add_argument("--tol", type=float, default=8, help="判定 SHIFTED 的质心容差（px）")
    ap.add_argument("--out", metavar="FILE", help="输出 deviations.json")
    ap.add_argument("--md", metavar="FILE", help="输出 markdown 报告")
    args = ap.parse_args()

    with open(args.spec, encoding="utf-8") as f:
        spec = json.load(f)
    with open(args.detected, encoding="utf-8") as f:
        det = json.load(f)

    det_by_id = {d["id"]: d for d in det["detected"]}
    tol = args.tol
    devs = []

    for el in spec["elements"]:
        eid = el["id"]
        exp = el["expected"]
        ew, eh = exp.get("w", 40), exp.get("h", 30)
        anchor = el.get("anchor", "top-left")
        exp_a = anchor_pt(exp, anchor)
        exp_c = {"x": exp["x"] + ew / 2.0, "y": exp["y"] + eh / 2.0}
        d = det_by_id.get(eid)
        optional = bool(el.get("optional", False))

        if not d or not d.get("found"):
            # ---- 未命中：身份占位判型（MISSING vs IDENTITY_MISMATCH） ----
            el_identity = bool(el.get("src") or el.get("text"))
            reason = (d or {}).get("reason", "no_detect")
            actual = None
            act_a = None
            near = (d or {}).get("near") if d else None
            if el_identity and near:
                # 尺寸校验 ±200% 量级：目标被删后大背景/大容器不冒充小图标 → 判 MISSING
                size_ok = (near["w"] <= 3 * ew + 4 and near["h"] <= 3 * eh + 4
                           and near["w"] >= max(2, ew // 3) and near["h"] >= max(2, eh // 3))
                nc_x = near["x"] + near["w"] / 2.0
                nc_y = near["y"] + near["h"] / 2.0
                in_tol = abs(nc_x - exp_c["x"]) <= tol and abs(nc_y - exp_c["y"]) <= tol
                if size_ok and in_tol:
                    want = el.get("src") or ("text:" + el.get("text", ""))
                    have = near.get("src") or ("text:" + near.get("text", "")) or "<obj>"
                    reason = "identity_mismatch_near"
                    if near.get("src") and near.get("src") != "<var>":
                        reason += f"（期望 {want}，槽位实为 {near['src']}）"
                    elif near.get("text"):
                        reason += f"（期望 {want}，槽位实为文字「{near['text']}」）"
                    actual = {"x": near["x"], "y": near["y"], "w": near["w"], "h": near["h"]}
                    act_a = anchor_pt(actual, anchor)
            verdict = "IDENTITY_MISMATCH" if actual else "MISSING"
            devs.append({
                "id": eid, "label": el.get("label", eid),
                "optional": optional, "anchor": anchor,
                "expected_anchor": {"x": round(exp_a["x"], 1), "y": round(exp_a["y"], 1)},
                "actual_anchor": (None if act_a is None
                                  else {"x": round(act_a["x"], 1), "y": round(act_a["y"], 1)}),
                "dx": None, "dy": None, "dw": None, "dh": None,
                "verdict": verdict, "found": actual is not None,
                "reason": reason,
                "expected": exp, "actual": actual,
            })
            continue

        act = d["actual"]
        act_a = anchor_pt(act, anchor)
        dx = act_a["x"] - exp_a["x"]
        dy = act_a["y"] - exp_a["y"]
        dw = act.get("w", 0) - exp.get("w", 0)
        dh = act.get("h", 0) - exp.get("h", 0)
        verdict = "OK" if (abs(dx) <= tol and abs(dy) <= tol) else "SHIFTED"
        devs.append({
            "id": eid, "label": el.get("label", eid),
            "optional": optional, "anchor": anchor,
            "expected_anchor": {"x": round(exp_a["x"], 1), "y": round(exp_a["y"], 1)},
            "actual_anchor": {"x": round(act_a["x"], 1), "y": round(act_a["y"], 1)},
            "dx": round(dx, 1), "dy": round(dy, 1), "dw": dw, "dh": dh,
            "verdict": verdict, "found": True,
            "reason": (d or {}).get("reason", ""),
            "expected": exp, "actual": act,
        })

    # ---- 屏级重影 IDENTITY_DUP：同 src 实际实例数 > spec 声明频次 ----
    dup_devs = []
    src_counts = (det.get("identity") or {}).get("src_counts") or {}
    expected = {}
    for el in spec["elements"]:
        s = el.get("src")
        if s:
            t = _src_tail(s)
            expected[t] = expected.get(t, 0) + 1
    first_by_tail = {}
    for el in spec["elements"]:
        s = el.get("src")
        if s:
            first_by_tail.setdefault(_src_tail(s), el["id"])
    for t, exp_n in expected.items():
        act_n = src_counts.get(t, 0)
        if act_n > exp_n:
            dup_devs.append({
                "id": first_by_tail.get(t, t),
                "label": f"{t} ×{act_n}（声明 {exp_n}）",
                "optional": False, "anchor": "top-left",
                "expected_anchor": None, "actual_anchor": None,
                "dx": None, "dy": None, "dw": None, "dh": None,
                "verdict": "IDENTITY_DUP", "found": True,
                "reason": f"同 src 实际实例 {act_n} 次 > spec 声明 {exp_n}（重影/重复创建；"
                          f"资源层问题，坐标修不了）",
                "expected": None, "actual": None,
            })

    shifted = [d for d in devs if d["verdict"] == "SHIFTED"]
    missing = [d for d in devs if d["verdict"] == "MISSING"]
    mismatch = [d for d in devs if d["verdict"] == "IDENTITY_MISMATCH"]
    ok = [d for d in devs if d["verdict"] == "OK"]
    summary = {"screen": spec.get("screen", ""), "tol": tol,
               "ok_count": len(ok), "shifted_count": len(shifted),
               "missing_count": len(missing), "mismatch_count": len(mismatch),
               "dup_count": len(dup_devs), "total": len(devs)}
    all_devs = devs + dup_devs

    # ---- markdown 报告 ----
    md = []
    md.append(f"# UI 位置偏差报告 — {spec.get('screen', '')}")
    md.append("")
    md.append(f"- 容差: ±{tol}px（质心）")
    md.append(f"- 结果: **OK {len(ok)} / SHIFTED {len(shifted)} / MISSING {len(missing)}"
              f" / IDENTITY_MISMATCH {len(mismatch)} / IDENTITY_DUP {len(dup_devs)}"
              f" / 共 {len(devs)} 元素**")
    md.append("")
    md.append("| 元素 | 锚点 | 期望 | 实际 | dx | dy | 判定 |")
    md.append("|---|---|---|---|---|---|---|")
    for d in all_devs:
        ec = "-" if not d.get("expected_anchor") else \
            f"({d['expected_anchor']['x']:.0f},{d['expected_anchor']['y']:.0f})"
        ac = "-" if not d.get("actual_anchor") else \
            f"({d['actual_anchor']['x']:.0f},{d['actual_anchor']['y']:.0f})"
        dxs = "-" if d["dx"] is None else f"{d['dx']:+.0f}"
        dys = "-" if d["dy"] is None else f"{d['dy']:+.0f}"
        md.append(f"| {d['label']} | {d.get('anchor', 'top-left')} | {ec} | {ac} | {dxs} | {dys} | {d['verdict']} |")
    md.append("")
    if shifted:
        md.append("## SHIFTED 元素（待修复）")
        for d in shifted:
            md.append(f"- **{d['label']}** ({d['id']}): dx={d['dx']:+.0f} dy={d['dy']:+.0f}")
    if missing:
        md.append("## MISSING 元素（未渲染）")
        for d in missing:
            md.append(f"- **{d['label']}** ({d['id']}): {d.get('reason', '')}（代码定义但可能未创建/被隐藏）")
    if mismatch:
        md.append("## IDENTITY_MISMATCH 元素（位置对但图/文错，坐标修不了 → 人工核）")
        for d in mismatch:
            md.append(f"- **{d['label']}** ({d['id']}): {d.get('reason', '')}")
    if dup_devs:
        md.append("## IDENTITY_DUP 元素（重影/重复创建，坐标修不了 → 人工核）")
        for d in dup_devs:
            md.append(f"- **{d['label']}** ({d['id']}): {d.get('reason', '')}")
    md.append("")

    out = {"screen": spec.get("screen", ""), "tol": tol,
           "deviations": all_devs, "summary": summary}
    text = json.dumps(out, ensure_ascii=False, indent=2)

    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(text + "\n")
        print(f"deviations 已写 {args.out}")
    else:
        print(text)
    if args.md:
        with open(args.md, "w", encoding="utf-8") as f:
            f.write("\n".join(md))
        print(f"markdown 报告已写 {args.md}")
    # stdout 摘要（供 loop / 编排器判定）
    print(f"RESULT ok={summary['ok_count']} shifted={summary['shifted_count']} "
          f"missing={summary['missing_count']} mismatch={summary['mismatch_count']} "
          f"dup={summary['dup_count']} total={summary['total']}",
          file=sys.stderr)


if __name__ == "__main__":
    main()
