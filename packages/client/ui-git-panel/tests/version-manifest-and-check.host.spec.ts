/**
 * The version endpoint's own manifest read, its memo, and the shapes a GitHub
 * release response takes.
 *
 * `fetch` is stubbed throughout: the check is about how a response is read and
 * how failures are reported, never about reaching GitHub. The one case that
 * uses the shipped manifest asserts on facts the package controls (its version
 * and repository URL), so it cannot drift with a release.
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, expect, it, vi } from 'vitest'
import { checkLatestVersion, compareVersions, parseRepository, readVersionInfo } from '../src/host/version.ts'

const dirs: string[] = []

afterAll(() => {
  for (const dir of dirs) {
    expect(isUnderTempDir(dir)).toBe(true)
    rmSync(dir, { recursive: true, force: true })
  }
})

afterEach(() => {
  vi.unstubAllGlobals()
})

/** Refuse to delete anything that is not this suite's own temp directory. */
function isUnderTempDir (dir: string): boolean {
  return dir.startsWith(realpathSync.native(tmpdir())) || dirname(dir) === realpathSync.native(tmpdir())
}

/** A manifest file of this test's own, holding exactly `text`. */
function manifest (text: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'gp-version-')))
  dirs.push(dir)
  const path = join(dir, 'package.json')
  writeFileSync(path, text)
  return path
}

/** A response object with only the fields the check reads. */
function response (body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response
}

it('reads the shipped manifest when no path is given', async () => {
  const info = await readVersionInfo()
  // The package's own version and repository, read through the compiled
  // module's path rather than from any option.
  expect(info.current).toMatch(/^\d+\.\d+\.\d+/)
  expect(info.repositoryUrl).toBe('https://github.com/deepseek-ai/deepseek-harness')
  expect(info.checkedRemote).toBe(false)
  // A second read is served from the memo; it cannot disagree with the first.
  expect(await readVersionInfo()).toEqual(info)
})

it('refuses a manifest whose JSON is not an object', async () => {
  await expect(readVersionInfo({ manifestPath: manifest('null') })).rejects.toThrow('package.json is not an object')
  await expect(readVersionInfo({ manifestPath: manifest('42') })).rejects.toThrow('package.json is not an object')
})

it('reports a manifest with no version as the placeholder current version', async () => {
  const info = await readVersionInfo({ manifestPath: manifest(JSON.stringify({ repository: 'github:owner/repo' })) })
  expect(info.current).toBe('0.0.0')
  expect(info.repositoryUrl).toBe('https://github.com/owner/repo')
})

it('reports a check that failed with something other than an Error', async () => {
  // A rejecting transport need not reject with an Error (a stub, a string, a
  // response object): the endpoint still has to answer with a message.
  const info = await checkLatestVersion({
    manifestPath: manifest(JSON.stringify({ version: '0.1.0', repository: 'github:owner/repo' })),
    fetchFn: async () => { throw 'offline' },
  })
  expect(info).toMatchObject({ checkedRemote: true, error: 'Unable to reach GitHub' })
})

it('leaves a repository the host cannot turn into a github slug unparsed', () => {
  expect(parseRepository({ url: 'https://gitlab.com/owner/repo' })).toBeUndefined()
  expect(parseRepository('a single word')).toBeUndefined()
  expect(parseRepository({})).toBeUndefined()
  expect(parseRepository(7)).toBeUndefined()
})

it('compares versions whose cores and prerelease runs differ in length', () => {
  // A missing core segment counts as zero, so 1.0 equals 1.
  expect(compareVersions('1.0', '1')).toBe(0)
  expect(compareVersions('1', '1.0.1')).toBe(-1)
  expect(compareVersions('1.0.1', '1')).toBe(1)
  // A shorter prerelease run sorts below a longer one sharing its prefix.
  expect(compareVersions('1.0.0-alpha', '1.0.0-alpha.1')).toBe(-1)
  expect(compareVersions('1.0.0-alpha.1', '1.0.0-alpha')).toBe(1)
  // Non-numeric identifiers compare as text.
  expect(compareVersions('1.0.0-beta', '1.0.0-alpha')).toBe(1)
  expect(compareVersions('1.0.0-alpha', '1.0.0-beta')).toBe(-1)
  expect(compareVersions('1.0.0-beta', '1.0.0-beta')).toBe(0)
})

it('reports a response that carries no release tag', async () => {
  const info = await checkLatestVersion({
    manifestPath: manifest(JSON.stringify({ version: '0.1.0', repository: 'github:owner/repo' })),
    fetchFn: async () => response({ html_url: 'https://github.com/owner/repo/releases/tag/v1.0.0' }),
  })
  expect(info.checkedRemote).toBe(true)
  expect(info.latest).toBeUndefined()
  expect(info.error).toBe('GitHub response did not include a release tag')
})

it('reports a non-ok response with the status GitHub answered', async () => {
  const info = await checkLatestVersion({
    manifestPath: manifest(JSON.stringify({ version: '0.1.0', repository: 'github:owner/repo' })),
    fetchFn: async () => response({}, 403),
  })
  expect(info).toMatchObject({ checkedRemote: true, error: 'GitHub responded with 403' })
})

it('treats a non-object response body as carrying no tag', async () => {
  const path = manifest(JSON.stringify({ version: '0.1.0', repository: 'github:owner/repo' }))
  const info = await checkLatestVersion({ manifestPath: path, fetchFn: async () => response('not json') })
  expect(info.error).toBe('GitHub response did not include a release tag')
})

it('falls back to the releases page when the response names no github URL', async () => {
  const info = await checkLatestVersion({
    manifestPath: manifest(JSON.stringify({ version: '0.1.0', repository: 'github:owner/repo' })),
    fetchFn: async () => response({ tag_name: 'v0.2.0' }),
  })
  expect(info.latest).toBe('0.2.0')
  expect(info.updateAvailable).toBe(true)
  expect(info.releaseUrl).toBe('https://github.com/owner/repo/releases/latest')
})

it('serves a repeat anonymous check from its own memo, without a second request', async () => {
  // No options at all: the shipped manifest and the module-level memo are both
  // in play, which is how the panel's own About dialog asks.
  let calls = 0
  vi.stubGlobal('fetch', async () => {
    calls += 1
    return response({ tag_name: 'v0.0.1', html_url: 'https://github.com/deepseek-ai/deepseek-harness/releases/tag/v0.0.1' })
  })
  const first = await checkLatestVersion()
  expect(first).toMatchObject({ checkedRemote: true, latest: '0.0.1' })
  const second = await checkLatestVersion()
  expect(second).toEqual(first)
  expect(calls, 'the second call was served from the memo').toBe(1)
})
