/**
 * Export live MasterGo screens, element slices, and cover images over CDP.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/mg-export-api
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'
import type { CdpConnection, CdpResponse } from './cdp.ts'
import {
  connectCdp,
  errorMessage,
  evaluateInPage,
  fetchCdpTargets,
  isRecord,
  readEvaluateResult,
} from './cdp.ts'

/** Model-facing description. */
export const description = 'Export live MasterGo screen elements, element slice images, and cover images over CDP.'

/** Operation parameters. */
export const parameters = {
  screens: { type: 'string', required: true, description: 'Path to the screens JSON file produced by the parse step.' },
  out: { type: 'string', required: true, description: 'Directory where per-screen export folders are written.' },
  cdp: { type: 'string', description: 'CDP port of the browser hosting the MasterGo file. Defaults to 9333.' },
  scale: { type: 'number', description: 'Element slice export scale. Defaults to 2.' },
  heroScale: { type: 'number', description: 'Cover image export scale. Defaults to 1.' },
  only: { type: 'string', description: 'Export only the screen with this id.' },
  exportTimeout: { type: 'integer', description: 'Per-node export timeout in milliseconds. Defaults to 15000.' },
  enumOnly: { type: 'boolean', description: 'Enumerate elements into elements.enum.json without exporting images.' },
  allowNoHero: { type: 'boolean', description: 'Warn instead of failing with exit code 5 when cover images are missing.' },
  fileId: { type: 'string', description: 'MasterGo file id used to select the matching page tab; defaults to the first /file/ page.' },
} as const satisfies ParameterSchemaSpec

/** Validated operation arguments. */
export type Args = InferArgs<typeof parameters>

