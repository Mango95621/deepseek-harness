/**
 * Rebuild the UIUE double-document tree from an export using remark-based naming.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/uiue-rebuild
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, normalize, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

interface ScreenRecord {
  safeId: string
  deliverable: string
  domain: string
  screenCode: string
  uepDom?: string
  orig: unknown
  anno: string
  dup?: boolean
  fallback?: boolean
  uepSeq?: string
}

interface UnmappedRecord {
  safeId: string
  orig: unknown
  reason: string
  anno: string
}

interface CommonEntry {
  nm: unknown
  ty: unknown
  w: unknown
  h: unknown
  occurrences: [string, string][]
}

interface SharedInfo {
  rel: string
  nm: unknown
}

/** Model-facing description of the UIUE rebuild operation. */
export const description = 'Rebuild the UIUE double-document tree from an export using name_map-based naming and optional legacy shared-element deduplication.'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  export: {
    type: 'string',
    required: true,
    description: 'Root directory of the raw export.',
  },
  anno: {
    type: 'string',
    required: true,
    description: 'Path of the annotation map JSON.',
  },
  names: {
    type: 'string',
    required: true,
    description: 'Path of the full_frames.json frame list.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Output directory for the rebuilt UIUE tree.',
  },
  scriptsDir: {
    type: 'string',
    description: 'Directory containing the original helper scripts; kept for CLI compatibility.',
  },
  nameMap: {
    type: 'string',
    description: 'Path of the naming-step name_map.json used as the sole naming source when provided.',
  },
  legacyCommon: {
    type: 'boolean',
    description: 'Enable the legacy shared-element deduplication into ui/_common/.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Read a UTF-8 file with Python-style universal newline translation. */
function readText(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n?/g, '\n')
}

/** Whether a path names an existing directory. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths count as absent, matching Python's os.path.isdir.
    return false
  }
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

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Return a JSON object, throwing when the value is not one. */
function asRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new TypeError('expected JSON object')
  return value
}

/** Return an array field, treating absent or non-array values as empty. */
function arrayOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** Load and parse a JSON file. */
function loadJson(path: string): unknown {
  const parsed: unknown = JSON.parse(readText(path))
  return parsed
}

/** Read a mapping field with a fallback when the key is absent. */
function pick(record: Record<string, unknown>, key: string, fallback: unknown): unknown {
  const value = record[key]
  return value === undefined ? fallback : value
}

/** Format a value the way Python's str and f-string formatting do. */
function pyText(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  return String(value)
}

/** Convert a value to text, treating nullish values as empty. */
function text(value: unknown): string {
  return value === null || value === undefined ? '' : String(value)
}

/** Convert a truthy value to text and a falsy value to empty, matching Python's `or ''`. */
function orEmpty(value: unknown): string {
  return value ? pyText(value) : ''
}

/** Python truthiness for JSON values. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Return a regex capture group, defaulting to an empty string when unmatched. */
function group(match: RegExpExecArray, index: number): string {
  return match[index] ?? ''
}

/** Compare two strings by code point, matching Python sorting. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** Compare two screen records by domain and screen code. */
function compareScreens(left: ScreenRecord, right: ScreenRecord): number {
  return compareText(left.domain, right.domain) || compareText(left.screenCode, right.screenCode)
}

/** Compare two Python-style tuple keys. */
function comparePyValues(left: unknown, right: unknown): number {
  if (typeof left === 'number' && typeof right === 'number') return left - right
  return compareText(pyText(left), pyText(right))
}

/** Compare two sorted shared-element map entries by their tuple keys. */
function compareCommonEntries(left: [string, CommonEntry], right: [string, CommonEntry]): number {
  const l = left[1]
  const r = right[1]
  return comparePyValues(l.nm, r.nm)
    || comparePyValues(l.ty, r.ty)
    || comparePyValues(l.w, r.w)
    || comparePyValues(l.h, r.h)
}

