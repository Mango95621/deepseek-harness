// mg_verify_live.js — 回 MasterGo 现场复验（CDP 直连，无 playwright 依赖）
// 用法: node mg_verify_live.js --out <out.json> [--cdp 9333] [--screens <id,id,...>] [--cap 80]
// 原理: Node>=22 自带全局 WebSocket → 直连 CDP，Runtime.evaluate 在页面里用 mg API 取**真值**。
//       **位置真值 = absoluteTransform 施于本节点局部盒 (0,0)-(w,h) 的四角最小**
//         —— 含负缩放（水平/垂直翻转）与旋转的正确外接盒左/上角。
//         （旧口径「沿 parent 链累加 x/y」在 2026-09-11 被证伪：
//           翻转元素与实际绘制位置差最多 988px；「组件变体并排」结构还会多算一段偏移。
//           全库 5453 元素中 663 个按旧口径是错的。）
//       再减去屏节点原点 = 屏内相对坐标。
// 输出: { screens: [ { id, name, absX, absY, w, h, elements:[{nodeId,name,type,x,y,chainX,chainY,w,h,text}] } ] }

const fs = require('fs');

function arg(n, d) { const i = process.argv.indexOf('--' + n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; }
const OUT = arg('out'); if (!OUT) { console.error('缺 --out'); process.exit(2); }
const CDP = arg('cdp') || '9333';
const CAP = parseInt(arg('cap') || '80', 10);
const ONLY = (arg('screens') || '').split(',').map(s => s.trim()).filter(Boolean);

// ---- 在页面上下文执行的探针（函数体，交给 Runtime.evaluate）----
function pageProbe(onlyIds, cap) {
  const out = { ok: true, screens: [], errors: [] };
  if (typeof mg === 'undefined' || !mg.document) { return { ok: false, errors: ['mg 未定义（未登录/非 /file/ 页）'] }; }

  function absOf(n) {
    let x = 0, y = 0, p = n;
    for (let i = 0; i < 200 && p; i++) { x += (p.x || 0); y += (p.y || 0); p = p.parent; }
    return { x: Math.round(x), y: Math.round(y) };
  }
  function isQtRaw(n) { return /^qt_/.test(n.name || ''); }
  function isQbRaw(n) { return /^qb_/.test(n.name || ''); }
  // ★ 弹窗背景参考 / 状态屏透明（方案 2）：与 mg_enum_prefix_tree.js、mg_exportapi.js 同口径
  function nearestQb(n) { let p = n.parent; for (let i = 0; i < 60 && p; i++) { if (isQbRaw(p)) return p; p = p.parent; } return null; }
  function isBgRef(c) {
    if (!isQbRaw(c) || String(c.type) !== 'INSTANCE') return false;
    if ((c.width || 0) < 900 || (c.height || 0) < 500) return false;
    const p = nearestQb(c);
    return !!p && (p.children || []).some(isQtRaw);
  }
  function isPassThrough(c) {
    if (!isQbRaw(c) || String(c.type) !== 'INSTANCE') return false;
    if ((c.width || 0) < 900 || (c.height || 0) < 500) return false;
    const p = c.parent;
    if (!p || !isQbRaw(p)) return false;
    return (p.children || []).every(x => x === c || !(isQbRaw(x) || isQtRaw(x)));
  }
  function isTextScr(c) { return isQbRaw(c) && String(c.type) === 'TEXT'; }
  function isQt(n) { return isQtRaw(n) || isBgRef(n) || isTextScr(n); }               // 元素（含背景参考）
  function isQb(n) { return isQbRaw(n) && !isBgRef(n) && !isTextScr(n) && !isPassThrough(n); } // 真屏
  function hasQtDesc(n, depth) {
    if (depth > 60) return false;
    for (const c of (n.children || [])) { if (isQt(c)) return true; if (hasQtDesc(c, depth + 1)) return true; }
    return false;
  }

  // 找所有 qb_ 屏
  let screens = [];
  (function walk(n, d) {
    if (d > 80) return;
    try { if (n.isVisible === false) return; } catch (e) {}   // 隐藏的屏/分组整棵不拉（含其下的屏）
    if (isQb(n)) screens.push(n);
    for (const c of (n.children || [])) walk(c, d + 1);
  })(mg.document, 0);

  if (onlyIds.length) screens = screens.filter(s => onlyIds.indexOf(s.id) >= 0);

  for (const s of screens) {
    const a = absOf(s);
    const els = [];
    (function walk(n, d) {
      if (d > 60 || els.length >= cap) return;
      for (const c of (n.children || [])) {
        // ★ 隐藏图层一律不拉（2026-10-28）：与 mg_exportapi.js 同口径（isVisible；visible 恒为 undefined），现场复验也不得把隐藏元素当真值
        let hid = false; try { hid = c.isVisible === false; } catch (e) {}
        if (hid) continue;
        if (isQt(c)) {
          const ca = absOf(c);
          const w0 = c.width || 0, h0 = c.height || 0;
          // ★ 权威位置（见文件头说明）：变换矩阵施于局部盒四角，取最小 = 外接盒左/上
          let ax = ca.x, ay = ca.y;
          const tr = c.absoluteTransform;
          if (tr) {
            const xs = [], ys = [];
            const pts = [[0, 0], [w0, 0], [0, h0], [w0, h0]];
            for (const p of pts) {
              xs.push(tr[0][0] * p[0] + tr[0][1] * p[1] + tr[0][2]);
              ys.push(tr[1][0] * p[0] + tr[1][1] * p[1] + tr[1][2]);
            }
            ax = Math.round(Math.min.apply(null, xs));
            ay = Math.round(Math.min.apply(null, ys));
          }
          const rec = {
            nodeId: c.id, name: isQtRaw(c) ? c.name : 'qt_' + String(c.name || '').replace(/^qb_/, ''), type: c.type,
            x: ax - a.x, y: ay - a.y,
            chainX: ca.x - a.x, chainY: ca.y - a.y,
            absX: ax, absY: ay,
            w: Math.round(w0), h: Math.round(h0)
          };
          if (String(c.type) === 'TEXT') { try { rec.text = c.characters || ''; } catch (e) { rec.text = ''; } }
          els.push(rec);
          // qt_ 之下不拆
        } else if (isQb(c)) {
          // 嵌套真屏：元素归它，不下钻（与枚举器同口径）
        } else {
          walk(c, d + 1);
        }
      }
    })(s, 0);
    out.screens.push({ id: s.id, name: s.name, absX: a.x, absY: a.y, w: Math.round(s.width || 0), h: Math.round(s.height || 0), elements: els });
  }
  return out;
}

async function main() {
  const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json();
  const page = list.find(p => p.type === 'page' && /\/file\//.test(p.url || ''));
  if (!page) { console.error('未找到 MasterGo /file/ 页面。当前页：' + list.filter(p => p.type === 'page').map(p => p.url).join(' | ')); process.exit(3); }
  console.log('[live] 目标页:', page.url.slice(0, 90));

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pend = new Map();
  ws.addEventListener('message', ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
  });
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  function send(method, params) {
    const mid = ++id;
    return new Promise(res => { pend.set(mid, res); ws.send(JSON.stringify({ id: mid, method, params })); });
  }

  const expr = '(' + pageProbe.toString() + ')(' + JSON.stringify(ONLY) + ',' + CAP + ')';
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  ws.close();

  if (r.error) { console.error('CDP 错误:', JSON.stringify(r.error)); process.exit(4); }
  const v = r.result && r.result.result && r.result.result.value;
  if (!v) { console.error('无返回值:', JSON.stringify(r.result).slice(0, 500)); process.exit(5); }
  if (!v.ok) { console.error('页面探针失败:', (v.errors || []).join(';')); process.exit(6); }

  fs.writeFileSync(OUT, JSON.stringify(v, null, 1), 'utf8');
  const ne = v.screens.reduce((a, s) => a + s.elements.length, 0);
  console.log(`[live] 取到屏 ${v.screens.length} 个，元素 ${ne} 个 → ${OUT}`);
}

main().catch(e => { console.error('异常:', e && e.message || e); process.exit(9); });
