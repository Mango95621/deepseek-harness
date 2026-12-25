#!/usr/bin/env python3
"""ui-visual 交互模拟器:族内状态切换可点、可验证(UE 逻辑预演)。

模拟 页面骨架生成 生成的 ApplyState 语义:
  底座常驻 + 变化区切换(同状态短路)+ 切换日志。
用法: python3 simulator.py --mgdoc D/mgdoc.json --families D/families.json --out D
产物: simulator/index.html(浏览器打开,无需服务器)
"""
import argparse
import datetime
import json
import os


def now():
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mgdoc", required=True)
    ap.add_argument("--families", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--domain", default="")
    args = ap.parse_args()

    mgdoc = json.load(open(args.mgdoc, encoding="utf-8"))
    fams_all = json.load(open(args.families, encoding="utf-8"))["families"]
    screens = {s["id"]: s for s in mgdoc["screens"]}

    if args.domain:
        fams = [f for f in fams_all
                if any(screens[sid].get("domain") == args.domain
                       for sid in f["screens"] if sid in screens)]
    else:
        fams = fams_all

    screens_domain = {s["id"]: s.get("domain", "") for s in mgdoc["screens"]}
    # 组装:每族 → {variants: [{state, screenId, els}], 底座 = 首屏全量}
    data = []
    for f in fams:
        variants = []
        for v in f.get("variants", []):
            scr = screens.get(v.get("screen"))
            if not scr:
                continue
            variants.append({
                "state": v["state"], "name": v.get("name", ""),
                "screenId": v["screen"], "domain": screens_domain.get(v["screen"], ""),
                "els": [{"name": e["name"], "rect": e["rect"],
                         "files": e.get("assetFiles", []),
                         "text": e.get("text")}
                        for e in sorted(scr["elements"], key=lambda x: x.get("z", 0))],
                "changeEls": sorted({c.get("element", "") for c in v.get("changes", [])
                                     if c.get("element")}),
                "ueNotes": screens.get(v.get("screen"), {}).get("ueNotes", []),
            })
        if len(variants) < 1:
            continue
        data.append({"id": f["id"], "domain": f.get("domain", ""),
                     "variants": variants})

    html = """<!DOCTYPE html><html><head><meta charset="utf-8">
<title>ui-visual 交互模拟器 · UE 切换验证</title><style>
body{margin:0;font:14px/1.5 system-ui;background:#12161F;color:#DDE5F0;display:flex;height:100vh}
#left{width:280px;border-right:1px solid #2A3242;padding:10px;overflow-y:auto}
#left h3{margin:6px 0;font-size:13px;color:#8FA3BF}
.fam{padding:5px 8px;margin:2px 0;border-radius:4px;cursor:pointer;background:#1A2130}
.fam.on{background:#3D5A80}
#main{flex:1;display:flex;flex-direction:column;padding:12px;overflow:hidden}
#top{display:flex;gap:8px;align-items:center;margin-bottom:8px;flex-wrap:wrap}
.stbtn{background:#2A3648;color:#DDE5F0;border:1px solid #3A4658;border-radius:4px;
  padding:5px 14px;cursor:pointer;font-size:13px}
.stbtn.on{background:#B8541F;border-color:#E8B34B;font-weight:bold}
#stageWrap{position:relative;flex:0 0 auto}
#stage{position:relative;background:#0D1421;transform-origin:top left}
#stage img,#stage div.el{position:absolute;box-sizing:border-box}
#stage div.el{border:1px solid #4A7BC0;color:#8FB8E8;font-size:11px;padding:1px 3px;overflow:hidden}
.flash{outline:3px solid #FF5555;outline-offset:-1px}
#logWrap{margin-top:10px;flex:1;overflow-y:auto;background:#0D1421;border:1px solid #2A3242;
  border-radius:6px;padding:8px;font:12px/1.6 Consolas,monospace}
#logWrap .t{color:#6B7C93}
#logWrap .ok{color:#7CC97C}
#logWrap .hi{color:#E8B34B}
</style></head><body>
<div id="left"><h3>族(点击选择)</h3><div id="famList"></div></div>
<div id="main">
  <div id="top"><b id="famTitle"></b><span id="stBtns" style="display:flex;gap:6px;flex-wrap:wrap"></span></div>
  <div id="stageWrap"><div id="stage"></div></div>
  <div id="logWrap"><div class="t">// ApplyState 切换日志(模拟 页面骨架生成 生成代码的行为)</div></div>
</div>
<script>
const FAMS = __DATA__;
const screens_domain = __DOMAINS__;
const famList=document.getElementById('famList'),stage=document.getElementById('stage'),
      stBtns=document.getElementById('stBtns'),logWrap=document.getElementById('logWrap');
let curFam=null,curState=-1,curFamIdx=0;let SCREEN_INDEX={};
function log(html){
  const d=document.createElement('div');
  d.innerHTML=`<span class="t">[${new Date().toLocaleTimeString()}]</span> `+html;
  logWrap.appendChild(d);logWrap.scrollTop=logWrap.scrollHeight;
}
FAMS.forEach(f=>f.variants.forEach(v=>{SCREEN_INDEX[v.screenId]={domain:v.domain};}));
FAMS.forEach((f,i)=>{
  const d=document.createElement('div');d.className='fam';
  d.textContent=`${f.id}(${f.variants.length}态)`;
  d.onclick=()=>pick(i);famList.appendChild(d);f._el=d;
});
function pick(i){
  curFamIdx=i;
  FAMS.forEach(x=>x._el.classList.remove('on'));FAMS[i]._el.classList.add('on');
  curFam=FAMS[i];curState=-1;
  document.getElementById('famTitle').textContent=
    curFam.id+' · '+(curFam.domain||'')+'('+curFam.variants.length+'个状态)';
  stBtns.innerHTML='';
  curFam.variants.forEach((v,k)=>{
    const b=document.createElement('button');b.className='stbtn';b.textContent=v.state;
    b.onclick=()=>applyState(k);stBtns.appendChild(b);v._btn=b;
  });
  logWrap.innerHTML='<div class="t">// 进入族 '+curFam.id+'</div>';
  const ueNotes=[];
  curFam.variants.forEach(v=>{ if(v.ueNotes) ueNotes.push(...v.ueNotes.map(t=>({s:v.state,t:t}))); });
  if(ueNotes.length){
    const h=document.createElement('div');
    h.innerHTML='<div class="hi">// UE 注释(设计稿提取,'+ueNotes.length+' 条):</div>';
    logWrap.appendChild(h);
    ueNotes.slice(0,20).forEach(u=>{
      const d2=document.createElement('div');d2.className='t';
      d2.textContent='· ['+u.s+'] '+u.t.slice(0,120);logWrap.appendChild(d2);
    });
  }
  applyState(0);
}
let histStack=[];
const NAV_RULES=[
  [/status_home|home_btn$|^home$/i,"HOME"],
  [/return|_back|LeftNav/i,"BACK"],
  [/radio/i,"DOM:收音机"],[/btphone|蓝牙电话/i,"DOM:蓝牙电话"],
  [/usb|音乐|music/i,"DOM:音乐"],[/video/i,"DOM:视频"],
  [/setting|设置/i,"DOM:设置"],[/空调|hvac|ac_|_ac/i,"DOM:空调"],
];
function navTarget(name){
  for(const [re,t] of NAV_RULES){ if(re.test(name)) return t; }
  return null;
}
function findStateByNav(t){
  // HOME→选 home_F002_home;DOM:x→选该域第一个族第一态
  for(let i=0;i<FAMS.length;i++){
    const f=FAMS[i];
    if(t==="HOME" && /^home_F002_home$/.test(f.variants[0].screenId)) return i;
    for(let k=0;k<f.variants.length;k++){
      const sc=SCREEN_INDEX[f.variants[k].screenId];
      if(sc && sc.domain===t.slice(4)) return i;
    }
  }
  return null;
}
function render(v, prevVar){
  const s=v.els; if(!s.length) return;
  const w=s[0].__w||1024, h=s[0].__h||600;
  // 画布尺寸取族首屏 canvas
  stage.innerHTML='';
  const W=Math.min(1024,(window.innerWidth-340)/ (v.__w||1024));
  stage.style.width=(v.__w||1024)+'px';stage.style.height=(v.__h||600)+'px';
  stage.style.transform=`scale(${W})`;
  stageWrap.style.width=((v.__w||1024)*W)+'px';stageWrap.style.height=((v.__h||600)*W)+'px';
  const prevNames = prevVar? new Set(prevVar.els.map(e=>e.name+'|'+e.rect.join(','))) : null;
  s.forEach(e=>{
    const [x,y,ww,hh]=e.rect;
    let node;
    if(e.files&&e.files.length){
      node=document.createElement('img');node.src='../'+e.files[0];
    }else{
      node=document.createElement('div');node.className='el';
      node.textContent=e.name+(e.text?' ▸'+String(e.text).slice(0,16):'');
    }
    node.style.cssText+=`left:${x}px;top:${y}px;width:${ww}px;height:${hh}px`;
    if(prevVar && !prevNames.has(e.name+'|'+e.rect.join(','))){
      node.classList.add('flash');          // 与上一状态不同 → 变化区高亮
    }
    stage.appendChild(node);
  });
}
function applyStateTo(fi,si,isBack){
  pick(fi); applyState(si);
}
function applyState(k){
  if(!curFam||k===curState) { if(k===curState){log('ApplyState(同状态)→ 短路,不重绘');} return; }
  const prev = curState>=0? curFam.variants[curState] : null;
  const v = curFam.variants[k];
  curFam.variants.forEach(x=>x._btn.classList.remove('on')); v._btn.classList.add('on');
  const changed = v.changeEls.length? '变化区:['+v.changeEls.slice(0,4).join(', ')+(v.changeEls.length>4?'…':'')+']' : '与底座一致';
  log(`ApplyState('${v.state}') ← ${prev?`'${prev.state}'`:'初始'} <span class="ok">✓ 页面不重建,仅切变化区</span> <span class="hi">${changed}</span>`);
  render(v, prev);
  curState=k;
}
pick(0);
</script></body></html>"""
    # 画布尺寸注入:每 variant 取所属屏 canvas
    for f in data:
        for v in f["variants"]:
            scr = screens.get(v["screenId"])
            v["__w"] = scr["canvas"]["width"] if scr else 1024
            v["__h"] = scr["canvas"]["height"] if scr else 600

    domain_map = {s["id"]: s.get("domain", "") for s in mgdoc["screens"]}
    html = html.replace("__DATA__", json.dumps(data, ensure_ascii=False))
    html = html.replace("__DOMAINS__", json.dumps(domain_map, ensure_ascii=False))
    os.makedirs(os.path.join(args.out, "simulator"), exist_ok=True)
    open(os.path.join(args.out, "simulator", "index.html"), "w",
         encoding="utf-8").write(html)
    print(f"交互模拟器: {os.path.join(args.out, 'simulator', 'index.html')} "
          f"(族 {len(data)})  [{now()}]")


if __name__ == "__main__":
    main()
