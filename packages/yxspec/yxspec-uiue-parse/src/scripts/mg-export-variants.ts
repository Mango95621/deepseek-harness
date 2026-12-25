/**
 * Export every state image of the component variant sets referenced by the exported screens.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/mg-export-variants
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

type JsonObject = Record<string, unknown>

/** Model-facing description. */
export const description = 'Export every state image of the MasterGo component variant sets referenced by exported screens, writing variants.json.'

/** Operation parameters. */
export const parameters = {
  export: { type: 'string', required: true, description: 'Export root containing per-screen elements.json files.' },
  out: { type: 'string', required: true, description: 'Output directory for variant state images and variants.json.' },
  cdp: { type: 'string', description: 'CDP port of the browser hosting the MasterGo file. Defaults to 9333.' },
  scale: { type: 'number', description: 'PNG export scale. Defaults to 2.' },
  exportTimeout: { type: 'integer', description: 'Per-state export timeout in milliseconds. Defaults to 15000.' },
} as const satisfies ParameterSchemaSpec

/** Validated operation arguments. */
export type Args = InferArgs<typeof parameters>

interface VariantNeed {
  all: Set<unknown>
  screens: Set<string>
}

interface FoundState {
  id: string
  name: string
  value: string
  type: string
}

interface FoundSet {
  id: string
  page: string
  path: string
  states: FoundState[]
}

interface ExportOutcome {
  ok: boolean
  b64?: string
  w?: number
  h?: number
  err?: string
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.stack ?? error.message
  return String(error)
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  return JSON.stringify(value)
}

function safe(value: unknown): string {
  const base = value ? textOf(value) : 'unnamed'
  return base.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim()
}

// Page-context function source, kept as plain JavaScript for `Runtime.evaluate`.
const PAGE_FIND_SETS = `function pageFindSets(names) {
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
}`

// Page-context function source, kept as plain JavaScript for `Runtime.evaluate`.
const PAGE_EXPORT_STATE = `function pageExportState(id, scale) {
  const n = mg.getNodeById(id);
  if (!n) return Promise.resolve({ ok: false, err: '找不到节点 ' + id });
  return n.exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: scale } }).then(function (bytes) {
    let s = ''; const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    const dv = new DataView(bytes.buffer, bytes.byteOffset);
    return { ok: true, b64: btoa(s), w: dv.getUint32(16), h: dv.getUint32(20) };
  }).catch(function (e) { return { ok: false, err: String(e && e.message || e) }; });
}`

function parseFound(value: unknown): Map<string, FoundSet[]> {
  const out = new Map<string, FoundSet[]>()
  if (!isRecord(value)) return out
  for (const [name, raw] of Object.entries(value)) {
    if (!Array.isArray(raw)) continue
    const candidates: FoundSet[] = []
    for (const item of raw) {
      if (!isRecord(item)) continue
      const states: FoundState[] = []
      if (Array.isArray(item.states)) {
        for (const rawState of item.states) {
          if (!isRecord(rawState)) continue
          states.push({
            id: textOf(rawState.id),
            name: textOf(rawState.name),
            value: textOf(rawState.value),
            type: textOf(rawState.type),
          })
        }
      }
      candidates.push({
        id: textOf(item.id),
        page: textOf(item.page),
        path: textOf(item.path),
        states,
      })
    }
    out.set(name, candidates)
  }
  return out
}

function parseExportOutcome(value: unknown): ExportOutcome {
  if (!isRecord(value)) return { ok: false, err: '无返回' }
  if (value.ok) {
    return {
      ok: true,
      b64: typeof value.b64 === 'string' ? value.b64 : '',
      w: typeof value.w === 'number' ? value.w : 0,
      h: typeof value.h === 'number' ? value.h : 0,
    }
  }
  const rawErr = value.err
  return { ok: false, err: rawErr ? textOf(rawErr) : '无返回' }
}

