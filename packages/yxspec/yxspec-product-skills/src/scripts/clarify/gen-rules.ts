/**
 * Derive CLQ partition/audience rule drafts from the raw Markdown tree and optionally merge
 * the draft into `project/config/yxspec.json`.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/clarify/gen-rules
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { dirname, join } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { buildRules } from './priority-rules.ts'
import type { RuleTable } from './priority-rules.ts'
import {
  displayPath,
  emit,
  isAscii,
  isDir,
  isRecord,
  now,
  pathName,
  pathSuffix,
  pyJsonDumps,
  pyTruthy,
  resolvePath,
  sortedStrings,
  withSuffix,
} from './yxspec-common.ts'

/** Model-facing description of the rule-draft generator. */
export const description = 'Derive CLQ partition/audience rule drafts from the raw document '
  + 'tree and optionally merge them into yxspec.json with a .json.bak backup.'

/** Operation parameters mirroring the original `gen-rules.py` CLI flags. */
export const parameters = {
  raw: {
    type: 'string',
    description: 'Raw document root (default project/inputs/raw).',
  },
  config: {
    type: 'string',
    description: 'Rule config target and existing-rule source (default project/config/yxspec.json).',
  },
  out: {
    type: 'string',
    description: 'Rule draft output path (default project/config/yxspec.clarify-rules.draft.json).',
  },
  apply: {
    type: 'boolean',
    description: 'Merge the draft into the config clq_priority_rules section.',
  },
  json: {
    type: 'boolean',
    description: 'Pretty-print JSON output.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

const DEFAULT_CONFIG = 'project/config/yxspec.json'
const DEFAULT_RAW = 'project/inputs/raw'
const DEFAULT_CLARIFY_RULES_DRAFT = 'project/config/yxspec.clarify-rules.draft.json'

const AUDIENCE_HINTS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['客户/系统工程师', ['协议', '通讯', '通信', '报文', '接口', 'CAN', 'RS485']],
  ['硬件工程师', ['硬件', '资源', '引脚', 'GPIO', '电路']],
  ['客户/PM', ['需求', '规格', '方案', '功能', '清单', '配置', 'SOR']],
  ['客户/标准化', ['企标', '企业标准']],
  ['合规/PM', ['法规', '标准', '国标', 'GB', '认证']],
  ['客户/结构', ['结构', '包装']],
]

const MATERIAL_DIR_NAMES = new Set([
  'images', 'img', '素材', '附件', 'attachment', 'attachments',
  'assets', 'fonts', 'icons', 'audios', 'videos', '音频', '视频', '字体', '图标',
])
const MATERIAL_DIR_SUBSTR = ['图片', '素材', '附件', '图标']
const MATERIAL_FILE_EXTS = new Set([
  '.zip', '.rar', '.7z', '.tar', '.gz', '.png', '.jpg', '.jpeg',
  '.gif', '.bmp', '.webp', '.ico', '.svg', '.ttf', '.otf',
  '.wav', '.mp3', '.mp4', '.ppt', '.pptx',
])
const RULES_SECTIONS = ['clq_priority_rules', 'clarify_rules', 'clarify_partitions'] as const

/** One aggregated partition node used for majority-vote audience derivation. */
interface PartitionNode {
  path: string
  files: string[]
  audience_counts: Record<string, number>
  classified_count: number
  unmatched: string[]
}

/** One generated audience_map entry. */
interface AudienceMapEntry {
  match: string[]
  audience: string
}

const isMaterialDir = (name: string): boolean => {
  const lower = name.toLowerCase()
  return MATERIAL_DIR_NAMES.has(lower) || MATERIAL_DIR_SUBSTR.some(part => lower.includes(part))
}

const isMaterialFile = (name: string): boolean =>
  MATERIAL_FILE_EXTS.has(pathSuffix(name).toLowerCase())

/** Recursively scan raw Markdown paths while pruning material and hidden directories. */
function scanRawDocs(rawRoot: string): { mdPaths: string[]; excluded: string[] } {
  const mdPaths: string[] = []
  const excluded: string[] = []
  if (!isDir(rawRoot)) return { mdPaths, excluded }
  const walk = (dirAbs: string, relDir: string): void => {
    let entries: Dirent[]
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true })
    } catch (_error) {
      // Unreadable directories are skipped like os.walk's default error handler.
      return
    }
    for (const entry of entries) {
      const name = entry.name
      if (entry.isDirectory()) {
        if (isMaterialDir(name) || name.startsWith('.')) continue
        walk(join(dirAbs, name), relDir.length > 0 ? `${relDir}/${name}` : name)
        continue
      }
      const rel = relDir.length > 0 ? `${relDir}/${name}` : name
      if (pathSuffix(name).toLowerCase() === '.md') {
        mdPaths.push(rel)
      } else if (isMaterialFile(name) || name.startsWith('.')) {
        excluded.push(rel)
      }
    }
  }
  walk(rawRoot, '')
  return { mdPaths: sortedStrings(mdPaths), excluded: sortedStrings(excluded) }
}