// Page-context function sources, kept as plain JavaScript for `Runtime.evaluate`.
const PAGE_ENUM = `function pageEnum(sid) {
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
  // ★ 隐藏图层一律不拉（2026-10-28）：isVisible===false 的节点**连同整棵子树**都不进元素表、不导切片、不收备注。
  //   旧做法只靠 exportAsync 抛 \`transparent or invisible\` 事后识别，实测漏：父组被隐藏而子节点自身 isVisible 仍为 true、
  //   或导出未抛错时，隐藏元素照常导出（案例：qt_home_btn_v+_2 已在 MasterGo 隐藏，产物里仍有切片）。
  //   现改为枚举阶段直接剔除；walk 逐层下降时遇到隐藏节点即整棵跳过，因此祖先隐藏天然被覆盖。
  //   ⚠ MasterGo 插件 API 的字段是 isVisible（visible 恒为 undefined，实机 10.8 万节点实测）。
  //   ⚠ pageExportAt / mg_verify_live.js / mg_enum_prefix_tree.js 各有同源的 isHid 与跳过逻辑（toString() 注入不共享作用域），须同改。
  const isHid = n => { try { return n.isVisible === false; } catch (e) { return false; } };
  const hiddenAnc = n => { for (let p = n, i = 0; p && i < 200; p = p.parent, i++) { if (isHid(p)) return true; } return false; };
  const skippedHidden = [];                               // 被跳过的元素留痕（仅 name/nodeId，不产切片、不进 elements）
  function noteHidden(n, via, d) {
    if (d > 60) return;
    if (asElm(n)) { skippedHidden.push({ name: elName(n), type: n.type, nodeId: n.id, via: via }); return; }
    for (const c of (n.children || [])) noteHidden(c, via, d + 1);
  }
  if (typeof mg === 'undefined' || !mg.document) return { ok: false, err: 'mg 未定义（未登录 / 非 /file/ 页）' };
  const scr = mg.getNodeById(sid);
  if (!scr) return { ok: false, err: '找不到屏节点 ' + sid };
  // ★ 屏本身或其任一祖先被隐藏 → 整屏不拉（实机对账发现：只查屏以下会漏掉「隐藏的 qb_ 节点 / 被隐藏的上层分组」下的整屏元素）
  if (hiddenAnc(scr)) {
    let by = ''; for (let p = scr, i = 0; p && i < 200; p = p.parent, i++) { if (isHid(p)) { by = p.name; break; } }
    return { ok: true, hiddenScreen: true, hiddenBy: by, screenId: scr.id, nodeName: scr.name };
  }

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
    // ★ 属性名以 MasterGo 插件 API 实测为准（2026-10-23）：
    //   对齐 = textAlignHorizontal（不是 textAlign）；颜色 = fills[首个可见 SOLID].color（不是 fillColor）；
    //   字体族/字重 = 文本样式 style.fontName.{family,style}（节点自身常无 fontName/fontWeight）；
    //   行高 = style.lineHeight {value,unit}；字号/字间距同在 style 上。节点自身有值时优先节点值。
    const st = textStyleOf(n) || {};
    const g = k => { try { return n[k]; } catch (e) { return undefined; } };
    const has = v => v !== undefined && v !== null && v !== '';
    const pick = (nk, sk) => { const a = g(nk); if (has(a)) return a; return st[sk]; };
    const fn = (function () { const a = g('fontName'); if (a && typeof a === 'object') return a; return st.fontName || {}; })();
    const fillHex = (function () {
      try {
        const fs = g('fills'); const f = (fs || []).find(x => x && x.type === 'SOLID' && x.isVisible !== false);
        if (f && f.color) return hex(f.color);
      } catch (e) {}
      return hex(pick('fillColor', 'color') || st.fillColor || st.textColor);
    })();
    const lh = (function () {
      const v = pick('lineHeight', 'lineHeight');
      if (!has(v)) return null;
      if (typeof v === 'object') return v.unit === 'PERCENT' ? Math.round(((v.value || 0) / 100) * (pick('fontSize', 'fontSize') || 0)) : Math.round(v.value || 0);
      return Math.round(v);
    })();
    const o = {
      fontSize: (function () { const v = pick('fontSize', 'fontSize'); return has(v) ? Math.round(v) : null; })(),
      fontWeight: weightOf(pick('fontWeight', 'fontWeight') || fn.style || fn.fontWeight),
      color: fillHex,
      fontFamily: fn.family || pick('fontFamily', 'fontFamily') || null,
      lineHeight: lh,
      letterSpacing: (function () { const v = pick('letterSpacing', 'letterSpacing'); return has(v) ? v : null; })(),
      textAlign: (function () { const v = g('textAlignHorizontal') || pick('textAlign', 'textAlign'); return has(v) ? String(v) : null; })()
    };
    o.fontMissing = FONT_KEYS.filter(k => o[k] === null);
    return o;
  }

  const remarks = [];
  function collectRemarks(host, hostLevel) {
    for (const c of (host.children || [])) {
      if (String(c.type) !== 'TEXT' || asElm(c) || isHid(c)) continue;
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
    const wHid = hiddenAnc(w);                            // 外壳自身或其祖先隐藏 → 收养元素一并视为隐藏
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
      if (tgt !== scr) continue;
      if (wHid || isHid(c)) { noteHidden(c, wHid ? w.name : c.name, 0); continue; }
      out.push(c);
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
      if (isHid(c)) { noteHidden(c, c.name, 0); continue; }   // 隐藏节点整棵子树不拉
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
  //   文件名为 \`name + '.png'\`，故 name 唯一 → 文件名天然唯一。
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
    // ★ 屏外内容标记（2026-10-27）：元素左上角落在屏界 1024×600 之外 = 滚动列表后续项 / 分页图标等设计本意的超出内容，
    //   数据保留不删；判据与 mg_recheck.py 的「屏外多余」口径一致，复检凭此标记 + 豁免清单放行（未登记仍硬拦）。
    if (rec.x < -1 || rec.y < -1 || rec.x >= 1024 || rec.y >= 600) rec.offscreen = true;
    // ★ 组件变体状态（MasterGo 里 UE「状态」的一手数据）：设计师把组件状态做成变体集合，如 qt_page 的
    //   变体 qt_page_n（常态）/ qt_page_s（选中）、dock 按钮 *_n / *_s / *_p。记录：所属集合、本帧取值、集合内全部取值。
    //   本帧实例显示哪个状态 + 该组件还有哪些状态，是「元素有哪些态」的事实依据，不得再靠元素名猜。
    if (String(nd.type) === 'INSTANCE') {
      try {
        const mc = nd.mainComponent, set = mc && mc.parent && mc.parent.type === 'COMPONENT_SET' ? mc.parent : null;
        if (set) {
          const vals = function (x) { try { return (x.variantProperties || []).map(function (v) { return v.value; }).join('/'); } catch (e) { return ''; } };
          const all = []; (set.children || []).forEach(function (c) { const v = vals(c) || c.name; if (v && all.indexOf(v) < 0) all.push(v); });
          const vp = nd.variantProperties || [];
          rec.variant = { set: set.name, current: vals(nd) || (mc && mc.name) || '', property: vp[0] ? vp[0].property : '', all: all };
        }
      } catch (e) {}
    }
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
    skippedHidden: skippedHidden,
    elements: elements, todo: todo, remarks: remarks
  };
}`
const PAGE_EXPORT_AT = `function pageExportAt(sid, idx, scale) {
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
  // ★ 隐藏图层一律不拉：与 pageEnum 内同名 isHid/hiddenAnc **同源**（须同序同集合，否则按 idx 导出会取到错元素）
  const isHid = n => { try { return n.isVisible === false; } catch (e) { return false; } };
  const hiddenAnc = n => { for (let p = n, i = 0; p && i < 200; p = p.parent, i++) { if (isHid(p)) return true; } return false; };
  const noteHidden = function () {};                      // 留痕只在 pageEnum 做；此处仅保持 adoptedFor 同源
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
    const wHid = hiddenAnc(w);                            // 外壳自身或其祖先隐藏 → 收养元素一并视为隐藏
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
      if (tgt !== scr) continue;
      if (wHid || isHid(c)) { noteHidden(c, wHid ? w.name : c.name, 0); continue; }
      out.push(c);
    }
    return out;
  }

  const nodes = [];
  (function w(n, d) { if (d > 60) return; for (const c of (n.children || [])) { if (isHid(c)) continue; if (asElm(c)) nodes.push(c); else if (isRealScr(c)) { /* 嵌套真屏不下钻 */ } else w(c, d + 1); } })(scr, 0);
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
}`
const PAGE_HERO = `function pageHero(sid, scale) {
  const scr = mg.getNodeById(sid);
  if (!scr) return Promise.resolve({ ok: false, err: '找不到屏 ' + sid });
  const toB64 = function (bytes) {
    let s = ''; const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    return btoa(s);
  };
  return scr.exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: scale } })
    .then(function (bytes) {
      // ★ 效果图裁回屏自身边界（2026-10-27）：屏 clipsContent=false 且有越界子节点（如摆在屏外很远的 \`_note\` 文字）时，
      //   exportAsync 按「渲染边界」出图（实测 qb_主页-应用中心-2：屏 1024×600，图 1024×2836，屏只占底部）。
      //   MasterGo 的 useAbsoluteBounds / contentsOnly / clipContent 选项均不生效，故按 absoluteBoundingBox 相对
      //   absoluteRenderBounds 的偏移裁剪；两者一致（绝大多数屏）时原样返回，不做任何处理。
      try {
        const bb = scr.absoluteBoundingBox, rb = scr.absoluteRenderBounds;
        if (bb && rb && (Math.abs(rb.x - bb.x) > 0.5 || Math.abs(rb.y - bb.y) > 0.5 ||
                         Math.abs(rb.width - bb.width) > 0.5 || Math.abs(rb.height - bb.height) > 0.5)) {
          const sx = Math.round((bb.x - rb.x) * scale), sy = Math.round((bb.y - rb.y) * scale);
          const sw = Math.round(bb.width * scale), sh = Math.round(bb.height * scale);
          return createImageBitmap(new Blob([bytes], { type: 'image/png' })).then(function (bmp) {
            const cv = new OffscreenCanvas(sw, sh);
            cv.getContext('2d').drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
            return cv.convertToBlob({ type: 'image/png' });
          }).then(function (blob) { return blob.arrayBuffer(); })
            .then(function (ab) { return { ok: true, b64: toB64(new Uint8Array(ab)), cropped: true }; });
        }
      } catch (e) { /* 裁剪失败则退回原图，由下游尺寸核对兜底 */ }
      return { ok: true, b64: toB64(bytes) };
    })
    .catch(function (e) { return { ok: false, err: String(e && e.message || e) }; });
}`

