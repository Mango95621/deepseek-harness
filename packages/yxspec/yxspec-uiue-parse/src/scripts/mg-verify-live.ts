/**
 * Probe live MasterGo screen geometry and elements over CDP.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/mg-verify-live
 */

import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'
import {
  errorMessage,
  evaluateMasterGoPage,
  isRecord,
  locateMasterGoPage,
  pageUrls,
} from './cdp.ts'

/** Model-facing description. */
export const description = 'Probe live MasterGo screen geometry and elements over CDP and write the result JSON file.'

/** Operation parameters. */
export const parameters = {
  out: { type: 'string', required: true, description: 'Path of the JSON file that receives the live probe result.' },
  cdp: { type: 'string', description: 'CDP port of the browser hosting the MasterGo file. Defaults to 9333.' },
  screens: { type: 'string', description: 'Comma-separated screen ids to probe; all screens when omitted.' },
  cap: { type: 'integer', description: 'Maximum number of elements collected per screen. Defaults to 80.' },
} as const satisfies ParameterSchemaSpec

/** Validated operation arguments. */
export type Args = InferArgs<typeof parameters>

/** Check whether a value is an array without narrowing its items to `any`. */
function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value)
}

// Page-context probe source, kept as plain JavaScript for `Runtime.evaluate`.
const PAGE_PROBE = `function pageProbe(onlyIds, cap) {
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
}`

/**
 * Probe live MasterGo screens and write the collected JSON.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, optional structured data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  const outArg = args.out
  if (!outArg) {
    lines.push('缺 --out')
    return { exitCode: 2, output: lines.join('\n') }
  }
  const cdp = args.cdp ?? '9333'
  const cap = args.cap ?? 80
  const only = (args.screens ?? '').split(',').map(item => item.trim()).filter(Boolean)
  const outPath = resolve(ctx.cwd, outArg)

  try {
    const { page, pages } = await locateMasterGoPage(cdp)
    if (page === undefined) {
      lines.push('未找到 MasterGo /file/ 页面。当前页：' + pageUrls(pages))
      return { exitCode: 3, output: lines.join('\n') }
    }
    lines.push('[live] 目标页: ' + page.url.slice(0, 90))

    const expression = `(${PAGE_PROBE})(${JSON.stringify(only)},${cap})`
    const evaluated = await evaluateMasterGoPage(page, expression, 500)
    if (!evaluated.ok) {
      return { exitCode: evaluated.failure.exitCode, output: [...lines, evaluated.failure.message].join('\n') }
    }
    const value = evaluated.value
    if (!isRecord(value) || !value.ok) {
      const errors = isRecord(value) && isUnknownArray(value.errors)
        ? value.errors.map(item => String(item))
        : []
      lines.push('页面探针失败: ' + errors.join(';'))
      return { exitCode: 6, output: lines.join('\n') }
    }

    writeFileSync(outPath, JSON.stringify(value, null, 1), 'utf8')
    const screens = isUnknownArray(value.screens) ? value.screens : []
    const elementCount = screens.reduce<number>(
      (total, screen) => total + (isRecord(screen) && isUnknownArray(screen.elements) ? screen.elements.length : 0),
      0,
    )
    lines.push(`[live] 取到屏 ${screens.length} 个，元素 ${elementCount} 个 → ${outArg}`)
    return { exitCode: 0, output: lines.join('\n'), data: value }
  } catch (error) {
    lines.push('异常: ' + errorMessage(error))
    return { exitCode: 9, output: lines.join('\n') }
  }
}
