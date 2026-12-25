/**
 * Build the raw-document source map and report referenced-but-missing documents.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/sources-map
 */

import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  displayPosix,
  emitJson,
  isRecord,
  pyText,
  pyTruthy,
  readText,
  splitLines,
  walkFiles,
} from './score-tr-engine.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** One referenced source entry loaded from the clarification index. */
interface ClqEntry {
  source_path: string
  status: unknown
  entry: JsonRecord
}

/** Model-facing description of the raw source index builder. */
export const description = 'Index headings and line numbers across raw documents and list '
  + 'clarification-index references that have no matching raw file.'

/** Operation parameters mirroring the original `sources-map.py` CLI flags. */
export const parameters = {
  raw: {
    type: 'string',
    required: true,
    description: 'Root directory of the raw document library.',
  },
  clq: {
    type: 'string',
    required: true,
    description: 'Clarification index clq_index.json path (missing file degrades cleanly).',
  },
  outMap: {
    type: 'string',
    required: true,
    description: 'Source map output file.',
  },
  outMissing: {
    type: 'string',
    required: true,
    description: 'Missing-document list output file.',
  },
  extensions: {
    type: 'string',
    default: 'md',
    description: 'Comma-separated indexed extensions.',
  },
  headingMaxLevel: {
    type: 'integer',
    default: 6,
    description: 'Maximum heading level to include.',
  },
  clqSourceField: {
    type: 'string',
    default: 'source_path',
    description: 'Source path field name in clarification entries.',
  },
  clqStatusField: {
    type: 'string',
    default: 'status',
    description: 'Status field name in clarification entries.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

const FALLBACK_SOURCE_FIELDS = ['source_path', 'path', 'file', 'doc'] as const

/** Split a comma-separated list, trimming and dropping empty items. */
function csv(value: string): string[] {
  return (value || '').split(',').map(item => item.trim()).filter(item => item.length > 0)
}

/** Build the heading map text and document/heading counts. */
function buildMap(rawAbs: string, extensions: string[], maxLevel: number): {
  text: string
  docCount: number
  headingCount: number
} {
  const linesOut: string[] = []
  let docCount = 0
  let headingCount = 0
  const files = walkFiles(rawAbs).filter(entry =>
    extensions.includes(extname(entry.rel).toLowerCase().replace(/^\.+/, '')))
  const headRe = new RegExp(`^(#{1,${Math.max(1, maxLevel)}})\\s+(.*)$`)
  for (const src of files) {
    docCount += 1
    const rel = src.rel
    linesOut.push(`## ${rel}`)
    const lines = splitLines(readText(src.abs, true))
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? ''
      const match = headRe.exec(line.trim())
      if (match !== null) {
        headingCount += 1
        linesOut.push(`${rel} 行${index + 1}: ${(match[2] ?? '').trim()}`)
      }
    }
    linesOut.push('')
  }
  const text = `${linesOut.join('\n').replace(/\n+$/, '')}\n`
  return { text, docCount, headingCount }
}

/** Load clarification entries, degrading to an empty list when absent or malformed. */
function loadClq(clqPath: string, sourceField: string): { entries: ClqEntry[]; present: boolean } {
  if (!existsSync(clqPath)) return { entries: [], present: false }
  let data: unknown
  try {
    const parsed: unknown = JSON.parse(readText(clqPath, true))
    data = parsed
  } catch (error) {
    // Unreadable or malformed clarification indexes degrade cleanly.
    void error
    return { entries: [], present: false }
  }
  let entries: unknown[]
  if (Array.isArray(data)) {
    entries = data
  } else if (isRecord(data)) {
    const lists = Object.values(data).filter(value => Array.isArray(value))
    entries = lists[0] ?? []
  } else {
    entries = []
  }
  const out: ClqEntry[] = []
  for (const entry of entries) {
    if (!isRecord(entry)) continue
    let ref = ''
    for (const key of [sourceField, ...FALLBACK_SOURCE_FIELDS]) {
      if (pyTruthy(entry[key])) {
        ref = pyText(entry[key])
        break
      }
    }
    if (ref.length > 0) {
      out.push({
        source_path: ref,
        status: Object.hasOwn(entry, 'status') ? entry.status : null,
        entry,
      })
    }
  }
  return { entries: out, present: true }
}

/** List clarification entries whose referenced raw document cannot be found. */
function findMissing(rawAbs: string, entries: ClqEntry[], _statusField: string): JsonRecord[] {
  const names = new Set(walkFiles(rawAbs).map(file => basename(file.rel)))
  const missing: JsonRecord[] = []
  for (const entry of entries) {
    const ref = entry.source_path
    const normalized = ref.replaceAll('\\', '/')
    const candidate = resolve(rawAbs, normalized)
    const base = basename(normalized)
    if (existsSync(candidate) || names.has(base)) continue
    missing.push({
      source_path: ref,
      status_field: entry.status,
      reason: 'not_found',
      note: '被引用但 raw/ 查无此文档（完全无源来源；是否 G5 由逐条判定按证据裁定）',
    })
  }
  return missing
}

/**
 * Run the raw source map builder.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const rawAbs = resolve(ctx.cwd, args.raw)
  if (!existsSync(rawAbs) || !statSync(rawAbs).isDirectory()) {
    return emitJson({ ok: false, error: `raw not found: ${args.raw}` }, false, 1)
  }
  const built = buildMap(rawAbs, csv(args.extensions ?? 'md'), args.headingMaxLevel ?? 6)
  if (built.docCount === 0) {
    return emitJson({
      ok: false,
      error: 'NO_RAW_DOC（原始文档库为空，无权威源可溯源，停步上报）',
      doc_count: 0,
    }, true, 3)
  }
  const clqAbs = resolve(ctx.cwd, args.clq)
  const { entries, present: clqPresent } = loadClq(clqAbs, args.clqSourceField ?? 'source_path')
  const missing = clqPresent ? findMissing(rawAbs, entries, args.clqStatusField ?? 'status') : []

  const outMapAbs = resolve(ctx.cwd, args.outMap)
  mkdirSync(dirname(outMapAbs), { recursive: true })
  writeFileSync(outMapAbs, built.text, 'utf8')

  const outMissingAbs = resolve(ctx.cwd, args.outMissing)
  mkdirSync(dirname(outMissingAbs), { recursive: true })
  writeFileSync(outMissingAbs, JSON.stringify({
    clq_index: displayPosix(args.clq),
    clq_present: clqPresent,
    clq_entry_count: entries.length,
    missing_count: missing.length,
    missing,
  }, null, 2), 'utf8')

  return emitJson({
    ok: true,
    doc_count: built.docCount,
    heading_count: built.headingCount,
    missing_count: missing.length,
    clq_present: clqPresent,
    map: displayPosix(args.outMap),
    missing: displayPosix(args.outMissing),
  }, true, 0)
}
