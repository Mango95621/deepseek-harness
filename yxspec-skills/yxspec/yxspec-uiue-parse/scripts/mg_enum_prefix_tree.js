// mg_enum_prefix_tree.js — uiue-parse A3 屏/域识别（前缀驱动）· V4.4.x 重建版
//
// 前置：MasterGo 文件在 CDP 9333 浏览器打开并已登录（mg 插件 API 可用）
// 用法：node mg_enum_prefix_tree.js --out <dir> [--cdp 9333] [--file-id <id>]
// 产出：<dir>/prefix_tree.json
//
// 结构识别（唯一依据 = 图层名前缀，只识别开头）：
//   qa_ = 容器(域) · qb_ = 单屏 · qt_ = 屏内元素；无前缀图层直接丢弃
//   容错笔误前缀：wb_ → 屏、kmqt_ → 元素（按同等待遇保留，但元素不计入 qt 口径）
//
// ★ 坐标口径（本脚本最重要的一条，2026-09-10 教训）：
//   元素 x/y = **沿祖先链累加 node.x/node.y 到页面绝对坐标**，不取相对直接父级的坐标。
//   取父级相对坐标会导致凡嵌在容器/组件里的元素（实测占比 91.3%）坐标系统性偏小。
//
// ★ nodeId 口径（2026-09-11 Step 0 实测）：**直接取 node.id 原样**，不做任何拼接。
//   MasterGo 插件 API 返回的 node.id 已是路径限定串（实例内节点带实例根前缀，
//   如 `266:20154/266:14593`；屏下平铺节点为裸 id，如 `4:17351`）。
//   实测与产物逐条全等 6353/6353 = 100%。参见同目录 step0_verify.js。
//
// ★ 元素 name 口径（2026-09-11）：**同屏重名消歧**（`qt_组118330` / `qt_组118330_2`），
//   与 mg_exportapi.js 逐字同口径 —— 旧产物即如此，不消歧会让 A3↔A4 的
//   「元素 name 全等」验收判据在 77/88 屏上挂掉。`annotations[].host` 仍用**原生名**。
//
// 输出 schema（与既定产物一致，勿改键名）：
//   { rootVia, prefixes{DOMAIN,SCREEN,ELEM}, domains[{name,nodeId,type,x,y,w,h,
//     screens[{name,nodeId,type,x,y,w,h,elements[{name,nodeId,type,x,y,w,h,text?,font?}]}]}],
//     annotations[{hostLevel,host,hostNodeId,nodeId,name,text,font,x,y,w,h}],
//     unprefixedCount, orphanScreens, orphanStats, fileId,
//     stats{domains,screens,tolerated,elements,annotations,unprefixed,orphanScreens,orphanAssign} }
const fs = require('fs');
const path = require('path');

