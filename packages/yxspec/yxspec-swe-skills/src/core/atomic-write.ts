/**
 * Cross-platform atomic file writes: same-directory temp file, fsync, then a
 * permission-retried rename.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/core/atomic-write
 */

import { randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

const RENAME_MAX_ATTEMPTS = 6
const RENAME_BASE_DELAY_MS = 20

/* jscpd:ignore-start -- Python-compatible JSON and timing helpers. */

/** Recursively encode one value with Python `json.dumps` default separators. */
function encodePyJson(value: unknown, ensureAscii: boolean): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'string') return encodePyJsonString(value, ensureAscii)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN'
    if (value === Infinity) return 'Infinity'
    if (value === -Infinity) return '-Infinity'
    return String(value)
  }
  if (typeof value === 'bigint') return String(value)
  if (Array.isArray(value)) {
    return `[${value.map(item => encodePyJson(item, ensureAscii)).join(', ')}]`
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => `${encodePyJsonString(key, ensureAscii)}: ${encodePyJson(item, ensureAscii)}`)
    return `{${entries.join(', ')}}`
  }
  return 'null'
}

/** Encode one JSON string literal using Python escaping rules. */
function encodePyJsonString(value: string, ensureAscii: boolean): string {
  let out = '"'
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (character === '"') out += '\\"'
    else if (character === '\\') out += '\\\\'
    else if (character === '\b') out += '\\b'
    else if (character === '\f') out += '\\f'
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else if (code < 0x20 || (ensureAscii && code >= 0x7f)) {
      if (code <= 0xffff) {
        out += `\\u${code.toString(16).padStart(4, '0')}`
      } else {
        const offset = code - 0x10000
        out += `\\u${(0xd800 + (offset >> 10)).toString(16).padStart(4, '0')}`
        out += `\\u${(0xdc00 + (offset & 0x3ff)).toString(16).padStart(4, '0')}`
      }
    } else {
      out += character
    }
  }
  return `${out}"`
}

/** Escape non-ASCII code points in already-serialized JSON. */
function escapeNonAscii(text: string): string {
  let output = ''
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    if (code <= 0x7e) {
      output += character
    } else if (code <= 0xffff) {
      output += `\\u${code.toString(16).padStart(4, '0')}`
    } else {
      const offset = code - 0x10000
      output += `\\u${(0xd800 + (offset >> 10)).toString(16).padStart(4, '0')}`
      output += `\\u${(0xdc00 + (offset & 0x3ff)).toString(16).padStart(4, '0')}`
    }
  }
  return output
}

/**
 * Serialize a value with Python `json.dumps` formatting.
 * @param value - value to serialize.
 * @param ensureAscii - escape code points outside ASCII.
 * @param indent - indentation width, or null for single-line output.
 * @returns serialized JSON text.
 */
function pyJsonDumps(value: unknown, ensureAscii: boolean, indent: number | null): string {
  if (indent !== null) {
    const text = JSON.stringify(value, null, indent)
    return ensureAscii ? escapeNonAscii(text) : text
  }
  return encodePyJson(value, ensureAscii)
}

/** Block the current thread for a number of milliseconds. */
function sleepSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

/** Read the Node error code of a thrown value without assuming its shape. */
function nodeErrorCode(error: unknown): string {
  if (typeof error !== 'object' || error === null) return ''
  const code: unknown = Reflect.get(error, 'code')
  return typeof code === 'string' ? code : ''
}

/* jscpd:ignore-end */

/** Whether a rename failure is the retryable Windows permission error. */
function isRetryableRenameError(error: unknown): boolean {
  const code = nodeErrorCode(error)
  return code === 'EACCES' || code === 'EPERM'
}

/** Rename a temporary file onto its target with Windows permission retries. */
function replaceWithRetry(temporary: string, target: string): void {
  let lastError: unknown
  for (let attempt = 0; attempt < RENAME_MAX_ATTEMPTS; attempt += 1) {
    try {
      renameSync(temporary, target)
      return
    } catch (error) {
      if (!isRetryableRenameError(error)) throw error
      lastError = error
      if (attempt < RENAME_MAX_ATTEMPTS - 1) {
        sleepSync(RENAME_BASE_DELAY_MS * 2 ** attempt)
      }
    }
  }
  if (lastError instanceof Error) throw lastError
  throw new Error('atomic write rename failed')
}

/** Write a temporary file in the target directory and atomically rename it. */
function writeAtomically(path: string, writer: (descriptor: number) => void): void {
  const directory = dirname(path)
  mkdirSync(directory, { recursive: true })
  const temporary = join(
    directory,
    `.${basename(path)}.${randomBytes(8).toString('hex')}.tmp`,
  )
  let descriptor: number | undefined
  try {
    descriptor = openSync(temporary, 'wx', 0o644)
    writer(descriptor)
    fsyncSync(descriptor)
    closeSync(descriptor)
    descriptor = undefined
    replaceWithRetry(temporary, path)
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor)
      } catch (_closeError) {
        // The descriptor may already be closed; keep the original write failure.
      }
    }
    try {
      unlinkSync(temporary)
    } catch (_unlinkError) {
      // Missing temp files are fine; keep the original write failure.
    }
    throw error
  }
}

/** Options for {@link atomicWriteText}. */
export interface AtomicWriteTextOptions {
  /** Text encoding used for the temp file (default utf-8). */
  encoding?: BufferEncoding
}

/**
 * Atomically write text to a path, creating missing parent directories.
 * @param path - target file path.
 * @param text - text content to write.
 * @param options - text encoding options.
 */
export function atomicWriteText(
  path: string,
  text: string,
  options: AtomicWriteTextOptions = {},
): void {
  const encoding = options.encoding ?? 'utf8'
  writeAtomically(path, (descriptor) => {
    writeFileSync(descriptor, text, { encoding })
  })
}

/**
 * Atomically write binary data to a path, creating missing parent directories.
 * @param path - target file path.
 * @param data - bytes to write.
 */
export function atomicWriteBytes(path: string, data: Uint8Array): void {
  writeAtomically(path, (descriptor) => {
    writeFileSync(descriptor, data)
  })
}

/** Options for {@link atomicWriteJson}. */
export interface AtomicWriteJsonOptions {
  /** Indentation width; null emits single-line JSON (default 2). */
  indent?: number | null
  /** Escape non-ASCII code points like Python `ensure_ascii=True` (default false). */
  ensureAscii?: boolean
  /** Text encoding used for the file (default utf-8). */
  encoding?: BufferEncoding
}

/**
 * Atomically write a JSON document with Python `json.dumps`-compatible output.
 * @param path - target `.json` path.
 * @param value - JSON-serializable value.
 * @param options - indentation, ASCII escaping, and encoding options.
 */
export function atomicWriteJson(
  path: string,
  value: unknown,
  options: AtomicWriteJsonOptions = {},
): void {
  const indent = options.indent === undefined ? 2 : options.indent
  const ensureAscii = options.ensureAscii ?? false
  const text = pyJsonDumps(value, ensureAscii, indent)
  atomicWriteText(path, text, options.encoding === undefined ? {} : { encoding: options.encoding })
}
