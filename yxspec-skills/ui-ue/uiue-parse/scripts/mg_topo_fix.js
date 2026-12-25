// mg_topo_fix.js — 按搬迁清单把小容器(qb_)挂到大容器(qa_)下（保持绝对位置不跳位）
// 用法: node mg_topo_fix.js --moves <moves.json> [--cdp 9333] [--apply]
// 默认 dry-run：只核对「能否找到节点、目标是否存在、改父后坐标是否会变」，不落盘。
const fs = require('fs');
function arg(n, d) { const i = process.argv.indexOf('--' + n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; }
const MOVES = arg('moves'); const CDP = arg('cdp') || '9333';
const APPLY = process.argv.indexOf('--apply') >= 0;
if (!MOVES) { console.error('用法: node mg_topo_fix.js --moves <moves.json> [--apply]'); process.exit(2); }

function pageFix(moves, apply) {
  const out = { ok: true, results: [], err: [] };
  if (typeof mg === 'undefined' || !mg.document) return { ok: false, err: ['mg 未定义'] };
  function absOf(n) { let x = 0, y = 0, p = n; for (let i = 0; i < 200 && p; i++) { x += (p.x || 0); y += (p.y || 0); p = p.parent; } return { x: Math.round(x), y: Math.round(y) }; }
  // 找 qa_ 容器（按名，去重）
  const qaByName = {};
  (function w(n, d) { if (d > 90) return; if (/^qa_/.test(n.name || '')) qaByName[n.name] = n; for (const c of (n.children || [])) w(c, d + 1); })(mg.document, 0);

  for (const m of moves) {
    const qb = mg.getNodeById(m.qbId);
    const qa = qaByName[m.toQa];
    const rec = { qbId: m.qbId, name: m.qbName, from: m.fromQa, to: m.toQa, domain: m.domain };
    if (!qb) { rec.status = 'qb 未找到'; out.err.push(JSON.stringify(rec)); out.results.push(rec); continue; }
    if (!qa) { rec.status = 'qa 未找到'; out.err.push(JSON.stringify(rec)); out.results.push(rec); continue; }
    const before = absOf(qb);
    rec.absBefore = [before.x, before.y];
    rec.curParent = (qb.parent && qb.parent.name) || null;
    if (rec.curParent === m.toQa) { rec.status = '已在目标容器，跳过'; out.results.push(rec); continue; }
    if (typeof qa.appendChild !== 'function') { rec.status = '目标不支持 appendChild'; out.err.push(JSON.stringify(rec)); out.results.push(rec); continue; }
    if (!apply) { rec.status = 'dry-run：可搬迁'; out.results.push(rec); continue; }
    try {
      qa.appendChild(qb);
      const pAfter = absOf(qa);
      // 保持绝对位置：新父级下的局部坐标 = 旧绝对 − 新父绝对
      try { qb.x = before.x - pAfter.x; qb.y = before.y - pAfter.y; } catch (e) { rec.setXY = String(e && e.message || e); }
      const after = absOf(qb);
      rec.absAfter = [after.x, after.y];
      rec.delta = [after.x - before.x, after.y - before.y];
      rec.parentNow = (qb.parent && qb.parent.name) || null;
      rec.status = (rec.parentNow === m.toQa)
        ? (rec.delta[0] === 0 && rec.delta[1] === 0 ? '已搬迁·位置保持' : '已搬迁·位置偏移 ' + JSON.stringify(rec.delta))
        : '搬迁后父级异常';
    } catch (e) { rec.status = 'appendChild 异常: ' + String(e && e.message || e); out.err.push(rec.status); }
    out.results.push(rec);
  }
  out.stats = {
    total: moves.length,
    ok: out.results.filter(r => /已搬迁·位置保持/.test(r.status)).length,
    shifted: out.results.filter(r => /位置偏移/.test(r.status)).length,
    skipped: out.results.filter(r => /跳过/.test(r.status)).length,
    failed: out.results.filter(r => /未找到|异常|不支持|dry-run/.test(r.status) && !/可搬迁/.test(r.status)).length
  };
  return out;
}

async function main() {
  const doc = JSON.parse(fs.readFileSync(MOVES, 'utf8'));
  const moves = doc.moves || doc;
  console.log('[mg_topo_fix] 模式:', APPLY ? 'APPLY' : 'DRY-RUN', ' 搬迁条数:', moves.length);
  const list = await (await fetch('http://127.0.0.1:' + CDP + '/json/list')).json();
  const page = list.find(p => p.type === 'page' && /\/file\//.test(p.url || ''));
  if (!page) { console.error('无 /file/ 页'); process.exit(3); }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  ws.addEventListener('message', ev => { const m = JSON.parse(ev.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
  await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });
  const send = (m2, p2) => { const mid = ++id; return new Promise(res => { pend.set(mid, res); ws.send(JSON.stringify({ id: mid, method: m2, params: p2 })); }); };
  const r = await send('Runtime.evaluate', {
    expression: '(' + pageFix.toString() + ')(' + JSON.stringify(moves) + ',' + (APPLY ? 'true' : 'false') + ')',
    returnByValue: true, awaitPromise: true
  });
  ws.close();
  const v = r.result && r.result.result && r.result.result.value;
  if (!v || !v.ok) { console.error('失败', JSON.stringify(v).slice(0, 300)); process.exit(4); }
  for (const x of v.results) {
    console.log(`  [${x.status}] ${x.name} (${x.qbId}) ${x.from} → ${x.to}  域${x.domain}  abs ${JSON.stringify(x.absBefore)}${x.absAfter ? ' → ' + JSON.stringify(x.absAfter) : ''}`);
  }
  console.log('[mg_topo_fix] 统计:', JSON.stringify(v.stats));
}

main().catch(e => { console.error(e && e.message || e); process.exit(9); });
