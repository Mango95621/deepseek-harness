/**
 * Release-pack behavior: delivery zip layout, manifest output, cleanup, and error exit codes.
 * @module
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { run } from '../src/scripts/release-pack.ts'

let cwd = ''
let report = ''

/** Create the fixture workspace matching the Python unittest setUp. */
function setupWorkspace(): void {
  cwd = mkdtempSync(join(tmpdir(), 'dsh-release-pack-'))
  const firmware = join(cwd, 'project/source/app_src/_build')
  mkdirSync(firmware, { recursive: true })
  writeFileSync(join(firmware, 'yx001-ebra7h01_release.zip'), 'fake firmware')

  const specs = join(cwd, 'project/specs')
  mkdirSync(specs, { recursive: true })
  writeFileSync(join(specs, 'SW-SRS-2026-001.md'), '# SRS')
  writeFileSync(join(specs, 'SW-ARCH-2026-001.md'), '# ARCH')

  const reports = join(cwd, 'project/tests/reports')
  mkdirSync(reports, { recursive: true })
  writeFileSync(join(reports, 'SW-UT-MOD-020.md'), '# UT')

  const staticDir = join(cwd, 'project/tests/static/2026-05-04')
  mkdirSync(staticDir, { recursive: true })
  writeFileSync(join(staticDir, 'SESSION-REPORT.md'), '# Static')

  const releaseDir = join(cwd, 'project/releases/v1_20260506')
  mkdirSync(releaseDir, { recursive: true })
  report = join(releaseDir, 'release-report.md')
  writeFileSync(report, '# Release Report')
}

/** Pack the fixture report into project/releases. */
function pack(): ReturnType<typeof run> {
  return run({ version: 'app-0000-beta0-1.00', report, out: 'project/releases' }, { cwd })
}

/** List created zip files under project/releases. */
function zipFiles(): string[] {
  const dir = join(cwd, 'project/releases')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(name => name.endsWith('.zip')).sort().map(name => join(dir, name))
}

/** Read entry names from a zip's central directory. */
function zipEntryNames(zipPath: string): string[] {
  const buffer = readFileSync(zipPath)
  let eocd = -1
  for (let i = buffer.length - 22; i >= 0; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('ZIP end-of-central-directory record not found')
  const total = buffer.readUInt16LE(eocd + 10)
  let offset = buffer.readUInt32LE(eocd + 16)
  const names: string[] = []
  for (let i = 0; i < total; i += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('invalid central directory entry')
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    names.push(buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8'))
    offset += 46 + nameLength + extraLength + commentLength
  }
  return names
}

describe('release pack', () => {
  beforeEach(() => {
    setupWorkspace()
  })

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true })
  })

  it('produces a zip file', async () => {
    const result = await pack()
    expect(result.exitCode).toBe(0)
    const zips = zipFiles()
    expect(zips).toHaveLength(1)
    const zipPath = zips[0] ?? ''
    expect(existsSync(zipPath)).toBe(true)
    expect(zipPath.endsWith('.zip')).toBe(true)
  })

  it('includes the release report', async () => {
    const result = await pack()
    expect(result.exitCode).toBe(0)
    expect(zipEntryNames(zipFiles()[0] ?? '')).toContain('release-report.md')
  })

  it('includes firmware archives', async () => {
    const result = await pack()
    expect(result.exitCode).toBe(0)
    const names = zipEntryNames(zipFiles()[0] ?? '')
    expect(names.some(name => name.startsWith('firmware/'))).toBe(true)
  })

  it('includes specs', async () => {
    const result = await pack()
    expect(result.exitCode).toBe(0)
    const names = zipEntryNames(zipFiles()[0] ?? '')
    expect(names.some(name => name.startsWith('specs/'))).toBe(true)
  })

  it('includes test reports and static analysis results', async () => {
    const result = await pack()
    expect(result.exitCode).toBe(0)
    const names = zipEntryNames(zipFiles()[0] ?? '')
    expect(names.some(name => name.startsWith('tests/'))).toBe(true)
  })

  it('cleans up the temporary directory', async () => {
    const result = await pack()
    expect(result.exitCode).toBe(0)
    const temps = readdirSync(join(cwd, 'project/releases'))
      .filter(name => name.startsWith('_') && name.endsWith('_tmp'))
    expect(temps).toHaveLength(0)
  })

  it('exits 1 when firmware is missing', async () => {
    rmSync(join(cwd, 'project/source/app_src/_build'), { recursive: true, force: true })
    const result = await pack()
    expect(result.exitCode).toBe(1)
    expect(result.output).toContain('ERROR: no *_release.zip')
  })

  it('exits 2 when the report is missing', async () => {
    const result = await run({
      version: 'v1',
      report: 'nonexistent/release-report.md',
      out: 'project/releases',
    }, { cwd })
    expect(result.exitCode).toBe(2)
    expect(result.output).toContain('ERROR: report not found')
  })
})
