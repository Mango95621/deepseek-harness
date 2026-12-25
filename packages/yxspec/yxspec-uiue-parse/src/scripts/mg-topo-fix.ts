/**
 * Reparent MasterGo screen containers under domain containers while preserving positions.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/mg-topo-fix
 */

import { readFileSync } from 'node:fs'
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
export const description = 'Move screen containers under domain containers in MasterGo while preserving absolute positions.'

/** Operation parameters. */
export const parameters = {
  moves: { type: 'string', required: true, description: 'Path to the moves JSON file listing screens to reparent.' },
  cdp: { type: 'string', description: 'CDP port of the browser hosting the MasterGo file. Defaults to 9333.' },
  apply: { type: 'boolean', description: 'Apply the moves; dry-run when false or omitted.' },
} as const satisfies ParameterSchemaSpec

/** Validated operation arguments. */
export type Args = InferArgs<typeof parameters>

// Page-context fixer source, kept as plain JavaScript for `Runtime.evaluate`.
const PAGE_FIX = `function pageFix(moves, apply) {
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
}`

/**
 * Reparent screens according to a moves list, applying changes only in apply mode.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, optional structured data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  const movesArg = args.moves
  if (!movesArg) {
    lines.push('用法: node mg_topo_fix.js --moves <moves.json> [--apply]')
    return { exitCode: 2, output: lines.join('\n') }
  }
  const cdp = args.cdp ?? '9333'
  const apply = args.apply ?? false
  const movesPath = resolve(ctx.cwd, movesArg)

  try {
    const movesDocument: unknown = JSON.parse(readFileSync(movesPath, 'utf8'))
    const candidate = isRecord(movesDocument) && movesDocument.moves ? movesDocument.moves : movesDocument
    if (!Array.isArray(candidate)) throw new Error('moves 文件必须是数组或 { moves: [...] }')
    const moves = candidate
    lines.push(`[mg_topo_fix] 模式: ${apply ? 'APPLY' : 'DRY-RUN'}  搬迁条数: ${moves.length}`)

    const { page } = await locateMasterGoPage(cdp)
    if (page === undefined) {
      lines.push('无 /file/ 页')
      return { exitCode: 3, output: lines.join('\n') }
    }
    const expression = `(${PAGE_FIX})(${JSON.stringify(moves)},${apply ? 'true' : 'false'})`
    const response = await evaluatePageExpression(page, expression)

    const value = evaluateValue(response)
    if (!value || !isRecord(value) || !value.ok) {
      lines.push('失败 ' + JSON.stringify(value).slice(0, 300))
      return { exitCode: 4, output: lines.join('\n') }
    }

    const results = Array.isArray(value.results) ? value.results : []
    for (const raw of results) {
      if (!isRecord(raw)) continue
      const absBeforeText = JSON.stringify(raw.absBefore)
      const absAfterText = raw.absAfter ? ' → ' + JSON.stringify(raw.absAfter) : ''
      lines.push(`  [${String(raw.status)}] ${String(raw.name)} (${String(raw.qbId)}) ${String(raw.from)} → ${String(raw.to)}  域${String(raw.domain)}  abs ${absBeforeText}${absAfterText}`)
    }
    lines.push('[mg_topo_fix] 统计: ' + JSON.stringify(value.stats))
    return { exitCode: 0, output: lines.join('\n'), data: value }
  } catch (error) {
    lines.push(errorMessage(error))
    return { exitCode: 9, output: lines.join('\n') }
  }
}
