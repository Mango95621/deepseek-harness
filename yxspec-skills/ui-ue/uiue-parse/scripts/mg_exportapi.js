// mg_exportapi.js — uiue-parse A4 真实导出（V4.4.x 重建版）
//
// 前置：MasterGo 文件在 CDP 9333 浏览器打开并已登录（mg 插件 API 可用）
// 用法：node mg_exportapi.js --screens <screens.json> --out <dir>
//        [--cdp 9333] [--scale 2] [--hero-scale 1] [--only <screenId>] [--export-timeout 15000]
//        [--enum-only]  只跑 pageEnum 出元素清单（写 elements.enum.json），不调 exportAsync、不导切片与效果图。
//                       仅用于 A3↔A4 元素清单等价性回归（88 屏约 1 分钟）；该模式下 invisible/exportTimeout 恒为空。
// 产出：<dir>/<屏id 的 ':'→'_'>/ 下  elements.json · 效果图.png · 图片/<元素名>.png
//
// ★ 外壳（wrapper）收养（2026-09-11 补）：外壳 = 子女中含小仓（qb_/wb_）的祖先层。外壳**直接挂着**的
//   qt_ 元素不属于任何真屏的子级，普通 walk 遍历不到 → 枚举器（mg_enum_prefix_tree.js）数得到、
//   导出器导不出，A4 验收判据「元素==PNG，差集≠0 即硬拦」必挂。现按几何中心归入最近的真屏，
//   口径与 mg_enum_prefix_tree.js:193-232 一致。`pageEnum` 与 `pageExportAt` 内**各有一份**
//   同源实现（两函数均 toString() 注入，不共享作用域），两份必须同序，否则按 idx 导出会取到错元素。
//
// ★ 切片命名口径（2026-09-11 变更）：file = <MasterGo 图层名>.png，**不再加 zNNN_ 前缀**。
//   旧规则 `z{idx+1}_<元素名>.png` 的 NNN 是元素在**本屏内** qt_ 遍历下标，逐屏从 1 重数，
//   导致同一张图在不同屏拿到不同文件名（全库 3527 张里 97% 与其它屏重名）。
//   同屏重名按 `_2/_3` 消歧，且**消歧须作用于 name**（不只文件名，否则 ue/澄清「表行锚+元素名」锚失效）。
//
// ★ 坐标口径（2026-09-10 教训，本脚本最关键的一条）：
//   elements[].x/y = **屏内相对坐标** = 元素沿祖先链累加的页面绝对坐标 − 屏节点页面绝对坐标。
//   反例：取元素相对其**直接父级**的 x/y → 凡嵌在容器/组件里的元素（实测 91.3%）坐标系统性偏小。
//
// ★ nodeId 口径（2026-09-11 Step 0 实测）：直接取 node.id 原样，不做拼接。
//
// ★ 导出超时（2026-09-11 实测新发现，务必保留此设计）：
//   部分 `qt_` GROUP（承载视频层的背景组）的 exportAsync **永不返回，且同步阻塞页面 JS 线程**
//   —— 页内 setTimeout 竞速**无效**（实测未触发）。legacy 版同调用且无护栏，同样有此隐患。
//   故本脚本改为：**每节点一次 CDP evaluate**，Node 侧计时；超时则 `Runtime.terminateExecution`
//   抢救（实测 4ms 返回、页面 1ms 恢复、导出能力不受影响），记 `exportTimeout` 并继续下一个。
//
// 其它口径：
//   · 每屏每个 `qt_` 节点一张 PNG，qt_ 之下不拆；**TEXT 不导 PNG**，改抓字体 7 字段
//   · 容错笔误前缀 kmqt_ → 元素（同等待遇导出，但**不计入 qtCount**）
//   · 效果图 = **qb_ 子树**导出（非整帧）→ 屏外批注圈天然不含
//   · 隐藏变体：导出抛 `transparent or invisible` → 记 invisible（不产切片，留痕）
//   · 元素切片 scale=2（@2x）；效果图 hero-scale=1（@1x）
//   · 恒等式：qtCount = 已收元素 + invisible + exportFailed + exportTimeout
const fs = require('fs');
const path = require('path');

