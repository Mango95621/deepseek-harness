#!/usr/bin/env python3
"""ui-visual 看稿台:mgdoc + asset-map + families → HTML 看稿台 + 全尺寸预览图 + 核对报告模板。

用法: python3 board.py --mgdoc D/mgdoc.json --asset-map D/asset-map.json \
          --families D/families.json --out D
"""
import argparse
import datetime
import json
import os

from PIL import Image, ImageDraw


def now():
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def render_screen_png(scr, mgdir, amap, out_png, highlight_bbox=None):
    """1:1 合成预览:位图贴图 + 其余元素描边框+语义名。"""
    w = scr["canvas"]["width"] or 1024
    h = scr["canvas"]["height"] or 600
    img = Image.new("RGB", (w, h), "#0D1421")
    d = ImageDraw.Draw(img)
    els = sorted(scr["elements"], key=lambda e: e.get("z", 0))
    for el in els:
        x, y, ew, eh = el["rect"]
        drawn = False
        for rel in el.get("assetFiles", []):
            p = os.path.join(mgdir, rel)
            if os.path.exists(p):
                try:
                    with Image.open(p) as im:
                        img.paste(im.resize((max(1, int(ew)), max(1, int(eh)))),
                                  (int(x), int(y)))
                    drawn = True
                    break
                except Exception:  # noqa: BLE001
                    pass
        if not drawn:
            d.rectangle([x, y, x + ew, y + eh], outline="#4A7BC0", width=1)
            label = el["name"][:24]
            if el.get("text"):
                label += f" ▸{str(el['text'])[:18]}"
            d.text((x + 3, y + 3), label, fill="#8FB8E8")
    if highlight_bbox:
        bx, by, bw, bh = highlight_bbox
        d.rectangle([bx, by, bx + bw, by + bh], outline="#FF5555", width=3)
    img.save(out_png)


