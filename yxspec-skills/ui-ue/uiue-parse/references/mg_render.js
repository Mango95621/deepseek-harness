#!/usr/bin/env node
/**
 * mg_render.js — 整屏合成渲染（每屏一张效果图 PNG）
 *
 * 用法:
 *   node mg_render.js --elements <屏目录/elements.json> --frame <帧目录>
 *          --out <输出> [--cdp 9333] [--scale 1]
 *
 * 输入:
 *   elements.json   mg_build.py 产物 {origin, canvasW, canvasH, bg, elements[]}
 *                   elements[].draw = [{op:'color'|'svg'|'raster', ...}]
 *                   文本元素: {text, textColor, fontSize, fontWeight, textAlign, letterSpacing}
 *   <帧目录>/<i>_svg.json  mg_pull.js 产物（SVG map {key: markup}）
 *
 * 输出:
 *   <out>/效果图.png   整屏合成（z 序 = elements 顺序；svg/raster 覆盖；文本 fillText）
 *   <out>/渲染日志
 *
 * 依赖: playwright-core + Edge CDP 9333（SVG→canvas 由浏览器渲染）
 */
const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}
const ELEM_FILE = arg('elements');
const FRAME_DIR = arg('frame');
const OUT = arg('out');
const CDP = arg('cdp') || '9333';
const SCALE = parseFloat(arg('scale') || '1');
const REAL_RENDER = arg('real-render');   // 锚点法：真实渲染 PNG 路径（唯一权威基准）
if (!ELEM_FILE || !FRAME_DIR || !OUT) { console.error('用法: node mg_render.js --elements <path> --frame <dir> --out <dir> [--cdp 9333] [--real-render <png>]'); process.exit(2); }

function fileDataURL(p) {
  return 'data:image/png;base64,' + fs.readFileSync(p).toString('base64');
}
function dl(url) {
  return new Promise((res, rej) => {
    const lib = url.startsWith('https') ? https : http;
    lib.get(url, { headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://mastergo.com/' } }, r => {
      const chunks = []; r.on('data', c => chunks.push(c)); r.on('end', () => res(Buffer.concat(chunks)));
    }).on('error', rej);
  });
}