function arg(n, d) { const i = process.argv.indexOf('--' + n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; }
const SCR = arg('screens'); const OUT = arg('out');
if (!SCR || !OUT) { console.error('用法: node mg_exportapi.js --screens <screens.json> --out <dir> [--cdp 9333] [--scale 2] [--hero-scale 1] [--only <id>] [--export-timeout 15000] [--enum-only]'); process.exit(2); }
const CDP = arg('cdp') || '9333';
const SCALE = parseFloat(arg('scale') || '2');
const HSCALE = parseFloat(arg('hero-scale') || '1');
// --enum-only：只跑 pageEnum 出元素清单（elements.json），**不调 exportAsync、不导切片与效果图**。
// 用于 A3↔A4 元素清单等价性回归（88 屏约 1 分钟 vs 全量导出十几分钟），也用于「只重采不重导」。
const ENUM_ONLY = process.argv.indexOf('--enum-only') >= 0;
const TMO = parseInt(arg('export-timeout') || '15000', 10);
const ONLY = arg('only') || '';

// ============ 页面上下文执行体（各自独立，经 Runtime.evaluate 注入）============
// 注意：这些函数会被 toString() 后注入，彼此不共享作用域，公共小工具各自内联。

// ① 只读枚举（快，不导出）：屏几何 + 元素表（屏内相对坐标）+ 备注 + 待导清单
function pageEnum(sid) {
  const TOL_ELEM = /^kmqt_/;
  const FONT_KEYS = ['fontSize', 'fontWeight', 'color', 'fontFamily', 'lineHeight', 'letterSpacing', 'textAlign'];
  const isElm = n => String(n.name || '').startsWith('qt_') || TOL_ELEM.test(n.name || '');
  const anyPfx = n => { const s = String(n.name || ''); return s.startsWith('qa_') || s.startsWith('qb_') || s.startsWith('wb_') || isElm(n); };
  // ★ 弹窗背景参考 / 状态屏透明（方案 2）：与 mg_enum_prefix_tree.js 同名判据**逐字同口径**，pageExportAt 内另有一份
  const isScrQ = n => { const s = String(n.name || ''); return s.indexOf('qb_') === 0 || /^wb_/.test(s); };
  const nearestQb = n => { let p = n.parent; for (let i = 0; i < 60 && p; i++) { if (isScrQ(p)) return p; p = p.parent; } return null; };
  const isBgRef = c => {
    if (!isScrQ(c) || String(c.type) !== 'INSTANCE') return false;
    if ((c.width || 0) < 900 || (c.height || 0) < 500) return false;
    const p = nearestQb(c);
    return !!p && (p.children || []).some(x => isElm(x));
  };
  const isPassThrough = c => {
    if (!isScrQ(c) || String(c.type) !== 'INSTANCE') return false;
    if ((c.width || 0) < 900 || (c.height || 0) < 500) return false;
    const p = c.parent;
    if (!p || !isScrQ(p)) return false;
    return (p.children || []).every(x => x === c || !(isScrQ(x) || isElm(x)));
  };
  const isTextScr = c => isScrQ(c) && String(c.type) === 'TEXT';
  const asElm = c => isElm(c) || isBgRef(c) || isTextScr(c);
  const isRealScr = c => isScrQ(c) && !isBgRef(c) && !isTextScr(c) && !isPassThrough(c);
  const elName = c => (isElm(c) ? c.name : 'qt_' + String(c.name || '').replace(/^(qb_|wb_)/, ''));
  if (typeof mg === 'undefined' || !mg.document) return { ok: false, err: 'mg 未定义（未登录 / 非 /file/ 页）' };
  const scr = mg.getNodeById(sid);
  if (!scr) return { ok: false, err: '找不到屏节点 ' + sid };

  function absOf(n) {
    let x = 0, y = 0, p = n;
    for (let i = 0; i < 200 && p; i++) { x += (p.x || 0); y += (p.y || 0); p = p.parent; }
    return { x: Math.round(x), y: Math.round(y) };
  }
  // ★ 权威位置（2026-09-11 更正）：absoluteTransform 施于本节点局部盒 (0,0)-(w,h) 的四角最小。
  //   旧口径 absOf（沿 parent 链累加）在两种结构下算错：
  //     · 水平/垂直翻转（absoluteTransform 含负缩放）→ 与实际绘制位置差最多 988px
  //     · 「组件变体并排」把子级推到父级右边界外 → 多算一段偏移
  //   全库 5453 元素中 663 个按旧口径是错的；改后与 MasterGo 自身渲染均差 10.79 → 8.33。
  function authOf(n) {
    try {
      const tr = n.absoluteTransform;
      if (tr) {
        const w = n.width || 0, h = n.height || 0, xs = [], ys = [];
        const pts = [[0, 0], [w, 0], [0, h], [w, h]];
        for (let i = 0; i < 4; i++) {
          xs.push(tr[0][0] * pts[i][0] + tr[0][1] * pts[i][1] + tr[0][2]);
          ys.push(tr[1][0] * pts[i][0] + tr[1][1] * pts[i][1] + tr[1][2]);
        }
        return { x: Math.round(Math.min.apply(null, xs)), y: Math.round(Math.min.apply(null, ys)) };
      }
    } catch (e) {}
    return absOf(n);
  }
  const sb = authOf(scr);
  const STYLE_CACHE = {};
  function textStyleOf(n) {
    try { if (n.textStyle && Object.keys(n.textStyle).length) return n.textStyle; } catch (e) {}
    let s2 = ''; try { s2 = n.textStyleId || ''; } catch (e) {}
    if (!s2) return {};
    if (STYLE_CACHE[s2]) return STYLE_CACHE[s2];
    let s = {}; try { const g = mg.getStyleById(s2); if (g) s = g; } catch (e) {}
    STYLE_CACHE[s2] = s; return s;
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
    const st = textStyleOf(n) || {};
    const g = k => { try { return n[k]; } catch (e) { return undefined; } };
    const pick = (nk, sk) => { const a = g(nk); if (a !== undefined && a !== null && a !== '') return a; return st[sk]; };
    const o = {
      fontSize: (function () { const v = pick('fontSize', 'fontSize'); return (v === undefined || v === null || v === '') ? null : Math.round(v); })(),
      fontWeight: weightOf(pick('fontWeight', 'fontWeight') || (st.fontName && st.fontName.fontWeight)),
      color: hex(pick('fillColor', 'color') || st.fillColor || st.textColor),
      fontFamily: pick('fontFamily', 'fontFamily') || (st.fontName && st.fontName.family) || null,
      lineHeight: (function () { const v = pick('lineHeight', 'lineHeight'); return (v === undefined || v === null || v === '') ? null : Math.round(v); })(),
      letterSpacing: (function () { const v = pick('letterSpacing', 'letterSpacing'); return (v === undefined || v === null || v === '') ? null : v; })(),
      textAlign: (function () { const v = pick('textAlign', 'textAlign'); return (v === undefined || v === null || v === '') ? null : String(v); })()
    };
    o.fontMissing = FONT_KEYS.filter(k => o[k] === null);
    return o;
  }

  const remarks = [];
  function collectRemarks(host, hostLevel) {
    for (const c of (host.children || [])) {
      if (String(c.type) !== 'TEXT' || asElm(c)) continue;
      const a = absOf(c);
      remarks.push({
        hostNodeId: host.id, host: host.name, hostLevel: hostLevel, nodeId: c.id, name: c.name,
        text: (function () { try { return c.characters || ''; } catch (e) { return ''; } })(),
        font: fontOf(c), x: a.x, y: a.y, w: Math.round(c.width || 0), h: Math.round(c.height || 0)
      });
    }
  }

  // ---- 外壳（wrapper）收养 ----
  // 外壳 = 子女中含小仓（qb_/wb_）的祖先层（「拿真屏当小仓」的情形）。外壳**直接挂着**的
  // qt_ 元素不属于任何真屏的子级，普通 walk 遍历不到；按几何中心把它们归入最近的真屏。
  // 口径与 mg_enum_prefix_tree.js:193-232 一致 —— 不收养则枚举器数得到、导出器导不出，
  // A4 验收判据「元素==PNG，差集≠0 即硬拦」必然挂。
  // ⚠ pageExportAt 内**有一份同样的实现**（两函数均为 toString() 注入，不共享作用域）；
  //   两份必须产出**同序**列表，否则按 idx 导出会取到错元素。
  const isScrN = isRealScr;                               // 真屏（已排除背景参考 / 状态屏透明实例 / qb_ 文字）
  function adoptedFor(scr) {
    let w = scr.parent;                                   // 最近的外壳祖先
    for (let i = 0; i < 60 && w; i++) {
      if ((w.children || []).some(function (c) { return isScrN(c); })) break;
      w = w.parent;
    }
    if (!w) return [];
    const inners = [];                                    // 外壳下全部「非外壳」真屏
    (function col(n, d) {
      if (d > 60) return;
      for (const c of (n.children || [])) {
        if (isScrN(c)) {
          if (!(c.children || []).some(function (x) { return isScrN(x); })) inners.push(c);
          col(c, d + 1);
        } else if (!asElm(c)) col(c, d + 1);
      }
    })(w, 0);
    if (!inners.length) return [];
    // 外壳的直接子级彼此同父，局部坐标即可比较（最近邻结果与绝对坐标口径无关）
    const ctr = function (n) { return { x: (n.x || 0) + (n.width || 0) / 2, y: (n.y || 0) + (n.height || 0) / 2 }; };
    const out = [];
    for (const c of (w.children || [])) {
      if (!asElm(c)) continue;
      let tgt = inners[0];
      if (inners.length > 1) {
        const cc = ctr(c); let best = Infinity;
        for (const q of inners) {
          const qc = ctr(q), dx = qc.x - cc.x, dy = qc.y - cc.y, dd = dx * dx + dy * dy;
          if (dd < best) { best = dd; tgt = q; }
        }
      }
      if (tgt === scr) out.push(c);
    }
    return out;
  }

  const nodes = [];
  // 域级 / 屏级 / 元素级**三级**备注文本框都要收（qa_/qb_/qt_ 直接下一层的非 qt_ TEXT）
  let domNode = scr.parent;
  for (let i = 0; i < 60 && domNode; i++) {
    if (String(domNode.name || '').startsWith('qa_')) break;
    domNode = domNode.parent;
  }
  if (domNode && String(domNode.name || '').startsWith('qa_')) collectRemarks(domNode, 'domain');
  collectRemarks(scr, 'screen');
  function walk(n, d) {
    if (d > 60) return;
    for (const c of (n.children || [])) {
      if (asElm(c)) { nodes.push(c); collectRemarks(c, 'element'); }
      else if (isRealScr(c)) { /* 嵌套真屏：元素归它，不下钻（与枚举器同口径） */ }
      else walk(c, d + 1);
    }
  }
  walk(scr, 0);
  // 外壳（wrapper）收养的元素追加在**末尾**（与 mg_enum_prefix_tree.js 的 els 顺序一致）
  for (const c of adoptedFor(scr)) { nodes.push(c); collectRemarks(c, 'element'); }

  let unprefixedCount = 0;
  (function cnt(n, d) { if (d > 200) return; if (!anyPfx(n)) unprefixedCount++; for (const c of (n.children || [])) cnt(c, d + 1); })(scr, 0);

  // ★ 同屏重名消歧（2026-09-11）：与旧产物同口径 —— 消歧**作用于元素 name**，不只作用于文件名。
  //   理由：ue/澄清的「表行锚 + 元素名」以 name 定位元素，重名会让锚失效；
  //   且 mg_merge_export.py 保留 ue 尾列（语义/动态性）时是按 name 对齐的，
  //   只去重文件名会让第二条同名元素对不上而退化为「待确认」。
  //   文件名为 `name + '.png'`，故 name 唯一 → 文件名天然唯一。
  const usedName = new Map();
  const dname = nodes.map(function (nd) {
    const b = String(elName(nd) || 'unnamed');
    const n = (usedName.get(b) || 0) + 1;
    usedName.set(b, n);
    return n > 1 ? b + '_' + n : b;
  });

  const elements = [], todo = [];
  nodes.forEach(function (nd, i) {
    const a = authOf(nd);
    const rec = {
      idx: i, file: null, name: dname[i], type: nd.type,
      x: a.x - sb.x, y: a.y - sb.y,                       // ★ 屏内相对坐标（权威口径，见 authOf）
      w: Math.round(nd.width || 0), h: Math.round(nd.height || 0), nodeId: nd.id
    };
    if (!isElm(nd)) { rec.srcName = nd.name; if (isBgRef(nd)) rec.bgRef = true; }   // 背景参考：还原时不画，只作效果图对照
    if (String(nd.type) === 'TEXT') {
      try { rec.text = nd.characters || ''; } catch (e) { rec.text = ''; }
      rec.font = fontOf(nd);                              // TEXT 不导 PNG
    } else {
      todo.push({ idx: i, name: dname[i] });
    }
    elements.push(rec);
  });
  return {
    ok: true, screenId: scr.id, nodeName: scr.name, nodeType: scr.type,
    canvasW: Math.round(scr.width || 0), canvasH: Math.round(scr.height || 0),
    absX: sb.x, absY: sb.y, qtCount: nodes.length, unprefixedCount: unprefixedCount,
    elements: elements, todo: todo, remarks: remarks
  };
}

// ② 导出屏内**第 idx 个** qt_ 元素（按同一遍历序定位，避免依赖 path 形式的 nodeId 能否被 getNodeById 解析）
function pageExportAt(sid, idx, scale) {
  const TOL_ELEM = /^kmqt_/;
  const isElm = n => String(n.name || '').startsWith('qt_') || TOL_ELEM.test(n.name || '');
  const scr = mg.getNodeById(sid);
  if (!scr) return Promise.resolve({ ok: false, err: '找不到屏 ' + sid });
  // ---- 外壳（wrapper）收养：与 pageEnum 内同名函数**逐字同源**，保证两处产出同序列表 ----
  // ★ 弹窗背景参考 / 状态屏透明（方案 2）：与 mg_enum_prefix_tree.js 同名判据**逐字同口径**（pageExportAt 内这一份）
  const isScrQ = n => { const s = String(n.name || ''); return s.indexOf('qb_') === 0 || /^wb_/.test(s); };
  const nearestQb = n => { let p = n.parent; for (let i = 0; i < 60 && p; i++) { if (isScrQ(p)) return p; p = p.parent; } return null; };
  const isBgRef = c => {
    if (!isScrQ(c) || String(c.type) !== 'INSTANCE') return false;
    if ((c.width || 0) < 900 || (c.height || 0) < 500) return false;
    const p = nearestQb(c);
    return !!p && (p.children || []).some(x => isElm(x));
  };
  const isPassThrough = c => {
    if (!isScrQ(c) || String(c.type) !== 'INSTANCE') return false;
    if ((c.width || 0) < 900 || (c.height || 0) < 500) return false;
    const p = c.parent;
    if (!p || !isScrQ(p)) return false;
    return (p.children || []).every(x => x === c || !(isScrQ(x) || isElm(x)));
  };
  const isTextScr = c => isScrQ(c) && String(c.type) === 'TEXT';
  const asElm = c => isElm(c) || isBgRef(c) || isTextScr(c);
  const isRealScr = c => isScrQ(c) && !isBgRef(c) && !isTextScr(c) && !isPassThrough(c);
  const elName = c => (isElm(c) ? c.name : 'qt_' + String(c.name || '').replace(/^(qb_|wb_)/, ''));
  const isScrN = isRealScr;
  function adoptedFor(scr) {
    let w = scr.parent;                                   // 最近的外壳祖先
    for (let i = 0; i < 60 && w; i++) {
      if ((w.children || []).some(function (c) { return isScrN(c); })) break;
      w = w.parent;
    }
    if (!w) return [];
    const inners = [];                                    // 外壳下全部「非外壳」真屏
    (function col(n, d) {
      if (d > 60) return;
      for (const c of (n.children || [])) {
        if (isScrN(c)) {
          if (!(c.children || []).some(function (x) { return isScrN(x); })) inners.push(c);
          col(c, d + 1);
        } else if (!asElm(c)) col(c, d + 1);
      }
    })(w, 0);
    if (!inners.length) return [];
    // 外壳的直接子级彼此同父，局部坐标即可比较（最近邻结果与绝对坐标口径无关）
    const ctr = function (n) { return { x: (n.x || 0) + (n.width || 0) / 2, y: (n.y || 0) + (n.height || 0) / 2 }; };
    const out = [];
    for (const c of (w.children || [])) {
      if (!asElm(c)) continue;
      let tgt = inners[0];
      if (inners.length > 1) {
        const cc = ctr(c); let best = Infinity;
        for (const q of inners) {
          const qc = ctr(q), dx = qc.x - cc.x, dy = qc.y - cc.y, dd = dx * dx + dy * dy;
          if (dd < best) { best = dd; tgt = q; }
        }
      }
      if (tgt === scr) out.push(c);
    }
    return out;
  }

  const nodes = [];
  (function w(n, d) { if (d > 60) return; for (const c of (n.children || [])) { if (asElm(c)) nodes.push(c); else if (isRealScr(c)) { /* 嵌套真屏不下钻 */ } else w(c, d + 1); } })(scr, 0);
  for (const c of adoptedFor(scr)) nodes.push(c);         // 收养元素追加在末尾（与 pageEnum 同序）
  const nd = nodes[idx];
  if (!nd) return Promise.resolve({ ok: false, err: 'idx 越界 ' + idx });
  return nd.exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: scale } })
    .then(function (bytes) {
      let s = ''; const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      return { ok: true, name: elName(nd), type: nd.type, b64: btoa(s) };
    })
    .catch(function (e) { return { ok: false, name: elName(nd), type: nd.type, err: String(e && e.message || e) }; });
}