/** Classify a relative path by the first matching audience keyword. */
function classifyAudience(rel: string): [string | null, string | null] {
  for (const [audience, keywords] of AUDIENCE_HINTS) {
    for (const keyword of keywords) {
      if (rel.includes(keyword) || (isAscii(keyword) && rel.toUpperCase().includes(keyword))) {
        return [audience, keyword]
      }
    }
  }
  return [null, null]
}

/** Aggregate audience counts for a partition node. */
function makeNode(path: string, files: string[]): PartitionNode {
  const counts: Record<string, number> = {}
  const unmatched: string[] = []
  for (const file of files) {
    const [audience] = classifyAudience(file)
    if (audience !== null) {
      counts[audience] = (counts[audience] ?? 0) + 1
    } else {
      unmatched.push(file)
    }
  }
  let classified = 0
  for (const count of Object.values(counts)) classified += count
  return {
    path,
    files,
    audience_counts: counts,
    classified_count: classified,
    unmatched,
  }
}

/** Pick a node audience by majority, breaking ties by AUDIENCE_HINTS order. */
function majorityAudience(node: PartitionNode): string | null {
  const entries = Object.entries(node.audience_counts)
  if (entries.length === 0) return null
  let max = Number.NEGATIVE_INFINITY
  for (const [, count] of entries) {
    if (count > max) max = count
  }
  const winners = entries.filter(([, count]) => count === max).map(([audience]) => audience)
  if (winners.length === 1) return winners[0] ?? null
  const order = new Map<string, number>()
  AUDIENCE_HINTS.forEach(([audience], index) => order.set(audience, index))
  let best = winners[0] ?? ''
  let bestOrder = order.get(best) ?? 999
  for (const winner of winners.slice(1)) {
    const rank = order.get(winner) ?? 999
    if (rank < bestOrder) {
      best = winner
      bestOrder = rank
    }
  }
  return best
}

/** Build partition nodes from top-level partitions and their first-level subdirectories. */
function buildPartitionNodes(relPaths: readonly string[], rawName: string): PartitionNode[] {
  const tops = new Map<string, string[]>()
  const subs = new Map<string, string[]>()
  for (const rel of relPaths) {
    const parts = rel.split('/')
    if (parts.length === 1) {
      const list = tops.get('.')
      if (list === undefined) tops.set('.', [rel])
      else list.push(rel)
      continue
    }
    const top = parts[0] ?? ''
    const topList = tops.get(top)
    if (topList === undefined) tops.set(top, [rel])
    else topList.push(rel)
    if (parts.length >= 3) {
      const sub = `${top}/${parts[1] ?? ''}`
      const subList = subs.get(sub)
      if (subList === undefined) subs.set(sub, [rel])
      else subList.push(rel)
    }
  }
  const nodes: PartitionNode[] = []
  for (const sub of sortedStrings(subs.keys())) {
    nodes.push(makeNode(sub, subs.get(sub) ?? []))
  }
  for (const top of sortedStrings(tops.keys())) {
    const files = tops.get(top) ?? []
    const covered = new Set<string>()
    for (const subFiles of subs.values()) {
      for (const rel of subFiles) {
        if (rel.startsWith(top + '/')) covered.add(rel)
      }
    }
    const direct = files.filter(rel => !covered.has(rel))
    if (direct.length > 0) {
      nodes.push(makeNode(top !== '.' ? top : rawName, direct))
    }
  }
  return nodes
}