/** Whether a required argument is absent. */
function isMissing(value: unknown): boolean {
  return value === undefined || value === null
}

/** Escape a string for use inside a regular expression. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Sanitize a file or directory name like the original clean helper. */
function clean(value: unknown): string {
  const source = value ? pyText(value) : ''
  return source.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim()
}

/** Copy one flat directory of files, creating the destination when absent. */
function copyFlatDir(src: string, dst: string): void {
  mkdirSync(dst, { recursive: true })
  for (const name of readdirSync(src)) {
    const source = join(src, name)
    if (isFile(source)) copyFileSync(source, join(dst, name))
  }
}

/** Remove a directory tree, reporting incomplete cleanup like the original helper. */
function removeTree(target: string, lines: string[]): void {
  if (!isDirectory(target)) return
  try {
    rmSync(target, { recursive: true, force: true })
  } catch (error) {
    lines.push(`[rebuild] 清理 ${target} 未完全成功：${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Render a CLI out path like Python's pathlib.Path string representation. */
function pathDisplay(value: string): string {
  const normalized = normalize(value)
  const isDriveRoot = /^[A-Za-z]:[\\/]$/.test(normalized)
  if (!isDriveRoot && normalized.length > 1 && /[\\/]$/.test(normalized)) {
    return normalized.slice(0, -1)
  }
  return normalized
}

/** Load frame names from full_frames.json; the rebuild currently derives names from remarks. */
function readFrameNames(path: string): Map<string, unknown> {
  const data = asRecord(loadJson(path))
  const names = new Map<string, unknown>()
  for (const raw of arrayOf(data.frames)) {
    const frame = asRecord(raw)
    names.set(pyText(pick(frame, 'id', '')).replaceAll(':', '_'), pick(frame, 'name', ''))
  }
  return names
}

/** Generate a screen UI document and manifest from one elements.json export. */
function genScreenDoc(
  elementsJson: Record<string, unknown>,
  screenDir: string,
  deliv: string,
): Record<string, unknown> {
  const annoPattern = /^组件\s*\d+$/
  const records: Record<string, unknown>[] = []
  for (const raw of arrayOf(elementsJson.elements)) {
    if (isRecord(raw)) records.push(raw)
  }
  records.sort((left, right) => (
    Math.trunc(Number(pick(left, 'idx', 0))) - Math.trunc(Number(pick(right, 'idx', 0)))
  ))
  const elements = records.filter(element => !(
    pick(element, 'type', null) === 'INSTANCE'
    && annoPattern.test(orEmpty(pick(element, 'name', undefined)).trim())
  ))
  const manifest: Record<string, unknown> = { screen: deliv, source: 'mg_exportapi', elements: [] }
  const manifestElements: Record<string, unknown>[] = []
  manifest.elements = manifestElements
  const rows: string[] = []
  for (const element of elements) {
    const file = pick(element, 'file', '')
    const name = pick(element, 'name', '')
    const type = pick(element, 'type', '')
    const x = pick(element, 'x', 0)
    const y = pick(element, 'y', 0)
    const w = pick(element, 'w', 0)
    const h = pick(element, 'h', 0)
    const entry: Record<string, unknown> = {
      name,
      type,
      x,
      y,
      w,
      h,
      z: Math.trunc(Number(pick(element, 'idx', 0))) + 1,
      nodeId: pick(element, 'nodeId', ''),
      file,
    }
    if (pyTruthy(pick(element, 'variant', undefined))) entry.variant = pick(element, 'variant', undefined)
    const elementText = pick(element, 'text', undefined)
    if (elementText !== null && elementText !== undefined && elementText !== '') entry.text = elementText
    if (pyTruthy(pick(element, 'font', undefined))) entry.font = pick(element, 'font', undefined)
    for (const key of ['bgRef', 'offscreen', 'srcName'] as const) {
      const flag = pick(element, key, undefined)
      if (pyTruthy(flag)) entry[key] = flag
    }
    manifestElements.push(entry)
    const note = pyTruthy(pick(element, 'bgRef', undefined))
      ? '背景参考（弹窗叠在该页面上；还原时不画，仅对照效果图）'
      : (pyTruthy(pick(element, 'offscreen', undefined)) ? '屏外内容（滚动列表后续项/分页，设计本意）' : '')
    rows.push(`| ${pyText(name)} | ${pyText(type)} | \`图片/${pyText(file)}\` | (${pyText(x)},${pyText(y)}) | ${pyText(w)}x${pyText(h)} | ${note} |`)
  }
  const markdown = `# 【${deliv}】\n\n> 元素图片由 MasterGo API 真实导出；坐标/尺寸 = 文档真实节点；共 ${elements.length} 元素单元\n\n| 名称 | 类型 | 图片 | 坐标 | 尺寸 | 说明 |\n| --- | --- | --- | --- | --- | --- |\n${rows.join('\n')}\n`
  writeFileSync(join(screenDir, `${deliv}.md`), markdown, 'utf8')
  writeFileSync(join(screenDir, 'manifest.json'), JSON.stringify(manifest, null, 1), 'utf8')
  return manifest
}

