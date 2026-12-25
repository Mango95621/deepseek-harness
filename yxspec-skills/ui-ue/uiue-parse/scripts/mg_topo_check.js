// probe_topology.js — 容器拓扑梳理（只看 qa_ 域 / qb_ 屏，不看元素）
// 目的：找出「小容器没放在大容器下面」的偏移问题
//   ① qb_ 的**祖先链**里有没有 qa_（没有 = 游离在页面层）
//   ② qb_ 的几何位置（中心点）落在**哪个** qa_ 的框内 → 与①的祖先是否一致
//   ③ qa_ 之间是否**框重叠**（同一片区域两个大容器）
//   ④ qa_ 是否有**重名**（如两个 qa_4）
// 用法：node mg_topo_check.js --out <topology.json> [--cdp 9333]
//
// 迁移改动（yxspec 声明式迁移 · 仅此一处，业务口径零改动）：
//   源版把结果硬编码写 `.claude/tmp/topology.json`（旧运行态路径，project/ 之外）；
//   按 guide 06 §10 坑 4「运行态三分区只在 project/ 内」，改为必填 `--out`，
//   落点由调用方（本 cell 的 run.py，路径来自 strategy.yaml config）传入。
const fs = require('fs');

function arg(n, d) { const i = process.argv.indexOf('--' + n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; }
const OUT = arg('out');
const CDP = arg('cdp') || '9333';
if (!OUT) { console.error('用法: node mg_topo_check.js --out <topology.json> [--cdp 9333]'); process.exit(2); }

function probe() {
  const out = { ok: true, qa: [], qb: [], overlaps: [], dupNames: [], page: null };
  if (typeof mg === 'undefined' || !mg.document) return { ok: false, err: 'mg 未定义' };
  const isQa = n => /^qa_/.test(n.name || '');
  const isQbRaw = n => /^qb_/.test(n.name || '') || /^wb_/.test(n.name || '');
  // ★ 弹窗背景参考 / 状态屏透明（方案 2）：与 mg_enum_prefix_tree.js 同口径——这两类内层 qb_ 实例与 qb_ 文字不算屏，不计入拓扑
  const isQtN = n => /^qt_/.test(n.name || '') || /^kmqt_/.test(n.name || '');
  const nearestQb = n => { let p = n.parent; for (let i = 0; i < 60 && p; i++) { if (isQbRaw(p)) return p; p = p.parent; } return null; };
  const isPageInst = c => isQbRaw(c) && String(c.type) === 'INSTANCE' && (c.width || 0) >= 900 && (c.height || 0) >= 500;
  const isBgRef = c => { if (!isPageInst(c)) return false; const p = nearestQb(c); return !!p && (p.children || []).some(isQtN); };
  const isPassThrough = c => { if (!isPageInst(c)) return false; const p = c.parent; return !!p && isQbRaw(p) && (p.children || []).every(x => x === c || !(isQbRaw(x) || isQtN(x))); };
  const isQb = n => isQbRaw(n) && String(n.type) !== 'TEXT' && !isBgRef(n) && !isPassThrough(n);

  function abs(n) { let x = 0, y = 0, p = n; for (let i = 0; i < 200 && p; i++) { x += (p.x || 0); y += (p.y || 0); p = p.parent; } return { x: Math.round(x), y: Math.round(y) }; }
  function box(n) { const a = abs(n); return { x: a.x, y: a.y, w: Math.round(n.width || 0), h: Math.round(n.height || 0), x2: a.x + Math.round(n.width || 0), y2: a.y + Math.round(n.height || 0) }; }
  function contains(b, x, y) { return x >= b.x && x <= b.x2 && y >= b.y && y <= b.y2; }

  const qaNodes = [], qbNodes = [];
  (function w(n, d) {
    if (d > 90) return;
    if (isQa(n)) qaNodes.push(n);
    if (isQb(n)) qbNodes.push(n);
    for (const c of (n.children || [])) w(c, d + 1);
  })(mg.document, 0);

  out.page = { name: mg.document.name, id: mg.document.id };

  // 备注标注（【NN-NN】屏名）——用于还原域号/屏号
  out.annos = [];
  (function w(n, d) {
    if (d > 90) return;
    if (String(n.type) === 'TEXT') {
      let t = ''; try { t = n.characters || ''; } catch (e) { t = ''; }
      if (/【\s*\d{1,2}\s*[-－]\s*\d{1,2}\s*】/.test(t)) {
        const b = box(n);
        out.annos.push({ id: n.id, text: t.trim(), ...b, host: (n.parent && n.parent.name) || '', hostId: (n.parent && n.parent.id) || '' });
      }
    }
    for (const c of (n.children || [])) w(c, d + 1);
  })(mg.document, 0);

  for (const q of qaNodes) {
    const b = box(q);
    let qbDirect = 0, qbDeep = 0;
    (function w(n, d) { if (d > 60) return; for (const c of (n.children || [])) { if (isQb(c)) { if (d === 0) qbDirect++; else qbDeep++; } w(c, d + 1); } })(q, 0);
    out.qa.push({ id: q.id, name: q.name, type: q.type, ...b, qbDirect: qbDirect, qbDeep: qbDeep });
  }
  const dup = {};
  for (const q of out.qa) dup[q.name] = (dup[q.name] || 0) + 1;
  out.dupNames = Object.entries(dup).filter(([k, v]) => v > 1);

  for (const s of qbNodes) {
    const b = box(s);
    // ① 祖先链里的第一个 qa_
    let anc = null, p = s.parent, depth = 0;
    for (let i = 0; i < 80 && p; i++) { if (isQa(p)) { anc = { id: p.id, name: p.name, depth: i }; break; } p = p.parent; depth++; }
    // ② 中心点落在哪个 qa_ 框内
    const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
    const inBox = out.qa.filter(q => contains(q, cx, cy)).map(q => q.name);
    out.qb.push({
      id: s.id, name: s.name, type: s.type, ...b, cx: cx, cy: cy,
      ancestorQa: anc ? anc.name : null, ancestorQaId: anc ? anc.id : null, ancestorDepth: anc ? anc.depth : null,
      geometricQa: inBox,
      mismatch: !anc || inBox.length === 0 || inBox.indexOf(anc.name) < 0
    });
  }

  // ③ qa_ 框重叠
  for (let i = 0; i < out.qa.length; i++) {
    for (let j = i + 1; j < out.qa.length; j++) {
      const a = out.qa[i], b = out.qa[j];
      const ox = Math.min(a.x2, b.x2) - Math.max(a.x, b.x);
      const oy = Math.min(a.y2, b.y2) - Math.max(a.y, b.y);
      if (ox > 0 && oy > 0) out.overlaps.push({ a: a.name, b: b.name, aId: a.id, bId: b.id, ox: ox, oy: oy });
    }
  }
  out.stats = {
    qa: out.qa.length, qb: out.qb.length,
    orphanQb: out.qb.filter(x => !x.ancestorQa).length,
    mismatchQb: out.qb.filter(x => x.mismatch).length,
    qaOverlaps: out.overlaps.length,
    dupQaNames: out.dupNames.length
  };
  return out;
}

async function main() {
  const list = await (await fetch('http://127.0.0.1:' + CDP + '/json/list')).json();
  const page = list.find(p => p.type === 'page' && /\/file\//.test(p.url || ''));
  if (!page) { console.error('无 /file/ 页'); process.exit(3); }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  ws.addEventListener('message', ev => { const m = JSON.parse(ev.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
  await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });
  const send = (m2, p2) => { const mid = ++id; return new Promise(res => { pend.set(mid, res); ws.send(JSON.stringify({ id: mid, method: m2, params: p2 })); }); };
  const r = await send('Runtime.evaluate', { expression: '(' + probe.toString() + ')()', returnByValue: true, awaitPromise: true });
  ws.close();
  const v = r.result && r.result.result && r.result.result.value;
  if (!v || !v.ok) { console.error('探针失败', JSON.stringify(v).slice(0, 200)); process.exit(4); }
  fs.writeFileSync(OUT, JSON.stringify(v, null, 1), 'utf8');
  console.log('页面:', v.page.name, ' qa_ 域', v.stats.qa, ' qb_ 屏', v.stats.qb);
  console.log('游离 qb_（祖先链无 qa_）:', v.stats.orphanQb);
  console.log('位置↔祖先不一致的 qb_:', v.stats.mismatchQb);
  console.log('qa_ 框重叠对:', v.stats.qaOverlaps);
  console.log('重名 qa_:', JSON.stringify(v.dupNames));
  console.log('→ ' + OUT);
}

main().catch(e => { console.error(e && e.message || e); process.exit(9); });