function arg(n, d) { const i = process.argv.indexOf('--' + n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; }
const OUT = arg('out'); if (!OUT) { console.error('用法: node mg_enum_prefix_tree.js --out <dir> [--cdp 9333] [--file-id <id>]'); process.exit(2); }
const CDP = arg('cdp') || '9333';
const FILEID = arg('file-id') || '';

// ---- 在页面上下文执行（函数体，经 Runtime.evaluate 注入；避免模板串转义问题）----
function pageEnum(fileId) {
  const PFX = { DOMAIN: 'qa_', SCREEN: 'qb_', ELEM: 'qt_' };
  const TOL_SCREEN = /^wb_/;      // 疑似 qb_ 笔误
  const TOL_ELEM = /^kmqt_/;      // 疑似 qt_ 笔误
  const FONT_KEYS = ['fontSize', 'fontWeight', 'color', 'fontFamily', 'lineHeight', 'letterSpacing', 'textAlign'];

  if (typeof mg === 'undefined' || !mg.document) {
    return { ok: false, err: 'mg 未定义（未登录 / 未打开 /file/ 页 / 多标签选错页）' };
  }

  const isDom = n => String(n.name || '').startsWith(PFX.DOMAIN);
  const isScr = n => String(n.name || '').startsWith(PFX.SCREEN) || TOL_SCREEN.test(n.name || '');
  const isElm = n => String(n.name || '').startsWith(PFX.ELEM) || TOL_ELEM.test(n.name || '');
  const anyPfx = n => isDom(n) || isScr(n) || isElm(n);
  // ★ 隐藏图层一律不拉（2026-10-28）：与 mg_exportapi.js 的 isHid 同口径（自身或任一祖先 isVisible===false → 整棵子树跳过；
  //   屏本身/祖先隐藏 → 整屏跳过）。两处元素集合必须一致，否则 A3↔A4 元素清单等价性回归会挂。
  //   ⚠ 字段是 isVisible（MasterGo 插件 API 的 visible 恒为 undefined）。
  const isHid = n => { try { return n.isVisible === false; } catch (e) { return false; } };
  const hiddenAnc = n => { for (let p = n, i = 0; p && i < 200; p = p.parent, i++) { if (isHid(p)) return true; } return false; };

  // ★ 弹窗背景参考（方案 2，2026-10-27）：弹窗屏里常放一个整页背景实例，设计稿把它也命名为 `qb_<页名>`。
  //   判据（三条同时成立才算）：① `qb_` 命名的 INSTANCE ② 整页尺寸（宽≥900 且 高≥500）
  //   ③ 它最近的 `qb_` 祖先**自己直接挂有 `qt_` 元素**（说明外层是一个有自己内容的弹窗屏，而不是纯分组容器）。
  //   命中 → 不算屏、不使外层变成「外壳」，而是作为外层屏的**一个元素**（名字改 `qt_<页名>`，带 bgRef:true / srcName），
  //   外层 `qb_<弹窗名>` 才是交付屏。另：`qb_` 命名的 TEXT 不可能是屏，按元素处理。
  //   ⚠ 同一套判据在 mg_exportapi.js（pageEnum / pageExportAt）与 mg_verify_live.js 内各有一份，必须保持一致。
  function nearestQbAncestor(n) { let p = n.parent; for (let i = 0; i < 60 && p; i++) { if (isScr(p)) return p; p = p.parent; } return null; }
  const isBgRef = c => {
    if (!isScr(c) || String(c.type) !== 'INSTANCE') return false;
    if ((c.width || 0) < 900 || (c.height || 0) < 500) return false;
    const p = nearestQbAncestor(c);
    return !!p && (p.children || []).some(x => isElm(x));
  };
  //   状态屏（同日补）：外层 `qb_<页名-状态>` 里**只有**一个整页 `qb_` 实例（其余只是无前缀说明文字），
  //   外层自己没有任何 `qt_`/`qb_` 直接子节点 —— 这是「页面实例 + 覆盖成某状态」的屏。
  //   命中 → 内层实例**透明**（不算屏、不算元素），继续下钻，它里面的 `qt_` 归外层屏。
  const isPassThrough = c => {
    if (!isScr(c) || String(c.type) !== 'INSTANCE') return false;
    if ((c.width || 0) < 900 || (c.height || 0) < 500) return false;
    const p = c.parent;
    if (!p || !isScr(p)) return false;
    return (p.children || []).every(x => x === c || !(isScr(x) || isElm(x)));
  };
  const isTextScr = c => isScr(c) && String(c.type) === 'TEXT';
  const asElm = c => isElm(c) || isBgRef(c) || isTextScr(c);      // 元素（含背景参考 / qb_ 文字）
  const isRealScr = c => isScr(c) && !isBgRef(c) && !isTextScr(c) && !isPassThrough(c); // 真屏
  const elName = c => (isElm(c) ? c.name : 'qt_' + String(c.name || '').replace(/^(qb_|wb_)/, ''));
  const elExtra = (c, e) => { if (!isElm(c)) { e.srcName = c.name; if (isBgRef(c)) e.bgRef = true; } return e; };

  // 字体 7 字段：节点引用的文本样式优先，节点自身属性兜底
  const STYLE_CACHE = {};
  function textStyleOf(n) {
    try { if (n.textStyle && Object.keys(n.textStyle).length) return n.textStyle; } catch (e) {}
    let sid = ''; try { sid = n.textStyleId || ''; } catch (e) {}
    if (!sid) return {};
    if (STYLE_CACHE[sid]) return STYLE_CACHE[sid];
    let s = {}; try { const g = mg.getStyleById(sid); if (g) s = g; } catch (e) {}
    STYLE_CACHE[sid] = s; return s;
  }
  function weightOf(fn) {
    const m = { Regular: 400, Book: 400, Normal: 400, Medium: 500, SemiBold: 600, DemiBold: 600, Bold: 700, Heavy: 900, Black: 900, Light: 300, Thin: 100 };
    if (typeof fn === 'number') return fn;
    const s = String(fn || '');
    for (const k in m) if (s.indexOf(k) >= 0) return m[k];
    return null;
  }
  function hex(c) {
    if (c === undefined || c === null || c === '') return null;
    if (typeof c === 'string') return c.charAt(0) === '#' ? c.toUpperCase() : c;
    if (typeof c === 'object') {
      const r = Math.round((c.r || 0) * 255), g = Math.round((c.g || 0) * 255), b = Math.round((c.b || 0) * 255);
      return '#' + [r, g, b].map(x => ('0' + x.toString(16)).slice(-2)).join('').toUpperCase();
    }
    return null;
  }
  function fontOf(n) {
    if (String(n.type) !== 'TEXT') return undefined;
    const st = textStyleOf(n) || {};
    const g = k => { try { return n[k]; } catch (e) { return undefined; } };
    const pick = (nk, sk) => { const a = g(nk); if (a !== undefined && a !== null && a !== '') return a; return st[sk]; };
    return {
      fontSize: (function () { const v = pick('fontSize', 'fontSize'); return (v === undefined || v === null || v === '') ? null : Math.round(v); })(),
      fontWeight: weightOf(pick('fontWeight', 'fontWeight') || (st.fontName && st.fontName.fontWeight)),
      color: hex(pick('fillColor', 'color') || (st.fillColor) || (st.textColor)),
      fontFamily: pick('fontFamily', 'fontFamily') || (st.fontName && st.fontName.family) || null,
      lineHeight: (function () { const v = pick('lineHeight', 'lineHeight'); return (v === undefined || v === null || v === '') ? null : Math.round(v); })(),
      letterSpacing: (function () { const v = pick('letterSpacing', 'letterSpacing'); return (v === undefined || v === null || v === '') ? null : v; })(),
      textAlign: (function () { const v = pick('textAlign', 'textAlign'); return (v === undefined || v === null || v === '') ? null : String(v); })()
    };
  }

  const unprefixed = { n: 0 };
  const out = {
    rootVia: 'mg.document', prefixes: PFX,
    domains: [], annotations: [],
    unprefixedCount: 0, orphanScreens: 0, orphanStats: {}, fileId: fileId || '',
    stats: {}
  };

  // 备注文本框：qa_/qb_/qt_ 的**直接下一层**中，非 qt_ 前缀的 TEXT
  function collectRemarks(host, hostLevel, hostName) {
    for (const c of (host.children || [])) {
      if (String(c.type) !== 'TEXT') continue;
      if (asElm(c) || isHid(c)) continue;
      const a = absOf(c);
      out.annotations.push({
        hostLevel: hostLevel, host: hostName, hostNodeId: host.id,
        nodeId: c.id, name: c.name, text: (function () { try { return c.characters || ''; } catch (e) { return ''; } })(),
        font: fontOf(c) || null,
        x: a.x, y: a.y, w: Math.round(c.width || 0), h: Math.round(c.height || 0)
      });
    }
  }

  // ★ 坐标：沿祖先链累加（页面绝对），**末尾一次取整**。
  //   实测口径对照：末尾取整 → 6353 条中 4 条 x 差 1px；逐级取整 → 692 条差 1px。
  //   故既定产物用的是「末尾取整」，本实现与之对齐（残差 ±1px，见 step1_cmp.py）。
  function absOf(n) {
    let x = 0, y = 0, p = n;
    for (let i = 0; i < 200 && p; i++) { x += (p.x || 0); y += (p.y || 0); p = p.parent; }
    return { x: Math.round(x), y: Math.round(y) };
  }
  function boxOf(n) {
    const a = absOf(n);
    return { x: a.x, y: a.y, w: Math.round(n.width || 0), h: Math.round(n.height || 0) };
  }

  // 无前缀计数（诊断字段，无告警语义）。两种口径都算：全域 / 仅域内（用于与既定产物对齐）
  (function countUnprefixed(n, d) {
    if (d > 200) return;
    if (!anyPfx(n)) unprefixed.n++;
    for (const c of (n.children || [])) countUnprefixed(c, d + 1);
  })(mg.document, 0);
  out.unprefixedCount = unprefixed.n;
  let unprefixedInDomains = 0;

  // 屏内元素：qt_ 之下不拆；顺手收元素级备注
  // ★ 遇嵌套 `qb_` 必须**停下** —— 元素归属**最近的** `qb_`，外层屏不得把内层屏的元素收走
  function collectElements(scr) {
    const els = [];
    (function w(n, d) {
      if (d > 60) return;
      for (const c of (n.children || [])) {
        if (isHid(c)) continue;                          // 隐藏节点整棵子树不拉
        if (asElm(c)) {
          const b = boxOf(c);
          const e = elExtra(c, { name: elName(c), nodeId: c.id, type: c.type, x: b.x, y: b.y, w: b.w, h: b.h });  // nodeId = node.id 原样
          if (String(c.type) === 'TEXT') {
            try { e.text = c.characters || ''; } catch (err) { e.text = ''; }
            e.font = fontOf(c);
          }
          els.push(e);
          collectRemarks(c, 'element', c.name);
          // qt_ 之下不拆
        } else if (isRealScr(c)) {
          // 嵌套小仓：它的元素归它，不下钻
        } else {
          w(c, d + 1);
        }
      }
    })(scr, 0);
    return els;
  }

  // 域：mg.document 下所有 qa_
  const domains = [];
  (function findDomains(n, d) {
    if (d > 80) return;
    for (const c of (n.children || [])) {
      if (isDom(c)) domains.push(c);
      else findDomains(c, d + 1);
    }
  })(mg.document, 0);

  const orphanAssign = {};
  for (const dom of domains) {
    const db = boxOf(dom);
    const drec = { name: dom.name, nodeId: dom.id, screens: [], type: dom.type, x: db.x, y: db.y, w: db.w, h: db.h };
    collectRemarks(dom, 'domain', dom.name);
    // 域内屏：qb_（可嵌在域下的普通容器里）。
    // ★ V4.4.6「**拿真屏当小仓**」：存在 `qb_` 套 `qb_` 的情形 —— 外层是**废名外壳**，
    //   内层才是真屏。故：
    //     · 候选 = 本域内**所有** qb_（遇 qb_ 仍继续下钻，别漏内层）
    //     · 凡**直接子节点中含 qb_** 者 → 判为**外壳，不算屏**
    //     · 外壳直接挂的 `qt_` 元素 → 并入其内部那（唯一）个真屏，不丢数据
    const cands = [];
    (function collectQb(n, d) {
      if (d > 60) return;
      for (const c of (n.children || [])) {
        if (isRealScr(c)) { cands.push(c); collectQb(c, d + 1); }
        else if (!asElm(c)) collectQb(c, d + 1);
      }
    })(dom, 0);
    const isWrapper = (qb) => (qb.children || []).some(c => isRealScr(c));
    const wrappers = cands.filter(isWrapper);
    const screens = cands.filter(qb => !isWrapper(qb));
    const adoptInto = {};   // 真屏 nodeId -> 从外壳并入的元素
    for (const w of wrappers) {
      const inner = cands.filter(qb => qb !== w && !isWrapper(qb) &&
        (function under(a, b) { let p = a.parent; for (let i = 0; i < 60 && p; i++) { if (p === b) return true; p = p.parent; } return false; })(qb, w));
      const wHid = hiddenAnc(w);
      for (const c of (w.children || [])) {
        if (!asElm(c)) continue;
        if (wHid || isHid(c)) continue;                  // 隐藏的外壳直挂元素不并入
        // 并入：外壳只有/优先一个真屏则给它；多个则按几何中心最近的
        let tgt = inner[0];
        if (inner.length > 1) {
          const cx = (c.x || 0) + (c.width || 0) / 2, cy = (c.y || 0) + (c.height || 0) / 2;
          let best = Infinity;
          for (const q of inner) {
            const dx = Math.abs((q.x || 0) + (q.width || 0) / 2 - cx), dy = Math.abs((q.y || 0) + (q.height || 0) / 2 - cy);
            const dd = dx * dx + dy * dy;
            if (dd < best) { best = dd; tgt = q; }
          }
        }
        if (tgt) (adoptInto[tgt.id] = adoptInto[tgt.id] || []).push(c);
      }
    }
    for (const s of screens) {
      if (hiddenAnc(s)) continue;                        // 屏自身/祖先隐藏 → 整屏不拉（与 mg_exportapi.js 同口径）
      const sb = boxOf(s);
      const els = collectElements(s);
      // 外壳直接挂的 qt_ 元素并入真屏（见上「拿真屏当小仓」）
      for (const c of (adoptInto[s.id] || [])) {
        const b = boxOf(c);
        const e = elExtra(c, { name: elName(c), nodeId: c.id, type: c.type, x: b.x, y: b.y, w: b.w, h: b.h, adoptedFromWrapper: true });
        if (String(c.type) === 'TEXT') {
          try { e.text = c.characters || ''; } catch (err) { e.text = ''; }
          e.font = fontOf(c);
        }
        els.push(e);
        collectRemarks(c, 'element', c.name);
      }
      // ★ 同屏重名消歧（2026-09-11，与 mg_exportapi.js 逐字同口径）：消歧**作用于元素 name**，
      //   不只作用于文件名。旧产物同屏重名元素即 `qt_组118330` / `qt_组118330_2`；
      //   A3 不消歧会让 A3↔A4 的「元素 name 全等」验收判据在 77/88 屏上挂掉。
      //   备注 remarks 的 host 仍用**原生名**（与 mg_exportapi.js 一致），此处只改 elements[].name。
      const usedNm = new Map();
      for (const e of els) {
        const n = (usedNm.get(e.name) || 0) + 1;
        usedNm.set(e.name, n);
        if (n > 1) e.name = e.name + '_' + n;
      }
      collectRemarks(s, 'screen', s.name);
      drec.screens.push({ name: s.name, nodeId: s.id, elements: els, type: s.type, x: sb.x, y: sb.y, w: sb.w, h: sb.h });
    }
    // 孤立 qt_：在域下但不在任何 qb_ 内 → 丢弃并计数（不合成屏）
    const covered = {};
    // 覆盖判定按**全部 qb_（含外壳）**走：元素只要挂在任一 qb_ 之下就不算孤立
    // （外壳的 `qt_` 已被并入真屏，若只按 screens 标注会被误计为 orphan）
    for (const s of cands) (function mark(n, d) {
      if (d > 60) return;
      for (const c of (n.children || [])) { if (asElm(c)) covered[c.id] = 1; else mark(c, d + 1); }
    })(s, 0);
    (function scanOrphan(n, d) {
      if (d > 60) return;
      for (const c of (n.children || [])) {
        if (asElm(c)) { if (!covered[c.id]) orphanAssign['dropped-no-qb'] = (orphanAssign['dropped-no-qb'] || 0) + 1; }
        else scanOrphan(c, d + 1);
      }
    })(dom, 0);
    out.domains.push(drec);
    (function cnt(n, d) {
      if (d > 200) return;
      if (!anyPfx(n)) unprefixedInDomains++;
      for (const c of (n.children || [])) cnt(c, d + 1);
    })(dom, 0);
  }

  let nScreens = 0, nEls = 0, nTol = 0;
  for (const d of out.domains) for (const s of d.screens) {
    nScreens++; nEls += s.elements.length;
    for (const e of s.elements) if (TOL_ELEM.test(e.name || '')) nTol++;
  }
  out.orphanStats = orphanAssign;
  out.orphanScreens = 0;
  out.stats = {
    domains: out.domains.length, screens: nScreens, tolerated: nTol, elements: nEls,
    annotations: out.annotations.length, unprefixed: out.unprefixedCount,
    orphanScreens: 0, orphanAssign: orphanAssign
  };
  return {
    ok: true, rootVia: out.rootVia, prefixes: out.prefixes, domains: out.domains,
    annotations: out.annotations, unprefixedCount: out.unprefixedCount,
    orphanScreens: out.orphanScreens, orphanStats: out.orphanStats,
    fileId: out.fileId, stats: out.stats,
    _diag: { unprefixedInDomains: unprefixedInDomains }   // 仅诊断，main 写盘前剔除
  };
}

async function main() {
  const list = await (await fetch('http://127.0.0.1:' + CDP + '/json/list')).json();
  const page = list.find(p => p.type === 'page' && /\/file\//.test(p.url || ''));
  if (!page) { console.error('未找到 MasterGo /file/ 页面。当前页：' + list.filter(p => p.type === 'page').map(p => p.url).join(' | ')); process.exit(3); }
  const fid = FILEID || (function () { const m = /\/file\/(\d+)/.exec(page.url || ''); return m ? m[1] : ''; })();
  console.log('[mg_enum_prefix_tree] 目标页:', page.url.slice(0, 90), ' fileId=', fid);

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  ws.addEventListener('message', ev => { const m = JSON.parse(ev.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
  await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });
  const send = (method, params) => { const mid = ++id; return new Promise(res => { pend.set(mid, res); ws.send(JSON.stringify({ id: mid, method, params })); }); };

  const r = await send('Runtime.evaluate', {
    expression: '(' + pageEnum.toString() + ')(' + JSON.stringify(fid) + ')',
    returnByValue: true, awaitPromise: true
  });
  ws.close();
  if (r.error) { console.error('CDP 错误:', JSON.stringify(r.error)); process.exit(4); }
  const v = r.result && r.result.result && r.result.result.value;
  if (!v) { console.error('无返回值:', JSON.stringify(r.result).slice(0, 400)); process.exit(5); }
  if (!v.ok) { console.error('枚举失败:', v.err); process.exit(6); }

  fs.mkdirSync(OUT, { recursive: true });
  const diag = v._diag || {};
  delete v._diag;   // 诊断字段不进产物 schema
  delete v.ok;      // IPC 标记不进产物 schema（既定产物无此键）
  const p = path.join(OUT, 'prefix_tree.json');
  fs.writeFileSync(p, JSON.stringify(v, null, 1), 'utf8');
  console.log('[mg_enum_prefix_tree] 域', v.stats.domains, '/ 屏', v.stats.screens,
              '/ 元素', v.stats.elements, '/ 容错', v.stats.tolerated,
              '/ 备注', v.stats.annotations, '/ 无前缀', v.stats.unprefixed,
              '/ 孤立丢弃', JSON.stringify(v.stats.orphanAssign));
  console.log('[mg_enum_prefix_tree] 诊断：无前缀(域内口径) =', diag.unprefixedInDomains);
  console.log('[mg_enum_prefix_tree] 已写', p);
}

main().catch(e => { console.error('异常:', e && e.message || e); process.exit(9); });
