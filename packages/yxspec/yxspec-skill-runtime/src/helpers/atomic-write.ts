/**
 * Atomic text and JSON writes through a same-directory temp file and rename.
 * @module @deepseek-ai/dsh-yxspec-skill-runtime/src/helpers/atomic-write
 */

import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomBytes } from 'node:crypto'

const RETRYABLE = new Set(['EACCES', 'EPERM'])

/**
 * Atomically replace a file after writing and fsyncing a sibling temp file.
 * @param path - target path.
 * @param data - text or binary content.
 */
function atomicWrite(path: string, data: string | Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  let fd: number | undefined
  try {
    fd = openSync(tmp, 'w')
    if (typeof data === 'string') writeFileSync(fd, data, 'utf8')
    else writeFileSync(fd, data)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(tmp, path)
        return
      } catch (error) {
        const code = error instanceof Error && 'code' in error ? String(error.code) : ''
        if (!RETRYABLE.has(code) || attempt >= 5) throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * 2 ** attempt)
      }
    }
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch (_closeError) {
        // Ignore close failure while unwinding a write error.
      }
    }
    try {
      unlinkSync(tmp)
    } catch (_unlinkError) {
      // Ignore missing temp cleanup; the original write error is rethrown.
    }
    throw error
  }
}

/**
 * Atomically write UTF-8 text.
 * @param path - target path.
 * @param text - text content.
 * @param encoding - text encoding, defaults to utf-8.
 */
export function atomicWriteText(path: string, text: string, encoding: BufferEncoding = 'utf8'): void {
  if (encoding === 'utf8') {
    atomicWrite(path, text)
    return
  }
  atomicWrite(path, Buffer.from(text, encoding))
}

/**
 * Atomically write JSON with Python-compatible indentation.
 * @param path - target path.
 * @param value - JSON-serializable value.
 * @param indent - indentation width or undefined for compact JSON.
 */
export function atomicWriteJson(path: string, value: unknown, indent: number | undefined = 2): void {
  atomicWriteText(path, `${JSON.stringify(value, null, indent)}\n`)
}
