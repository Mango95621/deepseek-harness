#!/usr/bin/env node
/**
 * mg_pull.js — MasterGo 在线文件全量拉取（MCP + 个人访问令牌）
 *
 * 用法:
 *   node mg_pull.js --out <输出目录> [--token <PAT>] [--frames <screen_frames.json>]
 *          [--layer-id <page_id>] [--resume] [--file-id <id>] [--sections-only]
 *
 * --sections-only: 轻量模式，只拉每帧元素树 sections.json（校验用），
 *                  跳过逐 section DSL 与 getDesignSvgs（省 ~15× 调用与额度）。
 *
 * FILE_ID 不硬编码（本包 SKILL 红线）：--file-id 参数或环境变量 MG_FILE_ID 提供，
 *   取值 = MasterGo 分享链接路径尾段；未提供时报错退出。
 *
 * PAT 来源优先级: --token 参数 > 环境变量 MG_TOKEN > .mg_token 文件（与输出同目录或 cwd）
 *
 * 流程:
 *   1. Streamable HTTP 握手 initialize → notifications/initialized
 *   2. getMeta（真实 MCP 需 fileId+layerId，缺引导跳过）      → OUT/meta.json
 *   3. getPageLayers（需 fileId+layerId(page_id)，--layer-id 引导） → OUT/screen_frames.json
 *      无 --layer-id 或返回空 → 回退 --frames 指定的人工清单
 *   4. 逐帧 getDesignSections(layerId)      → OUT/frames/<safeid>/sections.json
 *      （Windows 目录名：MasterGo id 含冒号 → safeId 转义 `:`→`_`）
 *   5. 逐 section getDesignSections(sectionIndex) → OUT/frames/<safeid>/<idx>_dsl.json
 *      整帧 getDesignSvgs(layerId)（无 sectionIndex）       → OUT/frames/<safeid>/svg.json
 *   6. 断点续拉：文件已存在且非空跳过；限速(429/请求超限)自动退避重试
 *
 * 已知边界：长文本占位 T{idx}|{nodeId} 需 mcp__getDesignTexts 还原、SVG 占位
 * @@SVG:{key}@@ 需 mcp__applyDesign 注入（当前只落 DSL+SVG 缓存，待真实数据确认）。
 *
 * 产物对齐 ui2pdf api_extract 形态，供 build_elements / render_pngs / gen_md 消费。
 */
const fs = require('fs');
const path = require('path');

// ---------- 文件标识（不随包分发默认值） ----------
const DEFAULT_FILE_ID = process.env.MG_FILE_ID || '';
const SSE_URL = 'https://mastergo.com/mcp/xf/sse';

// ---------- 参数解析 ----------
const args = process.argv.slice(2);
function arg(name, dflt) {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
}
const OUT = arg('out') || 'project/inputs/extracted/uiue/mg-pull';  // 旧根 parsed/01_原始客户输入/uiue 已弃用（SKILL §3）
const FILE_ID = arg('file-id') || DEFAULT_FILE_ID;
if (!FILE_ID) {
  console.error('[mg_pull] 缺 fileId：请传 --file-id 或设置环境变量 MG_FILE_ID（MasterGo 分享链接路径尾段；基线不硬编码 fileId）');
  process.exit(2);
}
const RESUME = args.includes('--resume');
// 轻量模式：只拉元素树（每帧 sections.json），跳过逐 section DSL 与 getDesignSvgs。
// 校验用途（mg_checkcomplete --mcp / mg_recheck --mcp）仅需元素树，DSL/SVG 是 V2.x 组装链遗留需求。
const SECTIONS_ONLY = args.includes('--sections-only');

