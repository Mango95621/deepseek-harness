/**
 * Run the uiue-parse completeness gate and write the uiue state card.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/mg-uiue-complete
 */

import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, type Dirent } from 'node:fs'
import path from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const DEFAULT_ROOT = 'project/inputs/parsed_ui_ue'
const DEFAULT_STATE = 'project/inputs/extracted/uiue/.uiue_state.json'
const STATE_SCHEMA = 'uiue-complete-state/v1'

const PLACEHOLDER_HARD = ['🟨', '待填', '【待补充】', '＜待补充＞', '（待补充）'] as const
const PLACEHOLDER_WARN = ['TBD', '待确认', '？？', 'TODO'] as const

const CELL_LABEL_ONLY_RE = /^\*{0,2}动态（([^）]*)）\*{0,2}$/
const XREF_HINTS = ['见', '同上', '同 ', '参照', '参见'] as const

const FONT_KEYS = ['fontSize', 'fontWeight', 'color', 'fontFamily', 'lineHeight', 'letterSpacing', 'textAlign'] as const
const FONT_SOURCE_MARKERS = ['fontResolvedFrom', 'fontDerived', 'fontDerivedNote', 'fontNote', 'bitmapGlyph'] as const

const UEP_RE = /UE_P[\p{L}\p{N}_-]+/u
const HARD_CLARIFY_RE = /^[\s>　]*答：\s*$|\[D\?|⏳/
const STATUS_CLARIFY_RE = /^[\s>　]*状态：\s*(.*)$/
const ANSWERED_RE = /^answered\b/
const OPEN_RE = /^open\b/
const EVIDENCE_RE = /依据：\s*\S/
const OWNER_RE = /负责人：\s*\S/

const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

const MANUAL_AUTHORITY_WARNING = '权威②（引用：flows/备注跳转）与③（需求：PRD/SW-SRS）未自动化，由编排器 A8 收口对照 flows/备注 与 PRD/SW-SRS 人工/UF 审计'

const STATE_NOTE = 'swe-analysis Step1 Gate 读取 uiue_complete：false 阻断 / true 放行 / 缺失 WARN 降级。本文件唯一生产方 = mg_uiue_complete.py（确定性机检），禁止 AI/人工手写置位。'

type JsonObject = Record<string, unknown>

interface DocRef {
  dom: string
  name: string
}

interface ClarifyRef {
  dom: string
  name: string
  path: string
}

interface CheckResult {
  ok: boolean
  detail: string[]
}

/** Model-facing description. */
export const description = 'Run the uiue-parse completeness gate over ui, ue, and clarification artifacts and write the uiue state card.'

/** Parameters mirroring the original CLI flags. */
export const parameters = {
  root: { type: 'string', description: 'Path to the parsed_ui_ue root, defaulting to project/inputs/parsed_ui_ue.' },
  stateOut: { type: 'string', description: 'Path to write the uiue state card, defaulting to project/inputs/extracted/uiue/.uiue_state.json.' },
  dryRun: { type: 'boolean', description: 'Validate without writing the state card.' },
} as const satisfies ParameterSchemaSpec

/** Validated arguments of the uiue-complete operation. */
export type Args = InferArgs<typeof parameters>

function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asObject(value: unknown): JsonObject {
  return isRecord(value) ? value : {}
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return String(value)
}

function pyStringRepr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  let out = quote
  for (const character of value) {
    if (character === '\\') out += '\\\\'
    else if (character === quote) out += `\\${quote}`
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else out += character
  }
  return out + quote
}

