/**
 * Generate a swe-swr-config.yaml skeleton from a parsed PRD and render it as YAML.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/config-gen
 */

import { readdirSync, statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import {
  extractClassLetter,
  extractPerfPrefix,
  parsePrd,
  splitDocName,
  type ParsedPrd,
  type PrdEntry,
  type RefDoc,
  type SourceDoc,
} from './prd-parser.ts'
import {
  asArray,
  isDirAt,
  isRecord,
  normalizePath,
  posixPath,
  pySplitLines,
  pyStem,
  pyTruthy,
  pyUnquote,
  type JsonRecord,
} from './swr-io.ts'

/** Optional manual prefix-to-domain overrides for P-class entries. */
export const P_PREFIX_DOMAIN: Record<string, string> = {}

/** Prefixes excluded from software requirement domains. */
export const P_PREFIX_EXCLUDE = new Set<string>()

/** Requirement classes excluded from domains entirely. */
export const EXCLUDED_CLASSES = new Set(['H', 'M', 'T', 'R'])

/** One generated domain document entry. */
export type ConfigDoc = {
  name: string
  purpose: string
  parsed_path: string
  raw_path: string | null
  critical: boolean
} & JsonRecord

/** One generated config domain. */
export type ConfigDomain = {
  id: string
  name: string
  prd_ids: string[]
  constraint_focus: string
  docs: ConfigDoc[]
} & JsonRecord

/** One excluded PRD id with its reason. */
export interface ExcludedDetail {
  /** Excluded PRD id. */
  id: string
  /** Exclusion reason. */
  reason: string
}

/** One dropped document reference with its reason. */
export interface DroppedDoc {
  /** Domain id. */
  domain: string
  /** Document name. */
  name: string
  /** Drop reason. */
  reason: string
}

/** Generated config skeleton (isomorphic to load_config output). */
export type ConfigDict = {
  prd_file: string
  project_name: string
  product_model: string
  version: string
  constraint_files: string[]
  changelog_md: string
  domains: ConfigDomain[]
  protocol_anchors: { codes: Record<string, unknown>; terms: Record<string, unknown> }
  _excluded: string[]
  _excluded_prd_ids: ExcludedDetail[]
  _dropped_docs: DroppedDoc[]
  _meta: {
    functional_domain_count: number
    total_entries: number
    excluded_count: number
    dropped_docs_count: number
  }
  track?: string
  spec_id?: string
} & JsonRecord

interface DomainBuild {
  id: string
  name: string
  prd_ids: string[]
  docs: Map<string, { name: string; sections: string[]; path: string }>
  docs_order: string[]
  _section: string
}

function pyStrValue(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return String(value)
}

/**
 * Normalize a PRD 来源 link path to the config `../inputs/...` convention.
 * @param rawPath - raw link path from the PRD.
 * @returns normalized config path.
 */
export function normalizeDocPath(rawPath: string): string {
  if (!rawPath) return ''
  let p = pyUnquote(rawPath).trim()
  p = p.replace(/^(?:\.\.\/)+/, '')
  p = p.replace(/^\.\//, '')
  return `../${p}`
}

/**
 * Derive project_name and product_model from the PRD §1.2 product spec name.
 * @param refDocs - reference documents.
 * @param prdPath - PRD path for the fallback name.
 * @returns project name and product model.
 */
export function deriveProjectMeta(
  refDocs: readonly RefDoc[],
  prdPath: string,
): [string, string] {
  let specName = ''
  for (const rd of refDocs ?? []) {
    const nm = String(rd.doc_name ?? '').trim()
    if (nm.includes('规格书') || nm.includes('产品方案') || nm.includes('功能规范')) {
      specName = nm
      break
    }
  }
  if (!specName) specName = pyStem(prdPath)
  const [base] = splitDocName(specName)
  let s = base
    .replaceAll('产品规格书', '')
    .replaceAll('规格书', '')
    .replaceAll('产品方案', '')
    .replaceAll('功能规范', '')
  s = s.replace(/[_\-]+/g, ' ').trim()
  s = s.replace(/\s+/g, ' ')
  if (!s) s = pyStem(prdPath)
  return [s, s]
}

/** Normalize a document basename for fuzzy matching. */
function normBasename(name: string): string {
  let s = (name || '').trim()
  s = pyUnquote(s)
  let out = ''
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0
    if (code >= 0xff01 && code <= 0xff5e) out += String.fromCodePoint(code - 0xfee0)
    else if (ch === '\u3000') out += ' '
    else out += ch
  }
  s = out.toLowerCase()
  return s.replace(/[^0-9a-z\u4e00-\u9fff]+/g, '')
}

/** Recursively collect `.md` relative paths below a parsed documents root. */
function collectMarkdownFiles(rootAbs: string, prefix = ''): string[] {
  let entries
  try {
    entries = readdirSync(rootAbs, { withFileTypes: true })
  } catch (_error) {
    // Unreadable roots contribute no files.
    return []
  }
  entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  const files: string[] = []
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    const full = join(rootAbs, entry.name)
    if (entry.isDirectory()) {
      files.push(...collectMarkdownFiles(full, rel))
      continue
    }
    let isFile = entry.isFile()
    if (!isFile && entry.isSymbolicLink()) {
      try {
        isFile = statSync(full).isFile()
      } catch (_error) {
        // Broken links are ignored.
      }
    }
    if (isFile && entry.name.endsWith('.md')) files.push(rel)
  }
  return files
}