// Windows 安全目录名：MasterGo 节点 id 含冒号（如 501:04690），Windows 禁止作目录名（WinError 267）
function safeId(id) {
  return String(id || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_') || 'frame';
}
// 引导 layerId（page_id）：真实 MCP getMeta/getPageLayers 需 fileId+layerId 双必填；
// 未提供时跳过 getMeta，getPageLayers 回退 --frames 清单。
const BOOTSTRAP = arg('layer-id') || null;

function loadToken() {
  const cli = arg('token');
  if (cli) return cli.trim();
  if (process.env.MG_TOKEN) return process.env.MG_TOKEN.trim();
  for (const p of [path.join(process.cwd(), '.mg_token'), path.join(OUT, '.mg_token')]) {
    try { const t = fs.readFileSync(p, 'utf8').trim(); if (t) return t; } catch (_) {}
  }
  return null;
}
const TOKEN = loadToken();
if (!TOKEN) {
  console.error('[mg_pull] 缺个人访问令牌 PAT。请通过 --token <PAT> / 环境变量 MG_TOKEN / .mg_token 文件提供。');
  process.exit(2);
}

// ---------- MCP 调用封装（Streamable HTTP，限速退避） ----------
let sessionId = null, seq = 0;
async function call(method, params) {
  let rateTries = 0;
  for (;;) {
    try {
      const id = ++seq;
      const body = { jsonrpc: '2.0', id, method, params };
      const headers = {
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
        'x-mg-useraccesstoken': TOKEN,
      };
      if (sessionId) headers['Mcp-Session-Id'] = sessionId;
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), 45000);
      const r = await fetch(SSE_URL, { method: 'POST', headers, body: JSON.stringify(body), signal: ctl.signal }).finally(() => clearTimeout(to));
      if (!sessionId) sessionId = r.headers.get('Mcp-Session-Id');
      const text = await r.text();
      let data = text;
      if ((r.headers.get('Content-Type') || '').includes('text/event-stream') && text.includes('data:')) {
        const parts = [];
        for (const l of text.split('\n')) if (l.startsWith('data:')) parts.push(l.slice(5).trim());
        data = parts.join('\n');
      }
      let parsed = data;
      try { parsed = JSON.parse(data); } catch (_) {}
      const inner = parsed && parsed.result && parsed.result.content && parsed.result.content[0] && parsed.result.content[0].text
        ? parsed.result.content[0].text : parsed;
      const s = typeof inner === 'string' ? inner : (inner === undefined || inner === null ? '' : JSON.stringify(inner));
      if (s.includes('请求超限') || s.includes('10001') || String(r.status) === '429') {
        throw Object.assign(new Error('RATE_LIMIT'), { rate: true });
      }
      return s;
    } catch (e) {
      if (e && e.rate) {
        if (++rateTries > 60) throw new Error('RATE_LIMIT_EXHAUSTED: ' + method);
        await new Promise(res => setTimeout(res, 4000));
        continue;
      }
      throw e;
    }
  }
}

// ---------- 落盘辅助 ----------
function save(rel, data) {
  const p = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 1);
  fs.writeFileSync(p, text);
  return p;
}
function exists(rel) {
  try { const p = path.join(OUT, rel); return fs.existsSync(p) && fs.statSync(p).size > 0; } catch (_) { return false; }
}
function parseJSON(s, fallback) {
  try { return JSON.parse(s); } catch (_) { return fallback; }
}