/** Build screen records from the naming-step name_map.json, the active naming source. */
function screensFromNameMap(
  nameMap: Record<string, unknown>,
  anno: readonly Record<string, unknown>[],
  exportRoot: string,
): ScreenRecord[] {
  const annoById = new Map<string, Record<string, unknown>>()
  for (const item of anno) annoById.set(pyText(pick(item, 'screenId', '')), item)
  const out: ScreenRecord[] = []
  for (const raw of arrayOf(nameMap.screens)) {
    const screen = asRecord(raw)
    const sid = pick(screen, 'screen_nodeId', '')
    const safeId = pyText(sid).replaceAll(':', '_')
    if (!isDirectory(join(exportRoot, safeId))) continue
    const domainCode = pick(screen, 'domain_code', '')
    const screenCode = pick(screen, 'screen_code', '')
    const screenName = pick(screen, 'screen_name', '')
    const deliverable = clean(`${pyText(domainCode)}-${pyText(screenCode)}${pyText(screenName)}`)
    const annoEntry = annoById.get(pyText(sid)) ?? {}
    const annoText = orEmpty(pick(annoEntry, 'annoText', '')) || orEmpty(pick(screen, 'anno', ''))
    out.push({
      safeId,
      deliverable,
      domain: clean(pick(screen, 'domain_name', '')),
      uepDom: pyText(domainCode),
      screenCode: pyText(screenCode),
      orig: screenName,
      anno: annoText,
      fallback: pick(screen, 'screen_code_src', undefined) !== 'screen-annotation',
    })
  }
  return out
}