interface PendingEval {
  resolve: (message: unknown) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

/**
 * Run the variant state export operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, optional variants index data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  const exportArg = args.export
  const outArg = args.out
  if (!exportArg || !outArg) {
    return {
      exitCode: 2,
      output: '用法: node mg_export_variants.js --export <export 根> --out <dir> [--cdp 9333] [--scale 2]',
    }
  }
  const expDir = path.resolve(ctx.cwd, exportArg)
  const outDir = path.resolve(ctx.cwd, outArg)
  const cdp = args.cdp ?? '9333'
  const scale = args.scale ?? 2
  const timeout = args.exportTimeout ?? 15000

  let ws: WebSocket | undefined
  try {
    // 1) 需要导哪些集合：取自导出产物
    const need = new Map<string, VariantNeed>()
    for (const d of readdirSync(expDir)) {
      const elementsPath = path.join(expDir, d, 'elements.json')
      if (!existsSync(elementsPath)) continue
      const parsed: unknown = JSON.parse(readFileSync(elementsPath, 'utf8'))
      const elements = isRecord(parsed) && Array.isArray(parsed.elements) ? parsed.elements : []
      for (const rawElement of elements) {
        if (!isRecord(rawElement)) continue
        const variant = rawElement.variant
        if (!isRecord(variant) || !variant.set) continue
        const setName = textOf(variant.set)
        let meta = need.get(setName)
        if (meta === undefined) {
          meta = { all: new Set(), screens: new Set() }
          need.set(setName, meta)
        }
        const all = Array.isArray(variant.all) ? variant.all : []
        for (const value of all) meta.all.add(value)
        meta.screens.add(d)
      }
    }
    lines.push(`[variants] 需要的变体集合 ${need.size} 个`)

    const listResponse = await fetch(`http://127.0.0.1:${cdp}/json/list`)
    const list: unknown = await listResponse.json()
    if (!Array.isArray(list)) throw new Error('CDP /json/list 返回非数组')
    const page = list.find((entry): entry is JsonObject =>
      isRecord(entry) && entry.type === 'page' && /\/file\//.test(typeof entry.url === 'string' ? entry.url : ''))
    if (page === undefined) {
      lines.push('未找到 MasterGo /file/ 页面')
      return { exitCode: 3, output: lines.join('\n') }
    }
    if (typeof page.webSocketDebuggerUrl !== 'string') throw new Error('目标页缺少 webSocketDebuggerUrl')
    const socket = new WebSocket(page.webSocketDebuggerUrl)
    ws = socket
    await new Promise<void>((resolvePromise, rejectPromise) => {
      socket.addEventListener('open', () => { resolvePromise() })
      socket.addEventListener('error', () => { rejectPromise(new Error('CDP WebSocket error')) })
    })
    let nextId = 0
    const pending = new Map<number, PendingEval>()
    socket.addEventListener('message', (event) => {
      let message: unknown
      try {
        message = JSON.parse(String(event.data))
      } catch {
        // Malformed frames carry no response; ignore them and keep waiting.
        return
      }
      if (!isRecord(message) || typeof message.id !== 'number') return
      const entry = pending.get(message.id)
      if (entry === undefined) return
      pending.delete(message.id)
      clearTimeout(entry.timer)
      entry.resolve(message)
    })
    const evalT = (expression: string, ms: number): Promise<unknown> => new Promise((resolvePromise, rejectPromise) => {
      const id = ++nextId
      const timer = setTimeout(() => {
        pending.delete(id)
        rejectPromise(new Error(`超时 ${ms}ms`))
      }, ms)
      pending.set(id, {
        timer,
        resolve(message) {
          const result = isRecord(message) ? message.result : undefined
          if (isRecord(result) && result.exceptionDetails) {
            rejectPromise(new Error(JSON.stringify(result.exceptionDetails).slice(0, 300)))
            return
          }
          const inner = isRecord(result) ? result.result : undefined
          resolvePromise(isRecord(inner) ? inner.value : undefined)
        },
        reject: rejectPromise,
      })
      socket.send(JSON.stringify({
        id,
        method: 'Runtime.evaluate',
        params: { expression, returnByValue: true, awaitPromise: true },
      }))
    })

    // 可见性：hidden 时 exportAsync 不返回
    const visibility = await evalT('document.visibilityState', 5000)
    if (visibility !== 'visible') {
      lines.push(`[variants] ✗ 页面不可见（${String(visibility)}），请把 MasterGo 窗口切到前台后重跑`)
      return { exitCode: 3, output: lines.join('\n') }
    }

    const foundValue = await evalT(`(${PAGE_FIND_SETS})(${JSON.stringify([...need.keys()])})`, 120000)
    const found = parseFound(foundValue)
    const index: {
      generated_at: string
      scale: number
      sets: Record<string, unknown>
      missing_sets: Array<{ set: string; wanted: unknown[] }>
      failed: Array<{ set: string; value: string; nodeId: string; err: string }>
    } = {
      generated_at: new Date().toISOString(),
      scale,
      sets: {},
      missing_sets: [],
      failed: [],
    }
    mkdirSync(outDir, { recursive: true })
    let nOk = 0
    let nStates = 0
    for (const [setName, meta] of need) {
      const cands = found.get(setName) ?? []
      if (cands.length === 0) {
        index.missing_sets.push({ set: setName, wanted: [...meta.all] })
        continue
      }
      const src = cands[0]
      if (src === undefined) continue
      const dir = path.join(outDir, safe(setName))
      mkdirSync(dir, { recursive: true })
      const rec = {
        set: setName,
        setNodeId: src.id,
        page: src.page,
        path: src.path,
        candidates: cands.length,
        used_by_screens: meta.screens.size,
        wanted: [...meta.all],
        states: [] as Array<Record<string, unknown>>,
        wanted_not_in_set: [] as unknown[],
      }
      for (const state of src.states) {
        nStates += 1
        const file = `${safe(state.value)}.png`
        let outcome: ExportOutcome
        try {
          const raw = await evalT(`(${PAGE_EXPORT_STATE})(${JSON.stringify(state.id)},${scale})`, timeout)
          outcome = parseExportOutcome(raw)
        } catch (error) {
          outcome = { ok: false, err: error instanceof Error ? error.message : String(error) }
        }
        if (outcome.ok) {
          writeFileSync(path.join(dir, file), Buffer.from(outcome.b64 ?? '', 'base64'))
          rec.states.push({ value: state.value, nodeId: state.id, file: `${safe(setName)}/${file}`, w: outcome.w ?? 0, h: outcome.h ?? 0 })
          nOk += 1
        } else {
          const errText = outcome.err || '无返回'
          rec.states.push({ value: state.value, nodeId: state.id, file: null, err: errText })
          index.failed.push({ set: setName, value: state.value, nodeId: state.id, err: errText })
        }
      }
      // 设计稿里被引用、但集合里没有对应节点的取值
      const have = new Set<unknown>(src.states.map(state => state.value))
      rec.wanted_not_in_set = [...meta.all].filter(value => !have.has(value))
      index.sets[setName] = rec
    }
    writeFileSync(path.join(outDir, 'variants.json'), JSON.stringify(index, null, 1), 'utf8')
    lines.push(
      `[variants] 集合 ${Object.keys(index.sets).length}/${need.size} 状态 导出 ${nOk}/${nStates}`
      + ` | 找不到集合 ${index.missing_sets.length} | 失败 ${index.failed.length}`,
    )
    if (index.missing_sets.length > 0) {
      for (const missing of index.missing_sets.slice(0, 8)) {
        lines.push(`  找不到: ${missing.set}`)
      }
    }
    socket.close()
    return {
      exitCode: index.missing_sets.length || index.failed.length ? 4 : 0,
      output: lines.join('\n'),
      data: index,
    }
  } catch (error) {
    if (ws !== undefined) ws.close()
    lines.push(`[variants] 异常: ${errorText(error)}`)
    return { exitCode: 4, output: lines.join('\n') }
  }
}