// ---------- 主流程 ----------
async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  console.log(`[mg_pull] FILE_ID=${FILE_ID} OUT=${OUT} resume=${RESUME ? 'on' : 'off'}`);

  await call('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'mg_pull', version: '1.0' } });
  await call('notifications/initialized', {});

  // 1. meta（真实 MCP getMeta 需 fileId+layerId 双必填）
  if (!RESUME || !exists('meta.json')) {
    if (!BOOTSTRAP) {
      console.warn('[meta] 缺引导 layerId，跳过 getMeta（真实 MCP 需 fileId+layerId）');
    } else {
      const meta = await call('tools/call', { name: 'mcp__getMeta', arguments: { fileId: FILE_ID, layerId: BOOTSTRAP } });
      save('meta.json', meta);
      console.log('[meta] ' + meta.slice(0, 200));
    }
  } else console.log('[meta] 已存在，跳过');

  // 2. 帧枚举优先级：显式 --frames > getPageLayers 自动枚举 > resume 已有 screen_frames.json
  //    （显式 --frames 最优先：即使 resume 已存在旧 screen_frames.json 也以其为准，防旧清单污染）
  let frames = null, viaTool = false;
  const explicitFrames = arg('frames');
  if (explicitFrames && fs.existsSync(explicitFrames)) {
    const j = JSON.parse(fs.readFileSync(explicitFrames, 'utf8'));
    frames = (j.frames || j.layers || j).map((f, i) => ({ index: i, id: String(f.id || f.layerId || ''), name: String(f.name || `frame_${i}`), ...f }));
    console.log(`[frames] 显式 --frames 清单 ${frames.length} 屏`);
  } else if (!RESUME || !exists('screen_frames.json')) {
    try {
      // 真实 MCP getPageLayers 需 fileId+layerId(page_id)；有 BOOTSTRAP 才尝试自动枚举
      const plArgs = BOOTSTRAP ? { fileId: FILE_ID, layerId: BOOTSTRAP } : { fileId: FILE_ID };
      const s = await call('tools/call', { name: 'mcp__getPageLayers', arguments: plArgs });
      const j = parseJSON(s, {});
      // 兼容多种返回形态：layers / frames / pages / items / result
      const arr = j.layers || j.frames || j.pages || j.items || (j.result && (j.result.layers || j.result.frames || j.result.items)) || null;
      if (Array.isArray(arr) && arr.length) {
        frames = arr.map((f, i) => ({
          index: i,
          id: String(f.id || f.layerId || f.layer_id || f.nodeId || ''),
          name: String(f.name || `frame_${i}`),
          x: f.x, y: f.y, width: f.width, height: f.height,
        })).filter(f => f.id);
        viaTool = true;
      }
    } catch (e) { console.warn('[getPageLayers] 失败: ' + e.message.slice(0, 120)); }
    if (!frames && !viaTool) {
      console.warn('[mg_pull] getPageLayers 未返回帧，且未提供 --frames（[{"id":"...","name":"..."}] 数组）。');
    }
    if (frames) { save('screen_frames.json', { file_id: FILE_ID, count: frames.length, frames }); console.log(`[frames] ${frames.length} 屏 (via ${viaTool ? 'getPageLayers' : '手工清单'})`); }
  } else {
    frames = (parseJSON(fs.readFileSync(path.join(OUT, 'screen_frames.json'), 'utf8'), {})).frames || null;
    console.log(`[frames] 读取已有 ${frames ? frames.length : 0} 屏`);
  }
  if (explicitFrames && frames) {
    save('screen_frames.json', { file_id: FILE_ID, count: frames.length, frames });
    console.log(`[frames] 已刷新 screen_frames.json（${frames.length} 屏）`);
  }

  if (!frames || !frames.length) { console.error('[mg_pull] 无帧清单，无法继续'); process.exit(3); }

  // 3. 逐帧拉 sections
  let frameOk = 0, frameFail = 0, secOk = 0, secFail = 0;
  for (const f of frames) {
    const fdir = `frames/${safeId(f.id)}`;
    if (RESUME && exists(`${fdir}/sections.json`)) { frameOk++; console.log(`[${f.name} ${f.id}] sections 已存在`); continue; }
    try {
      const s = await call('tools/call', { name: 'mcp__getDesignSections', arguments: { fileId: FILE_ID, layerId: f.id } });
      const j = parseJSON(s, {});
      const sections = j.sections || (j.result && j.result.sections) || null;
      if (!sections) { frameFail++; console.log(`[${f.name} ${f.id}] 无 sections: ${s.slice(0, 100)}`); continue; }
      save(`${fdir}/sections.json`, j);
      frameOk++;

      // 4. 逐 section 拉 DSL（真实 MCP：SVG 用 getDesignSvgs 整帧取，不进本循环）
      if (!SECTIONS_ONLY) {
      for (let i = 0; i < sections.length; i++) {
        const sec = sections[i];
        if (RESUME && exists(`${fdir}/${i}_dsl.json`)) { secOk++; continue; }
        const dslFile = `${fdir}/${i}_dsl.json`;
        try {
          const dsl = await call('tools/call', { name: 'mcp__getDesignSections', arguments: { fileId: FILE_ID, layerId: f.id, sectionIndex: i } });
          save(dslFile, dsl);
          secOk++;
          if ((secOk + secFail) % 5 === 0) console.log(`  ...sections ${secOk + secFail}/${sections.length} (ok=${secOk} fail=${secFail})`);
        } catch (e) {
          secFail++;
          console.log(`  [${f.name} #${i}] ${sec.name || sec.type || ''} FAIL ${e.message.slice(0, 80)}`);
        }
        await new Promise(r => setTimeout(r, 150)); // 节流
      }
      // 4b. 整帧 SVG 缓存：真实 MCP getDesignSvgs 无 sectionIndex（additionalProperties:false），
      //     需先 getDesignSections(sectionIndex) 填充缓存后一次取整帧 → svg.json
      try {
        if (!RESUME || !exists(`${fdir}/svg.json`)) {
          const svg = await call('tools/call', { name: 'mcp__getDesignSvgs', arguments: { fileId: FILE_ID, layerId: f.id } });
          const j = parseJSON(svg, {});
          save(`${fdir}/svg.json`, j && j.svgs ? j : { svgs: {} });
        }
      } catch (e) { console.log(`  [${f.name} #svg] FAIL ${e.message.slice(0, 80)}`); }
      }
    } catch (e) {
      frameFail++;
      console.log(`[${f.name} ${f.id}] FAIL ${e.message.slice(0, 120)}`);
    }
    await new Promise(r => setTimeout(r, 150));
  }

  console.log(`\n[mg_pull] DONE 帧 ok=${frameOk} fail=${frameFail} | section ok=${secOk} fail=${secFail}${SECTIONS_ONLY ? ' [sections-only]' : ''}`);
  console.log(`[mg_pull] 产物: ${OUT}/`);
  process.exit(frameFail ? 1 : 0);
}

main().catch(e => { console.error('[mg_pull] FATAL ' + (e.stack || e.message)); process.exit(1); });
