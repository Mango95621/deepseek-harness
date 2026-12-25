/**
 * Audit domain and screen container topology in the open MasterGo file.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/mg-topo-check
 */

import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'
import {
  errorMessage,
  evaluatePageExpression,
  evaluateValue,
  isRecord,
  locateMasterGoPage,
} from './cdp.ts'

/** Model-facing description. */
export const description = 'Audit domain and screen container topology in the open MasterGo file over CDP.'

/** Operation parameters. */
export const parameters = {
  out: { type: 'string', required: true, description: 'Path of the JSON file that receives the topology audit.' },
  cdp: { type: 'string', description: 'CDP port of the browser hosting the MasterGo file. Defaults to 9333.' },
} as const satisfies ParameterSchemaSpec

/** Validated operation arguments. */
export type Args = InferArgs<typeof parameters>

// Page-context probe source, kept as plain JavaScript for `Runtime.evaluate`.
const PAGE_PROBE = `function probe() {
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
      if (/【\\s*\\d{1,2}\\s*[-－]\\s*\\d{1,2}\\s*】/.test(t)) {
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
}`

/**
 * Probe container topology in MasterGo and write the audit JSON.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, optional structured data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  const outArg = args.out
  if (!outArg) {
    lines.push('用法: node mg_topo_check.js --out <topology.json> [--cdp 9333]')
    return { exitCode: 2, output: lines.join('\n') }
  }
  const cdp = args.cdp ?? '9333'
  const outPath = resolve(ctx.cwd, outArg)

  try {
    const { page } = await locateMasterGoPage(cdp)
    if (page === undefined) {
      lines.push('无 /file/ 页')
      return { exitCode: 3, output: lines.join('\n') }
    }
    const response = await evaluatePageExpression(page, '(' + PAGE_PROBE + ')()')

    const value = evaluateValue(response)
    if (!value || !isRecord(value) || !value.ok) {
      lines.push('探针失败 ' + JSON.stringify(value).slice(0, 200))
      return { exitCode: 4, output: lines.join('\n') }
    }

    writeFileSync(outPath, JSON.stringify(value, null, 1), 'utf8')
    const pageInfo = isRecord(value.page) ? value.page : {}
    const stats = isRecord(value.stats) ? value.stats : {}
    lines.push('页面: ' + String(pageInfo.name) + '  qa_ 域 ' + String(stats.qa) + '  qb_ 屏 ' + String(stats.qb))
    lines.push('游离 qb_（祖先链无 qa_）: ' + String(stats.orphanQb))
    lines.push('位置↔祖先不一致的 qb_: ' + String(stats.mismatchQb))
    lines.push('qa_ 框重叠对: ' + String(stats.qaOverlaps))
    lines.push('重名 qa_: ' + JSON.stringify(value.dupNames))
    lines.push('→ ' + outArg)
    return { exitCode: 0, output: lines.join('\n'), data: value }
  } catch (error) {
    lines.push(errorMessage(error))
    return { exitCode: 9, output: lines.join('\n') }
  }
}