// ③ 导出效果图（qb_ 子树）
function pageHero(sid, scale) {
  const scr = mg.getNodeById(sid);
  if (!scr) return Promise.resolve({ ok: false, err: '找不到屏 ' + sid });
  return scr.exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: scale } })
    .then(function (bytes) {
      let s = ''; const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      return { ok: true, b64: btoa(s) };
    })
    .catch(function (e) { return { ok: false, err: String(e && e.message || e) }; });
}

// ============ Node 侧编排 ============
async function main() {
  const screens = JSON.parse(fs.readFileSync(SCR, 'utf8')).screens || [];
  const list = await (await fetch('http://127.0.0.1:' + CDP + '/json/list')).json();
  const page = list.find(p => p.type === 'page' && /\/file\//.test(p.url || ''));
  if (!page) { console.error('未找到 MasterGo /file/ 页面'); process.exit(3); }

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  ws.addEventListener('message', ev => { const m = JSON.parse(ev.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } });
  await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });
  const raw = (method, params) => { const mid = ++id; return new Promise(res => { pend.set(mid, res); ws.send(JSON.stringify({ id: mid, method, params })); }); };
  const evalv = (expr) => raw('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });

  // 带 CDP 侧超时的求值：超时 → terminateExecution 抢救 → 返回 {__timeout:true}
  async function evalT(expr, ms) {
    let timer = null;
    const t = new Promise(res => { timer = setTimeout(() => res({ __timeout: true }), ms); });
    const r = await Promise.race([evalv(expr), t]);
    clearTimeout(timer);
    if (r && r.__timeout) {
      await raw('Runtime.terminateExecution', {});   // 实测 4ms 返回，页面随后 1ms 恢复
      return { __timeout: true };
    }
    if (r && r.result && r.result.exceptionDetails) {
      return { __err: JSON.stringify(r.result.exceptionDetails).slice(0, 200) };
    }
    return (r && r.result && r.result.result && r.result.result.value) || null;
  }

  const targets = ONLY ? screens.filter(s => s.id === ONLY) : screens;
  console.log('[mg_exportapi] 目标屏 ' + targets.length + '/' + screens.length
    + '  scale=' + SCALE + ' hero=' + HSCALE + ' export-timeout=' + TMO + 'ms');
  let okN = 0, failN = 0, elN = 0, invN = 0, failExpN = 0, toN = 0, imgN = 0, nTextN = 0;

  for (const s of targets) {
    const v = await evalT('(' + pageEnum.toString() + ')(' + JSON.stringify(s.id) + ')', 60000);
    if (!v || !v.ok) { console.log('[x] ' + (s.domain || '?') + ' / ' + s.name + ' : ' + ((v && v.err) || '枚举失败')); failN++; continue; }

    const invisible = [], exportFailed = [], exportTimeout = [];
    // 先清屏目录，避免上一轮残留切片变成「未被 manifest 引用的孤儿文件」（--enum-only 不产图，不清也不建）
    const sdir = path.join(OUT, String(s.id).replace(/:/g, '_'));
    if (!ENUM_ONLY) {
      fs.rmSync(sdir, { recursive: true, force: true });
      fs.mkdirSync(path.join(sdir, '图片'), { recursive: true });
    }
    // 兜底消歧表：`pageEnum` 已对 name 去过重，此处正常不会触发；
    // 保留以防极端情况（同名节点跨批次）导致 fs.writeFileSync 静默互相覆盖。
    const used = new Map();
    for (const it of (ENUM_ONLY ? [] : v.todo)) {
      const r = await evalT('(' + pageExportAt.toString() + ')(' + JSON.stringify(s.id) + ',' + it.idx + ',' + SCALE + ')', TMO);
      const el = v.elements[it.idx];
      if (r && r.ok && r.b64) {
        // 切片名 = MasterGo 图层名（仅去非法字符），与设计稿逐名一致；
        // 同屏重名按 _2/_3 消歧（与 legacy/mg_exportapi.v43-isUnit.js 同模式），
        // 否则 fs.writeFileSync 会静默互相覆盖，且 mg_final_audit B3 会判「切片文件名重复」。
        const base = String(it.name || 'unnamed').replace(/[\\/:*?"<>|]/g, '_');
        const n = (used.get(base) || 0) + 1;
        used.set(base, n);
        const fname = (n > 1 ? base + '_' + n : base) + '.png';
        el.file = fname;
        const dir = path.join(OUT, String(s.id).replace(/:/g, '_'), '图片');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, fname), Buffer.from(r.b64, 'base64'));
        imgN++;
      } else if (r && r.__timeout) {
        exportTimeout.push({ idx: it.idx, name: it.name, nodeId: el.nodeId, ms: TMO });
      } else {
        const m = (r && (r.err || r.__err)) || 'unknown';
        if (/transparent or invisible/i.test(m)) invisible.push({ idx: it.idx, name: it.name, type: el.type, nodeId: el.nodeId });
        else { el.exportError = String(m).slice(0, 200); exportFailed.push({ idx: it.idx, name: it.name, type: el.type, nodeId: el.nodeId, error: String(m).slice(0, 200) }); }
      }
    }

    const dir = path.join(OUT, String(s.id).replace(/:/g, '_'));
    fs.mkdirSync(dir, { recursive: true });
    if (!ENUM_ONLY) {
      const h = await evalT('(' + pageHero.toString() + ')(' + JSON.stringify(s.id) + ',' + HSCALE + ')', TMO);
      if (h && h.ok && h.b64) fs.writeFileSync(path.join(dir, '效果图.png'), Buffer.from(h.b64, 'base64'));
    }

    const meta = {
      origin: [0, 0], canvasW: v.canvasW, canvasH: v.canvasH,
      screen: v.nodeName, domain: s.domain, isQb: true, nodeName: v.nodeName,
      qtCount: v.qtCount, unprefixedCount: v.unprefixedCount,
      remarks: v.remarks, elements: v.elements,
      invisible: invisible, exportFailed: exportFailed, exportTimeout: exportTimeout
    };
    // --enum-only 走独立文件名：该模式下 invisible/exportTimeout 恒为空（二者只能由 exportAsync 的
    // 失败结果判定），若与真导出同名会误导下游。仅用于元素清单回归比对。
    fs.writeFileSync(path.join(dir, ENUM_ONLY ? 'elements.enum.json' : 'elements.json'),
                     JSON.stringify(meta, null, 1), 'utf8');

    okN++; elN += v.elements.length; invN += invisible.length; failExpN += exportFailed.length; toN += exportTimeout.length;
    const nText = v.elements.filter(e => e.type === 'TEXT').length;
    nTextN += nText;
    console.log('[o] ' + (s.domain || '?') + ' / ' + s.name + ' : qt_=' + v.qtCount
      + (ENUM_ONLY ? ' (TEXT ' + nText + ', 仅枚举)'
                   : ' (TEXT ' + nText + ', 导图 ' + (v.todo.length - exportTimeout.length - exportFailed.length - invisible.length) + ')')
      + ' | 备注 ' + v.remarks.length
      + (invisible.length ? ' | 隐藏 ' + invisible.length : '')
      + (exportFailed.length ? ' | 导出失败 ' + exportFailed.length : '')
      + (exportTimeout.length ? ' | 导出超时 ' + exportTimeout.length : ''));
  }
  ws.close();
  console.log('[mg_exportapi] 完成 成功屏 ' + okN + ' 失败屏 ' + failN + ' 元素(含 TEXT) ' + elN + ' 切片 ' + imgN
    + ' 隐藏 ' + invN + ' 导出失败 ' + failExpN + ' 导出超时 ' + toN);
  // 恒等式：qt_ 节点数 = 切片 + TEXT + 隐藏 + 导出失败 + 导出超时（elN 已含全部，不可再加）
  console.log('[mg_exportapi] 恒等式 qt_ 计 = 切片 + TEXT + 隐藏 + 失败 + 超时 → '
    + nTextN + ' + ' + imgN + ' + ' + invN + ' + ' + failExpN + ' + ' + toN + ' = '
    + (nTextN + imgN + invN + failExpN + toN) + '   （元素合计 ' + elN + '）');
  process.exit(failN ? 1 : 0);
}

main().catch(e => { console.error('异常:', e && e.message || e); process.exit(9); });