interface TimeoutMarker {
  __timeout: true
}

interface TodoEntry {
  idx: number
  name: unknown
}

/**
 * Extract a validated todo list from the page enum result.
 * @param value - raw `todo` field.
 * @returns parsed entries, or `undefined` when the field is malformed.
 */
function parseTodoList(value: unknown): TodoEntry[] | undefined {
  if (!Array.isArray(value)) return undefined
  const entries: TodoEntry[] = []
  for (const item of value) {
    if (!isRecord(item) || typeof item.idx !== 'number') return undefined
    entries.push({ idx: item.idx, name: item.name })
  }
  return entries
}

/**
 * Extract validated element records from the page enum result.
 * @param value - raw `elements` field.
 * @returns element records, or `undefined` when the field is malformed.
 */
function parseElementList(value: unknown): Record<string, unknown>[] | undefined {
  if (!Array.isArray(value)) return undefined
  const elements: Record<string, unknown>[] = []
  for (const item of value) {
    if (!isRecord(item)) return undefined
    elements.push(item)
  }
  return elements
}

/**
 * Check whether an export response carries an image payload.
 * @param value - raw export result.
 * @returns whether the result has a truthy `ok` and non-empty base64 image.
 */
function isImageResult(value: unknown): value is Record<string, unknown> & { b64: string } {
  return isRecord(value) && Boolean(value.ok) && typeof value.b64 === 'string' && value.b64.length > 0
}

