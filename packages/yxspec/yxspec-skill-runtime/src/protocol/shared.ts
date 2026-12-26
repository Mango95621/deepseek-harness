/**
 * Run-directory and JSONL helpers shared by the YXSpec step-protocol tools.
 * @module @deepseek-ai/dsh-yxspec-skill-runtime/src/protocol/shared
 */

import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/** A JSON object record. */
export type JsonRecord = Record<string, unknown>

/**
 * Whether a value is a JSON object record.
 * @param value - value to inspect.
 * @returns true for a non-array object.
 */
export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Whether a path exists as a directory.
 * @param path - path to test.
 * @returns true when the path is a directory.
 */
export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths answer false.
    return false
  }
}

/**
 * Whether a path exists as a file.
 * @param path - path to test.
 * @returns true when the path is a file.
 */
export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths answer false.
    return false
  }
}

/** Format a local timestamp as `YYYY-MM-DDTHH:mm:ss`.
 * @param date - parameter.
 * @returns result.
 */
export function localIsoSeconds(date: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** Format a local timestamp as `YYYY-MM-DD HH:mm:ss`.
 * @param date - parameter.
 * @returns result.
 */
export function localDateTime(date: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** Format a local run stamp as `YYYYMMDD-HHMMSS`.
 * @param date - parameter.
 * @returns result.
 */
export function runStamp(date: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/** Current trace root for a stage, honouring `YXSPEC_TRACE_DIR`.
 * @param workspace - parameter.
 * @param stage - parameter.
 * @returns result.
 */
export function stageDir(workspace: string, stage: string): string {
  const base = process.env.YXSPEC_TRACE_DIR
  return base !== undefined && base.length > 0
    ? join(base, stage)
    : join(workspace, 'project', 'traceability', stage)
}

/**
 * Latest `RUN-*` directory under `<traceRoot>/<stage>/runs`, if any.
 * @param traceRoot - workspace-relative or absolute traceability root.
 * @param stage - stage name.
 * @returns the latest run id, or undefined when no run exists.
 */
export function latestRun(traceRoot: string, stage: string): string | undefined {
  const runs = join(resolve(traceRoot), stage, 'runs')
  if (!isDirectory(runs)) return undefined
  const candidates = readdirSync(runs)
    .filter(name => name.startsWith('RUN-') && isDirectory(join(runs, name)))
    .sort()
  return candidates.at(-1)
}

/**
 * Resolve the current run, creating a fresh skeleton directory when none exists.
 * @param traceRoot - workspace-relative or absolute traceability root.
 * @param stage - stage name.
 * @returns the current run id.
 */
export function ensureRun(traceRoot: string, stage: string): string {
  const existing = latestRun(traceRoot, stage)
  if (existing !== undefined) return existing
  const run = `RUN-${runStamp()}`
  mkdirSync(join(resolve(traceRoot), stage, 'runs', run), { recursive: true })
  return run
}

/**
 * Parse JSONL text, reporting malformed lines through `onBad`.
 * @param text - JSONL file content.
 * @param label - file label for diagnostics.
 * @param onBad - sink for malformed line diagnostics.
 * @returns parsed records in file order.
 */
export function parseJsonl(text: string, label: string, onBad: (line: string) => void): JsonRecord[] {
  const rows: JsonRecord[] = []
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim()
    if (line.length === 0) continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (isRecord(parsed)) rows.push(parsed)
    } catch (_error) {
      // Malformed JSONL lines are skipped with a diagnostic.
      onBad(`[report] 跳过坏行 ${label}:${index + 1}`)
    }
  }
  return rows
}

/**
 * Read one JSONL file, treating a missing file as empty.
 * @param path - file path.
 * @returns parsed records.
 */
export function readJsonl(path: string): JsonRecord[] {
  if (!isFile(path)) return []
  const label = path.split(/[\\/]/).at(-1) ?? path
  return parseJsonl(readFileSync(path, 'utf8'), label, (line) => {
    process.stderr.write(`${line}\n`)
  })
}

/**
 * Append one JSON line, creating parent directories.
 * @param path - target JSONL path.
 * @param record - record to serialize.
 */
export function appendJsonl(path: string, record: JsonRecord): void {
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${JSON.stringify(record)}
`, 'utf8')
}
