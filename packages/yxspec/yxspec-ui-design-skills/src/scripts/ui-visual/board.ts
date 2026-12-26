/**
 * ui-visual workbench: mgdoc + asset-map + families become an HTML review
 * board, full-size per-family preview PNGs, and a review report template.
 * Converted from `board.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/ui-visual/board
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  errorMessage,
  formatTimestamp,
  isRecord,
  PyFloatValue,
  pyJsonDumps,
  readJsonFile,
  requireJsonRecord,
  pyStr,
  pyTruthy,
} from './py-compat.ts'
import type { JsonRecord } from './py-compat.ts'
import {
  createRgbImage,
  drawRectOutline,
  drawText,
  parseHexColor,
  pasteFirstAssetFile,
  writePngRgb,
} from './image-ops.ts'
import type { TextMaskCache } from './image-ops.ts'

/** Model-facing description of the workbench generator. */
export const description = 'ui-visual 看稿台: mgdoc + asset-map + families → HTML 看稿台 '
  + '+ 各族全尺寸预览图 + 核对报告模板。'

/** Operation parameters mirroring the original `board.py` CLI flags. */
export const parameters = {
  mgdoc: {
    type: 'string',
    required: true,
    description: 'mgdoc.json 路径（元素含 rect/assetFiles/z/text 等）。',
  },
  assetMap: {
    type: 'string',
    required: true,
    description: 'asset-map.json 路径（读取校验，供后续素材路径核对）。',
  },
  families: {
    type: 'string',
    required: true,
    description: 'families.json 路径（族、状态与变化区）。',
  },
  out: {
    type: 'string',
    required: true,
    description: '输出目录（写入 board/、preview/、visual-report.md）。',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Fixed element rectangle `[x, y, width, height]`. */
type BoardRect = [number, number, number, number]

/** One mgdoc element entry. */
interface BoardElement extends JsonRecord {
  eid?: string
  name: string
  type?: string
  rect: BoardRect
  z?: number
  text?: unknown
  assetFiles?: string[]
}

/** One mgdoc screen entry. */
interface BoardScreen extends JsonRecord {
  id: string
  name: string
  domain?: string | null
  canvas: { width?: number | null; height?: number | null }
  elements: BoardElement[]
}

/** Parsed mgdoc document. */
interface BoardMgdoc extends JsonRecord {
  screens: BoardScreen[]
  domain?: string | null
}

/** One state variant of a family. */
interface FamilyVariant extends JsonRecord {
  state?: string
  name?: string | null
  screen?: string
  bbox?: BoardRect | null
}

/** One page family entry. */
interface FamilyData extends JsonRecord {
  id: string
  screens?: string[]
  variants?: FamilyVariant[]
}

/** Family colors cycled along the workbench sidebar. */
const FAMILY_COLORS = ['#E8B34B', '#5BD97C', '#5B8DD9', '#D95B8A', '#9B5BD9', '#5BD9C4']

/** Canvas background color. */
const CANVAS_BG = '#0D1421'
/** Vector placeholder outline color. */
const RECT_OUTLINE = '#4A7BC0'
/** Element label color. */
const LABEL_COLOR = '#8FB8E8'
/** Changed-region highlight color. */
const HIGHLIGHT_COLOR = '#FF5555'

/** HTML shell matching the original workbench; `__DATA__` is replaced with JSON. */
const HTML_TEMPLATE = `<!DOCTYPE html><html><head><meta charset="utf-8">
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
  stage.style.transform=\`scale(\${W})\`;
  s.els.forEach(e=>{
    const [x,y,w,h]=e.rect;
    if(e.files&&e.files.length){
      const im=document.createElement('img');im.src=e.files[0];
      im.style.cssText=\`left:\${x}px;top:\${y}px;width:\${w}px;height:\${h}px\`;
      im.title=e.name;stage.appendChild(im);
    }else{
      const dv=document.createElement('div');dv.className='el';
      dv.style.cssText=\`left:\${x}px;top:\${y}px;width:\${w}px;height:\${h}px\`;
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
          bb.style.cssText=\`left:\${v.bbox[0]}px;top:\${v.bbox[1]}px;width:\${v.bbox[2]}px;height:\${v.bbox[3]}px\`;
          stage.appendChild(bb);}
      };
      bar.appendChild(b);
    });
  }
}
show(0);
</script></body></html>`

/** Sort elements by z ascending, preserving document order on ties. */
function sortedElements(elements: readonly BoardElement[]): BoardElement[] {
  return [...elements].sort((left, right) => (left.z ?? 0) - (right.z ?? 0))
}

/**
 * Render a 1:1 screen preview with bitmap assets and vector placeholder frames.
 * @param screen - screen to render.
 * @param mgdir - directory containing mgdoc.json and relative asset files.
 * @param outPng - output PNG path.
 * @param highlightBbox - optional changed-region rectangle drawn in red.
 * @param textCache - shared label mask cache.
 */
async function renderScreenPng(
  screen: BoardScreen,
  mgdir: string,
  outPng: string,
  highlightBbox: BoardRect | null,
  textCache: TextMaskCache,
): Promise<void> {
  const width = Math.trunc(Number(screen.canvas.width || 1024))
  const height = Math.trunc(Number(screen.canvas.height || 600))
  const image = createRgbImage(width, height, parseHexColor(CANVAS_BG))
  const outline = parseHexColor(RECT_OUTLINE)
  const labelColor = parseHexColor(LABEL_COLOR)
  for (const element of sortedElements(screen.elements)) {
    const [x, y, elementWidth, elementHeight] = element.rect
    const drawn = await pasteFirstAssetFile(
      image,
      mgdir,
      element.assetFiles,
      Math.max(1, Math.trunc(elementWidth)),
      Math.max(1, Math.trunc(elementHeight)),
      x,
      y,
    )
    if (!drawn) {
      drawRectOutline(image, x, y, x + elementWidth, y + elementHeight, outline, 1)
      let label = element.name.slice(0, 24)
      if (pyTruthy(element.text)) label += ` ▸${pyStr(element.text).slice(0, 18)}`
      await drawText(image, x + 3, y + 3, label, labelColor, textCache)
    }
  }
  if (highlightBbox !== null) {
    const [boxX, boxY, boxWidth, boxHeight] = highlightBbox
    drawRectOutline(image, boxX, boxY, boxX + boxWidth, boxY + boxHeight, parseHexColor(HIGHLIGHT_COLOR), 3)
  }
  await writePngRgb(outPng, image)
}

/**
 * Build and write the static HTML workbench.
 * @param screens - mgdoc screens.
 * @param families - raw families array embedded in the page data.
 * @param outDir - resolved output directory.
 */
function buildHtml(screens: readonly BoardScreen[], families: readonly unknown[], outDir: string): void {
  const embeddedFamilies = families.map((rawFamily) => {
    if (!isRecord(rawFamily)) return rawFamily
    const baseRatio = rawFamily.base_ratio
    if (typeof baseRatio !== 'number') return rawFamily
    return { ...rawFamily, base_ratio: new PyFloatValue(baseRatio) }
  })
  const data: {
    screens: Array<{
      id: string
      name: string
      w: number | null
      h: number | null
      els: Array<{
        name: string
        type: string | null
        rect: BoardRect
        text: unknown
        files: string[]
      }>
    }>
    families: readonly unknown[]
    fam_of: Record<string, string>
    colors: readonly string[]
  } = {
    screens: [],
    families: embeddedFamilies,
    fam_of: {},
    colors: FAMILY_COLORS,
  }
  for (const screen of screens) {
    const els = sortedElements(screen.elements).map(element => ({
      name: element.name,
      type: element.type ?? null,
      rect: element.rect,
      text: element.text ?? null,
      files: (element.assetFiles ?? []).map(file => `../${file}`),
    }))
    data.screens.push({
      id: screen.id,
      name: screen.name,
      w: screen.canvas.width ?? null,
      h: screen.canvas.height ?? null,
      els,
    })
  }
  for (const rawFamily of families) {
    if (!isRecord(rawFamily)) continue
    const family = rawFamily as FamilyData
    for (const sid of family.screens ?? []) {
      data.fam_of[pyStr(sid)] = pyStr(family.id)
    }
  }
  const html = HTML_TEMPLATE.replace('__DATA__', () => pyJsonDumps(data))
  mkdirSync(join(outDir, 'board'), { recursive: true })
  writeFileSync(join(outDir, 'board', 'index.html'), html, 'utf8')
}

/**
 * Generate the workbench, preview PNGs, and review report.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed summary, and generated artifact paths.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  try {
    const mgdocPath = resolve(ctx.cwd, args.mgdoc)
    const assetMapPath = resolve(ctx.cwd, args.assetMap)
    const familiesPath = resolve(ctx.cwd, args.families)
    const outDir = resolve(ctx.cwd, args.out)
    const mgdir = dirname(mgdocPath)

    const mgdocRaw = readJsonFile(mgdocPath)
    const mgdocRecord = requireJsonRecord(mgdocRaw, 'mgdoc')
    if (!Array.isArray(mgdocRecord.screens)) throw new Error('mgdoc 缺少 screens 数组')
    const mgdoc = mgdocRecord as BoardMgdoc
    requireJsonRecord(readJsonFile(assetMapPath), 'asset-map')
    const familiesRecord = requireJsonRecord(readJsonFile(familiesPath), 'families')
    const familiesList: unknown[] = Array.isArray(familiesRecord.families) ? familiesRecord.families : []
    const fams = familiesList as FamilyData[]

    buildHtml(mgdoc.screens, familiesList, outDir)

    mkdirSync(join(outDir, 'preview'), { recursive: true })
    const textCache: TextMaskCache = new Map()
    for (const fam of fams) {
      const refId = fam.variants && fam.variants.length > 0 ? fam.variants[0]?.screen : undefined
      const screen = mgdoc.screens.find(item => item.id === refId)
      if (screen === undefined) continue
      const bbox = fam.variants?.[0]?.bbox ?? null
      await renderScreenPng(
        screen,
        mgdir,
        join(outDir, 'preview', `${pyStr(fam.id)}.png`),
        bbox,
        textCache,
      )
    }

    const report: string[] = [
      '# ui-visual 核对报告',
      '',
      `- 时间: ${formatTimestamp()}`,
      `- 屏: ${mgdoc.screens.length}  族: ${fams.length}`,
      '',
      '| 族 | 基准屏 | 核对结论(通过/偏差) | 偏差说明 |',
      '|---|---|---|---|',
    ]
    for (const fam of fams) {
      const variant = fam.variants && fam.variants.length > 0 ? fam.variants[0] : undefined
      const name = variant === undefined
        ? ''
        : (Object.hasOwn(variant, 'name') ? pyStr(variant.name) : '')
      report.push(`| ${pyStr(fam.id)} | ${name} |  |  |`)
    }
    writeFileSync(join(outDir, 'visual-report.md'), `${report.join('\n')}\n`, 'utf8')

    const boardPath = join(outDir, 'board', 'index.html')
    const previewDir = join(outDir, 'preview')
    const reportPath = join(outDir, 'visual-report.md')
    const output = [
      `看稿台: ${join(args.out, 'board', 'index.html')}`,
      `预览图: ${join(args.out, 'preview')}/  报告: visual-report.md`,
    ].join('\n')
    return {
      exitCode: 0,
      output,
      data: { board: boardPath, preview: previewDir, report: reportPath },
    }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