(async () => {
  const model = JSON.parse(fs.readFileSync(ELEM_FILE, 'utf8'));
  const CW = model.canvasW || 1024, CH = model.canvasH || 600;
  const bg = model.bg || '#000000';

  // SVG map：合并所有 _svg.json（逐 section，旧形态）与 svg.json（整帧，新形态）
  const svgMap = {};
  for (const f of fs.readdirSync(FRAME_DIR).filter(f => /_svg\.json$/.test(f) || f === 'svg.json')) {
    const j = JSON.parse(fs.readFileSync(path.join(FRAME_DIR, f), 'utf8'));
    for (const [k, v] of Object.entries(j.svgs || {})) svgMap[k] = v;
  }
  console.log('[render] svg map entries:', Object.keys(svgMap).length);

  // 下载远端 raster（去重；仅当存在 URL 才建 rasters/，避免空目录）
  const remoteUrls = new Set();
  for (const e of model.elements) for (const op of e.draw || [])
    if (op.op === 'raster' && op.url) remoteUrls.add(op.url);
  let rasterDir = null;
  if (remoteUrls.size) {
    rasterDir = path.join(path.dirname(ELEM_FILE), 'rasters');
    fs.mkdirSync(rasterDir, { recursive: true });
  }
  const urlToLocal = {};
  for (const u of remoteUrls) {
    const f = path.join(rasterDir, 'auto_' + Buffer.from(u).toString('base64').slice(0, 16).replace(/\//g, '_') + '.png');
    if (!fs.existsSync(f)) { try { fs.writeFileSync(f, await dl(u)); } catch (e) { console.log('dl FAIL', u.slice(-40)); } }
    if (fs.existsSync(f)) urlToLocal[u] = f;
  }

  const browser = await chromium.connectOverCDP('http://127.0.0.1:' + CDP);
  const page = await browser.contexts()[0].newPage();
  const W = Math.ceil(CW * SCALE), H = Math.ceil(CH * SCALE);
  await page.setViewportSize({ width: W + 8, height: H + 8 });

  // raster dataURL 在 evaluate 外构建（浏览器上下文无 fs）
  const rasterByUrl = {};
  for (const [u, f] of Object.entries(urlToLocal))
    if (fs.existsSync(f)) rasterByUrl[u] = 'data:image/png;base64,' + fs.readFileSync(f).toString('base64');

  const png = await page.evaluate(async ({ model, svgMap, rasterByUrl, CW, CH, W, H, SCALE, bg, realURL }) => {
    // CSS 渐变字符串 → SVG（linear/radial），供 canvas 渲染
    // 按顶层逗号切分渐变段（括号平衡扫描，保留各段完整括号）
    function splitGradients(css) {
      const parts = []; let depth = 0, start = 0;
      for (let i = 0; i < css.length; i++) {
        const ch = css[i];
        if (ch === '(') depth++;
        else if (ch === ')') depth--;
        else if (ch === ',' && depth === 0) { parts.push(css.slice(start, i).trim()); start = i + 1; }
      }
      parts.push(css.slice(start).trim());
      return parts.filter(Boolean);
    }
    // MasterGo SVG 双子路径缺 fill-rule="evenodd" → 挖孔/环形渲染成实心 → 注入 evenodd
    function fixSvg(markup) {
      return markup.replace(/<path([^>]*)>/g, (m, attrs) => {
        if (/fill-rule/.test(attrs)) return m;
        const d = (attrs.match(/d="([^"]*)"/) || [])[1] || '';
        if ((d.match(/M/g) || []).length >= 2) return '<path fill-rule="evenodd"' + attrs + '>';
        return m;
      });
    }
    function cssGradientToSVG(css, w, h) {
      const parts = splitGradients(String(css));
      const defs = [], rects = [];
      parts.forEach((g, i) => {
        const m = g.match(/^(linear|radial)-gradient\((.*)\)\s*$/);
        if (!m) return;
        const id = 'g' + i;
        const body = m[2];
        if (m[1] === 'linear') {
          const seg = body.split(',').map(s => s.trim());
          const am = seg[0].match(/^(-?\d+(\.\d+)?)deg/);
          const ang = am ? parseFloat(am[1]) : 180;
          const rad = ang * Math.PI / 180;
          const dx = Math.sin(rad) / 2, dy = -Math.cos(rad) / 2;
          let stops = seg.slice(1).map(s => {
            const mm = s.match(/^(.+?)\s+(-?[\d.]+%)$/);
            return mm ? [mm[2], mm[1].trim()] : [null, s];
          });
          let cnt = 0;
          stops = stops.map(st => {
            if (st[0] === null) { cnt++; return [String(Math.round(cnt / Math.max(1, stops.length) * 100)) + '%', st[1]]; }
            return st;
          });
          const stopXml = stops.map(st => `<stop offset="${st[0]}" stop-color="${st[1]}"/>`).join('');
          defs.push(`<linearGradient id="${id}" x1="${(0.5 - dx)}" y1="${(0.5 - dy)}" x2="${(0.5 + dx)}" y2="${(0.5 + dy)}">${stopXml}</linearGradient>`);
        } else {
          const ci = body.indexOf(',');
          const pos = ci >= 0 ? body.slice(0, ci) : body;
          const stopsStr = ci >= 0 ? body.slice(ci + 1) : '';
          const cm = pos.match(/at\s+(-?[\d.]+)%\s+(-?[\d.]+)%/);
          const cx = cm ? parseFloat(cm[1]) / 100 : 0.5, cy = cm ? parseFloat(cm[2]) / 100 : 0.5;
          const rm = pos.match(/^(-?[\d.]+)%/);
          const r = rm ? parseFloat(rm[1]) / 100 : 0.5;
          const stopRe = /(rgba?\([^)]*\)|hsla?\([^)]*\)|#[0-9a-fA-F]{3,8}|[a-z]+)\s*((?:\d+(?:\.\d+)?)%)?/g;
          const stops = [];
          let mm;
          while ((mm = stopRe.exec(stopsStr))) {
            stops.push([mm[2] || null, mm[1]]);
          }
          let cnt2 = 0;
          const stopsF = stops.map(st => {
            if (st[0] === null) { cnt2++; return [String(Math.round(cnt2 / Math.max(1, stops.length) * 100)) + '%', st[1]]; }
            return st;
          });
          const stopXml = stopsF.map(st => `<stop offset="${st[0]}" stop-color="${st[1]}"/>`).join('');
          defs.push(`<radialGradient id="${id}" cx="${cx}" cy="${cy}" r="${r}">${stopXml}</radialGradient>`);
        }
        rects.push(`<rect width="100%" height="100%" fill="url(#${id})"/>`);
      });
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><defs>${defs.join('')}</defs>${rects.join('')}</svg>`;
      return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    }
    // 绘制单个 op（svg/color/gradient/raster/text），供普通元素与 MASKED 内容复用
    async function drawOp(ctx, op, svgMap, rasterByUrl) {
      const ox = (op.ox || 0) * SCALE, oy = (op.oy || 0) * SCALE;
      const ow = Math.max(1, (op.w || 1) * SCALE), oh = Math.max(1, (op.h || 1) * SCALE);
      try {
        if (op.op === 'color') { ctx.fillStyle = op.color || '#000'; ctx.fillRect(ox, oy, ow, oh); }
        else if (op.op === 'gradient') {
          const img = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('g')); im.src = cssGradientToSVG(op.css, ow, oh); });
          ctx.drawImage(img, ox, oy, ow, oh);
        } else if (op.op === 'svg') {
          const markup = fixSvg(svgMap[op.key]); if (!markup) return;
          const img = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('s')); im.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(markup); });
          ctx.drawImage(img, ox, oy, ow, oh);
        } else if (op.op === 'raster') {
          const src = op.url ? rasterByUrl[op.url] : null; if (!src) return;
          const img = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('r')); im.src = src; });
          ctx.drawImage(img, ox, oy, ow, oh);
        } else if (op.op === 'text') {
          const size = Math.max(4, (op.fontSize || 14) * SCALE);
          ctx.font = `${op.fontWeight || 400} ${size}px "Microsoft YaHei","Noto Sans SC",sans-serif`;
          ctx.fillStyle = op.color || '#FFFFFF';
          ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
          ctx.fillText(String(op.text || ''), ox, oy + oh / 2);
        }
      } catch (_) {}
    }
    // drawOp 的缩放版本（锚点法候选 bg 小画布渲染用）
    async function drawOpS(ctx, op, svgMap, rasterByUrl, s) {
      const ox = (op.ox || 0) * s, oy = (op.oy || 0) * s;
      const ow = Math.max(1, (op.w || 1) * s), oh = Math.max(1, (op.h || 1) * s);
      try {
        if (op.op === 'color') { ctx.fillStyle = op.color || '#000'; ctx.fillRect(ox, oy, ow, oh); }
        else if (op.op === 'gradient') { const img = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('g')); im.src = cssGradientToSVG(op.css, ow, oh); }); ctx.drawImage(img, ox, oy, ow, oh); }
        else if (op.op === 'svg') { const markup = fixSvg(svgMap[op.key]); if (!markup) return; const img = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('s')); im.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(markup); }); ctx.drawImage(img, ox, oy, ow, oh); }
        else if (op.op === 'raster') { const src = op.url ? rasterByUrl[op.url] : null; if (!src) return; const img = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('r')); im.src = src; }); ctx.drawImage(img, ox, oy, ow, oh); }
        else if (op.op === 'text') { const size = Math.max(4, (op.fontSize || 14) * s); ctx.font = `${op.fontWeight || 400} ${size}px "Microsoft YaHei","Noto Sans SC",sans-serif`; ctx.fillStyle = op.color || '#FFFFFF'; ctx.textBaseline = 'middle'; ctx.textAlign = 'left'; ctx.fillText(String(op.text || ''), ox, oy + oh / 2); }
      } catch (_) {}
    }
    // 锚点法（--real-render）：画布底色 = 真实渲染边框众数色；全画布 bg 候选选与真机最接近者，其余跳过
    let realGrid = null, realBg = null;
    const GRID = 32;
    if (realURL) {
      try {
        const realImg = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('real')); im.src = realURL; });
        const rcv = document.createElement('canvas');
        rcv.width = GRID; rcv.height = Math.max(1, Math.round(GRID * CH / CW));
        const rctx = rcv.getContext('2d');
        rctx.drawImage(realImg, 0, 0, rcv.width, rcv.height);
        const rd = rctx.getImageData(0, 0, rcv.width, rcv.height).data;
        const rw = rcv.width, rh = rcv.height;
        realGrid = [];
        for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) {
          const i = (y * rw + x) * 4;
          realGrid.push([rd[i], rd[i + 1], rd[i + 2]]);
        }
        const border = [];
        for (let x = 0; x < rw; x++) { border.push(realGrid[x]); border.push(realGrid[(rh - 1) * rw + x]); }
        const mode = {};
        for (const p of border) { const k = p.join(','); mode[k] = (mode[k] || 0) + 1; }
        const top = Object.entries(mode).sort((a, b) => b[1] - a[1])[0];
        realBg = top ? top[0].split(',').map(Number) : null;
        console.log('[render] 真实渲染锚点 bg=', realBg);
      } catch (e) { console.log('[render] 真实渲染加载失败', e.message); }
    }
    const fillBg = realBg ? `rgb(${realBg[0]},${realBg[1]},${realBg[2]})` : bg;
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const c = cv.getContext('2d');
    c.imageSmoothingEnabled = true;
    c.fillStyle = fillBg; c.fillRect(0, 0, W, H);

    // 全画布 bg 候选：锚点法选活跃 bg（渲染后平均色 vs 真机 bg 最近），其余 z 序跳过
    const fullBgs = [];
    for (let i = 0; i < model.elements.length; i++) {
      const e = model.elements[i];
      const isFull = (e.w || 0) > CW - 5 && (e.h || 0) > CH - 5 && Math.abs(e.x || 0) < 5 && Math.abs(e.y || 0) < 5;
      const hasBgDraw = (e.draw || []).some(op => op.op === 'gradient' || op.op === 'color');
      if (isFull && hasBgDraw) fullBgs.push(i);
    }
    const skipBgs = new Set();
    if (fullBgs.length > 1) {
      let best = -1, bestDiff = Infinity;
      for (const bi of fullBgs) {
        let avg = null;
        if (realBg) {
          // 渲染该 bg 到小画布取平均色（用小比例 drawOpS）
          const tw = 8, th = Math.max(1, Math.round(8 * CH / CW));
          const tcv = document.createElement('canvas'); tcv.width = tw; tcv.height = th;
          const tctx = tcv.getContext('2d');
          const s = tw / CW;
          for (const op of model.elements[bi].draw || []) { await drawOpS(tctx, op, svgMap, rasterByUrl, s); }
          const td = tctx.getImageData(0, 0, tw, th).data;
          let r = 0, g = 0, b = 0, n = 0;
          for (let i = 0; i < td.length; i += 4) { if (td[i + 3] > 50) { r += td[i]; g += td[i + 1]; b += td[i + 2]; n++; } }
          avg = n ? [Math.round(r / n), Math.round(g / n), Math.round(b / n)] : null;
        }
        if (avg) {
          const d = Math.abs(avg[0] - realBg[0]) + Math.abs(avg[1] - realBg[1]) + Math.abs(avg[2] - realBg[2]);
          if (d < bestDiff) { bestDiff = d; best = bi; }
        }
      }
      if (best >= 0) {
        for (const bi of fullBgs) if (bi !== best) skipBgs.add(bi);
        console.log('[render] 活跃 bg = element[' + best + ']');
      }
    }

    for (let ei = 0; ei < model.elements.length; ei++) {
      const e = model.elements[ei];
      if (skipBgs.has(ei)) continue;   // 非活跃 bg（隐藏变体）z 序原位跳过
      const x = e.x * SCALE, y = e.y * SCALE, w = Math.max(1, e.w * SCALE), h = Math.max(1, e.h * SCALE);
      // MASKED 元素：内容 offscreen 画布 → 掩码裁剪（svg 形状 / rect 矩形）→ 贴回（无掩码则直接绘制）
      if (e.type === 'MASKED') {
        const mp = e.maskPos || [0, 0, e.w, e.h];
        if (e.maskType === 'rect' || (e.maskKey && !e.maskType)) {
          const mw2 = Math.max(1, Math.round(e.w * SCALE)), mh2 = Math.max(1, Math.round(e.h * SCALE));
          const ocv = document.createElement('canvas'); ocv.width = mw2; ocv.height = mh2;
          const octx = ocv.getContext('2d');
          for (const op of e.draw || []) { await drawOp(octx, op, svgMap, rasterByUrl); }
          try {
            octx.globalCompositeOperation = 'destination-in';
            if (e.maskKey) {
              // svg 形状掩码
              const maskMarkup = fixSvg(svgMap[e.maskKey]);
              if (maskMarkup) {
                const mimg = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('mask')); im.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(maskMarkup); });
                octx.drawImage(mimg, mp[0] * SCALE, mp[1] * SCALE, Math.max(1, mp[2] * SCALE), Math.max(1, mp[3] * SCALE));
              }
            } else {
              // rect 矩形掩码（LAYER/RECTANGLE 无 SVG）
              octx.fillStyle = '#ffffff';
              octx.fillRect(mp[0] * SCALE, mp[1] * SCALE, Math.max(1, mp[2] * SCALE), Math.max(1, mp[3] * SCALE));
            }
            octx.globalCompositeOperation = 'source-over';
          } catch (_) {}
          c.drawImage(ocv, x, y, mw2, mh2);
          continue;
        }
        // 无掩码：直接绘制内容
        for (const op of e.draw || []) { await drawOp(c, op, svgMap, rasterByUrl); }
        continue;
      }
      if (e.text && !(e.draw || []).length) {
        // 文本
        try {
          const size = Math.max(4, (e.fontSize || 14) * SCALE);
          const weight = e.fontWeight || 400;
          c.font = `${weight} ${size}px "Microsoft YaHei","Noto Sans SC",sans-serif`;
          c.fillStyle = e.textColor || '#FFFFFF';
          if (e.letterSpacing) { try { c.letterSpacing = e.letterSpacing * SCALE + 'px'; } catch (_) {} }
          c.textBaseline = 'middle';
          const align = e.textAlign || 'left';
          c.textAlign = align === 'center' ? 'center' : align === 'right' ? 'right' : 'left';
          c.fillText(String(e.text || ''), align === 'center' ? x + w / 2 : align === 'right' ? x + w : x, y + h / 2);
        } catch (err) { /* 文本渲染失败忽略 */ }
        continue;
      }
      for (const op of e.draw || []) {
        const ox = (op.ox || 0) * SCALE, oy = (op.oy || 0) * SCALE;
        const ow = Math.max(1, (op.w || e.w || 1) * SCALE), oh = Math.max(1, (op.h || e.h || 1) * SCALE);
        try {
          if (op.op === 'color') {
            c.fillStyle = op.color || '#000000';
            c.fillRect(x + ox, y + oy, ow, oh);
          } else if (op.op === 'gradient') {
            const img = await new Promise((res, rej) => {
              const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('grad'));
              im.src = cssGradientToSVG(op.css, ow, oh);
            });
            c.drawImage(img, x + ox, y + oy, ow, oh);
          } else if (op.op === 'svg') {
            const markup = fixSvg(svgMap[op.key]);
            if (!markup) continue;
            const img = await new Promise((res, rej) => {
              const im = new Image();
              im.onload = () => res(im); im.onerror = () => rej(new Error('svg'));
              im.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(markup);
            });
            c.drawImage(img, x + ox, y + oy, ow, oh);
          } else if (op.op === 'raster') {
            const src = op.url ? rasterByUrl[op.url] : null;
            if (!src) continue;
            const img = await new Promise((res, rej) => {
              const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('raster'));
              im.src = src;
            });
            c.drawImage(img, x + ox, y + oy, ow, oh);
          }
        } catch (err) { /* 单 draw 失败忽略 */ }
      }
    }
    return cv.toDataURL('image/png');
  }, { model, svgMap, rasterByUrl, CW, CH, W, H, SCALE, bg, realURL: REAL_RENDER ? fileDataURL(REAL_RENDER) : null });

  fs.mkdirSync(OUT, { recursive: true });
  const p = path.join(OUT, '效果图.png');
  fs.writeFileSync(p, Buffer.from(png.split(',')[1], 'base64'));
  console.log('[render] 整屏效果图 ->', p, `${W}x${H}`);
  await page.close().catch(() => {});
  browser.close().catch(() => {});
  process.exit(0);
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
