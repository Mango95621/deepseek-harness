/**
 * Generate per-domain overview documents and strip domain-level remarks from manifests.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/mg-domain-doc
 */

import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const DEFAULT_ROOT = 'project/inputs/parsed_ui_ue'
const COL_TOL = 700.0
const ANNO_SOURCE = '【\\s*(\\d{1,2})\\s*[-－]\\s*(\\d{1,2})\\s*】'
const ANNO_START_RE = new RegExp(`^${ANNO_SOURCE}`)
const ANNO_LABEL_RE = /^【\s*\d{1,2}\s*[-－]\s*\d{1,2}\s*】/
const USAGE = 'usage: mg_domain_doc.py [-h] --tree TREE --name-map NM [--root ROOT] [--apply]'

/** Model-facing description of the domain document operation. */
export const description = 'Generate per-domain overview documents and strip domain-level remarks from manifests.'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  tree: {
    type: 'string',
    required: true,
    description: 'Path to the prefix_tree.json describing domains, screens, and annotations.',
  },
  nameMap: {
    type: 'string',
    required: true,
    description: 'Path to name_map.json with deliverable names and annotations.',
  },
  root: {
    type: 'string',
    description: `UIUE artifact root (default: ${DEFAULT_ROOT}).`,
  },
  apply: {
    type: 'boolean',
    description: 'When true, write documents, update manifests, and append jump rows to UE files.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** A JSON object record. */
type Rec = Record<string, unknown>

/** A screen or note item used to derive geometric flows. */
type FlowItem =
  | { y: number; x: number; kind: 'screen'; screen: Rec }
  | { y: number; x: number; kind: 'note'; text: string }

/** A flow edge with the notes between its source and target screens. */
type FlowEdge = [Rec, Rec, string[]]

/** Whether a JSON value is a plain object record. */
function isRecord(value: unknown): value is Rec {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Collect object records from an array-valued field. */
function recordsField(value: unknown): Rec[] {
  if (!Array.isArray(value)) return []
  const records: Rec[] = []
  for (const item of value) {
    if (isRecord(item)) records.push(item)
  }
  return records
}

/** Python truthiness for JSON values. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Python's str() for JSON values. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  return String(value)
}

/** Python's str(value or ""). */
function pyStrOrEmpty(value: unknown): string {
  return pyTruthy(value) ? pyStr(value) : ''
}

/** Read a required field from a JSON record. */
function requiredField(record: Rec, key: string): unknown {
  if (!Object.hasOwn(record, key)) throw new Error(`Missing field: ${key}`)
  return record[key]
}

/** Read a required string field from a JSON record. */
function requireString(record: Rec, key: string): string {
  const value = requiredField(record, key)
  if (typeof value !== 'string') throw new Error(`Expected string field: ${key}`)
  return value
}

/** Read a numeric field with a zero default. */
function numberField(record: Rec, key: string): number {
  const value = record[key]
  return typeof value === 'number' ? value : 0
}

/** Normalize a missing node id to null, matching Python's None. */
function normalizeNodeId(value: unknown): unknown {
  return value === undefined ? null : value
}

/** Format an integer with two zero-padded digits. */
function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

/** Remove a leading qb_ or wb_ screen prefix. */
function stripQb(value: unknown): string {
  const text = pyStr(value)
  for (const prefix of ['qb_', 'wb_']) {
    if (text.startsWith(prefix)) return text.slice(prefix.length)
  }
  return text
}

/** Whether a path names an existing file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths count as absent, matching Python's os.path.isfile.
    return false
  }
}

/** Find every 【NN-NN】 reference in text. */
function findAnnoMatches(text: string): RegExpMatchArray[] {
  const matches: RegExpMatchArray[] = []
  for (const match of text.matchAll(new RegExp(ANNO_SOURCE, 'g'))) matches.push(match)
  return matches
}

/** Derive flow edges from the geometric column layout of screens and domain notes. */
function deriveFlow(screens: readonly Rec[], rows: readonly Rec[]): FlowEdge[] {
  const items: FlowItem[] = screens.map(screen => ({
    y: numberField(screen, 'y'),
    x: numberField(screen, 'x'),
    kind: 'screen',
    screen,
  }))
  for (const row of rows) {
    items.push({
      y: numberField(row, 'y'),
      x: numberField(row, 'x'),
      kind: 'note',
      text: pyStrOrEmpty(row.text),
    })
  }
  if (items.length === 0) return []

  const columns: { cx: number; screens: Rec[] }[] = []
  const sortedScreens = [...screens].sort((left, right) => numberField(left, 'x') - numberField(right, 'x'))
  for (const screen of sortedScreens) {
    const cx = numberField(screen, 'x') + numberField(screen, 'w') / 2
    let placed = false
    for (const column of columns) {
      if (Math.abs(column.cx - cx) <= COL_TOL) {
        column.screens.push(screen)
        column.cx = column.screens.reduce(
          (sum, item) => sum + numberField(item, 'x') + numberField(item, 'w') / 2,
          0,
        ) / column.screens.length
        placed = true
        break
      }
    }
    if (!placed) columns.push({ cx, screens: [screen] })
  }

  const edges: FlowEdge[] = []
  for (const column of columns) {
    const centers = column.screens.map(screen => numberField(screen, 'x') + numberField(screen, 'w') / 2)
    const low = Math.min(...centers) - COL_TOL
    const high = Math.max(...centers) + COL_TOL
    const sequence = items.filter(item => item.x >= low && item.x <= high)
    sequence.sort((left, right) => left.y - right.y)
    let previous: Rec | null = null
    let segment: string[] = []
    for (const item of sequence) {
      if (item.kind === 'screen') {
        if (previous !== null && segment.length > 0) edges.push([previous, item.screen, [...segment]])
        previous = item.screen
        segment = []
      } else if (previous !== null && !ANNO_LABEL_RE.test(item.text.trim())) {
        segment.push(item.text)
      }
    }
  }
  return edges
}

/**
 * Run the domain document operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, and no structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  const log = (line: string): void => {
    lines.push(line)
  }

  const missing: string[] = []
  const treeValue: unknown = args.tree
  const nameMapValue: unknown = args.nameMap
  if (treeValue === undefined || treeValue === null) missing.push('--tree')
  if (nameMapValue === undefined || nameMapValue === null) missing.push('--name-map')
  if (missing.length > 0) {
    return {
      exitCode: 2,
      output: `${USAGE}\nmg_domain_doc.py: error: the following arguments are required: ${missing.join(', ')}`,
    }
  }

  try {
    const root = resolve(ctx.cwd, args.root ?? DEFAULT_ROOT)
    const apply = args.apply ?? false

    const treeParsed: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, args.tree), 'utf8'))
    const nameMapParsed: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, args.nameMap), 'utf8'))
    if (!isRecord(nameMapParsed)) throw new Error('Invalid name_map file')

    let annotations: Rec[] = []
    let domains: Rec[] = []
    if (isRecord(treeParsed)) {
      annotations = recordsField(treeParsed.annotations)
      domains = recordsField(treeParsed.domains)
    } else if (Array.isArray(treeParsed)) {
      annotations = recordsField(treeParsed)
      domains = []
    }
    let lookupDomains: Rec[] = isRecord(treeParsed) ? domains : []

    const nameMapScreens = recordsField(nameMapParsed.screens)
    if (domains.length === 0) {
      const grouped = new Map<string, Rec[]>()
      for (const row of nameMapScreens) {
        const rawLabel = Object.hasOwn(row, 'domain_label') ? row.domain_label : ''
        const label = typeof rawLabel === 'string' ? rawLabel : pyStr(rawLabel)
        const group = grouped.get(label)
        if (group) group.push(row)
        else grouped.set(label, [row])
      }
      const rebuilt: Rec[] = []
      for (const [label, group] of grouped) {
        rebuilt.push({
          name: `qa_${label}`,
          nodeId: null,
          screens: group.map(row => ({
            name: Object.hasOwn(row, 'screen_name') ? row.screen_name : '',
            nodeId: row.screen_nodeId === undefined ? null : row.screen_nodeId,
          })),
        })
      }
      domains = rebuilt
      if (!isRecord(treeParsed)) lookupDomains = domains
    }

    const domainLabel = new Map<unknown, string>()
    for (const domain of domains) {
      const rawName = Object.hasOwn(domain, 'name') ? domain.name : ''
      const nameText = pyStr(rawName)
      const label = nameText.startsWith('qa_') ? nameText.slice(3) : nameText
      domainLabel.set(normalizeNodeId(domain.nodeId), label)
    }

    const deliverableOf = new Map<unknown, string>()
    for (const row of nameMapScreens) {
      const key = normalizeNodeId(requiredField(row, 'screen_nodeId'))
      deliverableOf.set(key, requireString(row, 'deliverable'))
    }

    const annoToDeliverable = new Map<string, { domain: string; text: string; deliverable: string }>()
    const codeToDeliverable = new Map<string, string[]>()
    for (const row of nameMapScreens) {
      const anno = pyStrOrEmpty(row.anno).trim()
      if (!anno) continue
      const label = requireString(row, 'domain_label')
      const deliverable = requireString(row, 'deliverable')
      annoToDeliverable.set(`${label}\u0000${anno}`, { domain: label, text: anno, deliverable })
      const match = ANNO_START_RE.exec(anno)
      if (match) {
        const code = `【${pad2(Number(match[1] ?? 0))}-${pad2(Number(match[2] ?? 0))}】`
        const key = `${label}\u0000${code}`
        const existing = codeToDeliverable.get(key)
        if (existing) existing.push(deliverable)
        else codeToDeliverable.set(key, [deliverable])
      }
    }

    const perDomain = new Map<unknown, Rec[]>()
    for (const annotation of annotations) {
      if (annotation.hostLevel !== 'domain') continue
      const key = normalizeNodeId(annotation.hostNodeId)
      const rows = perDomain.get(key)
      if (rows) rows.push(annotation)
      else perDomain.set(key, [annotation])
    }

    let written = 0
    let flowWritten = 0
    let stripped = 0
    const orderedDomains = [...domainLabel.entries()].sort((left, right) =>
      left[1] < right[1] ? -1 : left[1] > right[1] ? 1 : 0,
    )

    for (const [domainNode, label] of orderedDomains) {
      const rows = perDomain.get(domainNode) ?? []
      if (rows.length === 0) continue
      const domainDef = lookupDomains.find(domain => normalizeNodeId(domain.nodeId) === domainNode)
      const screens = domainDef ? recordsField(domainDef.screens) : []
      const domainName = domainDef && Object.hasOwn(domainDef, 'name') ? pyStr(domainDef.name) : ''

      const doc: string[] = [
        `# _大仓说明 · ${label}`,
        '',
        `> 大仓：\`${domainName}\`（\`${pyStr(domainNode)}\`）｜ 小仓 **${screens.length}** 个 ｜ 大仓级备注 **${rows.length}** 条`,
        '> 来源：MasterGo 大仓**直接下一层**的非 `qt_` TEXT（备注文本框）。',
        '> 用途：**跳转关系**供各小仓 UE `§六 界面跳转` 引用；**场景/口径**为本大仓通用说明。',
        '> ⚠ **原文照录，未做语义编造**：`【NN-NN】` 屏引用已解析为当前小仓名；',
        '> 流程分支（`是`/`否`/`等待超过10s后` 之类属哪条边）需 AI/澄清判定。',
        '',
        '## 一、本大仓小仓',
        '',
        '| 小仓 | 节点 id | 元素数 |',
        '|---|---|---|',
      ]
      for (const screen of screens) {
        const deliverable = deliverableOf.get(normalizeNodeId(screen.nodeId)) ?? stripQb(screen.name)
        const elementCount = Array.isArray(screen.elements) ? screen.elements.length : 0
        doc.push(`| ${deliverable} | \`${pyStr(screen.nodeId)}\` | ${elementCount} |`)
      }

      doc.push(
        '',
        '## 二、大仓级备注（原文照录 · 按出现序）',
        '',
        '| # | 备注原文 | 屏引用 `【NN-NN】` | 解析到的当前小仓 |',
        '|---|---|---|---|',
      )
      for (let index = 0; index < rows.length; index++) {
        const annotation = rows[index]
        if (annotation === undefined) continue
        const textRaw = pyStrOrEmpty(annotation.text)
        const text = textRaw.replaceAll('\n', '<br>').replaceAll('|', '/')
        const matches = findAnnoMatches(textRaw)
        const refText = matches.length > 0
          ? matches.map(match => `【${pad2(Number(match[1] ?? 0))}-${pad2(Number(match[2] ?? 0))}】`).join('、')
          : '—'
        const targets: string[] = []
        for (const match of matches) {
          const code = `【${pad2(Number(match[1] ?? 0))}-${pad2(Number(match[2] ?? 0))}】`
          const full = textRaw.slice(match.index ?? 0)
          let hit: string | null = null
          for (const entry of annoToDeliverable.values()) {
            if (entry.domain === label && entry.text.startsWith(code) && full.startsWith(entry.text)) {
              hit = entry.deliverable
              break
            }
          }
          if (!hit) {
            const candidates = codeToDeliverable.get(`${label}\u0000${code}`) ?? []
            if (candidates.length > 1) hit = candidates.join('、')
            else if (candidates.length === 1) hit = candidates[0] ?? null
          }
          if (hit) targets.push(hit)
        }
        const target = [...new Set(targets.filter(item => item.length > 0))].join('、') || '—'
        doc.push(`| ${index + 1} | ${text} | ${refText} | ${target} |`)
      }

      const flow = deriveFlow(screens, rows)
      doc.push(
        '',
        '## 三、跳转流程（由**几何布局**推导：列＝场景/分支，列内两屏之间夹着的备注＝该步条件）',
        '',
        '> 「源屏→目标屏」由几何**确定**（可信）；备注属「跳转条件」还是「元素说明」属语义，',
        '> **照录原文，不编造**，需 AI/澄清判定。以下各条已同步写入**源屏 UE 的 §六 界面跳转**。',
        '',
      )
      if (flow.length > 0) {
        doc.push('| 源小仓 | 目标小仓 | 该段备注（原文） |', '|---|---|---|')
        for (const [source, target, segment] of flow) {
          const sourceName = deliverableOf.get(normalizeNodeId(source.nodeId)) ?? stripQb(source.name)
          const targetName = deliverableOf.get(normalizeNodeId(target.nodeId)) ?? stripQb(target.name)
          const notes = segment.map(note => note.replaceAll('|', '/')).join('<br>')
          doc.push(`| ${sourceName} | ${targetName} | ${notes} |`)
        }
      } else {
        doc.push('（本大仓未推导出屏间跳转）')
      }

      for (const [source, target, segment] of flow) {
        const sourceName = deliverableOf.get(normalizeNodeId(source.nodeId))
        const targetName = deliverableOf.get(normalizeNodeId(target.nodeId))
        if (!sourceName || !targetName) continue
        const uePath = join(root, 'ue', label, `${sourceName}.md`)
        if (!isFile(uePath)) continue
        const original = readFileSync(uePath, 'utf8')
        const addedRows: string[] = []
        for (const note of segment) {
          const condition = note.replaceAll('\n', ' ').replaceAll('|', '/').trim()
          if (!condition) continue
          if (original.includes(`| ${targetName} |`) && original.includes(condition)) continue
          addedRows.push(`| ${targetName} | ${condition}　\`⟨大仓流程·待判定⟩\` |`)
        }
        if (addedRows.length === 0) continue
        const originalLines = original.split('\n')
        let headerIndex = -1
        for (let index = 0; index < originalLines.length; index++) {
          const line = originalLines[index]
          if (line !== undefined && line.startsWith('|')) {
            const parts = line.split('|')
            if ((parts[1] ?? '').trim() === '去向') {
              headerIndex = index
              break
            }
          }
        }
        if (headerIndex < 0) continue
        let insertion = headerIndex + 2
        while (insertion < originalLines.length && (originalLines[insertion] ?? '').startsWith('|')) insertion += 1
        originalLines.splice(
          insertion,
          0,
          ...addedRows,
          '',
          `> ⚠ 上表末 ${addedRows.length} 行由**大仓流程几何推导**自动写入（源：\`../_大仓说明.md\` §三）。`,
          '> 「条件」列为备注**原文** —— 几何只确定「这段备注夹在这两屏之间」，',
          '> 它是否为**跳转条件**（而非元素/行为说明）属语义，**未经确认勿当结论**。',
        )
        if (apply) writeFileSync(uePath, originalLines.join('\n'), 'utf8')
        flowWritten += addedRows.length
      }

      doc.push(
        '',
        '## 四、溯源',
        '',
        `- 全部来自 \`${pyStr(domainNode)}\` 的**直接下一层**备注文本框（非 \`qt_\` 前缀的 TEXT）`,
        '- `【NN-NN】` 为设计侧旧编号，已按「与屏级 `name_map.anno` 文本一致」对应当前小仓',
        '- 跳转流程由**几何布局**推导（列＝场景/分支；列内两屏之间的备注＝该步条件）',
        '- 本文件为**大仓级唯一存放处**；各小仓 `manifest.json` 的 `remarks` 只含**屏级 + 元素级**',
        '',
      )

      const docPath = join(root, 'ue', label, '_大仓说明.md')
      if (apply) {
        mkdirSync(dirname(docPath), { recursive: true })
        writeFileSync(docPath, `${doc.join('\n')}\n`, 'utf8')
      }

      for (const screen of screens) {
        const deliverable = deliverableOf.get(normalizeNodeId(screen.nodeId))
        if (!deliverable) continue
        const manifestPath = join(root, 'ui', label, deliverable, 'manifest.json')
        if (!isFile(manifestPath)) continue
        const manifestParsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
        if (!isRecord(manifestParsed)) continue
        const remarks = Array.isArray(manifestParsed.remarks) ? manifestParsed.remarks : []
        const kept = remarks.filter(item => !(isRecord(item) && item.hostLevel === 'domain'))
        const changed = kept.length !== remarks.length
        const pointer = `../../ue/${label}/_大仓说明.md`
        if (changed || manifestParsed.domainDoc !== pointer) {
          manifestParsed.remarks = kept
          manifestParsed.domainDoc = pointer
          if (apply) writeFileSync(manifestPath, JSON.stringify(manifestParsed, null, 1), 'utf8')
          stripped += 1
        }
      }
      written += 1
      log(`  ${apply ? '写出' : '[预演]'} ue/${label}/_大仓说明.md  （${rows.length} 条 / ${screens.length} 小仓）`)
    }

    log(`[domain_doc] mode=${apply ? 'APPLY' : 'DRY-RUN'}  大仓文档 ${written} 份；manifest 去大仓级备注 ${stripped} 份；UE §六 写入跳转行 ${flowWritten} 条`)
    return { exitCode: 0, output: lines.join('\n') }
  } catch (error) {
    lines.push(error instanceof Error ? error.message : String(error))
    return { exitCode: 1, output: lines.join('\n') }
  }
}
