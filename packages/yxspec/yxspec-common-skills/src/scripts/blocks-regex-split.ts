/**
 * Split test-case markdown files into TC blocks and write the block index.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/blocks-regex-split
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  displayPosix,
  emitJson,
  joinPathDisplay,
  readText,
  splitLines,
  stripChars,
  walkFiles,
} from './score-tr-engine.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** One parsed TC block. */
interface TcBlock {
  tc_id: string
  title: string
  line_start: number
  line_end: number
  chars: number
  text_sha256: string
  already_scored?: boolean
  meta?: Record<string, string>
  verification?: string
  criteria?: string
  trace_hints?: Record<string, string>
}

/** One file entry recorded in index.json. */
interface IndexFileEntry {
  source_file: string
  source_rel: string
  blocks_file: string
  tc_type: string
  type_confirmed: boolean
  tc_count: number
  already_scored_count: number
}

/** The block index written to index.json. */
interface BlockIndex {
  root: string
  header_re: string
  file_count: number
  tc_count: number
  already_scored_count: number
  skipped_count: number
  skipped_files: Array<{ source_file: string; reason: string }>
  files: IndexFileEntry[]
}

/** Model-facing description of the TC block splitter. */
export const description = 'Split test-case markdown files into TC blocks with metadata, '
  + 'verification and criteria excerpts, and write the block index plus per-file block JSON.'

