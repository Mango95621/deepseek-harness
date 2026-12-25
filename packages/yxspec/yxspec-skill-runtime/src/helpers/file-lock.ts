/**
 * Cross-platform exclusive lock file helper.
 * @module @deepseek-ai/dsh-yxspec-skill-runtime/src/helpers/file-lock
 */

import { closeSync, mkdirSync, openSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * Run `fn` while holding an exclusive sidecar lock for `path`.
 * @param path - locked resource path; the lock lives at `<dir>/.<name>.lock`.
 * @param blocking - whether to wait for the lock; false fails immediately.
 * @param fn - work protected by the lock.
 * @returns the callback result.
 */
export async function withFileLock<T>(path: string, blocking: boolean, fn: () => T | Promise<T>): Promise<T> {
  const base = path.split(/[\\/]/).at(-1) ?? path
  const lockPath = join(dirname(path), `.${base}.lock`)
  mkdirSync(dirname(lockPath), { recursive: true })
  let fd: number | undefined
  for (;;) {
    try {
      fd = openSync(lockPath, 'wx')
      break
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String(error.code) : ''
      if (code !== 'EEXIST') throw error
      if (!blocking) throw new Error(`file_lock: ${lockPath} is locked by another process`)
      await new Promise(resolveDelay => setTimeout(resolveDelay, 10))
    }
  }
  try {
    return await fn()
  } finally {
    try {
      closeSync(fd)
    } finally {
      try {
        unlinkSync(lockPath)
      } catch (_error) {
        // The lock file may already be gone; release stays best-effort.
      }
    }
  }
}
