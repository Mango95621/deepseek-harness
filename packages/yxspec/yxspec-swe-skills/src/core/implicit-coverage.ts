/**
 * Software-level implicit requirement carrier ledger (`implicit-coverage.json`):
 * build, catalog, excerpt, apply, validate, render, pending, owned, and
 * check-plan operations.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/core/implicit-coverage
 */

import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { isYamlRecord, parseYamlDocument } from './shared-file-groups.ts'
import type { YamlValue } from './shared-file-groups.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Ledger schema identifier. */
export const SCHEMA = 'implicit-coverage/v1'
/** Start marker for the rendered architecture-document block. */
export const START = '<!-- implicit-carrier:start -->'
/** End marker for the rendered architecture-document block. */
export const END = '<!-- implicit-carrier:end -->'

const ID_RE = 'IMP-(?:MCU|MPU)-SWR-(?:FUN|IF)-\\d{4}'
const ID_PATTERN = new RegExp(ID_RE, 'g')
const ITEM_RE = /^#### (IMP-(?:MCU|MPU)-SWR-(?:FUN|IF)-\d{4})：(.+)$/
const HDR_RE = /^## (4\.\d+) (.+?)（隐性 (\d+) 条）/
const DOC_RE = /^(mcu|mpu)-implicit-swr_srs\.md$/
const MOD_RE = /^MOD-\d{3}$/

/** One parsed implicit-requirement item from the document. */
interface ParseItem {
  id: string
  domain: string
  title: string
  source_line: number
}

/** Status counts over ledger items. */
interface StatusCounts {
  assigned: number
  proposal: number
  unassigned: number
  stale: number
}

/** Raised to terminate one subcommand with a failure code and message. */
class AbortError extends Error {
  /** Process-style exit code. */
  readonly exitCode: number

  /**
   * Create a command termination error.
   * @param exitCode - exit code to report.
   * @param message - diagnostic text.
   */
  constructor(exitCode: number, message: string) {
    super(message)
    this.name = 'AbortError'
    this.exitCode = exitCode
  }
}

/* jscpd:ignore-start -- Python-compatible JSON, repr, and line helpers. */

/** Render a string as Python `repr` does. */
function pyRepr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  let out = ''
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (character === '\\') out += '\\\\'
    else if (character === quote) out += `\\${quote}`
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, '0')}`
    else out += character
  }
  return `${quote}${out}${quote}`
}

/** Encode one JSON string literal with Python escaping rules. */
function pyJsonString(value: string, ensureAscii: boolean): string {
  let out = '"'
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (character === '"') out += '\\"'
    else if (character === '\\') out += '\\\\'
    else if (character === '\b') out += '\\b'
    else if (character === '\f') out += '\\f'
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else if (code < 0x20 || (ensureAscii && code >= 0x7f)) {
      out += `\\u${code.toString(16).padStart(4, '0')}`
    } else {
      out += character
    }
  }
  return `${out}"`
}

