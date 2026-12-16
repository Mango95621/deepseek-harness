/**
 * The two platform-dependent path rules of the repository scanner.
 *
 * `samePath` and `isWithin` decide whether a selector stayed inside the cwd,
 * and both branch on `process.platform`: win32 compares case-insensitively, the
 * POSIX arm compares exactly. Only one arm run on any one host, so each is
 * driven here through a stubbed `process.platform`. The paths are built with
 * the host's own separator, because `node:path`'s `sep` is fixed at import time
 * and is not something a stub can reach — this way the cases assert the two
 * *comparison* rules, which are the part that differs, on any host.
 */
import { join, sep } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

import { isWithin, samePath } from '../src/host/repos.ts'

const ROOT = join('work', 'repo')
const NESTED = join(ROOT, 'site', 'app')
const SIBLING = join('work', 'repository')

afterEach(() => { vi.restoreAllMocks() })

/** Pin `process.platform` for one case. */
function onPlatform (platform: NodeJS.Platform): void {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform)
}

it('win32 compares two paths case-insensitively', () => {
  onPlatform('win32')
  expect(samePath(ROOT, ROOT)).toBe(true)
  expect(samePath(ROOT, ROOT.toUpperCase())).toBe(true)
  expect(samePath(ROOT, SIBLING)).toBe(false)
})

it('POSIX compares two paths exactly', () => {
  onPlatform('linux')
  expect(samePath(ROOT, ROOT)).toBe(true)
  expect(samePath(ROOT, ROOT.toUpperCase())).toBe(false)
})

it('win32 reads a case-different descendant as inside', () => {
  onPlatform('win32')
  expect(isWithin(ROOT.toUpperCase(), NESTED)).toBe(true)
})

it('POSIX reads a case-different descendant as outside', () => {
  onPlatform('linux')
  expect(isWithin(ROOT.toUpperCase(), NESTED)).toBe(false)
})

it('a descendant is inside and a longer sibling name is not, on both platforms', () => {
  for (const platform of ['win32', 'linux'] as const) {
    onPlatform(platform)
    expect(isWithin(ROOT, NESTED), platform).toBe(true)
    expect(isWithin(ROOT, SIBLING), platform).toBe(false)
    // The root itself is the boundary case: `samePath` answers before the
    // prefix test ever runs.
    expect(isWithin(ROOT, ROOT), platform).toBe(true)
  }
})

it('a root already ending in the separator is not prefixed twice', () => {
  onPlatform('linux')
  expect(isWithin(ROOT + sep, NESTED)).toBe(true)
  expect(isWithin(ROOT + sep, SIBLING)).toBe(false)
})
