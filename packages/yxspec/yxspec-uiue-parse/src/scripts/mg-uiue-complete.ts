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
const DEFAULT_FRAGMENTS = 'project/traceability/uiue-parse/ue-fragments.json'
const UE_SECTIONS = ['## 一、界面分区', '## 二、可见元素', '## 三、显示条件', '## 四、用户操作', '## 五、界面跳转'] as const
const UE_LEGACY = ['## 七、溯源', '## 八、元素动态与状态说明', '## 待确认'] as const
const STATE_SCHEMA = 'uiue-complete-state/v1'

const PLACEHOLDER_HARD = ['🟨', '待填', '【待补充】', '＜待补充＞', '（待补充）'] as const
const PLACEHOLDER_WARN = ['TBD', '待确认', '？？', 'TODO'] as const

const CELL_LABEL_ONLY_RE = /^\*{0,2}动态（([^）]*)）\*{0,2}$/
const XREF_HINTS = ['见', '同上', '同 ', '参照', '参见'] as const

const FONT_KEYS = ['fontSize', 'fontWeight', 'color', 'fontFamily', 'lineHeight', 'letterSpacing', 'textAlign'] as const
const FONT_SOURCE_MARKERS = ['fontResolvedFrom', 'fontDerived', 'fontDerivedNote', 'fontNote', 'bitmapGlyph'] as const

const UEP_RE = /UE_P[\p{L}\p{N}_-]+/u

const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

const MANUAL_AUTHORITY_WARNING = '权威②（引用：flows/备注跳转）与③（需求：PRD/SW-SRS）未自动化，由编排器 A8 收口对照 flows/备注 与 PRD/SW-SRS 人工/UF 审计'

const STATE_NOTE = 'swe-analysis Step1 Gate 读取 uiue_complete：false 阻断 / true 放行 / 缺失 WARN 降级。本文件唯一生产方 = mg_uiue_complete.py（确定性机检），禁止 AI/人工手写置位。'

type JsonObject = Record<string, unknown>

interface DocRef {
  dom: string
  name: string
}

interface CheckResult {
  ok: boolean
  detail: string[]
}

/** Model-facing description. */
export const description = 'Run the uiue-parse completeness gate over ui and ue artifacts and write the uiue state card.'

/** Parameters mirroring the original CLI flags. */
export const parameters = {
  root: { type: 'string', description: 'Path to the parsed_ui_ue root, defaulting to project/inputs/parsed_ui_ue.' },
  stateOut: { type: 'string', description: 'Path to write the uiue state card, defaulting to project/inputs/extracted/uiue/.uiue_state.json.' },
  fragments: { type: 'string', description: 'Path to ue-fragments.json listing component slice frames, defaulting to project/traceability/uiue-parse/ue-fragments.json.' },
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

function splitOnce(value: string, separator: string): string[] {
  const index = value.indexOf(separator)
  if (index < 0) return [value]
  return [value.slice(0, index), value.slice(index + separator.length)]
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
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
      // Directories starting with `_` hold shared assets, not domains.
      if (!isDir(domainPath) || dom.startsWith('_')) continue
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

function loadFragments(fragmentsPath: string): Map<string, [string, string]> {
  const out = new Map<string, [string, string]>()
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(fragmentsPath, 'utf8'))
  } catch (error) {
    // Missing or malformed fragment registry means no registration.
    void error
    return out
  }
  for (const raw of asArray(asObject(parsed).fragments)) {
    const item = asObject(raw)
    if (!item.screen || !item.host) continue
    const screenParts = splitOnce(pyStr(item.screen), '/')
    const hostParts = splitOnce(pyStr(item.host), '/')
    out.set(JSON.stringify(screenParts), [hostParts[0] ?? '', hostParts[1] ?? ''])
  }
  return out
}