/** Serialize a value with Python `json.dumps` default separators. */
function encodePyJson(value: unknown, ensureAscii: boolean): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'string') return pyJsonString(value, ensureAscii)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN'
    if (value === Infinity) return 'Infinity'
    if (value === -Infinity) return '-Infinity'
    return String(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => encodePyJson(item, ensureAscii)).join(', ')}]`
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => `${pyJsonString(key, ensureAscii)}: ${encodePyJson(item, ensureAscii)}`)
    return `{${entries.join(', ')}}`
  }
  return 'null'
}

/** Serialize a value with Python `json.dumps(..., ensure_ascii=False)` rules. */
function pyJsonDumps(value: unknown): string {
  return encodePyJson(value, false)
}

/** Split text using Python `str.splitlines()` rules. */
function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/)
  if (lines.at(-1) === '') lines.pop()
  return lines
}

/** Read the message text of a thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/* jscpd:ignore-end */

/** Whether a value is a non-array object record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a value is Python-truthy. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Current local timestamp formatted as `YYYY-MM-DD HH:MM:SS`. */
function now(): string {
  const date = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** Whether a path exists as a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or inaccessible paths are not files.
    return false
  }
}

/** Read a text file with universal newline normalization. */
function readTextFile(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n?/g, '\n')
}

/** Read and parse JSON, or return null when the file is absent. */
function loadJson(path: string): unknown {
  if (!isFile(path)) return null
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  return parsed
}

/** Read a field with a Python `dict.get(key, default)` fallback for missing keys. */
function getDefault(record: Record<string, unknown>, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/** Convert a JSON value to display text. */
function textValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return String(value)
  if (value === null || value === undefined) return ''
  return JSON.stringify(value)
}

/** Read an item's string identifier. */
function itemId(record: Record<string, unknown>): string {
  return textValue(record['id'])
}

/** Render one item's rationale with table-pipe escaping. */
function itemRationale(item: Record<string, unknown>): string {
  return textValue(getDefault(item, 'rationale', '')).replaceAll('|', '／')
}

/** Extract usable item records from a ledger. */
function ledgerItems(ledger: Record<string, unknown>): Record<string, unknown>[] {
  const items = ledger['items']
  if (!Array.isArray(items)) return []
  return items.filter(isRecord)
}

/** Write JSON atomically through a sibling `.tmp` file. */
function saveAtomicJson(pathDisplay: string, value: unknown, cwd: string): void {
  const target = resolve(cwd, pathDisplay)
  mkdirSync(dirname(target), { recursive: true })
  const temporary = `${target}.tmp`
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  renameSync(temporary, target)
}

/** Write text atomically through a sibling `.tmp` file. */
function saveTextAt(target: string, text: string): void {
  mkdirSync(dirname(target), { recursive: true })
  const temporary = `${target}.tmp`
  writeFileSync(temporary, text, 'utf8')
  renameSync(temporary, target)
}

/** Infer the track from a document filename, failing on invalid names. */
function trackOf(doc: string): string {
  const match = DOC_RE.exec(basename(doc))
  if (match === null) {
    throw new AbortError(2, `隐性文档文件名须为 <mcu|mpu>-implicit-swr_srs.md：${doc}`)
  }
  return match[1] ?? ''
}

/** Resolve the ledger path from `--ledger`, `--track`, or `--doc`. */
function resolveLedger(args: Args): string {
  if (args.ledger !== undefined && args.ledger !== '') return args.ledger
  const track = args.track !== undefined
    ? args.track
    : args.doc !== undefined && args.doc !== ''
      ? trackOf(args.doc)
      : undefined
  if (track === undefined || track === '') {
    throw new AbortError(2, '需要 --ledger、--track 或 --doc 之一')
  }
  return `project/inputs/extracted/swe-arch/${track}/implicit-coverage.json`
}

/** Parse the implicit-requirement document. */
function parseDoc(doc: string, cwd: string): {
  items: ParseItem[]
  declared: Record<string, number>
  lines: string[]
} {
  const text = readTextFile(resolve(cwd, doc))
  const lines = splitLines(text)
  let domain: string | null = null
  const declared: Record<string, number> = {}
  const items: ParseItem[] = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const header = HDR_RE.exec(line)
    if (header !== null) {
      domain = `${header[1] ?? ''} ${header[2] ?? ''}`
      declared[domain] = Number.parseInt(header[3] ?? '0', 10)
      continue
    }
    const item = ITEM_RE.exec(line)
    if (item !== null && domain !== null) {
      items.push({
        id: item[1] ?? '',
        domain,
        title: (item[2] ?? '').trim(),
        source_line: index + 1,
      })
    }
  }
  return { items, declared, lines }
}

/** Load the module catalog from the SWR mapping file. */
function loadCatalog(mapping: string, cwd: string): Map<string, Record<string, unknown>> {
  const data = loadJson(resolve(cwd, mapping))
  if (data === null) throw new AbortError(2, `映射文件不存在：${mapping}`)
  const cat = isRecord(data) ? data['module_catalog'] : undefined
  const entries: unknown[] = isRecord(cat) ? Object.values(cat) : Array.isArray(cat) ? cat : []
  const out = new Map<string, Record<string, unknown>>()
  for (const entry of entries) {
    if (!isRecord(entry)) continue
    const id = entry['id']
    if (pyTruthy(id)) out.set(String(id), entry)
  }
  return out
}

/** Load the ledger, failing when it is absent. */
function requireLedger(pathDisplay: string, cwd: string): Record<string, unknown> {
  const ledger = loadJson(resolve(cwd, pathDisplay))
  if (ledger === null) {
    throw new AbortError(2, `承载台账不存在：${pathDisplay}（先运行 build）`)
  }
  if (!isRecord(ledger)) throw new AbortError(2, `承载台账格式非法：${pathDisplay}`)
  return ledger
}

/** Count ledger item statuses. */
function countStatus(items: readonly Record<string, unknown>[]): StatusCounts {
  const counts: StatusCounts = { assigned: 0, proposal: 0, unassigned: 0, stale: 0 }
  for (const item of items) {
    if (item['status'] === 'stale') counts.stale += 1
    else if (item['carrier'] === null || item['carrier'] === undefined) counts.unassigned += 1
    else if (item['carrier_kind'] === 'proposal') counts.proposal += 1
    else counts.assigned += 1
  }
  return counts
}

/** Build the ledger from the implicit-requirement document. */
function cmdBuild(args: Args, cwd: string): ScriptResult {
  if (args.doc === undefined || args.doc === '') throw new AbortError(2, 'build 需要 --doc')
  const { items, declared } = parseDoc(args.doc, cwd)
  const track = trackOf(args.doc)
  const ledgerPath = resolveLedger(args)
  const mismatch = Object.entries(declared)
    .map(([domain, total]) => ({
      domain,
      declared: total,
      parsed: items.filter(item => item.domain === domain).length,
    }))
    .filter(entry => entry.declared !== entry.parsed)
  if (mismatch.length > 0) {
    const payload = { status: 'fail', error: '声明条数与解析条数不一致', mismatch }
    return { exitCode: 1, output: JSON.stringify(payload, null, 2), data: payload }
  }

  const previousRaw = loadJson(resolve(cwd, ledgerPath)) ?? {}
  const previous = isRecord(previousRaw) ? previousRaw : {}
  const previousItems = Array.isArray(previous['items']) ? previous['items'] : []
  const previousById = new Map<string, Record<string, unknown>>()
  for (const item of previousItems) {
    if (isRecord(item)) previousById.set(itemId(item), item)
  }

  const outItems: Record<string, unknown>[] = []
  for (const item of items) {
    const record: Record<string, unknown> = {
      id: item.id,
      domain: item.domain,
      title: item.title,
      source_line: item.source_line,
      carrier: null,
      carrier_kind: null,
      rationale: '',
      status: 'unassigned',
    }
    const old = previousById.get(item.id)
    if (old !== undefined && pyTruthy(old['carrier'])) {
      record['carrier'] = old['carrier']
      const oldCarrierKind = old['carrier_kind']
      record['carrier_kind'] = oldCarrierKind === undefined ? null : oldCarrierKind
      record['rationale'] = getDefault(old, 'rationale', '')
      record['status'] = getDefault(old, 'status', 'assigned')
      if (old['title'] !== item.title) record['status'] = 'stale'
    }
    outItems.push(record)
  }

  const idsNow = new Set(items.map(item => item.id))
  const removed = [...previousById.keys()].filter(id => !idsNow.has(id)).sort()
  const byDomain: Record<string, number> = {}
  for (const item of items) {
    byDomain[item.domain] = (byDomain[item.domain] ?? 0) + 1
  }
  const byDomainReport: Record<string, { declared: number; parsed: number }> = {}
  for (const domain of Object.keys(declared)) {
    byDomainReport[domain] = {
      declared: declared[domain] ?? 0,
      parsed: byDomain[domain] ?? 0,
    }
  }
  const ledger = {
    schema: SCHEMA,
    track,
    source: args.doc,
    generated_at: now(),
    declared_total: Object.values(declared).reduce((sum, value) => sum + value, 0),
    parsed_total: items.length,
    by_domain: byDomainReport,
    removed_ids: removed,
    note: 'carrier 由映射步 ⑩ 分配（apply）；stale = 标题已变，承载须复核；proposal = 人工裁决项。',
    items: outItems,
  }
  saveAtomicJson(ledgerPath, ledger, cwd)
  const counts = countStatus(outItems)
  const payload = {
    status: 'pass',
    ledger: ledgerPath,
    total: outItems.length,
    ...counts,
    removed_ids: removed,
  }
  return { exitCode: 0, output: JSON.stringify(payload, null, 2), data: payload }
}

/** Print the mapping module catalog. */
function cmdCatalog(args: Args, cwd: string): ScriptResult {
  if (args.mapping === undefined || args.mapping === '') throw new AbortError(2, 'catalog 需要 --mapping')
  const catalog = loadCatalog(args.mapping, cwd)
  const out = [...catalog.keys()].sort().map((id) => {
    const entry = catalog.get(id) ?? {}
    return {
      id,
      name: getDefault(entry, 'name', ''),
      layer: getDefault(entry, 'layer', ''),
      duty: getDefault(entry, 'duty', ''),
    }
  })
  return { exitCode: 0, output: JSON.stringify(out, null, 2), data: out }
}

/** Print one implicit-requirement excerpt block. */
function cmdExcerpt(args: Args, cwd: string): ScriptResult {
  if (args.doc === undefined || args.doc === '') throw new AbortError(2, 'excerpt 需要 --doc')
  if (args.id === undefined || args.id === '') throw new AbortError(2, 'excerpt 需要 --id')
  const { lines } = parseDoc(args.doc, cwd)
  const start = lines.findIndex(line => line.startsWith(`#### ${args.id}：`))
  if (start === -1) throw new AbortError(1, `文档中找不到 ${args.id}`)
  const block = [lines[start] ?? '']
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('#### ') || line.startsWith('## ') || line.startsWith('# ')) break
    block.push(line)
  }
  const text = block.join('\n').replace(/\s+$/, '')
  return { exitCode: 0, output: text, data: { id: args.id } }
}

