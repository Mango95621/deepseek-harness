#!/usr/bin/env node
// mg_export_variants.js — 导出组件变体集合里的「每个状态」（2026-10-27 新增）
//
// 背景：mg_exportapi.js 只导出每个元素在**当前帧显示的那一个状态**；变体集合（COMPONENT_SET）里的其它状态
// （_s 选中态 / _p 按下态 / 不同取值…）在设计稿任何一帧里都可能从未作为「本帧」出现，因而没有图。
// MasterGo 里每个状态都是集合下一个独立的 COMPONENT 节点，可直接 exportAsync。
//
// 用法：node mg_export_variants.js --export <export 根> --out <输出目录> [--cdp 9333] [--scale 2] [--export-timeout 15000]
//   输入：<export 根>/*/elements.json 里各元素的 variant.set / variant.all（决定要导哪些集合）
//   输出：<out>/<集合>/<状态取值>.png  +  <out>/variants.json（集合 → 状态 → 文件 / 来源节点 / 失败原因）
// 退出码：0 全部成功 / 2 缺参 / 3 无 /file/ 页 / 4 有集合找不到或状态导出失败（已写入 variants.json，不静默）
'use strict';
const fs = require('fs'), path = require('path');
function arg(n, d) { const i = process.argv.indexOf('--' + n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; }
const EXP = arg('export'), OUT = arg('out'), CDP = arg('cdp') || '9333';
const SCALE = parseFloat(arg('scale') || '2'), TMO = parseInt(arg('export-timeout') || '15000', 10);
if (!EXP || !OUT) { console.error('用法: node mg_export_variants.js --export <export 根> --out <dir> [--cdp 9333] [--scale 2]'); process.exit(2); }

const safe = s => String(s || 'unnamed').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();

// ---- 页面上下文函数（toString 注入，互不共享作用域）----
// 在整个文档里按名字找 COMPONENT_SET，返回其子状态（值取 variantProperties[].value，与 mg_exportapi 的 variant.all 同口径）
function pageFindSets(names) {
  const want = new Set(names), found = {};
  const vals = function (x) { try { return (x.variantProperties || []).map(function (v) { return v.value; }).join('/'); } catch (e) { return ''; } };
  for (const page of mg.document.children) {
    (function f(n, trail, d) {
      if (d > 40) return;
      for (const c of (n.children || [])) {
        const t = trail.concat(c.name);
        if (c.type === 'COMPONENT_SET' && want.has(c.name)) {
          (found[c.name] = found[c.name] || []).push({
            id: c.id, page: page.name, path: t.slice(-4).join(' > '),
            states: (c.children || []).map(function (k) { return { id: k.id, name: k.name, value: vals(k) || k.name, type: k.type }; })
          });
        }
        f(c, t, d + 1);
      }
    })(page, [], 0);
  }
  // 兜底：按名字在图层树里找不到的集合（如主组件来自外部库/嵌套在实例内），从引用它的实例反查 mainComponent.parent
  const missing = [...want].filter(function (n) { return !found[n]; });
  if (missing.length) {
    const miss = new Set(missing);
    for (const page of mg.document.children) {
      (function f(n, d) {
        if (d > 40) return;
        for (const c of (n.children || [])) {
          if (c.type === 'INSTANCE') {
            try {
              const mc = c.mainComponent, set = mc && mc.parent;
              if (set && set.type === 'COMPONENT_SET' && miss.has(set.name) && !found[set.name]) {
                found[set.name] = [{
                  id: set.id, page: '(经实例 ' + c.id + ' 反查)', path: set.name,
                  states: (set.children || []).map(function (k) { return { id: k.id, name: k.name, value: vals(k) || k.name, type: k.type }; })
                }];
              }
            } catch (e) { /* 取不到 mainComponent 的实例跳过 */ }
          }
          f(c, d + 1);
        }
      })(page, 0);
    }
  }
  return found;
}
function pageExportState(id, scale) {
  const n = mg.getNodeById(id);
  if (!n) return Promise.resolve({ ok: false, err: '找不到节点 ' + id });
  return n.exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: scale } }).then(function (bytes) {
    let s = ''; const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    const dv = new DataView(bytes.buffer, bytes.byteOffset);
    return { ok: true, b64: btoa(s), w: dv.getUint32(16), h: dv.getUint32(20) };
  }).catch(function (e) { return { ok: false, err: String(e && e.message || e) }; });
}