/** Operation parameters mirroring the original `blocks-regex-split.py` CLI flags. */
export const parameters = {
  root: {
    type: 'string',
    required: true,
    description: 'Root directory of test-case files (func/ nfr/ if/ classification).',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Block-index output directory (<stem>_blocks.json + index.json).',
  },
  headerRe: {
    type: 'string',
    required: true,
    description: 'TC block header regular expression.',
  },
  extensions: {
    type: 'string',
    default: 'md',
    description: 'Comma-separated scan extensions.',
  },
  typeDirs: {
    type: 'string',
    default: 'func=FUNC,nfr=NFR,if=IF',
    description: 'Comma-separated path-segment to test-case type mapping.',
  },
  scoreMarkers: {
    type: 'string',
    default: '',
    description: 'Comma-separated already-scored marker keywords.',
  },
  criteriaKeywords: {
    type: 'string',
    default: '',
    description: 'Criteria section keywords.',
  },
  verificationKeywords: {
    type: 'string',
    default: '',
    description: 'Verification section keywords.',
  },
  traceKeywords: {
    type: 'string',
    default: '',
    description: 'Traceability metadata keywords.',
  },
  excerptMaxChars: {
    type: 'integer',
    default: 1200,
    description: 'Maximum excerpt length in characters.',
  },
  excludeDirs: {
    type: 'string',
    default: '',
    description: 'Comma-separated directory names to skip while scanning.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Compile a header regex for Python `re.match` (anchored at the start). */
function pyMatch(pattern: RegExp, text: string): RegExpExecArray | null {
  const match = pattern.exec(text)
  return match !== null && match.index === 0 ? match : null
}

/** Split text into TC blocks using the header regex. */
function splitBlocks(text: string, header: RegExp): TcBlock[] {
  const lines = splitLines(text)
  const heads: Array<{ index: number; match: RegExpExecArray }> = []
  for (let i = 0; i < lines.length; i += 1) {
    const match = pyMatch(header, lines[i] ?? '')
    if (match !== null) heads.push({ index: i, match })
  }
  const blocks: TcBlock[] = []
  for (let idx = 0; idx < heads.length; idx += 1) {
    const head = heads[idx]
    if (head === undefined) continue
    const next = heads[idx + 1]
    const end = next !== undefined ? next.index - 1 : lines.length - 1
    const line = lines[head.index] ?? ''
    const tcId = (head.match[1] ?? '').trim()
    const title = stripChars(line.slice(head.match.index + head.match[0].length), ' \t-—:')
    const body = lines.slice(head.index, end + 1).join('\n')
    blocks.push({
      tc_id: tcId,
      title,
      line_start: head.index + 1,
      line_end: end + 1,
      chars: body.length,
      text_sha256: createHash('sha256').update(body, 'utf8').digest('hex').slice(0, 16),
    })
  }
  return blocks
}

/** Extract Meta fields from markdown table rows and bold key lines. */
function extractMeta(body: string): Record<string, string> {
  const meta: Record<string, string> = {}
  for (const raw of splitLines(body)) {
    const line = raw.trim()
    if (line.startsWith('|') && line.endsWith('|') && (line.match(/\|/g)?.length ?? 0) >= 3) {
      const cells = stripChars(line, '|').split('|').map(cell => cell.trim())
      const first = cells[0]
      if (cells.length >= 2 && first !== undefined && first.length > 0 && !/^[-: ]*$/.test(first)) {
        if (!Object.hasOwn(meta, first)) meta[first] = cells[1] ?? ''
      }
      continue
    }
    const match = /^\*\*(.+?)\*\*\s*[：:]\s*(.+)$/.exec(line)
    if (match !== null && (match[1] ?? '').trim().length > 0) {
      const key = (match[1] ?? '').trim()
      if (!Object.hasOwn(meta, key)) meta[key] = (match[2] ?? '').trim()
    }
  }
  return meta
}

/** Collect a keyword-matched section excerpt from a block body. */
function extractSection(body: string, keywords: string[], maxChars: number): string {
  const lines = splitLines(body)
  const out: string[] = []
  let active = false
  for (const raw of lines) {
    const line = raw.trim()
    const isHeading = line.startsWith('#') || (line.startsWith('**') && line.endsWith('**'))
    if (isHeading) {
      active = keywords.some(keyword => keyword.length > 0 && line.includes(keyword))
      if (active) continue
    } else if (active) {
      if (line.startsWith('|')) continue
      if (line.length > 0) out.push(line)
    }
    if (out.reduce((sum, item) => sum + item.length + 1, 0) > maxChars) break
  }
  return out.join(' ').slice(0, maxChars)
}

/** Resolve the test-case type from path segments. */
function typeOf(relPosix: string, typeDirs: Record<string, string>): [string, boolean] {
  const parts = relPosix.split('/')
  for (const segment of parts.slice(0, -1)) {
    const key = segment.trim().toLowerCase()
    if (Object.hasOwn(typeDirs, key)) return [typeDirs[key] ?? 'FUNC', true]
  }
  return ['FUNC', false]
}

/** Split a comma-separated list, trimming and dropping empty items. */
function csv(value: string): string[] {
  return (value || '').split(',').map(item => item.trim()).filter(item => item.length > 0)
}

/** Parse `key=value` pairs into a lower-cased key map. */
function pairs(value: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const item of csv(value)) {
    const index = item.indexOf('=')
    const key = index === -1 ? item : item.slice(0, index)
    const rawValue = index === -1 ? '' : item.slice(index + 1)
    const trimmedKey = key.trim()
    if (trimmedKey.length === 0) continue
    out[trimmedKey.toLowerCase()] = rawValue.trim() || trimmedKey.toUpperCase()
  }
  return out
}

/** Collect block indexes for every candidate test-case file. */
function collect(
  rootAbs: string,
  rootDisplay: string,
  outAbs: string,
  outDisplay: string,
  headerRe: string,
  extensions: string[],
  typeDirs: Record<string, string>,
  markers: string[],
  criteriaKeywords: string[],
  verificationKeywords: string[],
  traceKeywords: string[],
  maxChars: number,
  excludeDirs: Set<string>,
): BlockIndex {
  const header = new RegExp(headerRe)
  const files = walkFiles(rootAbs).filter((entry) => {
    if (!extensions.includes(extname(entry.rel).toLowerCase().replace(/^\.+/, ''))) return false
    const parts = entry.rel.split('/').slice(0, -1)
    return !parts.some(part => excludeDirs.has(part))
  })
  const indexFiles: IndexFileEntry[] = []
  const skippedFiles: Array<{ source_file: string; reason: string }> = []
  let tcTotal = 0
  let scoredTotal = 0
  for (const src of files) {
    const rel = src.rel
    const sourceFile = joinPathDisplay(rootDisplay, rel)
    const text = readText(src.abs, true)
    const rawBlocks = splitBlocks(text, header)
    if (rawBlocks.length === 0) {
      skippedFiles.push({ source_file: sourceFile, reason: 'no_tc_block' })
      continue
    }
    const blocks: TcBlock[] = []
    for (const block of rawBlocks) {
      const body = splitLines(text).slice(block.line_start - 1, block.line_end).join('\n')
      const already = markers.some(marker => marker.length > 0 && body.includes(marker))
      const meta = extractMeta(body)
      const traceHints: Record<string, string> = {}
      for (const [key, value] of Object.entries(meta)) {
        if (traceKeywords.some(keyword => keyword.length > 0 && key.includes(keyword))) {
          traceHints[key] = value
        }
      }
      blocks.push({
        tc_id: block.tc_id,
        title: block.title,
        line_start: block.line_start,
        line_end: block.line_end,
        chars: block.chars,
        text_sha256: block.text_sha256,
        already_scored: already,
        meta,
        verification: extractSection(body, verificationKeywords, maxChars),
        criteria: extractSection(body, criteriaKeywords, maxChars),
        trace_hints: traceHints,
      })
      scoredTotal += already ? 1 : 0
    }
    const [tcType, confirmed] = typeOf(rel, typeDirs)
    const payload = {
      source_file: sourceFile,
      source_rel: rel,
      tc_type: tcType,
      type_confirmed: confirmed,
      tc_count: blocks.length,
      blocks,
    }
    const parent = dirname(rel)
    const stem = basename(rel, extname(rel))
    const dstRel = parent === '.' ? `${stem}_blocks.json` : `${parent}/${stem}_blocks.json`
    const dstAbs = resolve(outAbs, dstRel)
    const dstDisplay = joinPathDisplay(outDisplay, dstRel)
    mkdirSync(dirname(dstAbs), { recursive: true })
    writeFileSync(dstAbs, JSON.stringify(payload, null, 2), 'utf8')
    tcTotal += blocks.length
    indexFiles.push({
      source_file: sourceFile,
      source_rel: rel,
      blocks_file: dstDisplay,
      tc_type: tcType,
      type_confirmed: confirmed,
      tc_count: blocks.length,
      already_scored_count: blocks.filter(block => block.already_scored === true).length,
    })
  }
  const index: BlockIndex = {
    root: rootDisplay,
    header_re: headerRe,
    file_count: indexFiles.length,
    tc_count: tcTotal,
    already_scored_count: scoredTotal,
    skipped_count: skippedFiles.length,
    skipped_files: skippedFiles,
    files: indexFiles,
  }
  writeFileSync(join(outAbs, 'index.json'), JSON.stringify(index, null, 2), 'utf8')
  return index
}

/**
 * Run the TC block splitter.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const rootAbs = resolve(ctx.cwd, args.root)
  if (!existsSync(rootAbs) || !statSync(rootAbs).isDirectory()) {
    return emitJson({ ok: false, error: `root not found: ${args.root}` }, false, 1)
  }
  const outAbs = resolve(ctx.cwd, args.out)
  mkdirSync(outAbs, { recursive: true })
  const outDisplay = displayPosix(args.out)
  const index = collect(
    rootAbs,
    displayPosix(args.root),
    outAbs,
    outDisplay,
    args.headerRe,
    csv(args.extensions ?? 'md'),
    pairs(args.typeDirs ?? 'func=FUNC,nfr=NFR,if=IF'),
    csv(args.scoreMarkers ?? ''),
    csv(args.criteriaKeywords ?? ''),
    csv(args.verificationKeywords ?? ''),
    csv(args.traceKeywords ?? ''),
    args.excerptMaxChars ?? 1200,
    new Set(csv(args.excludeDirs ?? '')),
  )
  const counts = {
    file_count: index.file_count,
    tc_count: index.tc_count,
    already_scored_count: index.already_scored_count,
    skipped_count: index.skipped_count,
  }
  if (index.tc_count === 0) {
    return emitJson(
      { ok: false, error: 'NO_TC_BLOCK_FOUND（用例文件格式不符，停步上报）', ...counts },
      true,
      3,
    )
  }
  return emitJson({ ok: true, out: outDisplay, ...counts }, true, 0)
}
