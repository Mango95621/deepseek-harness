/**
 * Cross-platform exclusive file lock keyed by a dot-prefixed sidecar lock file.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/core/file-lock
 */

import { closeSync, mkdirSync, openSync, unlinkSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

const BLOCKING_RETRY_DELAY_MS = 25

/** Options for {@link fileLock} and {@link withFileLock}. */
export interface FileLockOptions {
  /** Wait for the lock when true; fail immediately when false (default true). */
  blocking?: boolean
}

/** Handle returned by {@link fileLock}. */
export interface FileLockHandle {
  /** Release the lock and remove the sidecar lock file. */
  release(): void
}

/** Raised when a non-blocking lock acquisition finds the lock already held. */
export class FileLockError extends Error {
  /** Node-compatible non-blocking error code. */
  readonly code = 'EWOULDBLOCK'
  /** Lock file path that was contested. */
  readonly lockPath: string

  /**
   * Create a lock acquisition error.
   * @param lockPath - contested lock file path.
   */
  constructor(lockPath: string) {
    super(`file_lock: ${lockPath} is locked by another process`)
    this.name = 'BlockingIOError'
    this.lockPath = lockPath
  }
}

/** Sleep synchronously for one polling interval. */
function sleepSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

/** Read the Node error code of a thrown value without assuming its shape. */
function nodeErrorCode(error: unknown): string {
  if (typeof error !== 'object' || error === null) return ''
  const code: unknown = Reflect.get(error, 'code')
  return typeof code === 'string' ? code : ''
}

/**
 * Acquire an exclusive lock file derived from the target path.
 *
 * The lock path is `.<target-name>.lock` in the target's directory. Callers
 * must invoke {@link FileLockHandle.release} or prefer {@link withFileLock}.
 * @param path - target file path.
 * @param options - blocking mode; non-blocking throws {@link FileLockError}.
 * @returns a handle that releases and removes the lock file.
 */
export function fileLock(path: string, options: FileLockOptions = {}): FileLockHandle {
  const blocking = options.blocking ?? true
  const lockPath = join(dirname(path), `.${basename(path)}.lock`)
  mkdirSync(dirname(lockPath), { recursive: true })

  let descriptor: number
  for (;;) {
    try {
      descriptor = openSync(lockPath, 'wx', 0o644)
      break
    } catch (error) {
      if (nodeErrorCode(error) !== 'EEXIST') throw error
      if (!blocking) throw new FileLockError(lockPath)
      sleepSync(BLOCKING_RETRY_DELAY_MS)
    }
  }

  let released = false
  return {
    release(): void {
      if (released) return
      released = true
      try {
        closeSync(descriptor)
      } finally {
        try {
          unlinkSync(lockPath)
        } catch (_error) {
          // The lock file may already be gone; release stays idempotent.
        }
      }
    },
  }
}

/**
 * Run a callback while holding an exclusive lock on a target path.
 * @param path - target file path.
 * @param callback - synchronous critical section.
 * @param options - blocking mode; non-blocking throws {@link FileLockError}.
 * @returns the callback's return value.
 */
export function withFileLock<T>(
  path: string,
  callback: () => T,
  options: FileLockOptions = {},
): T {
  const handle = fileLock(path, options)
  try {
    return callback()
  } finally {
    handle.release()
  }
}