function pyRepr(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(', ')}]`
  if (typeof value === 'string') return pyStringRepr(value)
  return pyStr(value)
}

function compareStr(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function isDir(target: string): boolean {
  try {
    return statSync(target).isDirectory()
  } catch (error) {
    // Missing paths are not directories.
    void error
    return false
  }
}

function isFile(target: string): boolean {
  try {
    return statSync(target).isFile()
  } catch (error) {
    // Missing paths are not files.
    void error
    return false
  }
}

function listDirSorted(dir: string): string[] {
  return readdirSync(dir).sort(compareStr)
}

function walkTree(dir: string, visit: (current: string, files: string[]) => void): void {
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    // os.walk skips unreadable directories; they contribute no entries.
    void error
    return
  }
  visit(dir, entries.filter(entry => entry.isFile()).map(entry => entry.name))
  for (const entry of entries) {
    if (entry.isDirectory()) walkTree(path.join(dir, entry.name), visit)
  }
}

function nowStamp(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
}

function splitLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/)
}

function readText(target: string): string {
  let bytes: Buffer
  try {
    bytes = readFileSync(target)
  } catch (error) {
    // Unreadable or missing files read as empty text, matching the original helper.
    void error
    return ''
  }
  try {
    return UTF8_FATAL.decode(bytes)
  } catch (error) {
    // Non-UTF-8 files fall back to GBK with replacement characters.
    void error
    return new TextDecoder('gbk').decode(bytes)
  }
}

function pairKey(dom: string, name: string): string {
  return `${dom}\u0000${name}`
}

function sortedRefs(refs: Iterable<DocRef>): DocRef[] {
  return [...refs].sort((left, right) => compareStr(left.dom, right.dom) || compareStr(left.name, right.name))
}

function scanUiUe(root: string): { ueDocs: Map<string, DocRef>; uiDirs: Map<string, DocRef> } {
  const ueDocs = new Map<string, DocRef>()
  const uiDirs = new Map<string, DocRef>()
  const ueRoot = path.join(root, 'ue')
  const uiRoot = path.join(root, 'ui')

  if (isDir(ueRoot)) {
    for (const dom of listDirSorted(ueRoot)) {
      const domainPath = path.join(ueRoot, dom)
      if (!isDir(domainPath)) continue
      for (const file of listDirSorted(domainPath)) {
        if (file.endsWith('.md') && !file.startsWith('_')) {
          const name = file.slice(0, -3)
          ueDocs.set(pairKey(dom, name), { dom, name })
        }
      }
    }
  }

  if (isDir(uiRoot)) {
    for (const dom of listDirSorted(uiRoot)) {
      const domainPath = path.join(uiRoot, dom)
      if (!isDir(domainPath) || dom === '_common') continue
      for (const name of listDirSorted(domainPath)) {
        if (isDir(path.join(domainPath, name))) {
          uiDirs.set(pairKey(dom, name), { dom, name })
        }
      }
    }
  }

  return { ueDocs, uiDirs }
}

function scanClarify(root: string): ClarifyRef[] {
  const files: ClarifyRef[] = []
  const clarifyRoot = path.join(root, '澄清')
  if (!isDir(clarifyRoot)) return files
  for (const dom of listDirSorted(clarifyRoot)) {
    const domainPath = path.join(clarifyRoot, dom)
    if (!isDir(domainPath)) continue
    for (const file of listDirSorted(domainPath)) {
      if (file.endsWith('-澄清.md')) {
        files.push({ dom, name: file.slice(0, -'-澄清.md'.length), path: path.join(domainPath, file) })
      }
    }
  }
  return files
}

function checkExistence(
  ueDocs: Map<string, DocRef>,
  uiDirs: Map<string, DocRef>,
  clarify: ClarifyRef[],
): CheckResult {
  const issues: string[] = []
  for (const ref of sortedRefs(ueDocs.values())) {
    if (!uiDirs.has(pairKey(ref.dom, ref.name))) {
      issues.push(`ue/${ref.dom}/${ref.name}.md 无对应 ui/${ref.dom}/${ref.name}/`)
    }
  }
  for (const ref of sortedRefs(uiDirs.values())) {
    if (!ueDocs.has(pairKey(ref.dom, ref.name))) {
      issues.push(`ui/${ref.dom}/${ref.name}/ 无对应 ue/${ref.dom}/${ref.name}.md`)
    }
  }
  for (const ref of clarify) {
    if (!ueDocs.has(pairKey(ref.dom, ref.name))) {
      issues.push(`澄清/${ref.dom}/${ref.name}-澄清.md 无对应 ue/${ref.dom}/${ref.name}.md`)
    }
  }
  return { ok: issues.length === 0, detail: issues }
}

function checkPlaceholders(
  root: string,
  ueDocs: Map<string, DocRef>,
  uiDirs: Map<string, DocRef>,
): { ok: boolean; detail: string[]; warnings: string[] } {
  const hard: string[] = []
  const warns: string[] = []
  const pathGroups = [
    sortedRefs(ueDocs.values()).map(ref => path.join(root, 'ue', ref.dom, `${ref.name}.md`)),
    sortedRefs(uiDirs.values()).map(ref => path.join(root, 'ui', ref.dom, ref.name, `${ref.name}.md`)),
  ]
  for (const group of pathGroups) {
    for (const filePath of [...group].sort(compareStr)) {
      if (!isFile(filePath)) continue
      const text = readText(filePath)
      if (PLACEHOLDER_HARD.some(marker => text.includes(marker))) {
        for (const marker of PLACEHOLDER_HARD) {
          if (text.includes(marker)) {
            hard.push(`${path.relative(root, filePath)} 含骨架占位符「${marker}」`)
          }
        }
      }
      for (const word of PLACEHOLDER_WARN) {
        if (text.includes(word)) {
          warns.push(`${path.relative(root, filePath)} 含待人工确认字样「${word}」`)
          break
        }
      }
    }
  }
  return { ok: hard.length === 0, detail: hard, warnings: warns }
}

function isLabelOnly(cell: string): boolean {
  const match = CELL_LABEL_ONLY_RE.exec(cell)
  if (!match) return false
  const inner = match[1] ?? ''
  return !XREF_HINTS.some(hint => inner.includes(hint))
}

function checkIronRule(root: string, ueDocs: Map<string, DocRef>): CheckResult {
  const issues: string[] = []
  for (const ref of sortedRefs(ueDocs.values())) {
    const filePath = path.join(root, 'ue', ref.dom, `${ref.name}.md`)
    if (!isFile(filePath)) continue
    const lines = splitLines(readText(filePath))
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? ''
      for (const cell of line.split('|')) {
        const trimmed = cell.trim()
        if (isLabelOnly(trimmed)) {
          issues.push(`ue/${ref.dom}/${ref.name}.md L${index + 1} 动态元素仅口径标签、缺显示规则细节：${trimmed}`)
        }
      }
    }
  }
  return { ok: issues.length === 0, detail: issues }
}

function checkUepUnique(root: string, ueDocs: Map<string, DocRef>): CheckResult {
  const ids = new Map<string, string[]>()
  for (const ref of sortedRefs(ueDocs.values())) {
    const filePath = path.join(root, 'ue', ref.dom, `${ref.name}.md`)
    if (!isFile(filePath)) continue
    const match = UEP_RE.exec(readText(filePath).slice(0, 600))
    if (match) {
      const id = match[0] ?? ''
      const label = `ue/${ref.dom}/${ref.name}.md`
      const existing = ids.get(id)
      if (existing) existing.push(label)
      else ids.set(id, [label])
    }
  }
  const duplicates = [...ids.entries()].filter(([, labels]) => labels.length > 1)
  duplicates.sort((left, right) => compareStr(left[0], right[0]))
  const issues = duplicates.map(([id, labels]) => `UE_P id ${id} 不唯一：${labels.join(' / ')}`)
  return { ok: issues.length === 0, detail: issues }
}

function checkClarifyClosed(clarify: ClarifyRef[]): { ok: boolean; blocking: string[]; registered: string[] } {
  const blocking: string[] = []
  const registered: string[] = []
  for (const ref of clarify) {
    const relativePath = path.relative(path.dirname(path.dirname(ref.path)), ref.path)
    const lines = splitLines(readText(ref.path))
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? ''
      const stripped = line.trim()
      if (HARD_CLARIFY_RE.test(line)) {
        blocking.push(`${relativePath} L${index + 1}: ${stripped.slice(0, 70)}`)
        continue
      }
      const match = STATUS_CLARIFY_RE.exec(line)
      if (!match) continue
      const status = (match[1] ?? '').trim()
      if (ANSWERED_RE.test(status)) continue
      const hasEvidence = EVIDENCE_RE.test(status)
      const hasOwner = OWNER_RE.test(status)
      if (OPEN_RE.test(status) && hasEvidence && hasOwner) {
        registered.push(`${relativePath} L${index + 1}: ${stripped.slice(0, 110)}`)
      } else {
        blocking.push(`${relativePath} L${index + 1}: ${stripped.slice(0, 70)}`)
      }
    }
  }
  return { ok: blocking.length === 0, blocking, registered }
}

function checkEmptyFiles(root: string): CheckResult {
  const issues: string[] = []
  for (const sub of ['ue', 'ui']) {
    const base = path.join(root, sub)
    if (!isDir(base)) continue
    walkTree(base, (dirPath, files) => {
      for (const file of files) {
        if (!file.endsWith('.md')) continue
        const fullPath = path.join(dirPath, file)
        if (statSync(fullPath).size === 0) issues.push(path.relative(root, fullPath))
      }
    })
  }
  return { ok: issues.length === 0, detail: issues }
}

function toPosix(value: string): string {
  return value.split(path.sep).join('/')
}

function checkNoCommonDir(root: string): CheckResult {
  const issues: string[] = []
  walkTree(root, (dirPath) => {
    const relativeDir = path.relative(root, dirPath)
    if (!relativeDir) return
    const parts = toPosix(relativeDir).split('/')
    if (parts.includes('_common')) {
      issues.push(toPosix(relativeDir))
    }
  })
  for (const fileName of ['共用元素清单.md', 'element_dedup.json']) {
    walkTree(root, (dirPath, files) => {
      if (!files.includes(fileName)) return
      const relativeDir = toPosix(path.relative(root, dirPath))
      issues.push(relativeDir === '.' || relativeDir === '' ? `./${fileName}` : `${relativeDir}/${fileName}`)
    })
  }
  const unique = [...new Set(issues)].sort(compareStr).slice(0, 50)
  return { ok: issues.length === 0, detail: unique }
}

function checkTextFontComplete(root: string): CheckResult {
  const issues: string[] = []
  const uiRoot = path.join(root, 'ui')
  if (!isDir(uiRoot)) return { ok: true, detail: issues }
  walkTree(uiRoot, (dirPath, files) => {
    if (!files.includes('manifest.json')) return
    const manifestPath = path.join(dirPath, 'manifest.json')
    let manifest: JsonObject
    try {
      manifest = asObject(JSON.parse(readFileSync(manifestPath, 'utf8')))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      issues.push(`${path.relative(root, manifestPath)} 解析失败：${message}`)
      return
    }
    const relativeDir = toPosix(path.relative(root, dirPath))
    for (const elementValue of asArray(manifest.elements)) {
      const element = asObject(elementValue)
      if (pyStr(element.type) !== 'TEXT') continue
      const font = asObject(element.font)
      if (font.bitmapGlyph) continue
      const missing = FONT_KEYS.filter((key) => {
        const value = font[key]
        return value === undefined || value === null || value === '' || value === '待确认'
      })
      if (missing.length === 0) continue
      if (FONT_SOURCE_MARKERS.some(key => font[key])) continue
      issues.push(`${relativeDir} \`${pyStr(element.name)}\` 缺 ${pyRepr(missing)} 且无溯源标记`)
    }
  })
  return { ok: issues.length === 0, detail: issues }
}