/**
 * Build a normalized-basename index over the parsed document tree.
 * @param parsedRoot - parsed documents root (relative to cwd or absolute).
 * @param cwd - workspace root.
 * @returns normalized basename to `../inputs/parsed/...` path.
 */
export function parsedBasenameIndex(parsedRoot: string, cwd: string): Record<string, string> {
  const idx: Record<string, string> = {}
  if (!parsedRoot || !isDirAt(cwd, parsedRoot)) return idx
  const rootAbs = resolve(cwd, parsedRoot)
  const files = collectMarkdownFiles(rootAbs)
  // readdir traversal order is filesystem-dependent; sort for deterministic tie-breaking.
  files.sort()
  for (const relPath of files) {
    const name = basename(relPath)
    if (name.includes('.bak') || name.toLowerCase().includes('snapshot')) continue
    const key = normBasename(name)
    const rel = `../inputs/parsed/${relPath}`
    if (!(key in idx) || rel.length < (idx[key] ?? '').length) idx[key] = rel
  }
  return idx
}

function entryScore(entry: PrdEntry): [number, number, number] {
  const docs = entry.source_docs ?? []
  return [
    entry.domain_name ? 1 : 0,
    docs.filter(sd => sd.path).length,
    Array.from(entry.description ?? '').length,
  ]
}

function compareScore(left: [number, number, number], right: [number, number, number]): number {
  for (let i = 0; i < 3; i += 1) {
    const a = left[i] ?? 0
    const b = right[i] ?? 0
    if (a !== b) return a > b ? 1 : -1
  }
  return 0
}

/** Default changelog table for freshly generated configs. */
function defaultChangelog(): string {
  return (
    '| 序号 | 日期 | 版本 | 变更内容 |\n'
    + '|---|---|---|---|\n'
    + '| 1 | YYYY-MM-DD | V1.0 | 初版 — gen-config 从 PRD 自动生成骨架 |\n'
  )
}

/**
 * Generate a config dict from a PRD and return it with the parsed PRD payload.
 * @param prdPath - PRD path (relative to cwd or absolute).
 * @param parsedRoot - original document tree root (defaults to `project/inputs/parsed`).
 * @param cwd - workspace root.
 * @returns `[config, parsed]`.
 */