/**
 * Convert a dynamic JSON value to text using the original scripts' string coercion.
 * @param value - value to render in logs or names.
 * @returns string form for primitive values, or compact JSON for objects.
 */
function textOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  if (value === undefined) return 'undefined'
  if (value === null) return 'null'
  return JSON.stringify(value)
}

/**
 * Evaluate one page expression, terminating execution when the timeout wins.
 * @param connection - active CDP connection.
 * @param expression - self-contained page-context expression.
 * @param ms - timeout in milliseconds.
 * @returns page value, timeout marker, or serialized error marker.
 */
async function evalT(connection: CdpConnection, expression: string, ms: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<TimeoutMarker>((resolveTimeout) => {
    timer = setTimeout(() => { resolveTimeout({ __timeout: true }) }, ms)
  })
  const outcome = await Promise.race<CdpResponse | TimeoutMarker>([evaluateInPage(connection, expression), timeout])
  if (timer !== undefined) clearTimeout(timer)
  if ('__timeout' in outcome) {
    await connection.send('Runtime.terminateExecution', {})
    return { __timeout: true }
  }
  const evaluated = readEvaluateResult(outcome)
  if (evaluated.exceptionDetails) {
    return { __err: JSON.stringify(evaluated.exceptionDetails).slice(0, 200) }
  }
  return evaluated.result?.value || null
}