/** Apply carrier decisions to the ledger. */
function cmdApply(args: Args, cwd: string): ScriptResult {
  if (args.decisions === undefined || args.decisions === '') throw new AbortError(2, 'apply 需要 --decisions')
  const ledgerPath = resolveLedger(args)
  const ledger = requireLedger(ledgerPath, cwd)
  const decisionsRaw: unknown = JSON.parse(readFileSync(resolve(cwd, args.decisions), 'utf8'))
  if (!Array.isArray(decisionsRaw)) {
    throw new AbortError(2, '决定文件须为 JSON 数组：[{id, carrier, rationale}]')
  }
  const catalog = args.mapping !== undefined && args.mapping !== ''
    ? loadCatalog(args.mapping, cwd)
    : null
  const items = ledgerItems(ledger)
  const byId = new Map<string, Record<string, unknown>>()
  for (const item of items) byId.set(itemId(item), item)

  const errors: Record<string, unknown>[] = []
  const seen = new Map<string, number>()
  for (const decision of decisionsRaw) {
    if (!isRecord(decision)) throw new Error('decision must be an object')
    const idValue = decision['id']
    const id = textValue(idValue)
    const carrierValue = decision['carrier']
    const carrier = typeof carrierValue === 'string' ? carrierValue.trim() : ''
    const rationaleValue = decision['rationale']
    const rationale = typeof rationaleValue === 'string' ? rationaleValue.trim() : ''
    seen.set(id, (seen.get(id) ?? 0) + 1)
    if (!byId.has(id)) {
      errors.push({ id, error: '不在台账' })
      continue
    }
    if (rationale.length === 0) errors.push({ id, error: '缺少 rationale（承载依据）' })
    if (MOD_RE.test(carrier)) {
      if (catalog !== null && !catalog.has(carrier)) {
        errors.push({ id, error: `承载模块 ${carrier} 不在映射模块目录` })
      }
    } else if (!carrier.startsWith('PROPOSAL-')) {
      errors.push({ id, error: `承载 ${pyRepr(carrier)} 非法（须为 MOD-NNN 或 PROPOSAL-*）` })
    }
  }
  for (const [id, count] of seen) {
    if (count > 1) errors.push({ id, error: `同一条目出现 ${count} 次决定` })
  }
  if (errors.length > 0) {
    const payload = { status: 'fail', errors }
    return { exitCode: 1, output: JSON.stringify(payload, null, 2), data: payload }
  }

  for (const decision of decisionsRaw) {
    if (!isRecord(decision)) continue
    const idValue = decision['id']
    const id = textValue(idValue)
    const record = byId.get(id)
    if (record === undefined) continue
    const carrier = textValue(decision['carrier']).trim()
    const kind = MOD_RE.test(carrier) ? 'module' : 'proposal'
    record['carrier'] = carrier
    record['carrier_kind'] = kind
    record['rationale'] = textValue(decision['rationale']).trim()
    record['status'] = kind === 'module' ? 'assigned' : 'proposal'
  }
  ledger['updated_at'] = now()
  saveAtomicJson(resolveLedger(args), ledger, cwd)
  const payload = {
    status: 'pass',
    applied: decisionsRaw.length,
    ...countStatus(items),
  }
  return { exitCode: 0, output: JSON.stringify(payload, null, 2), data: payload }
}