/**
 * Run the operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, optional structured data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  try {
    const rootArg = args.root ?? DEFAULT_ROOT
    const stateArg = args.stateOut ?? DEFAULT_STATE
    const rootPath = path.resolve(ctx.cwd, rootArg)

    const { ueDocs, uiDirs } = scanUiUe(rootPath)
    const clarify = scanClarify(rootPath)

    const existence = checkExistence(ueDocs, uiDirs, clarify)
    const placeholders = checkPlaceholders(rootPath, ueDocs, uiDirs)
    const ironRule = checkIronRule(rootPath, ueDocs)
    const uep = checkUepUnique(rootPath, ueDocs)
    const clarifyClosed = checkClarifyClosed(clarify)
    const emptyFiles = checkEmptyFiles(rootPath)
    const noCommon = checkNoCommonDir(rootPath)
    const textFont = checkTextFontComplete(rootPath)

    const checks = {
      existence_ui_ue_clarify_dual: existence,
      placeholder_residue: { ok: placeholders.ok, detail: placeholders.detail },
      dynamic_detail_ironrule: ironRule,
      uep_id_unique: uep,
      clarify_closed: { ok: clarifyClosed.ok, detail: clarifyClosed.blocking },
      empty_files: emptyFiles,
      no_common_dir: noCommon,
      text_font_complete: textFont,
    }
    const complete = Object.values(checks).every(check => check.ok)
    const warnings: string[] = placeholders.warnings.slice(0, 20)
    if (complete) warnings.push(MANUAL_AUTHORITY_WARNING)

    const domains = new Set(sortedRefs(ueDocs.values()).map(ref => ref.dom)).size
    const state = {
      _schema: STATE_SCHEMA,
      _note: STATE_NOTE,
      uiue_complete: complete,
      checked_at: nowStamp(),
      root: rootArg,
      totals: {
        ue_docs: ueDocs.size,
        ui_dirs: uiDirs.size,
        clarify_files: clarify.length,
        domains,
      },
      checks,
      authorities_manual_pending: ['② 引用（flows/屏旁备注跳转）', '③ 需求（PRD/SW-SRS 界面类覆盖）'],
      open_items: clarifyClosed.blocking.slice(0, 30),
      registered_open_items: clarifyClosed.registered,
      warnings: warnings.slice(0, 30),
    }

    if (args.dryRun) {
      lines.push('[dry-run] 不写盘。')
    } else {
      const outPath = path.resolve(ctx.cwd, stateArg)
      mkdirSync(path.dirname(outPath), { recursive: true })
      writeFileSync(outPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
      lines.push(`[mg_uiue_complete] 已写 ${stateArg}`)
    }

    lines.push(
      `[mg_uiue_complete] uiue_complete = ${complete ? 'true' : 'false'}  （ue ${ueDocs.size} / ui ${uiDirs.size} / 澄清 ${clarify.length}）`,
    )
    for (const [key, check] of Object.entries(checks)) {
      const suffix = check.detail.length > 0 ? ` ×${check.detail.length}` : ''
      lines.push(`  ${check.ok ? 'PASS' : 'FAIL'} ${key}${suffix}`)
      for (const detail of check.detail.slice(0, 5)) {
        lines.push(`        ${detail}`)
      }
    }
    for (const warning of warnings.slice(0, 5)) {
      lines.push(`  WARN ${warning}`)
    }
    if (clarifyClosed.registered.length > 0) {
      lines.push(
        `  OPEN(已登记，不阻断) clarify_registered_open ×${clarifyClosed.registered.length}  —— 已登记 依据+负责人 的开放项，清单见状态卡 registered_open_items`,
      )
      for (const detail of clarifyClosed.registered.slice(0, 5)) {
        lines.push(`        ${detail}`)
      }
    }

    return { exitCode: complete ? 0 : 1, output: lines.join('\n'), data: state }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 1, output: [...lines, message].join('\n') }
  }
}