/** Build the audience map: semantic keyword entries first, then partition entries by specificity. */
function buildAudienceMap(nodes: readonly PartitionNode[]): AudienceMapEntry[] {
  const entries: AudienceMapEntry[] = []
  for (const [audience, keywords] of AUDIENCE_HINTS) {
    entries.push({ match: [...keywords], audience })
  }
  const parts: AudienceMapEntry[] = []
  for (const node of nodes) {
    if (node.files.length > 0 && Object.keys(node.audience_counts).length > 0) {
      const audience = majorityAudience(node)
      if (audience !== null) parts.push({ match: [node.path], audience })
    }
  }
  parts.sort((left, right) => (right.match[0]?.length ?? 0) - (left.match[0]?.length ?? 0))
  entries.push(...parts)
  return entries
}

/** Derive customer_partitions from top-level raw partitions. */
function buildCustomerPartitions(relPaths: readonly string[], rawName: string): string[] {
  const tops = new Set<string>()
  for (const rel of relPaths) {
    if (rel.includes('/')) tops.add(rel.split('/')[0] ?? '')
  }
  const result = sortedStrings(tops)
  if (relPaths.some(rel => !rel.includes('/'))) result.push(rawName)
  return result
}

/** Load existing category_rules/blocking_keywords or fall back to active rule defaults. */
function loadExistingRules(configPath: string, cwd: string, rules: RuleTable): Record<string, unknown> {
  let existing: Record<string, unknown> = {}
  const resolvedConfig = configPath || DEFAULT_CONFIG
  const abs = resolvePath(cwd, displayPath(resolvedConfig))
  if (existsSync(abs)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(abs, 'utf8'))
      if (isRecord(parsed)) {
        for (const sectionKey of RULES_SECTIONS) {
          const section = parsed[sectionKey]
          if (isRecord(section) && Object.keys(section).length > 0) {
            existing = section
            break
          }
        }
      }
    } catch (_error) {
      // Invalid or unreadable config yields no existing rules.
      existing = {}
    }
  }
  const rawCategoryRules = existing['category_rules']
  const categoryRules = rawCategoryRules !== undefined && pyTruthy(rawCategoryRules)
    ? rawCategoryRules
    : rules.category_rules.map(rule => ({ ...rule }))
  const rawBlocking = existing['blocking_keywords']
  let blockingKeywords: unknown
  if (rawBlocking !== undefined && pyTruthy(rawBlocking)) {
    if (Array.isArray(rawBlocking)) blockingKeywords = rawBlocking.slice()
    else if (typeof rawBlocking === 'string') blockingKeywords = Array.from(rawBlocking)
    else blockingKeywords = rawBlocking
  } else {
    blockingKeywords = [...rules.blocking_keywords]
  }
  return {
    category_rules: categoryRules,
    blocking_keywords: blockingKeywords,
  }
}

/** Replay priority_rules.infer_audience's first pass over source paths. */
function simulateMatch(rel: string, audienceMap: readonly AudienceMapEntry[]): [string | null, string | null] {
  for (const rule of audienceMap) {
    for (const keyword of rule.match) {
      if (keyword && rel.includes(keyword)) return [rule.audience, keyword]
    }
  }
  return [null, null]
}

/** Deep JSON equality for Python list membership checks. */
function jsonEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false
    return left.every((value, index) => jsonEqual(value, right[index]))
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    return leftKeys.every(key => Object.hasOwn(right, key) && jsonEqual(left[key], right[key]))
  }
  return false
}

/** Merge generated rules into config with a backup and report audience-map changes. */
function applyRulesToConfig(configPath: string, clarifyRules: Record<string, unknown>): Record<string, unknown> {
  const original = readFileSync(configPath, 'utf8')
  const parsed: unknown = JSON.parse(original)
  if (!isRecord(parsed)) throw new Error('config root is not an object')
  const data = parsed
  let old: Record<string, unknown> = {}
  for (const sectionKey of RULES_SECTIONS) {
    const section = data[sectionKey]
    if (isRecord(section) && Object.keys(section).length > 0) {
      old = section
      break
    }
  }
  const oldMapRaw = old['audience_map']
  const oldMap = Array.isArray(oldMapRaw) ? oldMapRaw : []
  const newMapRaw = clarifyRules['audience_map']
  const newMap = Array.isArray(newMapRaw) ? newMapRaw : []
  const changed: Record<string, unknown> = {
    customer_partitions: clarifyRules['customer_partitions'],
    audience_map: {
      count: newMap.length,
      added: newMap.filter(entry => !oldMap.some(oldEntry => jsonEqual(entry, oldEntry))),
      removed: oldMap.filter(entry => !newMap.some(newEntry => jsonEqual(entry, newEntry))),
    },
    category_rules: 'kept',
    blocking_keywords: 'kept',
  }
  const cleaned: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(data)) {
    if (!(RULES_SECTIONS as readonly string[]).includes(key)) cleaned[key] = value
  }
  cleaned['clq_priority_rules'] = clarifyRules
  writeFileSync(withSuffix(configPath, '.json.bak'), original, 'utf8')
  writeFileSync(configPath, pyJsonDumps(cleaned, { ensureAscii: false, indent: 2 }) + '\n', 'utf8')
  return changed
}