/** Validate ledger/document consistency, carriers, and completeness. */
function cmdValidate(args: Args, cwd: string): ScriptResult {
  const errors: Record<string, unknown>[] = []
  const warnings: Record<string, unknown>[] = []
  const path = resolveLedger(args)
  const ledger = requireLedger(path, cwd)
  const items = ledgerItems(ledger)

  if (args.doc !== undefined && args.doc !== '') {
    const { items: docItems } = parseDoc(args.doc, cwd)
    const docIds = new Set(docItems.map(item => item.id))
    const ledgerIds = new Set(items.map(itemId))
    const equal = docIds.size === ledgerIds.size && [...docIds].every(id => ledgerIds.has(id))
    if (!equal) {
      errors.push({
        error: '台账与文档编号不一致',
        doc_only: [...docIds].filter(id => !ledgerIds.has(id)).sort().slice(0, 10),
        ledger_only: [...ledgerIds].filter(id => !docIds.has(id)).sort().slice(0, 10),
      })
    }
  }
  const catalog = args.mapping !== undefined && args.mapping !== ''
    ? loadCatalog(args.mapping, cwd)
    : null
  const unassigned = items
    .filter(item => item['carrier'] === null || item['carrier'] === undefined)
    .map(itemId)
  const stale = items.filter(item => item['status'] === 'stale').map(itemId)
  for (const item of items) {
    const carrier = item['carrier']
    if (carrier === null || carrier === undefined) continue
    if (typeof carrier !== 'string') continue
    const isModule = MOD_RE.test(carrier)
    if (isModule && catalog !== null && !catalog.has(carrier)) {
      errors.push({ id: itemId(item), error: `承载模块 ${carrier} 不在映射模块目录` })
    }
    if (!isModule && !carrier.startsWith('PROPOSAL-')) {
      errors.push({ id: itemId(item), error: `承载 ${pyRepr(carrier)} 非法` })
    }
  }
  if (args.archDoc !== undefined && args.archDoc !== '') {
    const text = readTextFile(resolve(cwd, args.archDoc))
    for (const item of items) {
      if (!pyTruthy(item['carrier'])) continue
      if (!text.includes(itemId(item))) {
        errors.push({ id: itemId(item), error: '架构文档未落位（缺承载章节或编号）' })
      }
    }
  }
  if (unassigned.length > 0 || stale.length > 0) {
    const message = {
      unassigned: unassigned.length,
      stale: stale.length,
      ids: [...unassigned, ...stale].slice(0, 10),
    }
    if (args.requireComplete === true) errors.push(message)
    else warnings.push(message)
  }
  const status = errors.length > 0 ? 'fail' : 'pass'
  const payload = {
    status,
    ledger: path,
    total: items.length,
    ...countStatus(items),
    errors,
    warnings,
  }
  return {
    exitCode: errors.length > 0 ? 1 : 0,
    output: JSON.stringify(payload, null, 2),
    data: payload,
  }
}

