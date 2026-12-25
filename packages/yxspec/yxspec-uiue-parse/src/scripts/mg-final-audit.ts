/**
 * Audit UIUE artifacts against the live MasterGo ground truth and self-consistency checks.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/mg-final-audit
 */

import { readdirSync, readFileSync, statSync, writeFileSync, type Dirent } from 'node:fs'
import path from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const PROGRAM = 'mg_final_audit.py'
const USAGE = `usage: ${PROGRAM} [-h] --live LIVE --root ROOT --name-map NM
                         [--out OUT]`

const CANVAS_W = 1024
const CANVAS_H = 600
const SCALE = 2
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const ORDER = ['A1', 'A2', 'A3', 'B1', 'B2', 'B3', 'B4', 'B5', 'C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'D', 'D1'] as const
type AuditCategory = (typeof ORDER)[number] | 'OBS'

const CATEGORY_NAMES: Record<AuditCategory, string> = {
  A1: '缺失（现场有/产物无）',
  A2: '冗余（产物有/现场无）',
  A3: '字段不符',
  B1: '同屏 nodeId 重复',
  B2: '串屏',
  B3: '切片文件名重复',
  B4: '孤儿切片',
  B5: 'invisible 与 elements 交叠',
  C1: '坐标/尺寸异常',
  C2: 'TEXT/切片对应错',
  C3: '字体字段非法',
  C4: '效果图问题',
  C5: '切片不可用',
  C6: 'qtCount 恒等式',
  D: '结构缺失',
  D1: 'ui md 行数不符',
  OBS: '观测项（非缺陷，设计如此）',
}

const ZERO_OK: readonly string[] = ['LINE', 'PEN', 'VECTOR']

type JsonObject = Record<string, unknown>

/** Model-facing description. */
export const description = 'Audit UIUE artifacts against the live MasterGo ground truth and self-consistency checks, reporting reconciliation, redundancy, error, and structure findings.'

/** Parameters mirroring the original CLI flags. */
export const parameters = {
  live: { type: 'string', required: true, description: 'Path to live_all.json holding the live MasterGo ground truth.' },
  root: { type: 'string', required: true, description: 'Path to the parsed_ui_ue product root.' },
  nameMap: { type: 'string', required: true, description: 'Path to name_map.json mapping screens to deliverable directories.' },
  out: { type: 'string', description: 'Path to write the Markdown audit report.' },
} as const satisfies ParameterSchemaSpec

/** Validated arguments of the final-audit operation. */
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

function toInt(value: unknown): number {
  if (value === undefined || value === null || value === false || value === '' || value === 0) return 0
  const parsed = Number(value)
  return Number.isFinite(parsed) ? Math.trunc(parsed) : 0
}

function compareStr(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function sortedUnknown(values: Iterable<unknown>): unknown[] {
  return [...values].sort((left, right) => {
    if (typeof left === 'number' && typeof right === 'number') return left - right
    return compareStr(pyStr(left), pyStr(right))
  })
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

function pngDim(target: string): readonly [number, number] | null {
  let data: Buffer
  try {
    data = readFileSync(target)
  } catch (error) {
    // Unreadable files are unparseable, matching the OSError branch.
    void error
    return null
  }
  if (data.length < 8 || !data.subarray(0, 8).equals(PNG_SIGNATURE)) return null
  if (data.length < 24) return null
  return [data.readUInt32BE(16), data.readUInt32BE(20)]
}

/**
 * Run the operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, optional structured data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const missing: string[] = []
  if (typeof args.live !== 'string') missing.push('--live')
  if (typeof args.root !== 'string') missing.push('--root')
  if (typeof args.nameMap !== 'string') missing.push('--name-map')
  if (missing.length > 0) {
    return {
      exitCode: 2,
      output: `${USAGE}\n${PROGRAM}: error: the following arguments are required: ${missing.join(', ')}`,
    }
  }

  const lines: string[] = []
  try {
    const rootPath = path.resolve(ctx.cwd, args.root)
    const live = asObject(JSON.parse(readFileSync(path.resolve(ctx.cwd, args.live), 'utf8')))
    const nameMap = asObject(JSON.parse(readFileSync(path.resolve(ctx.cwd, args.nameMap), 'utf8')))

    const findings = new Map<string, string[]>()
    const observations = new Map<string, number>()

    const addFinding = (category: string, message: string): void => {
      const list = findings.get(category)
      if (list) list.push(message)
      else findings.set(category, [message])
    }
    const findingList = (category: string): string[] => findings.get(category) ?? []
    const findingCount = (category: string): number => findings.get(category)?.length ?? 0
    const bump = (key: string): void => {
      observations.set(key, (observations.get(key) ?? 0) + 1)
    }

    const liveScreens = asArray(live.screens).map(asObject)
    const nameMapScreens = asArray(nameMap.screens)

    const liveById = new Map<unknown, JsonObject>()
    for (const screen of liveScreens) liveById.set(screen.id, screen)
    const liveElementOwner = new Map<string, Set<unknown>>()
    for (const screen of liveScreens) {
      for (const elementValue of asArray(screen.elements)) {
        const element = asObject(elementValue)
        const key = pyStr(element.nodeId)
        let owners = liveElementOwner.get(key)
        if (!owners) {
          owners = new Set()
          liveElementOwner.set(key, owners)
        }
        owners.add(screen.id)
      }
    }

    for (const recordValue of nameMapScreens) {
      const record = asObject(recordValue)
      const screenId = record.screen_nodeId
      const deliverable = pyStr(record.deliverable)
      const domain = record.domain_label ? pyStr(record.domain_label) : pyStr(record.domain_code)
      const screenDir = path.join(rootPath, 'ui', domain, deliverable)
      const manifestPath = path.join(screenDir, 'manifest.json')
      if (!isFile(manifestPath)) {
        addFinding('D', `缺 manifest：ui/${domain}/${deliverable}`)
        continue
      }
      const manifest = asObject(JSON.parse(readFileSync(manifestPath, 'utf8')))
      const elements = asArray(manifest.elements).map(asObject)
      const invisible = asArray(manifest.invisible)
      const timeouts = asArray(manifest.exportTimeout)

      const productElements = new Map<string, JsonObject>()
      for (const element of elements) {
        const nid = pyStr(element.nodeId)
        if (productElements.has(nid)) {
          const previous = productElements.get(nid)
          addFinding('B1', `ui/${domain}/${deliverable} nodeId 重复：${nid}（${pyStr(previous?.name)} / ${pyStr(element.name)}）`)
        }
        productElements.set(nid, element)
      }
      const invisibleIds = new Set<string>()
      for (const item of invisible) invisibleIds.add(pyStr(asObject(item).nodeId))
      for (const item of timeouts) invisibleIds.add(pyStr(asObject(item).nodeId))

      const liveElements = new Map<string, JsonObject>()
      const liveScreen = liveById.get(screenId)
      if (liveScreen) {
        for (const elementValue of asArray(liveScreen.elements)) {
          const element = asObject(elementValue)
          liveElements.set(pyStr(element.nodeId), element)
        }
      } else {
        addFinding('A', `现场无此屏（name_map 的 screen_nodeId 对不上现场）：${deliverable} (${pyStr(screenId)})`)
      }

      // A1 缺失
      for (const [nid, liveElement] of liveElements) {
        if (productElements.has(nid) || invisibleIds.has(nid)) continue
        if (orEmpty(liveElement.name).startsWith('kmqt_')) {
          bump('A1_容错前缀')
          continue
        }
        addFinding('A1', `ui/${domain}/${deliverable} 缺元素 \`${pyStr(liveElement.name)}\` (${pyStr(liveElement.type)}) ${nid}`)
      }

      // A2 冗余
      for (const [nid, productElement] of productElements) {
        if (liveElements.has(nid)) continue
        const owners = liveElementOwner.get(nid)
        if (owners && !owners.has(screenId)) {
          addFinding('A2', `ui/${domain}/${deliverable} 串屏元素 \`${pyStr(productElement.name)}\` ${nid} 实属 ${pyRepr(sortedUnknown(owners))}`)
        } else if (orEmpty(productElement.name).startsWith('kmqt_')) {
          bump('A2_容错前缀')
        } else {
          addFinding('A2', `ui/${domain}/${deliverable} 现场不存在 \`${pyStr(productElement.name)}\` (${pyStr(productElement.type)}) ${nid}`)
        }
      }

      // A3 字段 + B2 串屏
      for (const [nid, productElement] of productElements) {
        const liveElement = liveElements.get(nid)
        if (!liveElement) continue
        for (const field of ['name', 'type', 'x', 'y', 'w', 'h'] as const) {
          const liveValue = liveElement[field] ?? null
          const productValue = productElement[field] ?? null
          if (productValue !== liveValue) {
            addFinding('A3', `ui/${domain}/${deliverable} \`${pyStr(liveElement.name)}\` ${field}: 现场=${pyStr(liveValue)} 产物=${pyStr(productValue)}`)
          }
        }
        if (pyStr(liveElement.type) === 'TEXT' && orEmpty(liveElement.text).trim() !== orEmpty(productElement.text).trim()) {
          addFinding('A3', `ui/${domain}/${deliverable} \`${pyStr(liveElement.name)}\` text: 现场=${pyRepr(liveElement.text ?? null)} 产物=${pyRepr(productElement.text ?? null)}`)
        }
        const owners = liveElementOwner.get(nid)
        if (owners && owners.size > 0 && !owners.has(screenId)) {
          addFinding('B2', `ui/${domain}/${deliverable} \`${pyStr(productElement.name)}\` ${nid} 归属于 ${pyRepr(sortedUnknown(owners))}`)
        }
      }

      // B5 invisible 与 elements 交叠
      for (const [nid, productElement] of productElements) {
        if (invisibleIds.has(nid)) {
          addFinding('B5', `ui/${domain}/${deliverable} \`${pyStr(productElement.name)}\` 同时在 elements 与 invisible`)
        }
      }

      // C1 坐标/尺寸
      for (const element of elements) {
        const x = element.x
        const y = element.y
        const w = element.w
        const h = element.h
        const type = pyStr(element.type)
        const wMissing = w === null || w === undefined
        const hMissing = h === null || h === undefined
        const wn = wMissing ? 0 : Number(w)
        const hn = hMissing ? 0 : Number(h)
        if (wMissing || hMissing || wn < 0 || hn < 0 || (wn === 0 && hn === 0)) {
          addFinding('C1', `ui/${domain}/${deliverable} \`${pyStr(element.name)}\` 尺寸非法 ${pyStr(w)}x${pyStr(h)}`)
        } else if ((wn === 0 || hn === 0) && !ZERO_OK.includes(type)) {
          addFinding('C1', `ui/${domain}/${deliverable} \`${pyStr(element.name)}\`(${type}) 单边为 0：${pyStr(w)}x${pyStr(h)}`)
        } else if (wn === 0 || hn === 0) {
          bump('C1_零高宽直线')
        }
        if (x === null || x === undefined || y === null || y === undefined) {
          addFinding('C1', `ui/${domain}/${deliverable} \`${pyStr(element.name)}\` 缺坐标`)
        } else if (Number(x) < -200 || Number(y) < -200 || Number(x) > CANVAS_W || Number(y) > CANVAS_H) {
          bump('C1_画布外元素')
        }
      }

      // C2 TEXT/切片对应
      for (const element of elements) {
        const isText = pyStr(element.type) === 'TEXT'
        const fileName = orEmpty(element.file)
        if (isText && fileName) {
          addFinding('C2', `ui/${domain}/${deliverable} TEXT \`${pyStr(element.name)}\` 却带切片 ${fileName}`)
        }
        if (!isText && !fileName && !invisibleIds.has(pyStr(element.nodeId))
          && !timeouts.some(timeout => pyStr(asObject(timeout).nodeId) === pyStr(element.nodeId))) {
          addFinding('C2', `ui/${domain}/${deliverable} \`${pyStr(element.name)}\` 非 TEXT 却无切片且未记隐藏/超时`)
        }
      }

      // C3 字体
      for (const element of elements) {
        if (pyStr(element.type) !== 'TEXT') continue
        const font = asObject(element.font)
        const fontSize = font.fontSize
        if (fontSize !== null && fontSize !== undefined) {
          const size = toInt(fontSize)
          if (!(6 <= size && size <= 400)) {
            addFinding('C3', `ui/${domain}/${deliverable} \`${pyStr(element.name)}\` fontSize 异常 ${pyStr(fontSize)}`)
          }
        }
        const color = font.color
        if (color !== null && color !== undefined && !/^#[0-9A-Fa-f]{6}$/.test(pyStr(color))) {
          addFinding('C3', `ui/${domain}/${deliverable} \`${pyStr(element.name)}\` color 形态异常 ${pyRepr(color)}`)
        }
      }

      // C4 效果图
      const heroPath = path.join(screenDir, '效果图.png')
      if (!isFile(heroPath)) {
        addFinding('C4', `ui/${domain}/${deliverable} 缺 效果图.png`)
      } else {
        const dims = pngDim(heroPath)
        if (dims === null) {
          addFinding('C4', `ui/${domain}/${deliverable} 效果图不可解析`)
        } else if (dims[0] !== CANVAS_W || dims[1] !== CANVAS_H) {
          bump('C4_效果图非标准画布')
          if (findingList('OBS').length < 50) {
            addFinding(
              'OBS',
              `ui/${domain}/${deliverable} 效果图 ${dims[0]}x${dims[1]}（标准 ${CANVAS_W}x${CANVAS_H}）→ 该屏 \`qb_\` 节点尺寸偏离标准画布，属设计侧形态`,
            )
          }
        }
      }

      // B3/B4 切片文件
      const imageDir = path.join(screenDir, '图片')
      const imageFiles = isDir(imageDir) ? readdirSync(imageDir).filter(name => !name.startsWith('.')) : []
      const fileNameCounts = new Map<string, number>()
      for (const name of imageFiles) fileNameCounts.set(name, (fileNameCounts.get(name) ?? 0) + 1)
      for (const [name, count] of fileNameCounts) {
        if (count > 1) addFinding('B3', `ui/${domain}/${deliverable} 切片文件名重复：${name}`)
      }
      const referenced = new Set<string>()
      for (const element of elements) {
        if (element.file) referenced.add(pyStr(element.file))
      }
      for (const name of imageFiles) {
        if (!referenced.has(name)) addFinding('B4', `ui/${domain}/${deliverable} 孤儿切片：图片/${name}`)
      }

      // C5 切片尺寸
      for (const element of elements) {
        const fileName = orEmpty(element.file)
        if (!fileName) continue
        const dims = pngDim(path.join(imageDir, fileName))
        if (dims === null || dims[0] === 0 || dims[1] === 0) {
          const dimsRepr = dims === null ? 'None' : `(${dims[0]}, ${dims[1]})`
          addFinding('C5', `ui/${domain}/${deliverable} 切片不可用：${fileName} → ${dimsRepr}`)
          continue
        }
        const expectedWidth = toInt(element.w) * SCALE
        const expectedHeight = toInt(element.h) * SCALE
        if (dims[0] !== expectedWidth || dims[1] !== expectedHeight) {
          bump('C5_渲染边界≠几何外框(合法)')
          if (dims[0] >= expectedWidth && dims[1] >= expectedHeight) bump('C5_中_偏大')
          else bump('C5_中_偏小(矢量紧裁)')
        }
      }

      // C6 恒等式
      const toleratedCount = toInt(manifest.toleratedCount)
      const noSliceCount = invisible.length + timeouts.length
      const expectedQtCount = elements.length - toleratedCount + noSliceCount
      if (toInt(manifest.qtCount) !== expectedQtCount) {
        addFinding(
          'C6',
          `ui/${domain}/${deliverable} qtCount=${pyStr(manifest.qtCount)} ≠ (元素 ${elements.length} − 容错 ${toleratedCount}) + 隐藏+超时 ${noSliceCount} = ${expectedQtCount}`,
        )
      }

      // D1 ui md 元素行数
      const markdownPath = path.join(screenDir, `${deliverable}.md`)
      if (isFile(markdownPath)) {
        let rows = 0
        const markdownLines = readFileSync(markdownPath, 'utf8').split(/\r\n|\r|\n/)
        for (const line of markdownLines) {
          if (line.startsWith('|') && !line.startsWith('| ---') && !line.startsWith('| 名称')) {
            if (/^\|\s*[^|]+\|\s*[A-Z_]+\s*\|/.test(line)) rows += 1
          }
        }
        if (rows !== elements.length) {
          addFinding('D1', `ui/${domain}/${deliverable} ui md 元素行 ${rows} ≠ manifest 元素 ${elements.length}`)
        }
        if (elements.length > 0 && !observations.has('coords_ok')) {
          observations.set('coords_ok', 1)
        }
      }
    }

    // D 结构
    let uiDirCount = 0
    walkTree(path.join(rootPath, 'ui'), (_dir, files) => {
      if (files.includes('manifest.json')) uiDirCount += 1
    })
    let ueDocumentCount = 0
    walkTree(path.join(rootPath, 'ue'), (_dir, files) => {
      ueDocumentCount += files.filter(name => name.endsWith('.md')).length
    })
    let clarifyDocumentCount = 0
    walkTree(path.join(rootPath, '澄清'), (_dir, files) => {
      clarifyDocumentCount += files.filter(name => name.endsWith('.md')).length
    })
    const liveElementTotal = liveScreens.reduce((sum, screen) => sum + asArray(screen.elements).length, 0)

    lines.push(`[结构] 现场屏 ${liveScreens.length} / name_map 屏 ${nameMapScreens.length} / ui 目录 ${uiDirCount} / ue ${ueDocumentCount} / 澄清 ${clarifyDocumentCount}`)
    lines.push(`[结构] 现场元素 ${liveElementTotal}`)
    lines.push('')
    lines.push('【审计结果】')
    let totalProblems = 0
    for (const key of ORDER) {
      const count = findingCount(key)
      totalProblems += count
      const flag = count === 0 ? 'OK  ' : 'FAIL'
      lines.push(`  ${flag} ${key.padEnd(3)} ${CATEGORY_NAMES[key].padEnd(24)} = ${count}`)
    }
    lines.push(`  ---- 硬问题合计 = ${totalProblems}`)
    const observedKeys = [...observations.keys()].filter(key =>
      key.startsWith('C1_') || key.startsWith('C5_') || key.startsWith('C4_') || key.endsWith('容错前缀'))
    if (observedKeys.length > 0) {
      const detail = observedKeys.sort(compareStr).map(key => `${key}=${observations.get(key) ?? 0}`).join('；')
      lines.push(`  （观测项，非缺陷： ${detail} ）`)
    }
    const observationDetails = findingList('OBS')
    if (observationDetails.length > 0) {
      lines.push(`  ---- 观测明细 ${observationDetails.length} 条：`)
      for (const item of observationDetails.slice(0, 10)) {
        lines.push('      ' + item)
      }
    }
    lines.push('')
    for (const key of ORDER) {
      const entries = findingList(key)
      if (entries.length === 0) continue
      lines.push(`--- ${key} ${CATEGORY_NAMES[key]}（${entries.length}）---`)
      for (const item of entries.slice(0, 20)) {
        lines.push('    ' + item)
      }
      if (entries.length > 20) {
        lines.push(`    …另有 ${entries.length - 20} 条`)
      }
      lines.push('')
    }

    if (args.out) {
      const report: string[] = [
        '# UIUE 产物最终审计报告（对 MasterGo 现场真值）',
        '',
        `- 现场屏 **${liveScreens.length}** / name_map 屏 **${nameMapScreens.length}** / ui 目录 **${uiDirCount}** / ue **${ueDocumentCount}** / 澄清 **${clarifyDocumentCount}**`,
        `- **硬问题合计 ${totalProblems}**`,
        '',
        '| 类别 | 条数 | 说明 |',
        '|---|---|---|',
      ]
      for (const key of ORDER) {
        report.push(`| ${key} | ${findingCount(key)} | ${CATEGORY_NAMES[key]} |`)
      }
      report.push('')
      for (const key of ORDER) {
        const entries = findingList(key)
        if (entries.length === 0) continue
        report.push(`## ${key} ${CATEGORY_NAMES[key]}（${entries.length}）`)
        report.push('')
        for (const item of entries.slice(0, 500)) report.push(`- ${item}`)
        report.push('')
      }
      writeFileSync(path.resolve(ctx.cwd, args.out), `${report.join('\n')}\n`, 'utf8')
      lines.push(`报告已写 ${args.out}`)
    }

    const sections: Record<string, number> = {}
    for (const key of ORDER) sections[key] = findingCount(key)

    return {
      exitCode: totalProblems ? 1 : 0,
      output: lines.join('\n'),
      data: {
        hard_problems: totalProblems,
        sections,
        observations: Object.fromEntries(observations),
        ui_dirs: uiDirCount,
        ue_docs: ueDocumentCount,
        clarify_docs: clarifyDocumentCount,
      },
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 1, output: [...lines, message].join('\n') }
  }
}
