/**
 * ui-visual interaction simulator: renders family state switching as a
 * clickable standalone HTML page that previews ApplyState semantics.
 * Converted from `simulator.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/ui-visual/simulator
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  compareStrings,
  errorMessage,
  formatTimestamp,
  isRecord,
  pyJsonDumps,
  readJsonFile,
  requireJsonRecord,
  pyStr,
  pyTruthy,
} from './py-compat.ts'
import type { JsonRecord } from './py-compat.ts'

/** Model-facing description of the interaction simulator. */
export const description = 'ui-visual 交互模拟器: 把 mgdoc + families 的族内状态切换生成可点击的 '
  + 'HTML 预演页（ApplyState 同状态短路、变化区高亮与切换日志）。'

/** Operation parameters mirroring the original `simulator.py` CLI flags. */
export const parameters = {
  mgdoc: {
    type: 'string',
    required: true,
    description: 'mgdoc.json 路径。',
  },
  families: {
    type: 'string',
    required: true,
    description: 'families.json 路径。',
  },
  out: {
    type: 'string',
    required: true,
    description: '输出目录（写入 simulator/index.html）。',
  },
  domain: {
    type: 'string',
    description: '只保留包含该域屏的族；默认空字符串表示全部族。',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Fixed element rectangle `[x, y, width, height]`. */
type SimRect = [number, number, number, number]

/** One mgdoc element entry. */
interface SimElement extends JsonRecord {
  name: string
  rect: SimRect
  z?: number
  text?: unknown
  assetFiles?: string[]
}

/** One mgdoc screen entry. */
interface SimScreen extends JsonRecord {
  id: string
  name: string
  domain?: string | null
  canvas: { width?: number | null; height?: number | null }
  elements: SimElement[]
  ueNotes?: unknown
}

/** Parsed mgdoc document. */
interface SimMgdoc extends JsonRecord {
  screens: SimScreen[]
}

/** One raw family variant entry. */
interface RawVariant extends JsonRecord {
  state?: unknown
  name?: unknown
  screen?: string
  changes?: unknown[]
}

/** One raw family entry. */
interface RawFamily extends JsonRecord {
  id: string
  domain?: string | null
  screens?: string[]
  variants?: RawVariant[]
}

/** One serialized element in the simulator data. */
interface SimOutElement {
  name: unknown
  rect: unknown
  files: unknown[]
  text: unknown
}

/** One serialized state variant in the simulator data. */
interface SimOutVariant {
  state: unknown
  name: unknown
  screenId: string
  domain: string | null
  els: SimOutElement[]
  changeEls: string[]
  ueNotes: unknown
  /** Canvas width attached after data construction. */
  __w?: number | null
  /** Canvas height attached after data construction. */
  __h?: number | null
}

/** One serialized family in the simulator data. */
interface SimOutFamily {
  id: unknown
  domain: string | null
  variants: SimOutVariant[]
}

/** HTML shell matching the original simulator; placeholders are replaced with JSON. */
const HTML_TEMPLATE = `<!DOCTYPE html><html><head><meta charset="utf-8">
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
  d.innerHTML=\`<span class="t">[\${new Date().toLocaleTimeString()}]</span> \`+html;
  logWrap.appendChild(d);logWrap.scrollTop=logWrap.scrollHeight;
}
FAMS.forEach(f=>f.variants.forEach(v=>{SCREEN_INDEX[v.screenId]={domain:v.domain};}));
FAMS.forEach((f,i)=>{
  const d=document.createElement('div');d.className='fam';
  d.textContent=\`\${f.id}(\${f.variants.length}态)\`;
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
  stage.style.transform=\`scale(\${W})\`;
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
    node.style.cssText+=\`left:\${x}px;top:\${y}px;width:\${ww}px;height:\${hh}px\`;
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
  log(\`ApplyState('\${v.state}') ← \${prev?\`'\${prev.state}'\`:'初始'} <span class="ok">✓ 页面不重建,仅切变化区</span> <span class="hi">\${changed}</span>\`);
  render(v, prev);
  curState=k;
}
pick(0);
</script></body></html>`

/** Read a field with a Python dict default when the key is absent. */
function fieldOr(record: JsonRecord, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/** Domain value with Python `dict.get("domain", "")` semantics. */
function domainField(screen: SimScreen): string | null {
  if (!Object.hasOwn(screen, 'domain')) return ''
  return screen.domain ?? null
}

/** Sort elements by z ascending, preserving document order on ties. */
function sortedElements(elements: readonly SimElement[]): SimElement[] {
  return [...elements].sort((left, right) => (left.z ?? 0) - (right.z ?? 0))
}

/**
 * Generate the standalone interaction simulator HTML.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed summary, and generated file path.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  try {
    const mgdocPath = resolve(ctx.cwd, args.mgdoc)
    const familiesPath = resolve(ctx.cwd, args.families)
    const outDir = resolve(ctx.cwd, args.out)
    const mgdocRecord = requireJsonRecord(readJsonFile(mgdocPath), 'mgdoc')
    if (!Array.isArray(mgdocRecord.screens)) throw new Error('mgdoc 缺少 screens 数组')
    const mgdoc = mgdocRecord as SimMgdoc
    const familiesRecord = requireJsonRecord(readJsonFile(familiesPath), 'families')
    if (!Array.isArray(familiesRecord.families)) throw new Error('families 缺少 families 数组')
    const famsAll = familiesRecord.families as RawFamily[]
    const screens = new Map<string, SimScreen>()
    for (const screen of mgdoc.screens) screens.set(screen.id, screen)

    const domainFilter = args.domain ?? ''
    const fams = domainFilter
      ? famsAll.filter(family => (family.screens ?? []).some((sid) => {
        const screen = screens.get(sid)
        return screen !== undefined && domainField(screen) === domainFilter
      }))
      : famsAll

    const screensDomain = new Map<string, string | null>()
    for (const screen of mgdoc.screens) screensDomain.set(screen.id, domainField(screen))

    const data: SimOutFamily[] = []
    for (const family of fams) {
      const variants: SimOutVariant[] = []
      for (const rawVariant of family.variants ?? []) {
        const screenId = rawVariant.screen
        if (screenId === undefined) continue
        const screen = screens.get(screenId)
        if (screen === undefined) continue
        const state = rawVariant.state
        const name = fieldOr(rawVariant, 'name', '')
        const domain = screensDomain.has(screenId) ? (screensDomain.get(screenId) ?? null) : ''
        const els = sortedElements(screen.elements).map(element => ({
          name: element.name,
          rect: element.rect,
          files: element.assetFiles ?? [],
          text: element.text ?? null,
        }))
        const changedNames = new Set<string>()
        for (const change of rawVariant.changes ?? []) {
          if (!isRecord(change)) continue
          const target = fieldOr(change, 'element', '')
          if (pyTruthy(target)) changedNames.add(pyStr(target))
        }
        const ueNotes = fieldOr(screen, 'ueNotes', [])
        variants.push({
          state,
          name,
          screenId,
          domain,
          els,
          changeEls: [...changedNames].sort(compareStrings),
          ueNotes,
        })
      }
      if (variants.length < 1) continue
      const familyDomain = fieldOr(family, 'domain', '')
      data.push({
        id: family.id,
        domain: typeof familyDomain === 'string' ? familyDomain : (familyDomain === null ? null : pyStr(familyDomain)),
        variants,
      })
    }

    for (const family of data) {
      for (const variant of family.variants) {
        const screen = screens.get(variant.screenId)
        variant.__w = screen === undefined ? 1024 : (screen.canvas.width ?? null)
        variant.__h = screen === undefined ? 600 : (screen.canvas.height ?? null)
      }
    }

    const domainMap: Record<string, string | null> = {}
    for (const screen of mgdoc.screens) {
      domainMap[screen.id] = domainField(screen)
    }

    const html = HTML_TEMPLATE
      .replace('__DATA__', () => pyJsonDumps(data))
      .replace('__DOMAINS__', () => pyJsonDumps(domainMap))
    const outputPath = join(outDir, 'simulator', 'index.html')
    mkdirSync(join(outDir, 'simulator'), { recursive: true })
    writeFileSync(outputPath, html, 'utf8')
    const output = `交互模拟器: ${join(args.out, 'simulator', 'index.html')} `
      + `(族 ${data.length})  [${formatTimestamp()}]`
    return {
      exitCode: 0,
      output,
      data: { simulator: outputPath, families: data.length },
    }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