/** Render the carrier chapter and write or print it. */
function cmdRender(args: Args, cwd: string): ScriptResult {
  const ledger = requireLedger(resolveLedger(args), cwd)
  const items = ledgerItems(ledger)
  const catalog = args.mapping !== undefined && args.mapping !== ''
    ? loadCatalog(args.mapping, cwd)
    : new Map<string, Record<string, unknown>>()
  const outLines = [
    '## 隐性需求承载（软件级隐性需求 · 台账 implicit-coverage.json）',
    '',
    '> 每条隐性需求由映射步 ⑩ 分配承载模块（或登记提案）；本章由台账渲染，禁止手改。',
    '',
  ]
  const byModule = new Map<string, Record<string, unknown>[]>()
  const proposals: Record<string, unknown>[] = []
  for (const item of items) {
    const carrier = item['carrier']
    if (carrier === null || carrier === undefined) continue
    if (item['carrier_kind'] === 'proposal') {
      proposals.push(item)
    } else {
      const key = textValue(carrier)
      const bucket = byModule.get(key) ?? []
      bucket.push(item)
      byModule.set(key, bucket)
    }
  }
  outLines.push('| 承载模块 | 模块名 | IMP 编号 | 名称 | 承载依据 |', '|---|---|---|---|---|')
  for (const mod of [...byModule.keys()].sort()) {
    for (const item of byModule.get(mod) ?? []) {
      const entry = catalog.get(mod)
      const nameValue = entry === undefined ? '' : getDefault(entry, 'name', '')
      const name = textValue(nameValue)
      const rationale = itemRationale(item)
      outLines.push(`| ${mod} | ${name} | ${itemId(item)} | ${textValue(item['title'])} | ${rationale} |`)
    }
  }
  outLines.push('', '### 提案承载（待人工裁决）', '')
  if (proposals.length > 0) {
    outLines.push('| 提案 | IMP 编号 | 名称 | 理由 |', '|---|---|---|---|')
    for (const item of proposals) {
      const rationale = itemRationale(item)
      outLines.push(`| ${textValue(item['carrier'])} | ${itemId(item)} | `
        + `${textValue(item['title'])} | ${rationale} |`)
    }
  } else {
    outLines.push('无。')
  }
  outLines.push('')
  const text = outLines.join('\n')
  if (args.into !== undefined && args.into !== '') {
    const arch = args.into
    const archPath = resolve(cwd, arch)
    if (!isFile(archPath)) throw new AbortError(2, `架构文档不存在：${arch}`)
    const block = `${START}\n${text}\n${END}`
    let document = readTextFile(archPath)
    const startIndex = document.indexOf(START)
    const endIndex = document.indexOf(END)
    if (startIndex !== -1 && endIndex !== -1) {
      const head = document.slice(0, startIndex)
      const rest = document.slice(startIndex + START.length)
      const tailEnd = rest.indexOf(END)
      const tail = tailEnd === -1 ? '' : rest.slice(tailEnd + END.length)
      document = head + block + tail
    } else {
      document = `${document.replace(/\n+$/, '')}\n\n${block}\n`
    }
    saveTextAt(archPath, document)
    const payload = { status: 'pass', into: arch, ...countStatus(items) }
    return { exitCode: 0, output: pyJsonDumps(payload), data: payload }
  }
  if (args.out !== undefined && args.out !== '') {
    saveTextAt(resolve(cwd, args.out), text)
    const payload = { status: 'pass', out: args.out, ...countStatus(items) }
    return { exitCode: 0, output: pyJsonDumps(payload), data: payload }
  }
  return { exitCode: 0, output: `${text}\n`, data: { text } }
}