async function main() {
  // 1) 需要导哪些集合：取自导出产物
  const need = new Map();   // set → {all:Set, screens:Set}
  for (const d of fs.readdirSync(EXP)) {
    const p = path.join(EXP, d, 'elements.json');
    if (!fs.existsSync(p)) continue;
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    for (const e of (j.elements || [])) {
      const v = e.variant; if (!v || !v.set) continue;
      if (!need.has(v.set)) need.set(v.set, { all: new Set(), screens: new Set() });
      (v.all || []).forEach(x => need.get(v.set).all.add(x));
      need.get(v.set).screens.add(d);
    }
  }
  console.log('[variants] 需要的变体集合 ' + need.size + ' 个');

  const list = await (await fetch('http://127.0.0.1:' + CDP + '/json/list')).json();
  const page = list.find(p => p.type === 'page' && /\/file\//.test(p.url || ''));
  if (!page) { console.error('未找到 MasterGo /file/ 页面'); process.exit(3); }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener('open', r));
  let id = 0; const pend = new Map();
  ws.addEventListener('message', ev => { const m = JSON.parse(ev.data); if (pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
  const evalT = (expr, ms) => new Promise((res, rej) => {
    const i = ++id; const t = setTimeout(() => { pend.delete(i); rej(new Error('超时 ' + ms + 'ms')); }, ms);
    pend.set(i, m => { clearTimeout(t); if (m.result && m.result.exceptionDetails) return rej(new Error(JSON.stringify(m.result.exceptionDetails).slice(0, 300))); res(m.result.result.value); });
    ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
  });
  // 可见性：hidden 时 exportAsync 不返回
  const vis = await evalT('document.visibilityState', 5000);
  if (vis !== 'visible') { console.error('[variants] ✗ 页面不可见（' + vis + '），请把 MasterGo 窗口切到前台后重跑'); process.exit(3); }

  const found = await evalT('(' + pageFindSets.toString() + ')(' + JSON.stringify([...need.keys()]) + ')', 120000);
  const index = { generated_at: new Date().toISOString(), scale: SCALE, sets: {}, missing_sets: [], failed: [] };
  fs.mkdirSync(OUT, { recursive: true });
  let nOk = 0, nStates = 0;
  for (const [setName, meta] of need) {
    const cands = found[setName] || [];
    if (!cands.length) { index.missing_sets.push({ set: setName, wanted: [...meta.all] }); continue; }
    const src = cands[0];           // 同名多份取第一份，数量记入 candidates，供人工核对
    const dir = path.join(OUT, safe(setName));
    fs.mkdirSync(dir, { recursive: true });
    const rec = { set: setName, setNodeId: src.id, page: src.page, path: src.path, candidates: cands.length, used_by_screens: meta.screens.size, wanted: [...meta.all], states: [] };
    for (const st of src.states) {
      nStates++;
      const file = safe(st.value) + '.png';
      let r;
      try { r = await evalT('(' + pageExportState.toString() + ')(' + JSON.stringify(st.id) + ',' + SCALE + ')', TMO); }
      catch (e) { r = { ok: false, err: String(e.message || e) }; }
      if (r && r.ok) {
        fs.writeFileSync(path.join(dir, file), Buffer.from(r.b64, 'base64'));
        rec.states.push({ value: st.value, nodeId: st.id, file: safe(setName) + '/' + file, w: r.w, h: r.h });
        nOk++;
      } else {
        rec.states.push({ value: st.value, nodeId: st.id, file: null, err: (r && r.err) || '无返回' });
        index.failed.push({ set: setName, value: st.value, nodeId: st.id, err: (r && r.err) || '无返回' });
      }
    }
    // 设计稿里被引用、但集合里没有对应节点的取值
    const have = new Set(src.states.map(s => s.value));
    rec.wanted_not_in_set = [...meta.all].filter(x => !have.has(x));
    index.sets[setName] = rec;
  }
  fs.writeFileSync(path.join(OUT, 'variants.json'), JSON.stringify(index, null, 1), 'utf8');
  console.log('[variants] 集合 ' + Object.keys(index.sets).length + '/' + need.size + ' 状态 导出 ' + nOk + '/' + nStates +
    ' | 找不到集合 ' + index.missing_sets.length + ' | 失败 ' + index.failed.length);
  if (index.missing_sets.length) index.missing_sets.slice(0, 8).forEach(m => console.error('  找不到: ' + m.set));
  ws.close();
  process.exit(index.missing_sets.length || index.failed.length ? 4 : 0);
}
main().catch(e => { console.error('[variants] 异常: ' + (e && e.stack || e)); process.exit(4); });
