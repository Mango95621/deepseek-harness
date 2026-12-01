/**
 * The conformance rules a project's standard states for its documents, as checks the host
 * can run.
 *
 * The rules are the standard's, not this seam's: the value sets below are closed exactly
 * where the standard closes them, so a finding means a document departs from the standard
 * rather than from a preference. Each check reports every finding it finds instead of
 * stopping at the first, because a document being brought to standard is read once and
 * fixed in one pass.
 *
 * Nothing here reads a file or decides what to do with a finding. Conformance is reported;
 * whether a finding blocks belongs to whoever asks, because the standard treats a document
 * this system generated and a document a project already held differently.
 * @module @deepseek-ai/dsh-yxspec/conformance
 */

import { ASPICE_INFORMATION_ITEMS, ASPICE_PROCESSES } from './types.ts'

/**
 * The sidecar that carries one document's metadata.
 *
 * The standard allows the metadata to live in a sidecar file or in the document's own
 * properties. A sidecar is what this seam reads: a document's own properties are a
 * format-specific store, while a sidecar sits beside the artifact at a path the ledger can
 * find with the same wildcards its artifact was declared with.
 * @param path - the document's workspace-relative path.
 * @returns the sidecar path, or `undefined` for a path with no filename extension, which
 *   is a tree rather than a document.
 */
export function conformanceSidecarPath(path: string): string | undefined {
  const dot = path.lastIndexOf('.')
  const slash = path.lastIndexOf('/')
  if (dot <= slash || dot === path.length - 1) return undefined
  return `${path.slice(0, dot)}.meta.json`
}

/** One departure from the standard, named by the rule it breaks. */
export interface YxspecFinding {
  /** The field or rule that failed, e.g. `status`. */
  readonly rule: string
  /** What the document holds and what the standard requires instead. */
  readonly detail: string
}

/** The values the standard allows for a document's `status`. */
export const DOCUMENT_STATUSES = ['draft', 'in_review', 'approved', 'baselined', 'obsolete'] as const

/**
 * The fields every information-item document carries, as the standard lists them.
 *
 * A document that omits one is not a document the standard recognises, which is why the
 * check reports a missing field rather than skipping the rule that reads it.
 */
export const DOCUMENT_METADATA_FIELDS = [
  'doc_id', 'doc_name', 'process', 'info_item', 'version', 'status', 'owner',
  'reviewers', 'approved_by', 'upstream', 'downstream', 'baseline_date',
] as const

/**
 * The fields the standard stores as lists.
 *
 * A list is written as an empty array rather than omitted, so a document that carries no
 * reviewers or references still states that it has none — the difference between "none" and
 * "not recorded" is one the standard's readers ask about.
 */
export const DOCUMENT_METADATA_LIST_FIELDS = ['reviewers', 'upstream', 'downstream'] as const

/** The values the standard allows for a requirement's `type`. */
export const REQUIREMENT_TYPES = ['functional', 'nonfunctional', 'safety', 'security'] as const

/** The values the standard allows for a requirement's `priority`. */
export const REQUIREMENT_PRIORITIES = ['high', 'medium', 'low'] as const

/** The values the standard allows for a requirement's `asil`. */
export const REQUIREMENT_ASIL_LEVELS = ['QM', 'A', 'B', 'C', 'D'] as const

/** The values the standard allows for a requirement's `verification_method`. */
export const VERIFICATION_METHODS = ['test', 'analysis', 'inspection', 'demonstration'] as const

/**
 * The test levels the standard defines, each bound to the process it verifies.
 *
 * The binding is part of the rule: a case that names a level and a different process is
 * claiming a verification the standard does not place there, which is how the levels get
 * conflated — an integration result offered as qualification evidence.
 */
export const TEST_LEVELS = [
  { level: 'unit', process: 'SWE.4' },
  { level: 'integration', process: 'SWE.5' },
  { level: 'software_qualification', process: 'SWE.6' },
  { level: 'system_integration', process: 'SYS.4' },
  { level: 'system', process: 'SYS.5' },
  { level: 'hardware_design', process: 'HWE.3' },
  { level: 'hardware_requirement', process: 'HWE.4' },
  { level: 'product', process: 'VAL.1' },
] as const

/** Read one field of a parsed document record. */
function field(record: Record<string, unknown>, key: string): unknown {
  return record[key]
}

/** Whether a value is a non-empty string. */
function asText(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Turn any value into a parsed record, so a caller can hand over whatever JSON held. */
function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
}

/**
 * Check one document's metadata against the standard.
 *
 * The referential rule — that `upstream` and `downstream` name doc_ids that exist — is not
 * checked here: it is a property of the project's whole document set rather than of one
 * record, and it belongs to whatever holds that set.
 * @param metadata - the parsed metadata, from a sidecar file or the document's properties.
 * @returns every departure found, in field order; empty when the metadata conforms.
 */