/** List unassigned/stale items chunked by domain. */
function cmdPending(args: Args, cwd: string): ScriptResult {
  const ledger = requireLedger(resolveLedger(args), cwd)
  const items = ledgerItems(ledger)
  const groups = new Map<string, string[]>()
  for (const item of items) {
    if (item['carrier'] !== null && item['carrier'] !== undefined && item['status'] !== 'stale') continue
    const domain = textValue(item['domain'])
    const bucket = groups.get(domain) ?? []
    bucket.push(itemId(item))
    groups.set(domain, bucket)
  }
  const chunkSize = args.chunk ?? 25
  if (chunkSize <= 0) throw new AbortError(2, '--chunk 必须为正整数')
  const chunks: Record<string, unknown>[] = []
  for (const [domain, ids] of groups) {
    const number = domain.split(' ', 1)[0] ?? domain
    for (let offset = 0; offset < ids.length; offset += chunkSize) {
      chunks.push({
        domain,
        domain_no: number.replace(/\./g, '_'),
        chunk: (offset / chunkSize) + 1,
        ids: ids.slice(offset, offset + chunkSize),
      })
    }
  }
  const pending = chunks.reduce((sum, chunk) => {
    const ids = chunk['ids']
    return sum + (Array.isArray(ids) ? ids.length : 0)
  }, 0)
  const payload = { status: 'pass', pending, chunks }
  return { exitCode: 0, output: JSON.stringify(payload, null, 2), data: payload }
}

