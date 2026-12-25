#!/usr/bin/env node
/**
 * mg_export.js — 逐元素 PNG 导出（对齐 mastergo-提取-按大屏 的 图片/ 结构）
 *
 * 用法:
 *   node mg_export.js --elements <screen>/elements.json --frame <帧目录>
 *          --out <屏目录> [--cdp 9333] [--scale 2]
 *
 * 输入:
 *   elements.json   mg_build.py 产物（含 draw ops / text）
 *   <帧目录>/*.json  SVG map（svgShortKey → markup）
 *
 * 输出:
 *   <out>/图片/z###_<元素名>.png   每元素一张（透明底，SVG/文本/渐变/纯色/栅格）
 *   <out>/图片/.export.json        导出清单（名称/类型/坐标/尺寸/文件）
 *
 * 对齐基准 mastergo-提取-按大屏：`图片/` 每元素 PNG，屏 .md 以 `图片/z###` 引用。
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
const SCALE = parseFloat(arg('scale') || '2');
if (!ELEM_FILE || !FRAME_DIR || !OUT) { console.error('用法: node mg_export.js --elements <path> --frame <dir> --out <dir> [--cdp 9333]'); process.exit(2); }

function clean(s) {
  return String(s || 'unnamed').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim() || 'unnamed';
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

  // SVG map（合并 svg.json 整帧 + *_svg.json 分 section）
  const svgMap = {};
  for (const f of fs.readdirSync(FRAME_DIR).filter(f => /_svg\.json$/.test(f) || f === 'svg.json')) {
    const j = JSON.parse(fs.readFileSync(path.join(FRAME_DIR, f), 'utf8'));
    for (const [k, v] of Object.entries(j.svgs || {})) svgMap[k] = v;
  }

  // 远端 raster（MCP 数据当前多为 0，保留能力；下载失败跳过）
  const remoteUrls = new Set();
  for (const e of model.elements) for (const op of e.draw || [])
    if (op.op === 'raster' && op.url) remoteUrls.add(op.url);
  const urlToLocal = {};
  for (const u of remoteUrls) {
    const f = path.join(OUT, 'rasters', 'auto_' + Buffer.from(u).toString('base64').slice(0, 16).replace(/\//g, '_') + '.png');
    if (!fs.existsSync(f)) { try { fs.writeFileSync(f, await dl(u)); } catch (_) {} }
    if (fs.existsSync(f)) urlToLocal[u] = f;
  }

  const browser = await chromium.connectOverCDP('http://127.0.0.1:' + CDP);
  const page = await browser.contexts()[0].newPage();
  const rasterByUrl = {};
  for (const [u, f] of Object.entries(urlToLocal))
    if (fs.existsSync(f)) rasterByUrl[u] = 'data:image/png;base64,' + fs.readFileSync(f).toString('base64');

  const exports = await page.evaluate(async ({ model, svgMap, rasterByUrl, SCALE }) => {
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
          let stops = seg.slice(1);
          stops = stops.map(s => {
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
    function load(src) {
      return new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error('img')); im.src = src; });
    }
    // 绘制单个 op（svg/color/gradient/raster/text），供普通元素与 MASKED 内容复用
    async function drawOp(ctx, op, svgMap, rasterByUrl) {
      const ox = (op.ox || 0) * SCALE, oy = (op.oy || 0) * SCALE;
      const ow = Math.max(1, (op.w || 1) * SCALE), oh = Math.max(1, (op.h || 1) * SCALE);
      try {
        if (op.op === 'color') { ctx.fillStyle = op.color || '#000'; ctx.fillRect(ox, oy, ow, oh); }
        else if (op.op === 'gradient') { const img = await load(cssGradientToSVG(op.css, ow, oh)); ctx.drawImage(img, ox, oy, ow, oh); }
        else if (op.op === 'svg') { const markup = fixSvg(svgMap[op.key]); if (!markup) return; const img = await load('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(markup)); ctx.drawImage(img, ox, oy, ow, oh); }
        else if (op.op === 'raster') { const src = op.url ? rasterByUrl[op.url] : null; if (!src) return; const img = await load(src); ctx.drawImage(img, ox, oy, ow, oh); }
        else if (op.op === 'text') {
          const size = Math.max(4, (op.fontSize || 14) * SCALE);
          ctx.font = `${op.fontWeight || 400} ${size}px "Microsoft YaHei","Noto Sans SC",sans-serif`;
          ctx.fillStyle = op.color || '#FFFFFF';
          ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
          ctx.fillText(String(op.text || ''), ox, oy + oh / 2);
        }
      } catch (_) {}
    }

    const results = [];
    for (let ei = 0; ei < model.elements.length; ei++) {
      const e = model.elements[ei];
      const drawable = (e.draw || []).length || e.text;
      if (!drawable) continue;
      const w = Math.max(1, Math.round(e.w * SCALE)), h = Math.max(1, Math.round(e.h * SCALE));
      const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
      const c = cv.getContext('2d');
      c.imageSmoothingEnabled = true;
      if (e.type === 'MASKED') {
        const mp = e.maskPos || [0, 0, e.w, e.h];
        if (e.maskType === 'rect' || (e.maskKey && !e.maskType)) {
          const ocv = document.createElement('canvas'); ocv.width = w; ocv.height = h;
          const octx = ocv.getContext('2d');
          for (const op of e.draw || []) { await drawOp(octx, op, svgMap, rasterByUrl); }
          try {
            octx.globalCompositeOperation = 'destination-in';
            if (e.maskKey) {
              const maskMarkup = fixSvg(svgMap[e.maskKey]);
              if (maskMarkup) {
                const mimg = await load('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(maskMarkup));
                octx.drawImage(mimg, mp[0] * SCALE, mp[1] * SCALE, Math.max(1, mp[2] * SCALE), Math.max(1, mp[3] * SCALE));
              }
            } else {
              octx.fillStyle = '#ffffff';
              octx.fillRect(mp[0] * SCALE, mp[1] * SCALE, Math.max(1, mp[2] * SCALE), Math.max(1, mp[3] * SCALE));
            }
            octx.globalCompositeOperation = 'source-over';
          } catch (_) {}
          c.drawImage(ocv, 0, 0, w, h);
        } else {
          for (const op of e.draw || []) { await drawOp(c, op, svgMap, rasterByUrl); }
        }
      } else if (e.text && !(e.draw || []).length) {
        try {
          const size = Math.max(4, (e.fontSize || 14) * SCALE);
          c.font = `${e.fontWeight || 400} ${size}px "Microsoft YaHei","Noto Sans SC",sans-serif`;
          c.fillStyle = e.textColor || '#FFFFFF';
          if (e.letterSpacing) { try { c.letterSpacing = e.letterSpacing * SCALE + 'px'; } catch (_) {} }
          c.textBaseline = 'middle';
          const align = e.textAlign || 'left';
          c.textAlign = align === 'center' ? 'center' : align === 'right' ? 'right' : 'left';
          c.fillText(String(e.text || ''), align === 'center' ? w / 2 : align === 'right' ? w : 0, h / 2);
        } catch (_) {}
      } else {
        for (const op of e.draw || []) {
          const ox = (op.ox || 0) * SCALE, oy = (op.oy || 0) * SCALE;
          const ow = Math.max(1, (op.w || e.w || 1) * SCALE), oh = Math.max(1, (op.h || e.h || 1) * SCALE);
          try {
            if (op.op === 'color') { c.fillStyle = op.color || '#000000'; c.fillRect(ox, oy, ow, oh); }
            else if (op.op === 'svg') {
              const markup = fixSvg(svgMap[op.key]); if (!markup) continue;
              const img = await load('data:image/svg+xml;charset=utf-8,' + encodeURIComponent(markup));
              c.drawImage(img, ox, oy, ow, oh);
            } else if (op.op === 'gradient') {
              const img = await load(cssGradientToSVG(op.css, ow, oh));
              c.drawImage(img, ox, oy, ow, oh);
            } else if (op.op === 'raster') {
              const src = op.url ? rasterByUrl[op.url] : null; if (!src) continue;
              const img = await load(src);
              c.drawImage(img, ox, oy, ow, oh);
            }
          } catch (_) {}
        }
      }
      results.push({ idx: ei, name: e.name || '', type: e.type || '', x: e.x, y: e.y, w: e.w, h: e.h, dataURL: cv.toDataURL('image/png') });
    }
    return results;
  }, { model, svgMap, rasterByUrl, SCALE });

  const imgDir = path.join(OUT, '图片');
  // 生成前清空，防旧运行残留（元素数变化时列表↔图片不匹配）
  fs.rmSync(imgDir, { recursive: true, force: true });
  fs.mkdirSync(imgDir, { recursive: true });
  const manifest = [];
  exports.forEach((x, i) => {
    const fname = `z${String(i + 1).padStart(3, '0')}_${clean(x.name)}.png`;
    fs.writeFileSync(path.join(imgDir, fname), Buffer.from(x.dataURL.split(',')[1], 'base64'));
    manifest.push({ idx: x.idx, file: fname, name: x.name, type: x.type, x: x.x, y: x.y, w: x.w, h: x.h });
  });
  fs.writeFileSync(path.join(OUT, '图片', '.export.json'), JSON.stringify(manifest, null, 1), 'utf8');
  console.log(`[export] ${manifest.length} 个元素 PNG -> ${imgDir}`);
  await page.close().catch(() => {});
  browser.close().catch(() => {});
  process.exit(0);
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
