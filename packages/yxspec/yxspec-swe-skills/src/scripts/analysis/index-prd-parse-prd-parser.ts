/**
 * Vendored single-source PRD parser for the index-prd-parse step.
 * Re-exports the shared structural parser in `prd-parser.ts`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/index-prd-parse-prd-parser
 */

export {
  ID_CANDIDATES,
  detectIdPattern,
  extractClassLetter,
  extractPerfPrefix,
  slugify,
  scanHeadings,
  identifyDomains,
  parseSourceCell,
  extractEntriesFromTable,
  extractRefDocs,
  splitDocName,
  parsePrd,
  save,
} from './prd-parser.ts'
export type {
  HeadingRecord,
  FunctionalDomain,
  SourceDoc,
  PrdEntry,
  RefDoc,
  ParsedPrd,
} from './prd-parser.ts'