/** Print the IMP IDs carried by one module when the ledger is complete. */
function cmdOwned(args: Args, cwd: string): ScriptResult {
  if (args.module === undefined || args.module === '') throw new AbortError(2, 'owned 需要 --module')
  const ledger = requireLedger(resolveLedger(args), cwd)
  const items = ledgerItems(ledger)
  const unfinished = items
    .filter(item => item['carrier'] === null || item['carrier'] === undefined || item['status'] === 'stale')
    .map(itemId)
  if (unfinished.length > 0) {
    const payload = {
      status: 'fail',
      module: args.module,
      error: '台账未完整（未分配或 stale），不得派发',
      ids: unfinished.slice(0, 20),
    }
    return { exitCode: 1, output: JSON.stringify(payload, null, 2), data: payload }
  }
  const ids = items
    .filter(item => item['carrier'] === args.module && item['carrier_kind'] === 'module')
    .map(itemId)
  const payload = { status: 'pass', module: args.module, ids }
  return { exitCode: 0, output: JSON.stringify(payload, null, 2), data: payload }
}

/** Read plan frontmatter YAML as a record. */
function readFrontmatter(path: string): Record<string, YamlValue> | null {
  const text = readTextFile(path)
  if (!text.startsWith('---')) return null
  const end = text.indexOf('\n---', 3)
  if (end < 0) return null
  const parsed = parseYamlDocument(text.slice(3, end))
  if (!isYamlRecord(parsed)) return null
  return parsed
}

/** Check that every carrier module's plan covers its IMP entries and no others. */
function cmdCheckPlan(args: Args, cwd: string): ScriptResult {
  if (args.planDir === undefined || args.planDir === '') throw new AbortError(2, 'check-plan 需要 --plan-dir')
  const ledger = requireLedger(resolveLedger(args), cwd)
  const items = ledgerItems(ledger)
  const owned = new Map<string, Set<string>>()
  const carrierOf = new Map<string, string>()
  for (const item of items) {
    const carrier = item['carrier']
    if (typeof carrier !== 'string' || carrier.length === 0) continue
    if (item['carrier_kind'] !== 'module') continue
    const id = itemId(item)
    const bucket = owned.get(carrier) ?? new Set<string>()
    bucket.add(id)
    owned.set(carrier, bucket)
    carrierOf.set(id, carrier)
  }
  const errors: Record<string, unknown>[] = []
  const summary: Record<string, { owned: number; planned: number }> = {}
  const planDir = args.planDir
  const planDirAbs = resolve(cwd, planDir)
  let names: string[] = []
  try {
    names = readdirSync(planDirAbs)
      .filter(name => /^coding-plan-mod-.*\.md$/.test(name))
      .sort()
  } catch (_error) {
    // Missing plan directories have no plan files.
    names = []
  }
  const plannedByModule = new Map<string, Set<string>>()
  for (const name of names) {
    const displayPath = join(planDir, name)
    const frontmatter = readFrontmatter(join(planDirAbs, name))
    if (frontmatter === null || Object.keys(frontmatter).length === 0) {
      errors.push({ file: displayPath, error: '计划无 frontmatter' })
      continue
    }
    const moduleValue = frontmatter['module_id']
    const moduleId = typeof moduleValue === 'string' ? moduleValue : ''
    const planned = new Set<string>()
    const tasks = frontmatter['tasks']
    if (Array.isArray(tasks)) {
      for (const task of tasks) {
        if (!isYamlRecord(task)) continue
        const swrIds = task['swr_ids']
        if (!Array.isArray(swrIds)) continue
        for (const swrId of swrIds) {
          const matches = textValue(swrId).match(ID_PATTERN) ?? []
          for (const match of matches) planned.add(match)
        }
      }
    }
    plannedByModule.set(moduleId, planned)
  }
  const modules = [...new Set([...owned.keys(), ...plannedByModule.keys()])].sort()
  for (const moduleId of modules) {
    const own = owned.get(moduleId) ?? new Set<string>()
    const planned = plannedByModule.get(moduleId)
    if (planned === undefined) {
      errors.push({
        module: moduleId,
        error: `承载 ${own.size} 条隐性需求但无编码计划文件`,
      })
      continue
    }
    const missing = [...own].filter(id => !planned.has(id)).sort()
    if (missing.length > 0) {
      errors.push({
        module: moduleId,
        error: 'C-IMP 未覆盖（承载但未入任何 business_task.swr_ids）',
        ids: missing.slice(0, 20),
      })
    }
    const misplaced = [...planned].filter(id => !own.has(id)).sort()
    if (misplaced.length > 0) {
      const wrong = misplaced.map(id => ({ id, carrier: carrierOf.get(id) ?? null }))
      errors.push({
        module: moduleId,
        error: '归属偏离（计划挂入非承载模块，或台账不存在）',
        ids: wrong.slice(0, 20),
      })
    }
    summary[moduleId] = { owned: own.size, planned: planned.size }
  }
  const payload = {
    status: errors.length > 0 ? 'fail' : 'pass',
    plan_dir: planDir,
    modules: summary,
    errors,
  }
  return {
    exitCode: errors.length > 0 ? 1 : 0,
    output: JSON.stringify(payload, null, 2),
    data: payload,
  }
}