/**
 * Generate a rule draft from raw documents and optionally apply it to the config.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const jsonOut = args.json ?? false
  const rawArg = args.raw !== undefined ? args.raw : DEFAULT_RAW
  const configArg = args.config !== undefined ? args.config : DEFAULT_CONFIG
  const outArg = args.out !== undefined ? args.out : DEFAULT_CLARIFY_RULES_DRAFT
  const rules = buildRules(null, ctx.cwd)

  const displayRaw = displayPath(rawArg)
  const rawAbs = resolvePath(ctx.cwd, rawArg)
  if (!isDir(rawAbs)) {
    return emit({ ok: false, error: 'raw_missing', raw: displayRaw }, jsonOut, 2)
  }
  const { mdPaths, excluded } = scanRawDocs(rawAbs)
  if (mdPaths.length === 0) {
    return emit({ ok: false, error: 'no_md_files', raw: displayRaw }, jsonOut, 2)
  }
  const rawName = pathName(displayRaw)

  const classified: Array<Record<string, unknown>> = []
  for (const rel of mdPaths) {
    const [audience, keyword] = classifyAudience(rel)
    classified.push({
      path: rel,
      semantic_audience: audience,
      matched_by: keyword,
    })
  }

  const nodes = buildPartitionNodes(mdPaths, rawName)
  const customerPartitions = buildCustomerPartitions(mdPaths, rawName)
  const audienceMap = buildAudienceMap(nodes)
  const existing = loadExistingRules(configArg, ctx.cwd, rules)
  const clarifyRules: Record<string, unknown> = {
    customer_partitions: customerPartitions,
    audience_map: audienceMap,
    category_rules: existing['category_rules'],
    blocking_keywords: existing['blocking_keywords'],
  }

  for (const item of classified) {
    const rawPath = item['path']
    const path = typeof rawPath === 'string' ? rawPath : ''
    const [effectiveAudience, effectiveMatch] = simulateMatch(path, audienceMap)
    item['effective_audience'] = effectiveAudience
    item['effective_match'] = effectiveMatch
  }

  const draft = {
    generated_at: now(),
    source_raw: displayRaw,
    clarify_rules: clarifyRules,
    audience_audit: {
      scanned_md_count: mdPaths.length,
      excluded_paths: excluded,
      partitions: nodes.filter(node => node.files.length > 0).map(node => ({
        partition: node.path,
        audience: majorityAudience(node),
        file_count: node.files.length,
        classified_count: node.classified_count,
        audience_counts: node.audience_counts,
        unmatched: node.unmatched,
      })),
      per_file: classified,
    },
  }

  const displayOut = displayPath(outArg)
  const outAbs = resolvePath(ctx.cwd, outArg)
  mkdirSync(dirname(outAbs), { recursive: true })
  writeFileSync(outAbs, pyJsonDumps(draft, { ensureAscii: false, indent: 2 }), 'utf8')

  let applied: unknown = null
  if (args.apply === true) {
    const cfgAbs = resolvePath(ctx.cwd, configArg)
    if (!existsSync(cfgAbs)) {
      return emit({
        ok: true,
        draft: displayOut,
        apply: { ok: false, error: 'config_missing' },
      }, jsonOut, 2)
    }
    try {
      applied = applyRulesToConfig(cfgAbs, clarifyRules)
    } catch (_error) {
      return emit({
        ok: true,
        draft: displayOut,
        apply: { ok: false, error: 'config_invalid_json' },
      }, jsonOut, 2)
    }
  }

  return emit({
    ok: true,
    draft: displayOut,
    apply: applied,
    scanned_md_count: mdPaths.length,
    customer_partitions: customerPartitions,
    audience_map: audienceMap,
    unmatched_files: classified.filter(item => !pyTruthy(item['effective_audience'])).map(item => item['path']),
  }, jsonOut)
}