export function checkDocumentMetadata(metadata: unknown): readonly YxspecFinding[] {
  const record = asRecord(metadata)
  const findings: YxspecFinding[] = []
  for (const key of DOCUMENT_METADATA_FIELDS) {
    if (field(record, key) === undefined) {
      findings.push({ rule: key, detail: `缺少必填字段 ${key}。` })
    }
  }

  const process = asText(field(record, 'process'))
  if (process !== undefined && !ASPICE_PROCESSES.some(code => code === process)) {
    findings.push({ rule: 'process', detail: `过程编号「${process}」不在标准的过程清单中。` })
  }

  const infoItem = asText(field(record, 'info_item'))
  if (infoItem !== undefined && !INFO_ITEM_CODES.has(infoItem)) {
    findings.push({ rule: 'info_item', detail: `信息项编号「${infoItem}」不在标准的编号表中。` })
  }

  const status = asText(field(record, 'status'))
  if (status !== undefined && !DOCUMENT_STATUSES.some(allowed => allowed === status)) {
    findings.push({
      rule: 'status',
      detail: `状态「${status}」不在 ${DOCUMENT_STATUSES.join(' / ')} 之内。`,
    })
  }

  for (const key of ['upstream', 'downstream'] as const) {
    const value = field(record, key)
    if (value !== undefined && !Array.isArray(value)) {
      findings.push({ rule: key, detail: `${key} 必须是 doc_id 数组。` })
    }
  }
  return findings
}

/** Every category code the standard's information-item table assigns. */
const INFO_ITEM_CODES: ReadonlySet<string> = new Set(
  ASPICE_INFORMATION_ITEMS.flatMap(item => (item.code === undefined ? [] : [item.code])),
)

/**
 * Check one requirement entry against the standard.
 * @param entry - the parsed entry.
 * @returns every departure found; empty when the entry conforms.
 */
export function checkRequirementEntry(entry: unknown): readonly YxspecFinding[] {
  const record = asRecord(entry)
  const findings: YxspecFinding[] = []
  if (asText(field(record, 'id')) === undefined) {
    findings.push({ rule: 'id', detail: '需求条目缺少 id。' })
  }
  if (asText(field(record, 'text')) === undefined) {
    findings.push({ rule: 'text', detail: '需求条目缺少 text。' })
  }
  findings.push(...checkMember(record, 'type', REQUIREMENT_TYPES))
  findings.push(...checkMember(record, 'priority', REQUIREMENT_PRIORITIES))
  findings.push(...checkMember(record, 'asil', REQUIREMENT_ASIL_LEVELS))
  findings.push(...checkMember(record, 'verification_method', VERIFICATION_METHODS))
  findings.push(...checkMember(record, 'status', DOCUMENT_STATUSES))
  if (field(record, 'derived') !== undefined && typeof field(record, 'derived') !== 'boolean') {
    findings.push({ rule: 'derived', detail: 'derived 必须是布尔值。' })
  }
  for (const key of ['upstream', 'downstream'] as const) {
    const value = field(record, key)
    if (value !== undefined && !Array.isArray(value)) {
      findings.push({ rule: key, detail: `${key} 必须是既有条目 ID 的数组。` })
    }
  }
  return findings
}

/**
 * Check one test case against the standard.
 * @param entry - the parsed case.
 * @returns every departure found; empty when the case conforms.
 */
export function checkTestCase(entry: unknown): readonly YxspecFinding[] {
  const record = asRecord(entry)
  const findings: YxspecFinding[] = []
  for (const key of ['id', 'title', 'expected', 'result'] as const) {
    if (asText(field(record, key)) === undefined) {
      findings.push({ rule: key, detail: `测试用例缺少 ${key}。` })
    }
  }
  for (const key of ['covers', 'steps'] as const) {
    const value = field(record, key)
    if (value !== undefined && !Array.isArray(value)) {
      findings.push({ rule: key, detail: `${key} 必须是数组。` })
    }
  }

  const level = asText(field(record, 'level'))
  const process = asText(field(record, 'process'))
  if (level !== undefined) {
    const declared = TEST_LEVELS.find(candidate => candidate.level === level)
    if (declared === undefined) {
      findings.push({
        rule: 'level',
        detail: `验证层级「${level}」不在 ${TEST_LEVELS.map(candidate => candidate.level).join(' / ')} 之内。`,
      })
    } else if (process !== undefined && process !== declared.process) {
      // The levels are the ones most often conflated, and naming both is how a case claims
      // a verification the standard does not place at that process.
      findings.push({
        rule: 'process',
        detail: `层级 ${level} 属于 ${declared.process}，用例却声明为 ${process}。`,
      })
    }
  }
  return findings
}

/** Report a field that is present but holds a value outside a closed set. */
function checkMember(
  record: Record<string, unknown>,
  key: string,
  allowed: readonly string[],
): readonly YxspecFinding[] {
  const value = asText(record[key])
  if (value === undefined || allowed.some(candidate => candidate === value)) return []
  return [{ rule: key, detail: `${key} 取值「${value}」不在 ${allowed.join(' / ')} 之内。` }]
}