/**
 * Run the UIUE rebuild operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and log lines.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const missing: string[] = []
  if (isMissing(args.export)) missing.push('--export')
  if (isMissing(args.anno)) missing.push('--anno')
  if (isMissing(args.names)) missing.push('--names')
  if (isMissing(args.out)) missing.push('--out')
  if (missing.length > 0) {
    return {
      exitCode: 2,
      output: [
        'usage: uiue_rebuild.py [-h] --export EXPORT --anno ANNO --names NAMES --out',
        '                       OUT [--scripts-dir SCRIPTS_DIR] [--name-map NAME_MAP] [--legacy-common]',
        `uiue_rebuild.py: error: the following arguments are required: ${missing.join(', ')}`,
      ].join('\n'),
    }
  }
  const lines: string[] = []
  try {
    const exportRoot = resolve(ctx.cwd, args.export)
    const out = resolve(ctx.cwd, args.out)
    const legacyCommon = args.legacyCommon === true
    mkdirSync(out, { recursive: true })
    for (const sub of ['ui', 'ue']) {
      removeTree(join(out, sub), lines)
    }

    const annoRaw = loadJson(resolve(ctx.cwd, args.anno))
    const anno: Record<string, unknown>[] = []
    for (const raw of arrayOf(annoRaw)) {
      if (isRecord(raw)) anno.push(raw)
    }
    readFrameNames(resolve(ctx.cwd, args.names))

    // 1) Naming: name_map is authoritative when given; otherwise use legacy remark/board derivation.
    const pat = /^【(\d{1,2})-(\d{1,2})】\s*(.+)/
    const screens: ScreenRecord[] = []
    const unmapped: UnmappedRecord[] = []
    const seenNames = new Set<string>()
    const nameMapArg = args.nameMap ?? ''
    if (nameMapArg) {
      const nameMapRaw = asRecord(loadJson(resolve(ctx.cwd, nameMapArg)))
      screens.push(...screensFromNameMap(nameMapRaw, anno, exportRoot))
    }
    for (const screen of (nameMapArg ? [] : anno)) {
      const safeId = pyText(pick(screen, 'screenId', '')).replaceAll(':', '_')
      if (!isDirectory(join(exportRoot, safeId))) continue
      const annoText = pyText(pick(screen, 'annoText', ''))
      const orig = pick(screen, 'screenName', '')
      const match = pat.exec(annoText)
      if (match !== null) {
        const dn = clean(pick(screen, 'board', ''))
        const sn = group(match, 2).padStart(2, '0')
        const nm = clean(`${group(match, 2).trim()}${group(match, 3).trim()}`)
        let dl = `${dn}-${sn}${nm}`
        if (seenNames.has(dl)) {
          let n = 2
          while (seenNames.has(`${dl}_${n}`)) n += 1
          dl = `${dl}_${n}`
          seenNames.add(dl)
          screens.push({ safeId, deliverable: dl, domain: dn, screenCode: sn, orig, anno: annoText, dup: true })
        } else {
          seenNames.add(dl)
          screens.push({ safeId, deliverable: dl, domain: dn, screenCode: sn, orig, anno: annoText })
        }
      } else {
        unmapped.push({ safeId, orig, reason: 'no_anno_or_format', anno: annoText })
      }
    }

    // Fallback naming for screens without a matching annotation.
    const boardOrder: unknown[] = []
    for (const screen of anno) {
      const board = pick(screen, 'board', '')
      if (board && !boardOrder.includes(board)) boardOrder.push(board)
    }
    for (const item of unmapped) {
      const source = anno.find(screen => (
        pyText(pick(screen, 'screenId', '')).replaceAll(':', '_') === item.safeId
      ))
      const board = source ? pick(source, 'board', '') : ''
      const domain = clean(board)
      const existing = screens.filter(screen => screen.domain === domain)
      const screenCode = String(existing.length).padStart(2, '0')
      const deliverable = `${domain}-${screenCode}${clean(item.orig)}`
      if (!seenNames.has(deliverable)) {
        seenNames.add(deliverable)
        screens.push({
          safeId: item.safeId,
          deliverable,
          domain,
          screenCode,
          orig: item.orig,
          anno: item.anno,
          fallback: true,
        })
      }
    }

    // 2) Build per-screen corpus and UI documents.
    const allManifests = new Map<string, Record<string, unknown>>()
    const screenDirs = new Map<string, string>()
    for (const screen of screens) {
      const src = join(exportRoot, screen.safeId)
      const dn = screen.domain
      const dl = screen.deliverable
      const screenDir = join(out, 'ui', dn, dl)
      mkdirSync(screenDir, { recursive: true })
      screenDirs.set(dl, screenDir)
      const srcImages = join(src, '图片')
      if (isDirectory(srcImages)) copyFlatDir(srcImages, join(screenDir, '图片'))
      const srcPreview = join(src, '效果图.png')
      if (isFile(srcPreview)) copyFileSync(srcPreview, join(screenDir, '效果图.png'))
      const imageDir = join(screenDir, '图片')
      if (isDirectory(imageDir)) {
        const entries = readdirSync(imageDir)
          .filter(name => name.endsWith('.png'))
          .map((name) => {
            const match = /^z(\d+)_/.exec(name)
            return { name, sortIndex: match !== null ? Number(group(match, 1)) : 1000000000 }
          })
          .sort((left, right) => left.sortIndex - right.sortIndex)
        const items: { idx: number; file: string }[] = []
        for (const entry of entries) {
          const match = /^z(\d+)_/.exec(entry.name)
          items.push({
            idx: match !== null ? Number(group(match, 1)) : items.length + 1,
            file: entry.name,
          })
        }
        if (items.length > 0) {
          const serialized = `[${items.map(item => `{"idx": ${item.idx}, "file": ${JSON.stringify(item.file)}}`).join(', ')}]`
          writeFileSync(join(imageDir, '.export.json'), serialized, 'utf8')
        }
      }
      const elementsPath = join(src, 'elements.json')
      let manifest: Record<string, unknown>
      if (existsSync(elementsPath)) {
        manifest = genScreenDoc(asRecord(loadJson(elementsPath)), screenDir, dl)
      } else {
        manifest = { screen: dl, elements: [] }
      }
      allManifests.set(dl, manifest)
    }

    // 3) Legacy shared-element deduplication into ui/_common (disabled by default).
    if (!legacyCommon) {
      removeTree(join(out, 'ui', '_common'), lines)
    }
    const commonDir = join(out, 'ui', '_common', 'elements')
    if (legacyCommon) mkdirSync(commonDir, { recursive: true })
    const elemMap = new Map<string, CommonEntry>()
    const componentPattern = /^(icon_|Telltale_|ic_|btn_|img_)/i
    for (const [deliv, manifest] of (legacyCommon ? allManifests : new Map<string, Record<string, unknown>>())) {
      for (const raw of arrayOf(manifest.elements)) {
        if (!isRecord(raw)) continue
        const nm = pick(raw, 'name', '')
        const ty = pick(raw, 'type', '')
        const w = pick(raw, 'w', 0)
        const h = pick(raw, 'h', 0)
        const file = text(pick(raw, 'file', '')) || text(pick(raw, '_file', ''))
        if (!file) continue
        if (componentPattern.test(pyText(nm)) && Number(w) > 0) {
          const key = JSON.stringify([nm, ty, w, h])
          let entry = elemMap.get(key)
          if (entry === undefined) {
            entry = { nm, ty, w, h, occurrences: [] }
            elemMap.set(key, entry)
          }
          entry.occurrences.push([deliv, file])
        }
      }
    }
    let sharedCount = 0
    const sharedInfo = new Map<string, SharedInfo>()
    const inventory = [
      '# 共用元素清单\n\n| 元素名 | 类型 | 尺寸 | PNG 文件 | 出现屏数 | 引用路径 |\n| --- | --- | --- | --- | --- | --- |\n',
    ]
    for (const [key, entry] of [...elemMap.entries()].sort(compareCommonEntries)) {
      const uniqueScreens = new Set(entry.occurrences.map(occurrence => occurrence[0]))
      if (uniqueScreens.size < 2) continue
      const { nm, ty, w, h } = entry
      const rawUid = `${pyText(nm)}_${pyText(w)}x${pyText(h)}`
      const uid = Array.from(rawUid.replace(/[^\p{L}\p{N}_-]/gu, '_')).slice(0, 60).join('')
      const entryDir = join(commonDir, uid)
      mkdirSync(entryDir, { recursive: true })
      let pngName: string | null = null
      for (const [deliv, file] of entry.occurrences) {
        const screenDir = screenDirs.get(deliv)
        if (screenDir === undefined) continue
        const srcPng = join(screenDir, '图片', file)
        if (existsSync(srcPng)) {
          const dst = join(entryDir, basename(srcPng))
          if (!existsSync(dst)) copyFileSync(srcPng, dst)
          pngName = basename(srcPng)
          break
        }
      }
      if (pngName === null) continue
      sharedInfo.set(key, {
        rel: `../_common/elements/${uid}/${pngName}`,
        nm,
      })
      sharedCount += 1
      inventory.push(`| ${pyText(nm)} | ${pyText(ty)} | ${pyText(w)}x${pyText(h)} | ${pngName} | ${uniqueScreens.size} | \`ui/_common/elements/${uid}/${pngName}\` |\n`)
    }
    if (legacyCommon) {
      writeFileSync(join(out, 'ui', '_common', '共用元素清单.md'), `${inventory.join('\n')}\n`, 'utf8')
    }

    for (const [deliv, manifest] of allManifests) {
      const screenDir = screenDirs.get(deliv)
      if (screenDir === undefined) continue
      let modified = false
      for (const raw of arrayOf(manifest.elements)) {
        if (!isRecord(raw)) continue
        const nm = pick(raw, 'name', '')
        const ty = pick(raw, 'type', '')
        const w = pick(raw, 'w', 0)
        const h = pick(raw, 'h', 0)
        const shared = sharedInfo.get(JSON.stringify([nm, ty, w, h]))
        if (shared !== undefined) {
          raw._file_orig = pick(raw, 'file', '')
          raw.file = shared.rel
          raw.shared = true
          modified = true
        }
      }
      if (modified) {
        writeFileSync(join(screenDir, 'manifest.json'), JSON.stringify(manifest, null, 1), 'utf8')
      }
      const markdownPath = join(screenDir, `${deliv}.md`)
      if (existsSync(markdownPath)) {
        let markdown = readText(markdownPath)
        for (const { rel, nm } of sharedInfo.values()) {
          const imagePattern = new RegExp(`图片/z\\d+_${escapeRegExp(pyText(nm))}\\.png`, 'g')
          markdown = markdown.replace(imagePattern, () => rel)
        }
        writeFileSync(markdownPath, markdown, 'utf8')
      }
    }

    // 4) UE per-screen skeleton.
    const uepSeen = new Map<string, number>()
    for (const screen of screens) {
      const key = JSON.stringify([screen.domain, screen.screenCode])
      const k = (uepSeen.get(key) ?? 0) + 1
      uepSeen.set(key, k)
      screen.uepSeq = k === 1 ? screen.screenCode : `${screen.screenCode}_${k}`
    }
    for (const screen of screens) {
      const dn = screen.domain
      const dl = screen.deliverable
      const uepSeq = screen.uepSeq ?? screen.screenCode
      const uepDom = screen.uepDom ?? dn
      const ueDir = join(out, 'ue', dn)
      mkdirSync(ueDir, { recursive: true })
      const manifest = allManifests.get(dl) ?? {}
      const elements = arrayOf(manifest.elements)
      const uiDir = `../../ui/${dn}/${dl}`
      const ueLines: string[] = [`# ${dl}\n`]
      ueLines.push(`> **关联 UI**：[${dl}](${uiDir}/${dl}.md) · [效果图](${uiDir}/效果图.png)　**总览**：[总览](../../总览.md)\n`)
      ueLines.push(`> 标识：\`UE_P${uepDom}_${uepSeq}\` · 域：\`${uepDom}\` · 本屏 ${elements.length} 元素单元\n`)
      ueLines.push('<一句话界面说明> 🟨\n\n')
      ueLines.push('## 一、界面分区\n\n| 分区 | 包含元素 | 作用 🟨 |\n| --- | --- | --- |\n| （待填） | | |\n\n')
      const elementRows = elements.map((raw) => {
        const element = isRecord(raw) ? raw : {}
        return `| ${pyText(pick(element, 'name', ''))} |  |\n`
      }).join('')
      ueLines.push('## 二、可见元素\n\n### 2.1 （按功能组分组） 🟨\n\n| 元素 | 语义与显示规则 🟨 |\n| --- | --- |\n' + elementRows)
      ueLines.push('\n## 三、显示条件 🟨\n\n| 元素/状态 | 条件 | 来源 |\n| --- | --- | --- |\n\n')
      ueLines.push('## 四、用户操作 🟨\n\n| 前置 | 操作 | 结果 |\n| --- | --- | --- |\n\n'
        + '### 事件（非用户主动触发）\n\n| 事件 | 触发源 | 本屏响应 | 依据 |\n| --- | --- | --- | --- |\n\n')
      ueLines.push('## 五、界面跳转 🟨\n\n| 去向 | 条件 |\n| --- | --- |\n\n')
      writeFileSync(join(ueDir, `${dl}.md`), `${ueLines.join('\n')}\n`, 'utf8')
    }

    // 5) Overview document.
    const domainsSorted = [...new Set(screens.map(screen => screen.domain))].sort((left, right) => {
      const leftIndex = boardOrder.indexOf(left)
      const rightIndex = boardOrder.indexOf(right)
      return (leftIndex >= 0 ? leftIndex : 999) - (rightIndex >= 0 ? rightIndex : 999)
    })
    const overview: string[] = [`# UIUE 分屏总览（${screens.length} 屏 · ${domainsSorted.length} 域）\n`]
    overview.push('> 命名规则：`<中文大仓>-<屏NN><屏名>`（域目录 = MasterGo 画板名 = qa_ 中文大仓；屏号来自备注 `【NN-NN】`）；共用元素在 `ui/_common/`。\n\n')
    overview.push('## 域总表\n\n| 域 | 屏数 | UI | UE |\n| --- | --- | --- | --- |\n')
    for (const dn of domainsSorted) {
      const count = screens.filter(screen => screen.domain === dn).length
      overview.push(`| ${dn} | ${count} | [ui](./ui/${dn}) | [ue](./ue/${dn}) |\n`)
    }
    overview.push('\n## 逐屏索引\n\n| 交付名 | 域 | UI | UE | 备注 |\n| --- | --- | --- | --- | --- |\n')
    const sortedScreens = [...screens].sort(compareScreens)
    for (const screen of sortedScreens) {
      const fallback = screen.fallback ? ' ⚠fallback' : ''
      overview.push(`| ${screen.deliverable} | ${screen.domain} | [UI](./ui/${screen.domain}/${screen.deliverable}/${screen.deliverable}.md) | [UE](./ue/${screen.domain}/${screen.deliverable}.md) |${fallback}\n`)
    }
    writeFileSync(join(out, '总览.md'), `${overview.join('')}\n`, 'utf8')

    // 6) README.
    writeFileSync(
      join(out, 'README.md'),
      '# UIUE 分屏双文档\n\n'
      + `- ${domainsSorted.length} 域 / ${screens.length} 屏\n`
      + '- 命名: 域NN-屏NN+屏名（来自 MasterGo 备注）\n'
      + `- 共用元素: ui/_common/elements/（${sharedCount} 组去重）\n`
      + '- ui/ = 视觉/坐标/资源；ue/ = 界面事实\n'
      + '- 未定事实在 ue 正文原位以〔待确认〕标记\n',
      'utf8',
    )

    // 8) The original invoked the retired mg_overview.py generator; no _总览.html is produced.
    lines.push(`OK: ${domainsSorted.length} 域 / ${screens.length} 屏 / 共用元素 ${sharedCount} 组 → ${pathDisplay(args.out)}`)
    return { exitCode: 0, output: lines.join('\n') }
  } catch (error) {
    lines.push(error instanceof Error ? error.message : String(error))
    return { exitCode: 1, output: lines.join('\n') }
  }
}
