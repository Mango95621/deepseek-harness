/**
 * Shared partial-file parsing utilities used by the SWR merge and audit steps.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/verify-swr-audit-partial-io
 */

import { join } from 'node:path'
import {
  existsAt,
  normalizePath,
  readTextAt,
  resolveDocPath as resolveDocPathShared,
} from './swr-io.ts'

/** Strip §SUMMARY and anything after it. */
export const SUMMARY_SPLIT_RE = /\n#{1,3}\s+§\s*SUMMARY/m

/** SWR block header: `### {temp_id}：{title}` or `### {temp_id}:{title}`. */
export const SWR_HEADER_RE = /^### ((?:[Dd][0-9A-Za-z]+-SWR)-(?:FUN|PERF|SAF|IF|RES)-T\d{1,4})\s*[：:]\s*(.+?)\s*$/m

/** Partial-internal category dividers to strip during merge. */
export const CAT_DIVIDER_RE = /^##\s+(?:\d+[\.、]\s*)?(?:功能|性能|安全|接口|资源)需求(?:（[A-Z]+）)?\s*$/m

/** Default project path for sw_srs_pre_clarify.md. */
export const PRE_CLARIFY_PATH = 'project/inputs/clarify/sw_srs/sw_srs_pre_clarify.md'

/** Canonical numeric-unit alternation shared by numeric checks. */
export const NUMERIC_UNIT_ALTS = (
  'ms|毫秒|秒|分钟|min|小时|hour|s|'
  + 'kHz|MHz|GHz|Hz|'
  + 'km/h|m/s|cm|mm|'
  + 'Mb/s|B/s|KB|MB|GB|TB|'
  + 'mAh|mA|mV|A|V|'
  + '°C|℃|dB|'
  + '条/分|条/秒|帧/秒|fps|'
  + '%'
)

/** Fallback PRD-ID pattern when prd_index.json lacks one. */
export const DEFAULT_PRD_ID_PATTERN = '[A-Z]{1,5}-[0-9]{4,6}'

/** Canonical 16 SWR field names. */
export const SWR_FIELDS = [
  '功能描述', '输入信息', '前置条件', '处理规则', '预期输出', '流程逻辑',
  '异常处理', '安全要求', '接口依赖', '约束条件', '性能要求',
  '优先级', 'ASIL等级', '上层追溯', '需求来源',
  '触发源',
] as const

/** 17-field schema with merger-injected 关联需求 after 接口依赖. */
export const SWR_FIELDS_WITH_RELATED = [
  ...SWR_FIELDS.slice(0, 8),
  '接口依赖',
  '关联需求',
  ...SWR_FIELDS.slice(9),
]

/** One extracted SWR block from a partial markdown file. */
export interface SwrBlock {
  /** Shard id (`domain-N`). */
  shard_id: string
  /** Temporary worker id (`dN-SWR-CAT-TNNN`). */
  temp_id: string
  /** Requirement category (FUN/IF or legacy PERF/SAF/RES). */
  cat: string
  /** Sequence number parsed from the temporary id. */
  seq: number
  /** SWR title. */
  title: string
  /** SWR body markdown. */
  body: string
  /** Formal id assigned during merge. */
  formal_id?: string
}

/**
 * Read a partial file, cutting everything from §SUMMARY onward.
 * @param path - partial file path.
 * @param cwd - workspace root for relative paths.
 * @returns normalized partial text.
 */
export function loadPartialText(path: string, cwd: string): string {
  const text = readTextAt(cwd, path)
  const match = SUMMARY_SPLIT_RE.exec(text)
  const cut = match ? text.slice(0, match.index) : text
  return `${cut.replace(/\s+$/, '')}\n`
}

/**
 * Extract SWR blocks from a partial's text.
 * @param shardId - domain shard id.
 * @param text - partial text.
 * @param headerPattern - SWR header regex to match.
 * @returns extracted SWR blocks.
 */
export function extractSwrs(
  shardId: string,
  text: string,
  headerPattern: RegExp = SWR_HEADER_RE,
): SwrBlock[] {
  const headerRe = new RegExp(headerPattern.source, `${headerPattern.flags}g`)
  const headers = [...text.matchAll(headerRe)]
  const swrs: SwrBlock[] = []
  for (let i = 0; i < headers.length; i += 1) {
    const header = headers[i]
    if (header === undefined) continue
    const start = (header.index ?? 0) + header[0].length
    const next = headers[i + 1]
    const end = next === undefined ? text.length : (next.index ?? text.length)
    const body = `${text.slice(start, end).replace(/\s+$/, '')}\n`
    const tempId = header[1] ?? ''
    const title = (header[2] ?? '').trim()
    const catMatch = /-SWR-(FUN|PERF|SAF|IF|RES)-T/.exec(tempId)
    if (!catMatch) continue
    const seqMatch = /-T(\d+)$/.exec(tempId)
    swrs.push({
      shard_id: shardId,
      temp_id: tempId,
      cat: catMatch[1] ?? '',
      seq: seqMatch ? Number.parseInt(seqMatch[1] ?? '0', 10) : 0,
      title,
      body,
    })
  }
  return swrs
}

