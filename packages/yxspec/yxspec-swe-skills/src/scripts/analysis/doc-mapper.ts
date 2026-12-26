/**
 * Raw-document heading anchor pre-scan for Step 2.1 (`doc_anchor_index.json`).
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/doc-mapper
 */

import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  asArray,
  isRecord,
  normalizePath,
  pySplitLines,
  pyStrValue,
  pyTruthy,
  resolveDocPath,
} from './partial-io.ts'
import type { JsonRecord } from './partial-io.ts'

export { resolveDocPath }

/** Non-requirement section heading filter, aligned with verifier V27. */
// oxlint-disable-next-line @stylistic/max-len
const NON_REQ_HEADERS = /(目录|前言|编写说明|编写规范|修订(历史|记录|说明)|变更(历史|记录)|版本(历史|记录|履历|说明)|术语(表|定义)?|缩略(语|词)|引用(文件|文献|文档)|参考(文件|文献|文档)|致谢|封面|联系方式|联系人|审核|批准|发布说明|版权)/i

/** Section-number pattern (`2.1`, `2.1.3`, `表A.5`, `附录A`). */
const SEC_NUM_RE = /^(\d+(?:\.\d+)*\.?|表[A-Z]\.\d+|附录[A-Z])/

/** One heading anchor extracted from a markdown document. */
export interface DocAnchor {
  /** Section number, or empty when unnumbered. */
  section: string
  /** Full heading title. */
  title: string
  /** GitHub-flavored markdown anchor slug. */
  anchor: string
  /** 1-based line number. */
  line: number
  /** Heading level (1-4). */
  level: number
}

/** Anchor entry for one parsed document. */
export interface DocAnchorDocument {
  /** Resolved document path. */
  path: string
  /** Whether the document is a critical source. */
  critical: boolean
  /** Extracted anchors. */
  anchors: DocAnchor[]
}

/** Index written to `doc_anchor_index.json`. */
export interface DocAnchorIndex {
  /** Documents keyed by basename. */
  documents: Record<string, DocAnchorDocument>
  /** Aggregate counts. */
  stats: { doc_count: number; anchor_count: number }
}

function slugify(title: string): string {
  let text = title.trim().toLowerCase()
  text = text.replace(/[(){}（）\[\],，.。、:：;；!！?？]/g, '')
  text = text.replace(/\s+/g, '-')
  return text
}

/**
 * Scan H1-H4 anchors from one markdown document, filtering non-requirement chapters.
 * @param mdPath - markdown file path.
 * @returns extracted anchors.
 */
export function extractMdAnchors(mdPath: string): DocAnchor[] {
  if (!existsSync(mdPath) || !mdPath.toLowerCase().endsWith('.md')) return []
  let text: string
  try {
    text = readFileSync(mdPath, 'utf8')
  } catch (_error) {
    // Unreadable or non-UTF-8 documents contribute no anchors.
    return []
  }
  const anchors: DocAnchor[] = []
  let lineNo = 0
  for (const line of pySplitLines(text)) {
    lineNo += 1
    const match = /^(#{1,4})\s+(.+?)\s*$/.exec(line)
    if (!match) continue
    const level = (match[1] ?? '').length
    const title = (match[2] ?? '').trim()
    if (NON_REQ_HEADERS.test(title)) continue
    const snm = SEC_NUM_RE.exec(title)
    let section = ''
    if (snm) {
      let secRaw = snm[1] ?? ''
      const end = snm[0].length
      if (end < title.length && /\p{L}/u.test(title[end] ?? '') && secRaw.includes('.')) {
        secRaw = secRaw.slice(0, secRaw.lastIndexOf('.'))
      }
      section = secRaw.replace(/\.+$/g, '')
    } else {
      const fallback = /条目\s*\d+\s*[:：]\s*(\d+(?:\.\d+)+)/.exec(title)
      section = fallback ? fallback[1] ?? '' : ''
    }
    anchors.push({ section, title, anchor: slugify(title), line: lineNo, level })
  }
  return anchors
}

/**
 * Build the anchor index for every document declared in `config.domains[*].docs[*]`.
 * @param configObj - loaded swe-swr config.
 * @param cwd - workspace root for resolving document paths.
 * @returns index with documents keyed by basename and aggregate stats.
 */
export function buildDocAnchorIndex(configObj: JsonRecord, cwd = '.'): DocAnchorIndex {
  const seen: Record<string, DocAnchorDocument> = {}
  for (const domain of asArray(configObj.domains)) {
    if (!isRecord(domain)) continue
    for (const doc of asArray(domain.docs)) {
      if (!isRecord(doc)) continue
      const parsed = pyTruthy(doc.parsed_path)
        ? pyStrValue(doc.parsed_path)
        : (pyTruthy(doc.raw_path) ? pyStrValue(doc.raw_path) : '')
      if (!parsed) continue
      const real = resolveDocPath(parsed, cwd)
      if (real === null) continue
      const name = real.replaceAll('\\', '/').split('/').at(-1) ?? real
      if (Object.hasOwn(seen, name)) continue
      const anchors = extractMdAnchors(resolve(cwd, real))
      seen[name] = {
        path: normalizePath(real),
        critical: pyTruthy(doc.critical),
        anchors,
      }
    }
  }
  const totalAnchors = Object.values(seen).reduce((sum, entry) => sum + entry.anchors.length, 0)
  return {
    documents: seen,
    stats: {
      doc_count: Object.keys(seen).length,
      anchor_count: totalAnchors,
    },
  }
}
