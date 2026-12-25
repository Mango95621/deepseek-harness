#!/usr/bin/env python3
"""mgdoc 出口:uiue-parse 导出产物 → mgdoc.json(统一中间表示)。

支持两种输入(自动识别):
  A. parsed_ui_ue 文档树:  <root>/ui/<域>/<屏>/{manifest.json, 图片/, 效果图.png}
     (manifest.elements: [{name,type,x,y,w,h,z,nodeId,file}];invisible 数组)
  B. runtime export 目录:  <root>/<屏 nodeId>/{elements.json, 图片/, 效果图.png}
     (elements.json: {elements:[{idx,file,name,type,x,y,w,h,nodeId}]})

用法:
  python3 mgdoc_export.py --root <parsed_ui_ue 根或 export 根> --out <outdir> \
      [--domain <域名>](只转指定域,可多域逗号分隔)
"""
import argparse
import datetime
import json
import os
import shutil


def now():
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def detect_mode(root):
    if os.path.isdir(os.path.join(root, "ui")):
        return "parsed"          # parsed_ui_ue 文档树
    if any(f.endswith(".json") and f == "elements.json"
           for _, _, fs in os.walk(root) for f in fs):
        return "export"
    # export 根:子目录直接含 elements.json
    for d in os.listdir(root):
        if os.path.isfile(os.path.join(root, d, "elements.json")):
            return "export"
    return None


def load_screen_parsed(sdir, domain, outdir):
    """parsed_ui_ue 模式:manifest.json → screen;切图/效果图拷入 out/screens/<sid>/。"""
    mf = os.path.join(sdir, "manifest.json")
    m = json.load(open(mf, encoding="utf-8"))
    # invisible 兼容两种形态:名字数组 / 对象数组([{name, invisible, ...}])
    inv_raw = m.get("invisible", [])
    if inv_raw and isinstance(inv_raw[0], dict):
        inv = {it.get("name") for it in inv_raw if it.get("invisible")}
    else:
        inv = set(inv_raw)
    sid = f"S{str(m.get('nodeId', os.path.basename(sdir))).replace(':', '_')}"
    dst = os.path.join(outdir, "screens", sid)
    os.makedirs(dst, exist_ok=True)
    # 图片/ 整目录拷贝(相对 out 的路径跨盘无法 relpath,统一物化到 out 内)
    img_src = os.path.join(sdir, "图片")
    n_img = 0
    if os.path.isdir(img_src):
        for f in os.listdir(img_src):
            shutil.copyfile(os.path.join(img_src, f), os.path.join(dst, f))
            n_img += 1
    els = []
    for i, e in enumerate(m.get("elements", [])):
        f = e.get("file")
        els.append({
            "eid": f"E{i:04d}",
            "name": e.get("name", ""),
            "type": e.get("type", ""),
            "nodeId": e.get("nodeId", ""),
            "rect": [e.get("x", 0), e.get("y", 0), e.get("w", 0), e.get("h", 0)],
            "z": e.get("z", i),
            "visible": e.get("name", "") not in inv,
            "text": None,          # parsed 文档不含逐元素文本(在屏文档/澄清面),不猜
            "assetFiles": [f"screens/{sid}/{f}"] if f else [],
        })
    hero = os.path.join(sdir, "效果图.png")
    thumb = None
    if os.path.isfile(hero):
        shutil.copyfile(hero, os.path.join(dst, "效果图.png"))
        thumb = f"screens/{sid}/效果图.png"
    return {
        "id": sid,
        "source_id": m.get("nodeId", os.path.basename(sdir)),
        "name": m.get("screen", os.path.basename(sdir)),
        "domain": domain,
        "canvas": {"width": 1024, "height": 600},
        "thumbnail": thumb,
        "elements": els,
    }


def load_screen_export(sdir, outdir):
    """runtime export 模式:elements.json → screen;切图/效果图拷入 out/screens/<sid>/。"""
    ej = json.load(open(os.path.join(sdir, "elements.json"), encoding="utf-8"))
    sid = f"S{os.path.basename(sdir).replace(':', '_')}"
    dst = os.path.join(outdir, "screens", sid)
    os.makedirs(dst, exist_ok=True)
    img_src = os.path.join(sdir, "图片")
    if os.path.isdir(img_src):
        for f in os.listdir(img_src):
            shutil.copyfile(os.path.join(img_src, f), os.path.join(dst, f))
    els = []
    for i, e in enumerate(ej.get("elements", [])):
        f = e.get("file")
        els.append({
            "eid": f"E{i:04d}",
            "name": e.get("name", ""),
            "type": e.get("type", ""),
            "nodeId": e.get("nodeId", ""),
            "rect": [e.get("x", 0), e.get("y", 0), e.get("w", 0), e.get("h", 0)],
            "z": e.get("idx", i),
            "visible": True,       # export 只含导出成功的可见元素
            "text": e.get("text"),
            "font": e.get("font"),
            "assetFiles": [f"screens/{sid}/{f}"] if f else [],
        })
    hero = os.path.join(sdir, "效果图.png")
    thumb = None
    if os.path.isfile(hero):
        shutil.copyfile(hero, os.path.join(dst, "效果图.png"))
        thumb = f"screens/{sid}/效果图.png"
    return {
        "id": sid,
        "source_id": os.path.basename(sdir),
        "name": ej.get("screen", os.path.basename(sdir)),
        "domain": ej.get("domain", ""),
        "canvas": {"width": ej.get("width", 1024), "height": ej.get("height", 600)},
        "thumbnail": thumb,
        "elements": els,
    }


ROOT_OUT = [None]  # 兼容占位(现改为拷贝物化,不再用 relpath 跨盘)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--domain", default="")
    args = ap.parse_args()

    root = os.path.abspath(args.root)
    outdir = os.path.abspath(args.out)
    os.makedirs(outdir, exist_ok=True)
    mode = detect_mode(root)
    if not mode:
        raise SystemExit(f"无法识别输入类型(parsed_ui_ue / export): {root}")
    want = [d for d in args.domain.split(",") if d]
    screens = []

    if mode == "parsed":
        ui_root = os.path.join(root, "ui")
        for domain in sorted(os.listdir(ui_root)):
            dpath = os.path.join(ui_root, domain)
            if not os.path.isdir(dpath) or (want and domain not in want):
                continue
            for scr in sorted(os.listdir(dpath)):
                sdir = os.path.join(dpath, scr)
                if os.path.isfile(os.path.join(sdir, "manifest.json")):
                    screens.append(load_screen_parsed(sdir, domain, outdir))
    else:
        for d in sorted(os.listdir(root)):
            sdir = os.path.join(root, d)
            if os.path.isfile(os.path.join(sdir, "elements.json")):
                screens.append(load_screen_export(sdir, outdir))

    mgdoc = {"mgdoc_version": "1.0",
             "source": {"tool": "uiue-parse", "root": root, "mode": mode,
                        "collected_at": now()},
             "domain": want[0] if len(want) == 1 else "",
             "screens": screens}
    os.makedirs(args.out, exist_ok=True)
    out = os.path.join(args.out, "mgdoc.json")
    json.dump(mgdoc, open(out, "w", encoding="utf-8"),
              ensure_ascii=False, indent=1)
    n_el = sum(len(s["elements"]) for s in screens)
    n_img = sum(1 for s in screens for e in s["elements"] if e["assetFiles"])
    print(f"[{mode}] 屏 {len(screens)}  元素 {n_el}(含切图 {n_img}) → {out}")


if __name__ == "__main__":
    main()
