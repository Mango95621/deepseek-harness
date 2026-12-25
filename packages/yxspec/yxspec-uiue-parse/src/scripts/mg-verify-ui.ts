/**
 * Verify UI artifact manifests against the MasterGo element tree.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/mg-verify-ui
 */

import { readdirSync, readFileSync, statSync, writeFileSync, type Dirent } from 'node:fs'
import path from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const PROGRAM = 'mg_verify_ui.py'
const USAGE = `usage: ${PROGRAM} [-h] --tree TREE --root ROOT [--export EXPORT]
                       [--md MD] [--json JS] [--quiet]`

const FONT_KEYS = ['fontSize', 'fontWeight', 'color', 'fontFamily', 'lineHeight', 'letterSpacing', 'textAlign'] as const
const COORD_TOL = 1
const TOL_PREFIX = ['kmqt_', 'wb_'] as const

type JsonObject = Record<string, unknown>

type ProblemKey =
  | 'missing'
  | 'redundant'
  | 'info'
  | 'file'
  | 'font'
  | 'artifacts'
  | 'screen_unmatched'
  | 'invisible_expected'
  | 'tolerated'
  | 'empty_screen'

const SUMMARY_ORDER: readonly ProblemKey[] = [
  'screen_unmatched', 'missing', 'redundant', 'info', 'file', 'artifacts',
  'invisible_expected', 'tolerated', 'empty_screen', 'font',
]

const SECTION_ORDER: readonly ProblemKey[] = [
  'screen_unmatched', 'missing', 'redundant', 'info', 'file', 'artifacts',
]

const HARD_KEYS: readonly ProblemKey[] = [
  'missing', 'redundant', 'info', 'file', 'artifacts', 'screen_unmatched',
]

const REPORT_DESCRIPTION: Record<ProblemKey, string> = {
  screen_unmatched: '产物有、树无的屏（串屏/臆造）',
  missing: '树有、产物无（漏收）',
  redundant: '产物有、树无（多收）',
  info: '类型/坐标/尺寸/文本不符',
  file: '切片文件对不上（缺文件/孤儿/TEXT 带图）',
  font: 'TEXT 字体字段缺失（非硬错，属待澄清）',
  artifacts: '整屏缺失 / 缺效果图 / 空 manifest',
  invisible_expected: '设计稿隐藏变体（无切片，合理，仅计数）',
  tolerated: '容错前缀元素（kmqt_/wb_ 等设计侧笔误，另计）',
  empty_screen: '无 qt_ 元素的屏（设计侧缺口，需补前缀）',
}

/** Model-facing description. */
export const description = 'Verify UI artifact manifests against the enumerated MasterGo element tree and report missing, redundant, mismatched, file, font, and artifact problems.'

/** Parameters mirroring the original CLI flags. */
export const parameters = {
  tree: { type: 'string', required: true, description: 'Path to prefix_tree.json, the enumerated MasterGo element tree.' },
  root: { type: 'string', required: true, description: 'Path to the parsed_ui_ue product root.' },
  export: { type: 'string', description: 'Path to the A4 export root whose elements.json invisible entries are treated as expected absences.' },
  md: { type: 'string', description: 'Path to write the Markdown report.' },
  json: { type: 'string', description: 'Path to write the JSON report.' },
  quiet: { type: 'boolean', description: 'Suppress summary lines.' },
} as const satisfies ParameterSchemaSpec

/** Validated arguments of the verify-ui operation. */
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