/**
 * Export screens and element slices from MasterGo into the output directory.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, optional structured data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  const screensArg = args.screens
  const outArg = args.out
  if (!screensArg || !outArg) {
    lines.push('用法: node mg_exportapi.js --screens <screens.json> --out <dir> [--cdp 9333] [--scale 2] [--hero-scale 1] [--only <id>] [--export-timeout 15000] [--enum-only] [--allow-no-hero] [--file-id <fileId>]')
    return { exitCode: 2, output: lines.join('\n') }
  }
  const cdp = args.cdp ?? '9333'
  const fileIdArg = args.fileId ?? ''
  const scale = args.scale ?? 2
  const heroScale = args.heroScale ?? 1
  const enumOnly = args.enumOnly ?? false
  const allowNoHero = args.allowNoHero ?? false
  const exportTimeoutMs = args.exportTimeout ?? 15000
  const only = args.only ?? ''
  const screensPath = resolve(ctx.cwd, screensArg)
  const outDir = resolve(ctx.cwd, outArg)
  const heroMiss: { screen: string; id: unknown; err: string }[] = []
  const hiddenScreens: { id: unknown; name: unknown; domain: unknown; hiddenBy: unknown }[] = []

  try {
    const screensDocument: unknown = JSON.parse(readFileSync(screensPath, 'utf8'))
    const screens: Record<string, unknown>[] = []
    if (isRecord(screensDocument) && Array.isArray(screensDocument.screens)) {
      for (const item of screensDocument.screens) {
        if (isRecord(item)) screens.push(item)
      }
    }
    const targets = only ? screens.filter(screen => screen.id === only) : screens

    const cdpTargets = await fetchCdpTargets(cdp)
    const page = cdpTargets.find(target =>
      target.type === 'page'
      && /\/file\//.test(target.url)
      && (!fileIdArg || target.url.includes('/file/' + fileIdArg)))
    if (page === undefined) {
      lines.push(`未找到 MasterGo /file/${fileIdArg} 页面（CDP ${cdp}）`)
      return { exitCode: 3, output: lines.join('\n') }
    }

    let versionInfo: Record<string, unknown> = {}
    try {
      const versionResponse = await fetch(`http://127.0.0.1:${cdp}/json/version`)
      const versionPayload: unknown = await versionResponse.json()
      if (isRecord(versionPayload)) versionInfo = versionPayload
    } catch (error) {
      // Version metadata is optional; absent metadata falls back to the browser label.
      void error
    }
    const isDesktop = /master-desktop/.test(versionInfo['User-Agent'] ? textOf(versionInfo['User-Agent']) : '')
    const browserName = typeof versionInfo.Browser === 'string' && versionInfo.Browser ? versionInfo.Browser : '浏览器'
    lines.push(`[mg_exportapi] CDP 来源：${isDesktop ? 'MasterGo 桌面客户端' : browserName} | ${page.url.slice(0, 80)}`)

    let okN = 0
    let failN = 0
    let elN = 0
    let invN = 0
    let failExpN = 0
    let toN = 0
    let imgN = 0
    let nTextN = 0

    const connection = await connectCdp(page.webSocketDebuggerUrl)
    try {
      const ensureVisible = async (tag: string): Promise<boolean> => {
        for (let attempt = 0; attempt < 5; attempt++) {
          const visibility = await evalT(connection, 'document.visibilityState', 8000)
          if (visibility === 'visible') return true
          lines.push(`[mg_exportapi] ${tag} 页面不可见（${textOf(visibility)}），bringToFront 后重试 ${attempt + 1}/5`)
          await connection.send('Page.bringToFront', {})
          await new Promise<void>((resolveSleep) => { setTimeout(resolveSleep, 2000) })
        }
        return false
      }

      await connection.send('Page.bringToFront', {})
      if (!(await ensureVisible('开跑前'))) {
        lines.push('[mg_exportapi] ✗ 页面始终不可见（hidden）：请把 MasterGo 窗口切到前台、取消最小化/遮挡后重跑（hidden 时渲染停摆，导出必挂）')
        return { exitCode: 6, output: lines.join('\n') }
      }

      const firstTarget = targets[0]
      if (!enumOnly && firstTarget !== undefined) {
        const probeStart = Date.now()
        const probe = await evalT(
          connection,
          `(${PAGE_HERO})(${JSON.stringify(firstTarget.id)},${heroScale})`,
          Math.max(exportTimeoutMs, 20000),
        )
        if (!isImageResult(probe)) {
          const probeDetail = isRecord(probe)
            ? (probe.err ? textOf(probe.err) : (probe.__timeout ? '超时' : '无返回'))
            : '无返回'
          lines.push(`[mg_exportapi] ✗ 导出探针失败：首屏整屏 ${Date.now() - probeStart}ms 内无结果（${probeDetail}）。`
            + '\n  常见原因：①窗口在后台/被遮挡（visibilityState≠visible）②MasterGo 渲染进程长时间运行后卡死 → 切前台，或关闭后用调试端口重启客户端/浏览器再跑'
            + '\n  （整轮跑下去只会得到全部超时与缺图，已中止；--enum-only 不受影响）')
          return { exitCode: 6, output: lines.join('\n') }
        }
        lines.push(`[mg_exportapi] 导出探针通过：首屏整屏 ${Date.now() - probeStart}ms`)
      }

      lines.push(
        `[mg_exportapi] 目标屏 ${targets.length}/${screens.length}  scale=${scale} hero=${heroScale} export-timeout=${exportTimeoutMs}ms`,
      )

      for (const screen of targets) {
        const domainText = textOf(screen.domain || '?')
        const screenNameText = textOf(screen.name)
        if (!(await ensureVisible('屏 ' + screenNameText))) {
          lines.push('[mg_exportapi] ✗ 导出中页面变为不可见，中止（避免整轮缺图）')
          return { exitCode: 6, output: lines.join('\n') }
        }
        const screenId = screen.id
        const screenIdJson = JSON.stringify(screenId)
        const enumValue = await evalT(connection, `(${PAGE_ENUM})(${screenIdJson})`, 60000)
        if (!isRecord(enumValue) || !enumValue.ok) {
          const errText = isRecord(enumValue) && enumValue.err ? textOf(enumValue.err) : '枚举失败'
          lines.push(`[x] ${domainText} / ${screenNameText} : ${errText}`)
          failN++
          continue
        }
        if (enumValue.hiddenScreen) {
          hiddenScreens.push({ id: screen.id, name: screen.name, domain: screen.domain, hiddenBy: enumValue.hiddenBy })
          lines.push(`[h] ${domainText} / ${screenNameText} : 屏被隐藏（${textOf(enumValue.hiddenBy)}），整屏跳过`)
          continue
        }

        const todo = parseTodoList(enumValue.todo)
        const elements = parseElementList(enumValue.elements)
        const remarks = enumValue.remarks
        if (todo === undefined || elements === undefined || !Array.isArray(remarks)) {
          throw new Error('枚举结果缺少 elements/todo/remarks')
        }

        const invisible: Record<string, unknown>[] = []
        const exportFailed: Record<string, unknown>[] = []
        const exportTimeout: Record<string, unknown>[] = []
        const screenKey = String(screenId).replace(/:/g, '_')
        const screenDir = join(outDir, screenKey)
        if (!enumOnly) {
          rmSync(screenDir, { recursive: true, force: true })
          mkdirSync(join(screenDir, '图片'), { recursive: true })
        }

        const used = new Map<string, number>()
        const pending = enumOnly ? [] : todo
        for (const item of pending) {
          const exportResult = await evalT(
            connection,
            `(${PAGE_EXPORT_AT})(${screenIdJson},${item.idx},${scale})`,
            exportTimeoutMs,
          )
          const element = elements[item.idx]
          if (element === undefined) throw new Error(`元素下标越界: ${item.idx}`)
          if (isImageResult(exportResult)) {
            const base = textOf(item.name || 'unnamed').replace(/[\\/:*?"<>|]/g, '_')
            const sequence = (used.get(base) ?? 0) + 1
            used.set(base, sequence)
            const uniqueBase = sequence > 1 ? `${base}_${sequence}` : base
            const fileName = `${uniqueBase}.png`
            element.file = fileName
            const dir = join(outDir, screenKey, '图片')
            mkdirSync(dir, { recursive: true })
            writeFileSync(join(dir, fileName), Buffer.from(exportResult.b64, 'base64'))
            imgN++
          } else if (isRecord(exportResult) && exportResult.__timeout) {
            exportTimeout.push({ idx: item.idx, name: item.name, nodeId: element.nodeId, ms: exportTimeoutMs })
          } else {
            const rawMessage = isRecord(exportResult) ? (exportResult.err || exportResult.__err) : undefined
            const message = rawMessage ? textOf(rawMessage) : 'unknown'
            if (/transparent or invisible/i.test(message)) {
              invisible.push({ idx: item.idx, name: item.name, type: element.type, nodeId: element.nodeId })
            } else {
              element.exportError = message.slice(0, 200)
              exportFailed.push({
                idx: item.idx,
                name: item.name,
                type: element.type,
                nodeId: element.nodeId,
                error: message.slice(0, 200),
              })
            }
          }
        }

        mkdirSync(screenDir, { recursive: true })
        let heroErr = ''
        if (!enumOnly) {
          // Cover export failures are never silent: record the reason in elements.json and the exit code.
          let heroResult: unknown = null
          try {
            heroResult = await evalT(
              connection,
              `(${PAGE_HERO})(${screenIdJson},${heroScale})`,
              exportTimeoutMs,
            )
          } catch (error) {
            heroErr = '调用异常/超时: ' + errorMessage(error)
          }
          if (isImageResult(heroResult)) {
            writeFileSync(join(screenDir, '效果图.png'), Buffer.from(heroResult.b64, 'base64'))
          } else if (!heroErr) {
            heroErr = isRecord(heroResult) && heroResult.err ? textOf(heroResult.err) : '无返回（exportAsync 未给出图）'
          }
          if (heroErr) heroMiss.push({ screen: screenNameText, id: screenId, err: heroErr })
        }

        const skippedHidden = Array.isArray(enumValue.skippedHidden) ? enumValue.skippedHidden : []
        const meta = {
          origin: [0, 0],
          canvasW: enumValue.canvasW,
          canvasH: enumValue.canvasH,
          screen: enumValue.nodeName,
          domain: screen.domain,
          isQb: true,
          nodeName: enumValue.nodeName,
          qtCount: enumValue.qtCount,
          unprefixedCount: enumValue.unprefixedCount,
          skippedHidden,
          remarks,
          elements,
          invisible,
          exportFailed,
          exportTimeout,
          heroFailed: heroErr || null,
        }
        writeFileSync(
          join(screenDir, enumOnly ? 'elements.enum.json' : 'elements.json'),
          JSON.stringify(meta, null, 1),
          'utf8',
        )

        okN++
        elN += elements.length
        invN += invisible.length
        failExpN += exportFailed.length
        toN += exportTimeout.length
        const nText = elements.filter(element => element.type === 'TEXT').length
        nTextN += nText
        const exportedCount = todo.length - exportTimeout.length - exportFailed.length - invisible.length
        const detail = enumOnly
          ? ` (TEXT ${nText}, 仅枚举)`
          : ` (TEXT ${nText}, 导图 ${exportedCount})`
        lines.push(`[o] ${domainText} / ${screenNameText} : qt_=${textOf(enumValue.qtCount)}${detail}`
          + ` | 备注 ${remarks.length}`
          + (skippedHidden.length ? ` | 隐藏跳过 ${skippedHidden.length}` : '')
          + (invisible.length ? ` | 导出判隐藏 ${invisible.length}` : '')
          + (exportFailed.length ? ` | 导出失败 ${exportFailed.length}` : '')
          + (exportTimeout.length ? ` | 导出超时 ${exportTimeout.length}` : '')
          + (heroErr ? ` | 效果图失败: ${heroErr.slice(0, 60)}` : ''))
      }
    } finally {
      connection.close()
    }

    mkdirSync(outDir, { recursive: true })
    writeFileSync(
      join(outDir, 'hidden_screens.json'),
      JSON.stringify({ count: hiddenScreens.length, screens: hiddenScreens }, null, 1),
      'utf8',
    )
    if (hiddenScreens.length > 0) {
      lines.push(`[mg_exportapi] 隐藏整屏跳过 ${hiddenScreens.length} 屏（明细 ${join(outArg, 'hidden_screens.json')}）`)
    }
    lines.push(`[mg_exportapi] 完成 成功屏 ${okN} 失败屏 ${failN} 元素(含 TEXT) ${elN} 切片 ${imgN}`
      + ` 隐藏 ${invN} 导出失败 ${failExpN} 导出超时 ${toN}`)
    lines.push('[mg_exportapi] 恒等式 qt_ 计 = 切片 + TEXT + 隐藏 + 失败 + 超时 → '
      + `${nTextN} + ${imgN} + ${invN} + ${failExpN} + ${toN} = `
      + `${nTextN + imgN + invN + failExpN + toN}   （元素合计 ${elN}）`)
    if (heroMiss.length > 0) {
      lines.push(`[mg_exportapi] ✗ 效果图缺失 ${heroMiss.length}/${okN} 屏（下游 ui/效果图.png、同构判定依赖它；不得静默放行）：`)
      for (const miss of heroMiss.slice(0, 10)) {
        lines.push(`    ${textOf(miss.id)} ${miss.screen} — ${miss.err.slice(0, 80)}`)
      }
      if (heroMiss.length > 10) {
        lines.push(`    … 共 ${heroMiss.length} 屏，见各屏 elements.json 的 heroFailed`)
      }
      lines.push('  处置：调大 --export-timeout 或 --hero-scale 降到 0.5 后只重导缺图屏（--only <id>）；确属平台限制须登记 UF 豁免（元素名 效果图.png）并留证据')
    }
    if (heroMiss.length > 0 || toN > 0) {
      lines.push('[mg_exportapi] ⚠ 有超时/缺图：先确认 MasterGo 窗口在前台且 document.visibilityState=visible（hidden 时渲染停摆，导出必挂；实测切前台后同一屏 ~200ms 即导出）；仍失败则关闭 MasterGo（客户端/浏览器）后带 --remote-debugging-port 重启，再整轮重导（同一屏目录先清后建，不留孤儿切片）')
    }
    return {
      exitCode: failN ? 1 : (heroMiss.length > 0 && !allowNoHero ? 5 : 0),
      output: lines.join('\n'),
      data: {
        okScreens: okN,
        failedScreens: failN,
        elements: elN,
        images: imgN,
        invisible: invN,
        exportFailed: failExpN,
        exportTimeout: toN,
        hiddenScreens: hiddenScreens.length,
        heroMissing: heroMiss.length,
      },
    }
  } catch (error) {
    lines.push('异常: ' + errorMessage(error))
    return { exitCode: 9, output: lines.join('\n') }
  }
}