/**
 * Remove partial-internal category divider lines from a SWR body.
 * @param body - SWR body markdown.
 * @returns cleaned body.
 */
export function stripCategoryDividers(body: string): string {
  const dividerRe = new RegExp(CAT_DIVIDER_RE.source, `${CAT_DIVIDER_RE.flags}g`)
  const cleaned = body.replace(dividerRe, '').replace(/\n{3,}/g, '\n\n')
  return `${cleaned.replace(/\s+$/, '')}\n`
}

/**
 * Load and extract SWRs from every `swe-swr-partial-{shard_id}.md`.
 * @param partialDir - directory containing partial files.
 * @param shardIds - shard ids in config order.
 * @param cwd - workspace root for relative paths.
 * @param headerPattern - SWR header regex to match.
 * @returns all extracted SWR blocks.
 */
export function loadAllPartials(
  partialDir: string,
  shardIds: readonly string[],
  cwd: string,
  headerPattern: RegExp = SWR_HEADER_RE,
): SwrBlock[] {
  const allSwrs: SwrBlock[] = []
  for (const sid of shardIds) {
    const display = normalizePath(join(partialDir, `swe-swr-partial-${sid}.md`))
    if (!existsAt(cwd, display)) {
      throw new Error(`Partial not found: ${display}`)
    }
    const text = loadPartialText(display, cwd)
    allSwrs.push(...extractSwrs(sid, text, headerPattern))
  }
  return allSwrs
}

const VERSION_STRIP_RE = /_?[VA]\d+(?:\.\d+)*/

/**
 * Split a document name into (base, version), stripping a trailing `.md`.
 * @param name - document name.
 * @returns base name and version marker.
 */
export function splitDocName(name: string): [string, string] {
  let trimmed = name.trim()
  if (trimmed.endsWith('.md')) trimmed = trimmed.slice(0, -3)
  const match = VERSION_STRIP_RE.exec(trimmed)
  if (match && match.index !== undefined) {
    const base = trimmed.slice(0, match.index).replace(/[_\- ]+$/, '')
    const version = match[0].replace(/^[_\-]+/, '')
    return [base, version]
  }
  return [trimmed, '']
}

/**
 * Resolve a config-relative document path to an existing path.
 * @param parsed - configured relative path.
 * @param cwd - workspace root.
 * @returns existing normalized path, or null.
 */
export function resolveDocPath(parsed: string, cwd: string): string | null {
  return resolveDocPathShared(parsed, cwd)
}

/**
 * Match a document alias against markdown link texts with version compatibility.
 * @param alias - configured document name.
 * @param src - markdown source that may cite the document.
 * @returns true when a compatible citation is present.
 */
export function aliasMatch(alias: string, src: string): boolean {
  const [aBase, aVer] = splitDocName(alias)
  if (!aBase) return false
  const linkRe = /\[([^\]]+)\]\([^)]*\)/g
  for (const match of src.matchAll(linkRe)) {
    const text = match[1] ?? ''
    const tokens = text.split(/\s+/).filter(token => token !== '')
    const firstToken = tokens.length > 0 ? tokens[0] ?? text : text
    const [cBase, cVer] = splitDocName(firstToken)
    if (cBase !== aBase) continue
    if (aVer && cVer && aVer !== cVer) continue
    return true
  }
  return false
}

const SWR_FIELD_RE = /-\s*\*\*([^*]+?)\*\*\s*[:：]\s*(.+?)(?=\n- \*\*|\n<a |\n## |\n---|$)/s

/**
 * Extract `- **字段名**: value` fields from a SWR body.
 * @param body - SWR body markdown.
 * @returns field name to stripped value mapping.
 */
export function extractSwrFields(body: string): Record<string, string> {
  const out: Record<string, string> = {}
  const fieldRe = new RegExp(SWR_FIELD_RE.source, `${SWR_FIELD_RE.flags}g`)
  for (const match of body.matchAll(fieldRe)) {
    const key = (match[1] ?? '').trim()
    const value = (match[2] ?? '').trim()
    out[key] = value
  }
  return out
}

/**
 * Split a SWR body into the 需求来源 value and the remaining field text.
 * @param body - SWR body markdown.
 * @returns 需求来源 value and body text excluding traceability fields.
 */
export function splitSwrForProto(body: string): [string, string] {
  const fields = extractSwrFields(body)
  const src = fields['需求来源'] ?? ''
  const rest = Object.entries(fields)
    .filter(([key]) => key !== '需求来源' && key !== '上层追溯')
    .map(([, value]) => value)
    .join('\n')
  return [src, rest]
}
