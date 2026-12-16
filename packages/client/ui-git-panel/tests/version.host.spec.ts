/**
 * Version-check unit tests: semver comparison, repository URL parsing, and the
 * GitHub-release check with a mocked fetch (no network).
 */
import { expect, it } from 'vitest'

import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compareVersions, parseRepository, readVersionInfo, checkLatestVersion } from '../src/host/index.ts'
import type { VersionFetch } from '../src/host/version.ts'

/** A fetch that answers one release body as a real JSON response, with no network. */
function jsonFetch (body: unknown): VersionFetch {
  return async () => Response.json(body)
}

it('compareVersions orders core and prerelease correctly', () => {
  expect(compareVersions('1.2.0', '1.1.9')).toBe(1)
  expect(compareVersions('0.1.0', '0.2.0')).toBe(-1)
  expect(compareVersions('1.0.0', '1.0.0')).toBe(0)
  expect(compareVersions('v0.2.0', '0.2.0')).toBe(0)
  // a release outranks a prerelease sharing the same core
  expect(compareVersions('0.2.0', '0.2.0-beta.1')).toBe(1)
  expect(compareVersions('0.2.0-beta.1', '0.2.0')).toBe(-1)
  // prerelease identifiers compare segment-wise, numeric parts numerically
  expect(compareVersions('0.2.0-beta.2', '0.2.0-beta.1')).toBe(1)
  expect(compareVersions('0.2.0-beta.1', '0.2.0-beta.2')).toBe(-1)
  expect(compareVersions('0.2.0-rc.10', '0.2.0-rc.2')).toBe(1)
  expect(compareVersions('0.2.0-beta.1', '0.2.0-beta.1')).toBe(0)
})

it('parseRepository extracts owner/repo from the common forms', () => {
  expect(parseRepository('git+https://github.com/xbzbing/dsh-git-panel.git')).toEqual({ owner: 'xbzbing', repo: 'dsh-git-panel' })
  expect(parseRepository({ url: 'git@github.com:foo/bar.git' })).toEqual({ owner: 'foo', repo: 'bar' })
  expect(parseRepository('github:foo/bar')).toEqual({ owner: 'foo', repo: 'bar' })
  expect(parseRepository('foo/bar')).toEqual({ owner: 'foo', repo: 'bar' })
  expect(parseRepository(undefined)).toBe(undefined)
})

function writeManifest(version: string, repository?: string): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'gp-ver-'))
  const path = join(dir, 'package.json')
  writeFileSync(path, JSON.stringify({ version, ...(repository ? { repository } : {}) }))
  return { dir, path }
}

it('readVersionInfo reads the local version + repository URL, no network', async () => {
  const { dir, path } = writeManifest('0.1.0', 'git+https://github.com/xbzbing/dsh-git-panel.git')
  try {
    const info = await readVersionInfo({ manifestPath: path })
    expect(info.current).toBe('0.1.0')
    expect(info.repositoryUrl).toBe('https://github.com/xbzbing/dsh-git-panel')
    expect(info.checkedRemote).toBe(false)
    expect(info.updateAvailable).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('checkLatestVersion flags a newer remote release via mocked fetch', async () => {
  const { dir, path } = writeManifest('0.1.0', 'git+https://github.com/xbzbing/dsh-git-panel.git')
  try {
    const fetchFn = jsonFetch({ tag_name: 'v0.2.0', html_url: 'https://github.com/xbzbing/dsh-git-panel/releases/tag/v0.2.0' })
    const info = await checkLatestVersion({ manifestPath: path, fetchFn })
    expect(info.checkedRemote).toBe(true)
    expect(info.latest).toBe('0.2.0')
    expect(info.updateAvailable).toBe(true)
    expect(info.releaseUrl).toBe('https://github.com/xbzbing/dsh-git-panel/releases/tag/v0.2.0')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('checkLatestVersion reports up-to-date when tags match', async () => {
  const { dir, path } = writeManifest('0.2.0', 'git+https://github.com/xbzbing/dsh-git-panel.git')
  try {
    const fetchFn = jsonFetch({ tag_name: 'v0.2.0' })
    const info = await checkLatestVersion({ manifestPath: path, fetchFn })
    expect(info.updateAvailable).toBe(false)
    expect(info.latest).toBe('0.2.0')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('checkLatestVersion surfaces a network failure through error', async () => {
  const { dir, path } = writeManifest('0.1.0', 'git+https://github.com/xbzbing/dsh-git-panel.git')
  try {
    const fetchFn = async () => { throw new Error('offline') }
    const info = await checkLatestVersion({ manifestPath: path, fetchFn })
    expect(info.checkedRemote).toBe(true)
    expect(info.error).toBe('offline')
    expect(info.current).toBe('0.1.0')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('checkLatestVersion reports missing repository config', async () => {
  const { dir, path } = writeManifest('0.1.0')
  try {
    const info = await checkLatestVersion({ manifestPath: path, fetchFn: async () => { throw new Error('should not be called') } })
    expect(info.checkedRemote).toBe(false)
    expect(info.error).toBe('repository is not configured')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

it('checkLatestVersion rejects a non-github release URL, keeping a github fallback', async () => {
  const { dir, path } = writeManifest('0.1.0', 'git+https://github.com/xbzbing/dsh-git-panel.git')
  try {
    const fetchFn = jsonFetch({ tag_name: 'v0.2.0', html_url: 'https://evil.example/pwn' })
    const info = await checkLatestVersion({ manifestPath: path, fetchFn })
    // The untrusted html_url is dropped; the derived github URL is used instead.
    expect(info.releaseUrl).toBe('https://github.com/xbzbing/dsh-git-panel/releases/latest')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