function orEmpty(value: unknown): string {
  if (value === undefined || value === null || value === false || value === 0 || value === '') return ''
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

function numOr0(value: unknown): number {
  if (value === undefined || value === null || value === false || value === '' || value === 0) return 0
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function toInt(value: unknown): number {
  if (value === undefined || value === null || value === false || value === '' || value === 0) return 0
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.trunc(parsed) : 0
}

function compareKeys(left: unknown, right: unknown): number {
  if (typeof left === 'number' && typeof right === 'number') return left - right
  const a = pyStr(left)
  const b = pyStr(right)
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

interface ElemHit {
  screen: JsonObject
  domain: JsonObject
}

function buildElemIndex(tree: JsonObject): {
  emap: Map<string, ElemHit>
  smap: Map<unknown, { screen: JsonObject; domain: JsonObject }>
  dup: string[]
} {
  const emap = new Map<string, ElemHit>()
  const smap = new Map<unknown, { screen: JsonObject; domain: JsonObject }>()
  const dup: string[] = []
  for (const domainValue of asArray(tree.domains)) {
    const domain = asObject(domainValue)
    for (const screenValue of asArray(domain.screens)) {
      const screen = asObject(screenValue)
      smap.set(screen.nodeId, { screen, domain })
      for (const elementValue of asArray(screen.elements)) {
        const element = asObject(elementValue)
        const nid = orEmpty(element.nodeId)
        if (emap.has(nid)) dup.push(nid)
        emap.set(nid, { screen, domain })
      }
    }
  }
  return { emap, smap, dup }
}

/**
 * Run the operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, optional structured data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const missing: string[] = []
  if (typeof args.tree !== 'string') missing.push('--tree')
  if (typeof args.root !== 'string') missing.push('--root')
  if (missing.length > 0) {
    return {
      exitCode: 2,
      output: `${USAGE}\n${PROGRAM}: error: the following arguments are required: ${missing.join(', ')}`,
    }
  }

  const lines: string[] = []
  try {
    const treePath = path.resolve(ctx.cwd, args.tree)
    const rootPath = path.resolve(ctx.cwd, args.root)
    const tree = asObject(JSON.parse(readFileSync(treePath, 'utf8')))
    const { emap, smap, dup } = buildElemIndex(tree)

    const invisibleIds = new Set<string>()
    if (args.export) {
      const exportPath = path.resolve(ctx.cwd, args.export)
      if (isDir(exportPath)) {
        for (const entry of readdirSync(exportPath)) {
          const elementsPath = path.join(exportPath, entry, 'elements.json')
          if (!isFile(elementsPath)) continue
          try {
            const parsed = asObject(JSON.parse(readFileSync(elementsPath, 'utf8')))
            for (const item of asArray(parsed.invisible)) {
              invisibleIds.add(pyStr(asObject(item).nodeId))
            }
          } catch (error) {
            // Unreadable export files are ignored, matching the original script.
            void error
          }
        }
      }
    }

    const manifests: string[] = []
    walkTree(path.join(rootPath, 'ui'), (dir, files) => {
      if (files.includes('manifest.json')) manifests.push(path.join(dir, 'manifest.json'))
    })
    manifests.sort()

    const problems: Record<ProblemKey, string[]> = {
      missing: [],
      redundant: [],
      info: [],
      file: [],
      font: [],
      artifacts: [],
      screen_unmatched: [],
      invisible_expected: [],
      tolerated: [],
      empty_screen: [],
    }
    const coveredTreeScreens = new Set<unknown>()
    let treeElemsTotal = 0
    let productElemsTotal = 0
    let textCount = 0
    let emptyManifests = 0

    for (const manifestPath of manifests) {
      const screenDir = path.dirname(manifestPath)
      const relativeDir = path.relative(rootPath, screenDir).split(path.sep).join('/')
      let manifest: JsonObject
      try {
        manifest = asObject(JSON.parse(readFileSync(manifestPath, 'utf8')))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        problems.info.push(`${relativeDir} manifest 解析失败：${message}`)
        continue
      }

      const productElements = new Map<string, JsonObject>()
      for (const elementValue of asArray(manifest.elements)) {
        const element = asObject(elementValue)
        productElements.set(pyStr(element.nodeId), element)
      }
      productElemsTotal += productElements.size
      if (productElements.size === 0) emptyManifests += 1

      const vote = new Map<unknown, number>()
      for (const nid of productElements.keys()) {
        const hit = emap.get(nid)
        if (hit) {
          const key = hit.screen.nodeId
          vote.set(key, (vote.get(key) ?? 0) + 1)
        }
      }
      if (vote.size === 0) {
        if (productElements.size > 0) {
          problems.screen_unmatched.push(
            `${relativeDir} 共 ${productElements.size} 个元素 nodeId 在元素树中全部找不到 → 整屏不匹配（疑似串屏/臆造/旧轮残留）`,
          )
        }
        continue
      }

      let screenOwner: unknown = undefined
      let bestVotes = -1
      for (const [key, votes] of vote) {
        if (votes > bestVotes) {
          screenOwner = key
          bestVotes = votes
        }
      }
      const owner = smap.get(screenOwner)
      if (!owner) continue
      const treeScreen = owner.screen
      coveredTreeScreens.add(screenOwner)

      const treeElements = new Map<string, JsonObject>()
      for (const elementValue of asArray(treeScreen.elements)) {
        const element = asObject(elementValue)
        treeElements.set(pyStr(element.nodeId), element)
      }
      treeElemsTotal += treeElements.size

      for (const [nid, element] of productElements) {
        const hit = emap.get(nid)
        if (hit && hit.screen.nodeId !== screenOwner) {
          problems.redundant.push(
            `${relativeDir} 元素 \`${pyStr(element.name)}\` nodeId=${nid} 实属屏 \`${pyStr(hit.screen.name)}\`（域 ${pyStr(hit.domain.name)}）→ 串屏`,
          )
        }
      }

      for (const [nid, element] of treeElements) {
        if (productElements.has(nid)) continue
        if (invisibleIds.has(nid)) {
          problems.invisible_expected.push(`${relativeDir} \`${pyStr(element.name)}\`（设计稿隐藏变体，无切片）`)
        } else if (TOL_PREFIX.some(prefix => orEmpty(element.name).startsWith(prefix))) {
          problems.tolerated.push(`${relativeDir} \`${pyStr(element.name)}\`（容错前缀元素）`)
        } else {
          problems.missing.push(
            `${relativeDir}（树屏 \`${pyStr(treeScreen.name)}\`）缺元素 \`${pyStr(element.name)}\` (${pyStr(element.type)}) nodeId=${nid}`,
          )
        }
      }

      for (const [nid, element] of productElements) {
        if (!emap.has(nid)) {
          problems.redundant.push(
            `${relativeDir} 多元素 \`${pyStr(element.name)}\` (${pyStr(element.type)}) nodeId=${nid}（树中不存在）`,
          )
        }
      }

      const screenX = numOr0(treeScreen.x)
      const screenY = numOr0(treeScreen.y)
      for (const [nid, treeElement] of treeElements) {
        const productElement = productElements.get(nid)
        if (!productElement) continue
        if (pyStr(treeElement.type) !== pyStr(productElement.type)) {
          problems.info.push(
            `${relativeDir} \`${pyStr(treeElement.name)}\` 类型不符：树=${pyStr(treeElement.type)} 产物=${pyStr(productElement.type)}`,
          )
        }
        const expectedX = numOr0(treeElement.x) - screenX
        const expectedY = numOr0(treeElement.y) - screenY
        const fields: Array<[string, unknown]> = [['x', expectedX], ['y', expectedY], ['w', treeElement.w], ['h', treeElement.h]]
        for (const [field, expected] of fields) {
          const actual = productElement[field]
          const actualNumber = actual === null || actual === undefined ? Number.NaN : Number(actual)
          if (actual === null || actual === undefined || !Number.isFinite(actualNumber)
            || Math.abs(actualNumber - numOr0(expected)) > COORD_TOL) {
            problems.info.push(
              `${relativeDir} \`${pyStr(treeElement.name)}\` ${field} 不符：树=${pyStr(expected)} 产物=${pyStr(actual)}`,
            )
          }
        }
        if (pyStr(treeElement.type) === 'TEXT') {
          textCount += 1
          const treeText = orEmpty(treeElement.text).trim()
          const productText = orEmpty(productElement.text).trim()
          if (treeText !== productText) {
            problems.info.push(
              `${relativeDir} \`${pyStr(treeElement.name)}\` 文本不符：树=${pyRepr(treeText)} 产物=${pyRepr(productText)}`,
            )
          }
          const font = asObject(productElement.font)
          if (!font.bitmapGlyph) {
            const missingFont = FONT_KEYS.filter((key) => {
              const value = font[key]
              return value === undefined || value === null || value === '' || value === '待确认'
            })
            if (missingFont.length > 0) {
              problems.font.push(
                `${relativeDir} \`${pyStr(treeElement.name)}\` 缺字体字段 ${pyRepr(missingFont)}`,
              )
            }
          }
        }
      }

      const imageDir = path.join(screenDir, '图片')
      const onDisk = new Set(isDir(imageDir) ? readdirSync(imageDir).filter(name => !name.startsWith('.')) : [])
      const referenced = new Set<string>()
      for (const productElement of productElements.values()) {
        const isText = pyStr(productElement.type) === 'TEXT'
        const fileName = orEmpty(productElement.file)
        if (isText) {
          if (fileName) {
            problems.file.push(`${relativeDir} TEXT \`${pyStr(productElement.name)}\` 不应带切片，却写 file=${fileName}`)
          }
          continue
        }
        if (!fileName) {
          problems.file.push(`${relativeDir} \`${pyStr(productElement.name)}\` 非 TEXT 却无切片文件名`)
          continue
        }
        referenced.add(fileName)
        if (!onDisk.has(fileName)) {
          problems.file.push(`${relativeDir} 切片文件缺失：图片/${fileName}`)
        }
      }
      const orphans = [...onDisk].filter(name => !referenced.has(name)).sort()
      for (const orphan of orphans) {
        problems.file.push(`${relativeDir} 切片未被 manifest 引用（疑似孤儿）：图片/${orphan}`)
      }

      const heroPath = path.join(screenDir, '效果图.png')
      if (!isFile(heroPath)) {
        problems.artifacts.push(`${relativeDir} 缺 效果图.png`)
      }

      const qtCount = manifest.qtCount
      if (qtCount !== null && qtCount !== undefined) {
        const toleratedCount = toInt(manifest.toleratedCount)
        const invisibleCount = asArray(manifest.invisible).length
        const expected = productElements.size - toleratedCount + invisibleCount
        if (toInt(qtCount) !== expected) {
          problems.info.push(
            `${relativeDir} manifest.qtCount=${pyStr(qtCount)} ≠ (元素 ${productElements.size} − 容错 ${toleratedCount}) + 隐藏 ${invisibleCount} = ${expected}（恒等式不成立）`,
          )
        }
      }
    }

    const sortedScreens = [...smap.entries()].sort((left, right) => compareKeys(left[0], right[0]))
    for (const [nid, { screen, domain }] of sortedScreens) {
      if (coveredTreeScreens.has(nid)) continue
      const elementCount = asArray(screen.elements).length
      if (elementCount === 0) {
        problems.empty_screen.push(
          `屏 \`${pyStr(screen.name)}\`（域 ${pyStr(domain.name)}，nodeId=${pyStr(nid)}）**无 \`qt_\` 元素** → 设计侧缺口：需补 \`qt_\` 前缀标注`,
        )
      } else {
        problems.artifacts.push(
          `屏 \`${pyStr(screen.name)}\` nodeId=${pyStr(nid)}（域 ${pyStr(domain.name)}，${elementCount} 元素）在产物中无对应 manifest → 整屏缺失`,
        )
      }
    }

    const duplicateCounts = new Map<string, number>()
    for (const nid of dup) duplicateCounts.set(nid, (duplicateCounts.get(nid) ?? 0) + 1)
    for (const nid of [...duplicateCounts.keys()].sort()) {
      problems.redundant.push(`元素树内 nodeId 重复收录：${nid}（${duplicateCounts.get(nid) ?? 0} 次）`)
    }

    const hard = HARD_KEYS.reduce((sum, key) => sum + problems[key].length, 0)

    if (!args.quiet) {
      lines.push(`[mg_verify_ui] 产物屏数=${manifests.length}（其中空 manifest ${emptyManifests}）  树屏数=${smap.size}`)
      lines.push(`[mg_verify_ui] 树元素合计=${treeElemsTotal}  产物元素合计=${productElemsTotal}  TEXT=${textCount}`)
      for (const key of SUMMARY_ORDER) {
        lines.push(`[mg_verify_ui] ${key.padEnd(18)} = ${problems[key].length}`)
      }
      lines.push(`[mg_verify_ui] 硬问题合计 = ${hard}`)
    }

    if (args.md) {
      const report: string[] = ['# UI 产物 ↔ MasterGo 元素树 复验报告', '']
      report.push(`- 产物屏数 **${manifests.length}**（空 manifest **${emptyManifests}**） / 元素树屏数 **${smap.size}**`)
      report.push(`- 树元素合计 **${treeElemsTotal}** / 产物元素合计 **${productElemsTotal}** / TEXT **${textCount}**`)
      report.push(`- **硬问题合计 ${hard}**`)
      report.push('')
      report.push('| 类别 | 条数 | 说明 |')
      report.push('|---|---|---|')
      for (const key of SUMMARY_ORDER) {
        report.push(`| ${key} | ${problems[key].length} | ${REPORT_DESCRIPTION[key]} |`)
      }
      report.push('')
      for (const key of SECTION_ORDER) {
        const entries = problems[key]
        if (entries.length === 0) continue
        report.push(`## ${key}（${entries.length}）`)
        report.push('')
        for (const entry of entries.slice(0, 500)) report.push(`- ${entry}`)
        if (entries.length > 500) {
          report.push(`- …（另有 ${entries.length - 500} 条，见 JSON）`)
        }
        report.push('')
      }
      writeFileSync(path.resolve(ctx.cwd, args.md), `${report.join('\n')}\n`, 'utf8')
    }

    const payload = {
      totals: {
        product_screens: manifests.length,
        empty_manifests: emptyManifests,
        tree_screens: smap.size,
        tree_elems: treeElemsTotal,
        product_elems: productElemsTotal,
        text_elems: textCount,
        hard_problems: hard,
      },
      problems,
    }

    if (args.json) {
      writeFileSync(path.resolve(ctx.cwd, args.json), JSON.stringify(payload, null, 2), 'utf8')
    }

    return { exitCode: hard ? 1 : 0, output: lines.join('\n'), data: payload }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 1, output: [...lines, message].join('\n') }
  }
}