export function generateConfig(
  prdPath: string,
  parsedRoot: string | null | undefined,
  cwd: string,
): [ConfigDict, ParsedPrd] {
  const parsed = parsePrd(prdPath, cwd)
  const functionalDomains = parsed.functional_domains
  const refDocs: RefDoc[] = parsed.ref_docs ?? []
  const root = parsedRoot !== null && parsedRoot !== undefined
    ? normalizePath(parsedRoot)
    : 'project/inputs/parsed'

  const bestById = new Map<string, PrdEntry>()
  for (const entry of parsed.entries) {
    const pid = entry.prd_id
    const current = bestById.get(pid)
    if (current === undefined || compareScore(entryScore(entry), entryScore(current)) > 0) {
      bestById.set(pid, entry)
    }
  }
  const entries = [...bestById.values()]

  const domainsByName = new Map<string, DomainBuild>()
  const domainsBySeq = new Map<number, DomainBuild>()
  const domainsOrder: DomainBuild[] = []
  for (const [index, fd] of functionalDomains.entries()) {
    const seq = index + 1
    const dom: DomainBuild = {
      id: `domain-${seq}`,
      name: fd.name,
      prd_ids: [],
      docs: new Map(),
      docs_order: [],
      _section: fd.section,
    }
    domainsByName.set(fd.name, dom)
    domainsBySeq.set(seq, dom)
    domainsOrder.push(dom)
  }

  const excluded: [string, string][] = []
  const exclude = (pid: string, reason: string): void => {
    excluded.push([pid, reason])
  }

  const addDoc = (dom: DomainBuild, sd: SourceDoc): void => {
    const name = sd.name
    if (!name) return
    if (/^§/.test(name)) return
    const path = normalizeDocPath(sd.path ?? '')
    let doc = dom.docs.get(name)
    if (doc === undefined) {
      doc = { name, sections: [], path }
      dom.docs.set(name, doc)
      dom.docs_order.push(name)
    }
    for (const sec of sd.sections ?? []) {
      if (sec && !doc.sections.includes(sec)) doc.sections.push(sec)
    }
    if (!doc.path && path) doc.path = path
  }

  const resolvePerfDomain = (prefix: string | null): DomainBuild | null => {
    if (!prefix || P_PREFIX_EXCLUDE.has(prefix)) return null
    const name = P_PREFIX_DOMAIN[prefix]
    if (name) return domainsByName.get(name) ?? null
    return /^\d+$/.test(prefix) ? domainsBySeq.get(Number.parseInt(prefix, 10)) ?? null : null
  }

  for (const entry of entries) {
    const domName = entry.domain_name
    if (!domName || !domainsByName.has(domName)) continue
    const dom = domainsByName.get(domName)
    if (dom === undefined) continue
    dom.prd_ids.push(entry.prd_id)
    for (const sd of entry.source_docs ?? []) addDoc(dom, sd)
  }

  for (const entry of entries) {
    if (entry.domain_name) continue
    const pid = entry.prd_id
    const cls = extractClassLetter(pid)
    if (!cls) {
      exclude(pid, '编号格式无法判定类别字母')
      continue
    }
    if (EXCLUDED_CLASSES.has(cls)) {
      exclude(pid, '类整体排除（H/M/T/R，软件不实现）')
      continue
    }
    if (cls !== 'P') {
      exclude(pid, '非 P 类且无功能域归属（PRD 未挂 §3.2.x 域）')
      continue
    }
    const dom = resolvePerfDomain(extractPerfPrefix(pid))
    if (dom !== null) {
      dom.prd_ids.push(pid)
      for (const sd of entry.source_docs ?? []) addDoc(dom, sd)
    } else {
      exclude(pid, 'P 前缀无对应功能域（校验 config P_PREFIX_DOMAIN 逃生门/PRD 编号布局）')
    }
  }

  const refPathByName = new Map<string, string>()
  for (const rd of refDocs) {
    const nm = String(rd.doc_name ?? '').trim()
    if (nm) refPathByName.set(nm, normalizeDocPath(rd.path ?? ''))
  }

  for (const dom of domainsOrder) {
    for (const name of dom.docs_order) {
      const doc = dom.docs.get(name)
      if (doc !== undefined && !doc.path && refPathByName.has(name)) {
        doc.path = refPathByName.get(name) ?? ''
      }
    }
  }

  const outDomains: ConfigDomain[] = []
  const droppedDocs: DroppedDoc[] = []
  const bindex = parsedBasenameIndex(root, cwd)
  for (const dom of domainsOrder) {
    const docsList: ConfigDoc[] = []
    for (const name of dom.docs_order) {
      const d = dom.docs.get(name)
      if (d === undefined) continue
      if (!d.path) {
        const hit = bindex[normBasename(name)]
        if (!hit) {
          droppedDocs.push({
            domain: dom.id,
            name,
            reason: 'PRD 来源列引用在 §1.2 表与 parsed/ 树 basename 归一匹配均未命中',
          })
          continue
        }
        d.path = hit
      }
      const secs = d.sections
      const purpose = secs.length > 0
        ? `本域 PRD 需求来源引用（§${secs.join(' / ')}）`
        : '本域 PRD 需求来源引用'
      docsList.push({
        name: d.name,
        purpose,
        parsed_path: d.path,
        raw_path: null,
        critical: false,
      })
    }
    outDomains.push({
      id: dom.id,
      name: dom.name,
      prd_ids: dom.prd_ids,
      constraint_focus: '',
      docs: docsList,
    })
  }

  const [projectName, productModel] = deriveProjectMeta(refDocs, prdPath)
  const excludedPrdIds: ExcludedDetail[] = excluded.map(([id, reason]) => ({ id, reason }))
  const excludedIds = [...new Set(excluded.map(([pid]) => pid))].sort()
  const cfg: ConfigDict = {
    prd_file: posixPath(normalizePath(prdPath)),
    project_name: projectName,
    product_model: productModel,
    version: 'V1.0',
    constraint_files: [],
    changelog_md: defaultChangelog(),
    domains: outDomains,
    protocol_anchors: { codes: {}, terms: {} },
    _excluded: excludedIds,
    _excluded_prd_ids: excludedPrdIds,
    _dropped_docs: droppedDocs,
    _meta: {
      functional_domain_count: functionalDomains.length,
      total_entries: entries.length,
      excluded_count: new Set(excluded.map(([pid]) => pid)).size,
      dropped_docs_count: droppedDocs.length,
    },
  }
  return [cfg, parsed]
}