def build_html(screens, amap, families, outdir):
    data = {"screens": [], "families": families.get("families", [])}
    for scr in screens:
        els = []
        for el in sorted(scr["elements"], key=lambda e: e.get("z", 0)):
            # board/index.html 在 mgdoc 目录的 board/ 子目录,素材路径回退一级
            files = ["../" + f for f in el.get("assetFiles", [])]
            els.append({"name": el["name"], "type": el["type"],
                        "rect": el["rect"], "text": el.get("text"),
                        "files": files})
        data["screens"].append({"id": scr["id"], "name": scr["name"],
                                "w": scr["canvas"]["width"],
                                "h": scr["canvas"]["height"], "els": els})
    # 族 → 屏着色映射
    fam_of = {}
    for i, f in enumerate(data["families"]):
        for sid in f["screens"]:
            fam_of[sid] = f"{f['id']}"
    data["fam_of"] = fam_of
    colors = ["#E8B34B", "#5BD97C", "#5B8DD9", "#D95B8A", "#9B5BD9", "#5BD9C4"]
    data["colors"] = colors

    html = """<!DOCTYPE html><html><head><meta charset="utf-8">
<title>ui-visual 看稿台</title><style>
body{margin:0;font:14px/1.5 system-ui;background:#12161F;color:#DDE5F0;display:flex}
#side{width:260px;overflow-y:auto;border-right:1px solid #2A3242;padding:8px}
.scr{padding:6px 8px;margin:2px 0;border-radius:4px;cursor:pointer;border-left:4px solid #444}
.scr.on{background:#2A3648}
#main{flex:1;padding:16px}
#stage{position:relative;background:#0D1421;box-shadow:0 0 24px #000;
  transform-origin:top left}
#stage img,#stage div.el{position:absolute;box-sizing:border-box}
#stage div.el{border:1px solid #4A7BC0;color:#8FB8E8;font-size:11px;padding:1px 3px;overflow:hidden}
#bar{margin-bottom:10px}
button{background:#2A3648;color:#DDE5F0;border:1px solid #3A4658;border-radius:4px;
  padding:4px 12px;margin-right:6px;cursor:pointer}
button.on{background:#3D5A80}
.bbox{position:absolute;border:3px dashed #FF5555;pointer-events:none}
</style></head><body><div id="side"></div><div id="main">
<div id="bar"></div><div id="stage"></div></div>
<script>
const DATA = __DATA__;
const side=document.getElementById('side'),bar=document.getElementById('bar'),
      stage=document.getElementById('stage');
let cur=null;
DATA.screens.forEach((s,i)=>{
  const d=document.createElement('div');d.className='scr';
  const fid=DATA.fam_of[s.id];
  d.style.borderLeftColor=fid?DATA.colors[parseInt(fid.slice(1))%DATA.colors.length]:'#666';
  d.textContent=(fid?fid+' ':'')+s.name;
  d.onclick=()=>show(i);side.appendChild(d);s._el=d;
});
function show(i){
  const s=DATA.screens[i];
  DATA.screens.forEach(x=>x._el.classList.remove('on'));s._el.classList.add('on');
  cur=s;stage.innerHTML='';stage.style.width=s.w+'px';stage.style.height=s.h+'px';
  const W=Math.min(s.w,(window.innerWidth-300)/s.w), H=W*(s.h/s.w);
  stage.style.transform=`scale(${W})`;
  s.els.forEach(e=>{
    const [x,y,w,h]=e.rect;
    if(e.files&&e.files.length){
      const im=document.createElement('img');im.src=e.files[0];
      im.style.cssText=`left:${x}px;top:${y}px;width:${w}px;height:${h}px`;
      im.title=e.name;stage.appendChild(im);
    }else{
      const dv=document.createElement('div');dv.className='el';
      dv.style.cssText=`left:${x}px;top:${y}px;width:${w}px;height:${h}px`;
      dv.textContent=e.name+(e.text?' ▸'+String(e.text).slice(0,20):'');
      stage.appendChild(dv);
    }
  });
  // 族内变化区(红虚线)
  const fam=DATA.families.find(f=>f.screens.includes(s.id));
  bar.innerHTML='';
  if(fam){
    const tag=document.createElement('span');tag.textContent=fam.id+' ';
    tag.style.cssText='color:#E8B34B;margin-right:8px';bar.appendChild(tag);
    fam.variants.forEach(v=>{
      const b=document.createElement('button');
      b.textContent=v.state+(v.screen===s.id?' ●':'');
      if(v.screen===s.id)b.classList.add('on');
      b.onclick=()=>{
        stage.querySelectorAll('.bbox').forEach(x=>x.remove());
        const vs=DATA.screens.find(x=>x.id===v.screen);show(DATA.screens.indexOf(vs));
        if(v.bbox){const bb=document.createElement('div');bb.className='bbox';
          bb.style.cssText=`left:${v.bbox[0]}px;top:${v.bbox[1]}px;width:${v.bbox[2]}px;height:${v.bbox[3]}px`;
          stage.appendChild(bb);}
      };
      bar.appendChild(b);
    });
  }
}
show(0);
</script></body></html>"""
    html = html.replace("__DATA__", json.dumps(data, ensure_ascii=False))
    os.makedirs(os.path.join(outdir, "board"), exist_ok=True)
    open(os.path.join(outdir, "board", "index.html"), "w",
         encoding="utf-8").write(html)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mgdoc", required=True)
    ap.add_argument("--asset-map", required=True)
    ap.add_argument("--families", required=True)
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    mgdir = os.path.dirname(os.path.abspath(args.mgdoc))
    mgdoc = json.load(open(args.mgdoc, encoding="utf-8"))
    amap = json.load(open(args.asset_map, encoding="utf-8"))
    families = json.load(open(args.families, encoding="utf-8"))
    fams = families.get("families", [])

    build_html(mgdoc["screens"], amap, families, args.out)

    # 全尺寸预览:每族基准屏;变化区红框
    os.makedirs(os.path.join(args.out, "preview"), exist_ok=True)
    for fam in fams:
        ref_id = fam["variants"][0]["screen"] if fam.get("variants") else None
        scr = next((s for s in mgdoc["screens"] if s["id"] == ref_id), None)
        if not scr:
            continue
        bbox = fam["variants"][0].get("bbox")
        render_screen_png(scr, mgdir, amap,
                          os.path.join(args.out, "preview",
                                       f"{fam['id']}.png"), bbox)

    rpt = ["# ui-visual 核对报告", "", f"- 时间: {now()}",
           f"- 屏: {len(mgdoc['screens'])}  族: {len(fams)}", "",
           "| 族 | 基准屏 | 核对结论(通过/偏差) | 偏差说明 |", "|---|---|---|---|"]
    for fam in fams:
        v0 = fam["variants"][0] if fam.get("variants") else {}
        rpt.append(f"| {fam['id']} | {v0.get('name','')} |  |  |")
    open(os.path.join(args.out, "visual-report.md"), "w",
         encoding="utf-8").write("\n".join(rpt) + "\n")
    print(f"看稿台: {os.path.join(args.out, 'board', 'index.html')}")
    print(f"预览图: {os.path.join(args.out, 'preview')}/  报告: visual-report.md")


if __name__ == "__main__":
    main()