function checkExistence(
  ueDocs: Map<string, DocRef>,
  uiDirs: Map<string, DocRef>,
  fragments: Map<string, [string, string]>,
): CheckResult {
  const issues: string[] = []
  for (const ref of sortedRefs(ueDocs.values())) {
    if (!uiDirs.has(pairKey(ref.dom, ref.name))) {
      issues.push(`ue/${ref.dom}/${ref.name}.md 无对应 ui/${ref.dom}/${ref.name}/`)
    }
    if (fragments.has(JSON.stringify([ref.dom, ref.name]))) {
      issues.push(`ue/${ref.dom}/${ref.name}.md 是已登记组件切片帧，不应单独出 ue（应并入宿主）`)
    }
  }
  for (const ref of sortedRefs(uiDirs.values())) {
    if (ueDocs.has(pairKey(ref.dom, ref.name))) continue
    const host = fragments.get(JSON.stringify([ref.dom, ref.name]))
    if (host === undefined) {
      issues.push(`ui/${ref.dom}/${ref.name}/ 无对应 ue/${ref.dom}/${ref.name}.md（且未登记为组件切片帧）`)
    } else if (!ueDocs.has(pairKey(host[0], host[1]))) {
      issues.push(`组件切片帧 ui/${ref.dom}/${ref.name}/ 的宿主 ue/${host[0]}/${host[1]}.md 不存在`)
    }
  }
  return { ok: issues.length === 0, detail: issues }
}

function checkUeStructure(root: string, ueDocs: Map<string, DocRef>): CheckResult {
  const issues: string[] = []
  for (const ref of sortedRefs(ueDocs.values())) {
    const filePath = path.join(root, 'ue', ref.dom, `${ref.name}.md`)
    const text = readText(filePath)
    const relativePath = `ue/${ref.dom}/${ref.name}.md`
    for (const legacy of UE_LEGACY) {
      if (new RegExp(`^${escapeRegExp(legacy)}\\s*$`, 'm').test(text)) {
        issues.push(`${relativePath} 残留旧结构「${legacy}」`)
      }
    }
    const match = /\*\*同构主屏\*\*：\[[^\]]+\]\(([^)]+)\)/.exec(text)
    if (match) {
      const target = match[1] ?? ''
      if (!isFile(path.normalize(path.join(path.dirname(filePath), target)))) {
        issues.push(`${relativePath} 同构主屏链接目标不存在：${target}`)
      }
      if (!text.includes('## 本屏差异')) {
        issues.push(`${relativePath} 别名文档缺「## 本屏差异」`)
      }
      continue
    }
    const positions = UE_SECTIONS.map(section => text.indexOf(section))
    const missing = UE_SECTIONS.filter((_section, index) => (positions[index] ?? -1) < 0)
    if (missing.length > 0) {
      issues.push(`${relativePath} 缺节 ${missing.map(section => section.slice(3)).join('、')}`)
    } else if (positions.some((position, index) => index > 0 && position < (positions[index - 1] ?? 0))) {
      issues.push(`${relativePath} 章节顺序错乱`)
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
    const fragmentsArg = args.fragments ?? DEFAULT_FRAGMENTS
    const rootPath = path.resolve(ctx.cwd, rootArg)

    const { ueDocs, uiDirs } = scanUiUe(rootPath)
    const fragments = loadFragments(path.resolve(ctx.cwd, fragmentsArg))

    const existence = checkExistence(ueDocs, uiDirs, fragments)
    const ueStructure = checkUeStructure(rootPath, ueDocs)
    const placeholders = checkPlaceholders(rootPath, ueDocs, uiDirs)
    const ironRule = checkIronRule(rootPath, ueDocs)
    const uep = checkUepUnique(rootPath, ueDocs)
    const emptyFiles = checkEmptyFiles(rootPath)
    const noCommon = checkNoCommonDir(rootPath)
    const textFont = checkTextFontComplete(rootPath)

    const checks = {
      existence_ui_ue_dual: existence,
      ue_structure: ueStructure,
      placeholder_residue: { ok: placeholders.ok, detail: placeholders.detail },
      dynamic_detail_ironrule: ironRule,
      uep_id_unique: uep,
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
        fragments: fragments.size,
        domains,
      },
      checks,
      authorities_manual_pending: ['② 引用（flows/屏旁备注跳转）', '③ 需求（PRD/SW-SRS 界面类覆盖）'],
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
      `[mg_uiue_complete] uiue_complete = ${complete ? 'true' : 'false'}  （ue ${ueDocs.size} / ui ${uiDirs.size}（含组件切片帧 ${fragments.size}））`,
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

    return { exitCode: complete ? 0 : 1, output: lines.join('\n'), data: state }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 1, output: [...lines, message].join('\n') }
  }
}