/** Model-facing description of the implicit-coverage ledger tool. */
export const description = 'Manage the software-level implicit requirement carrier ledger: '
  + 'build, catalog, excerpt, apply, validate, render, pending, owned, or check-plan.'

/** Operation parameters mirroring the original `implicit_coverage.py` CLI flags. */
export const parameters = {
  command: {
    type: 'string',
    required: true,
    enum: [
      'build', 'catalog', 'excerpt', 'apply', 'validate',
      'render', 'pending', 'owned', 'check-plan',
    ],
    description: 'Subcommand to execute.',
  },
  ledger: {
    type: 'string',
    description: 'Ledger path (default project/inputs/extracted/swe-arch/<track>/implicit-coverage.json).',
  },
  track: {
    type: 'string',
    enum: ['mcu', 'mpu'],
    description: 'Track used to derive the default ledger path.',
  },
  doc: {
    type: 'string',
    description: 'Implicit requirement document path (used for track/ledger inference).',
  },
  mapping: {
    type: 'string',
    description: 'SWR mapping JSON path for module catalog validation.',
  },
  id: {
    type: 'string',
    description: 'Implicit requirement ID for the `excerpt` subcommand.',
  },
  decisions: {
    type: 'string',
    description: 'Carrier decision JSON file for `apply`.',
  },
  archDoc: {
    type: 'string',
    description: 'Architecture document checked by `validate` (`--arch-doc`).',
  },
  requireComplete: {
    type: 'boolean',
    description: 'Treat unassigned or stale items as failures in `validate`.',
  },
  out: {
    type: 'string',
    description: 'Output path for the rendered chapter (`render --out`).',
  },
  into: {
    type: 'string',
    description: 'Architecture document that receives the rendered block (`render --into`).',
  },
  chunk: {
    type: 'integer',
    default: 25,
    description: 'Maximum pending IDs per chunk (`pending --chunk`).',
  },
  module: {
    type: 'string',
    description: 'Module ID for `owned` (`--module`).',
  },
  planDir: {
    type: 'string',
    description: 'Coding-plan directory scanned by `check-plan` (`--plan-dir`).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Dispatch an implicit-coverage subcommand.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON/text output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  try {
    if (args.command === 'build') return cmdBuild(args, cwd)
    if (args.command === 'catalog') return cmdCatalog(args, cwd)
    if (args.command === 'excerpt') return cmdExcerpt(args, cwd)
    if (args.command === 'apply') return cmdApply(args, cwd)
    if (args.command === 'validate') return cmdValidate(args, cwd)
    if (args.command === 'render') return cmdRender(args, cwd)
    if (args.command === 'pending') return cmdPending(args, cwd)
    if (args.command === 'owned') return cmdOwned(args, cwd)
    return cmdCheckPlan(args, cwd)
  } catch (error) {
    if (error instanceof AbortError) {
      return { exitCode: error.exitCode, output: error.message, data: { error: error.message } }
    }
    return { exitCode: 1, output: errorMessage(error), data: { error: errorMessage(error) } }
  }
}