function fieldString(value: unknown): string {
  return pyTruthy(value) ? pyStrValue(value) : ''
}

/**
 * Render a generated config dict as the swe-swr-config.yaml text.
 * @param cfg - config mapping.
 * @returns YAML text preserving field order and section comments.
 */
export function renderConfigYaml(cfg: JsonRecord): string {
  const lines: string[] = []
  lines.push('# ============================================================================ ')
  lines.push('# swe-swr-config.yaml — 由 gen-config 从 PRD 自动生成（零人工干预）')
  lines.push('# spec_id 由 project/config/yxspec.json 派生（禁止硬编码，已省略本字段）')
  lines.push(`# 源 PRD: ${pyStrValue(cfg.prd_file)}`)
  const meta = isRecord(cfg._meta) ? cfg._meta : {}
  const dropped = asArray(cfg._dropped_docs)
  const getMeta = (key: string, fallback: unknown): unknown =>
    (key in meta ? meta[key] : fallback)
  lines.push(
    `# 生成统计：${pyStrValue(getMeta('functional_domain_count', '?'))} 功能域 / `
    + `${pyStrValue(getMeta('total_entries', '?'))} PRD 条目 / `
    + `${pyStrValue(getMeta('excluded_count', 0))} 条排除（H/M/T/R + P 无对应功能域）`,
  )
  if (dropped.length > 0) {
    for (const item of dropped) {
      const d = isRecord(item) ? item : {}
      lines.push(`# [dropped-doc] ${pyStrValue(d.domain)}/${pyStrValue(d.name)} — ${pyStrValue(d.reason)}`)
    }
    lines.push(`# 路径未解析文档共 ${dropped.length} 个，已从 docs[] 省略（上方逐条留痕）`)
  }
  const excludedDetail = asArray(cfg._excluded_prd_ids)
  if (excludedDetail.length > 0) {
    lines.push(`# 排除 PRD-ID 明细（${excludedDetail.length} 条，逐条原因）：`)
    for (const item of excludedDetail) {
      const x = isRecord(item) ? item : {}
      lines.push(`# [excluded] ${pyStrValue(x.id)} — ${pyStrValue(x.reason)}`)
    }
  }
  lines.push('# 默认值说明：constraint_focus 留空（pre-clarify 文件自动注入）；')
  lines.push('#   docs[].critical=false（V27 章节覆盖率降为 warn 不阻断）；')
  lines.push('#   protocol_anchors 留空（merger/verifier 跳过该机制）。均可事后按需精调。')
  lines.push('# ============================================================================ ')
  lines.push('')

  lines.push(`prd_file: ${pyStrValue(cfg.prd_file)}`)
  lines.push('# spec_id: 由 project/config/yxspec.json 自动派生，此处不硬编码')
  if (pyTruthy(cfg.track)) lines.push(`track: ${pyStrValue(cfg.track)}`)
  lines.push(`project_name: "${pyStrValue(cfg.project_name)}"`)
  lines.push(`product_model: "${pyStrValue(cfg.product_model)}"`)
  lines.push(`version: "${pyStrValue(cfg.version)}"`)
  lines.push('')
  const constraintFiles = asArray(cfg.constraint_files)
  if (constraintFiles.length > 0) {
    lines.push('# 项目级约束文档（含产品级隐性需求 implicit-prd，存在才注入）')
    lines.push('constraint_files:')
    for (const file of constraintFiles) lines.push(`  - ${pyStrValue(file)}`)
  } else {
    lines.push('constraint_files: []')
  }
  lines.push('')
  lines.push('changelog_md: |')
  for (const cl of pySplitLines(String(cfg.changelog_md ?? ''))) {
    lines.push(`  ${cl}`)
  }
  lines.push('')
  lines.push('# ── 域分片方案（来自 PRD §3.2.x 功能域 + §4 性能 P 类归域）────')
  lines.push('domains:')
  for (const item of asArray(cfg.domains)) {
    const dom = isRecord(item) ? item : {}
    lines.push('')
    lines.push(`  - id: ${pyStrValue(dom.id)}`)
    lines.push(`    name: ${pyStrValue(dom.name)}`)
    const prdIds = asArray(dom.prd_ids)
    if (prdIds.length > 0) {
      lines.push('    prd_ids:')
      for (const pid of prdIds) lines.push(`      - ${pyStrValue(pid)}`)
    } else {
      lines.push('    prd_ids: []')
    }
    lines.push('    constraint_focus: |')
    for (const cl of pySplitLines(String(dom.constraint_focus ?? ''))) {
      lines.push(`      ${cl}`)
    }
    const docs = asArray(dom.docs)
    if (docs.length > 0) {
      lines.push('    docs:')
      for (const docItem of docs) {
        const doc = isRecord(docItem) ? docItem : {}
        lines.push(`      - name: "${pyStrValue(doc.name)}"`)
        lines.push(`        purpose: "${pyStrValue(doc.purpose)}"`)
        lines.push(`        parsed_path: "${fieldString(doc.parsed_path)}"`)
        if (pyTruthy(doc.raw_path)) lines.push(`        raw_path: "${pyStrValue(doc.raw_path)}"`)
        else lines.push('        raw_path: null')
        lines.push(`        critical: ${pyTruthy(doc.critical) ? 'true' : 'false'}`)
      }
    } else {
      lines.push('    docs: []')
    }
  }
  lines.push('')
  lines.push('# ── 协议锚点表（留空 = merger/verifier 跳过，向后兼容）────')
  lines.push('protocol_anchors:')
  lines.push('  codes: {}')
  lines.push('  terms: {}')
  lines.push('')
  return lines.join('\n')
}
