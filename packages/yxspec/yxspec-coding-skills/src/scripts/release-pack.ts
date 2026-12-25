/**
 * Package release artifacts (report, firmware, specs, tests) into a delivery zip.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/release-pack
 */

import {
  copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs'
import { deflateRawSync } from 'node:zlib'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

const SPEC_PATTERNS = [
  'SW-SRS-*.md', 'SW-SRS-*.yaml', 'SW-ARCH-*.md', 'SW-ARCH-*.yaml',
  'SW-DDD-*.md', 'SW-IF-*.md', 'SYS-REQ-*.md', 'PRD-*.md',
] as const

const BUILD_DIR_LABEL = 'project/source/app_src/_build'

/** Model-facing description of the release packager. */
export const description = 'Package release-report.md, firmware zips, specs, and test reports '
  + 'into project/build/<stage>/<version>_<date>.zip and print the delivery manifest.'

/** Operation parameters mirroring the original `release_pack.py` CLI flags. */
export const parameters = {
  version: {
    type: 'string',
    required: true,
    description: 'FULL_VERSION used as the zip name prefix.',
  },
  report: {
    type: 'string',
    required: true,
    description: 'Path to release-report.md.',
  },
  out: {
    type: 'string',
    description: 'Output directory; defaults to the report path two levels up (project/build/<stage>).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** One file discovered below a directory, with a POSIX-style relative path. */
interface WalkFile {
  rel: string
  abs: string
}

/** One zip entry ready to serialize. */
interface ZipEntry {
  name: string
  data: Buffer
  mtime: Date
}

/** Whether a path is a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/** Whether a path is a directory. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths are not directories.
    return false
  }
}

/** Extract a readable message from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Format the current local date as `YYYYMMDD`. */
function todayStamp(date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
}

/** Recursively list regular files under a directory, sorted by relative POSIX path. */
function walkFiles(rootDir: string): WalkFile[] {
  if (!isDirectory(rootDir)) return []
  const results: WalkFile[] = []
  const visit = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      const rel = prefix.length > 0 ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        visit(abs, rel)
      } else if (entry.isFile()) {
        results.push({ rel, abs })
      } else {
        try {
          if (statSync(abs).isDirectory()) visit(abs, rel)
          else results.push({ rel, abs })
        } catch (_error) {
          // Broken symlinks contribute no files.
        }
      }
    }
  }
  visit(rootDir, '')
  results.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  return results
}

/** Copy a file while preserving its timestamps, like Python's `shutil.copy2`. */
function copyPreserve(source: string, target: string): void {
  copyFileSync(source, target)
  const stat = statSync(source)
  utimesSync(target, stat.atime, stat.mtime)
}

/** Recursively copy a directory tree, preserving file timestamps. */
function copyTree(sourceDir: string, targetDir: string): void {
  mkdirSync(targetDir, { recursive: true })
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    const source = join(sourceDir, entry.name)
    const target = join(targetDir, entry.name)
    if (entry.isDirectory()) {
      copyTree(source, target)
    } else if (entry.isFile()) {
      copyPreserve(source, target)
    } else {
      try {
        if (statSync(source).isDirectory()) copyTree(source, target)
        else copyPreserve(source, target)
      } catch (_error) {
        // Broken symlinks are skipped.
      }
    }
  }
}

/** Compile a filename glob (`*` and `?`) into an anchored regex. */
function globMatcher(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`)
}

/** CRC-32 lookup table for the ZIP container. */
const CRC_TABLE = ((): Uint32Array => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
    }
    table[n] = c >>> 0
  }
  return table
})()

/** Compute the unsigned CRC-32 of a buffer. */
function crc32(data: Buffer): number {
  let crc = 0xFFFFFFFF
  for (let i = 0; i < data.length; i += 1) {
    const byte = data[i] ?? 0
    crc = (CRC_TABLE[(crc ^ byte) & 0xFF] ?? 0) ^ (crc >>> 8)
  }
  return (crc ^ 0xFFFFFFFF) >>> 0
}

/** Encode a local Date into DOS time/date fields used by ZIP headers. */
function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(1980, date.getFullYear())
  const month = date.getMonth() + 1
  const day = date.getDate()
  const hours = date.getHours()
  const minutes = date.getMinutes()
  const seconds = Math.floor(date.getSeconds() / 2)
  return {
    time: ((hours << 11) | (minutes << 5) | seconds) & 0xFFFF,
    date: (((year - 1980) << 9) | (month << 5) | day) & 0xFFFF,
  }
}

/** Write a deflated ZIP archive containing the given file entries. */
function writeZip(zipPath: string, entries: readonly ZipEntry[]): void {
  const chunks: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const nameBuffer = Buffer.from(entry.name, 'utf8')
    const raw = entry.data
    const compressed = deflateRawSync(raw)
    const crc = crc32(raw)
    const { time, date } = dosDateTime(entry.mtime)
    const flags = /[^\x00-\x7f]/.test(entry.name) ? 0x0800 : 0

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(flags, 6)
    local.writeUInt16LE(8, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuffer.length, 26)
    local.writeUInt16LE(0, 28)
    chunks.push(local, nameBuffer, compressed)

    const centralHeader = Buffer.alloc(46)
    centralHeader.writeUInt32LE(0x02014b50, 0)
    centralHeader.writeUInt16LE(20, 4)
    centralHeader.writeUInt16LE(20, 6)
    centralHeader.writeUInt16LE(flags, 8)
    centralHeader.writeUInt16LE(8, 10)
    centralHeader.writeUInt16LE(time, 12)
    centralHeader.writeUInt16LE(date, 14)
    centralHeader.writeUInt32LE(crc, 16)
    centralHeader.writeUInt32LE(compressed.length, 20)
    centralHeader.writeUInt32LE(raw.length, 24)
    centralHeader.writeUInt16LE(nameBuffer.length, 28)
    centralHeader.writeUInt16LE(0, 30)
    centralHeader.writeUInt16LE(0, 32)
    centralHeader.writeUInt16LE(0, 34)
    centralHeader.writeUInt16LE(0, 36)
    centralHeader.writeUInt32LE(0, 38)
    centralHeader.writeUInt32LE(offset, 42)
    central.push(centralHeader, nameBuffer)

    offset += local.length + nameBuffer.length + compressed.length
  }

  const centralBuffer = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(0, 4)
  end.writeUInt16LE(0, 6)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralBuffer.length, 12)
  end.writeUInt32LE(offset, 16)
  end.writeUInt16LE(0, 20)
  writeFileSync(zipPath, Buffer.concat([...chunks, centralBuffer, end]))
}

/**
 * Package release artifacts into a delivery zip.
 * @param version - FULL_VERSION used in the zip name.
 * @param report - report path, resolved against cwd.
 * @param out - optional output directory, resolved against cwd.
 * @param cwd - workspace root for relative paths.
 * @returns exit code, printed manifest, and zip metadata on success.
 */
async function pack(version: string, report: string, out: string | undefined, cwd: string): Promise<ScriptResult> {
  const reportPath = resolve(cwd, report)
  if (!existsSync(reportPath)) {
    return { exitCode: 2, output: `ERROR: report not found: ${report}` }
  }

  const outDir = out === undefined ? dirname(dirname(reportPath)) : resolve(cwd, out)
  const buildDir = resolve(cwd, BUILD_DIR_LABEL)
  const firmwareNames = isDirectory(buildDir)
    ? readdirSync(buildDir).filter(name => name.endsWith('_release.zip')).sort()
    : []
  if (firmwareNames.length === 0) {
    return {
      exitCode: 1,
      output: `ERROR: no *_release.zip in ${BUILD_DIR_LABEL} -- run /编译验证技能 first.`,
    }
  }

  const packName = `${version}_${todayStamp()}`
  const tempDir = join(outDir, `_${packName}_tmp`)
  const zipPath = join(outDir, `${packName}.zip`)
  const manifest: Array<[string, number]> = []
  mkdirSync(tempDir, { recursive: true })

  try {
    const reportTarget = join(tempDir, 'release-report.md')
    copyPreserve(reportPath, reportTarget)
    manifest.push(['release-report.md', statSync(reportPath).size])

    const firmwareDir = join(tempDir, 'firmware')
    mkdirSync(firmwareDir)
    for (const name of firmwareNames) {
      const source = join(buildDir, name)
      copyPreserve(source, join(firmwareDir, name))
      manifest.push([`firmware/${name}`, statSync(source).size])
    }

    const specsDir = join(tempDir, 'specs')
    mkdirSync(specsDir)
    const specsRoot = resolve(cwd, 'project/specs')
    const specFiles = walkFiles(specsRoot)
    for (const pattern of SPEC_PATTERNS) {
      const matcher = globMatcher(pattern)
      for (const file of specFiles) {
        const name = file.rel.split('/').at(-1) ?? file.rel
        if (!matcher.test(name)) continue
        if (name.includes('.bak')) continue
        const target = join(specsDir, file.rel)
        mkdirSync(dirname(target), { recursive: true })
        copyPreserve(file.abs, target)
        manifest.push([`specs/${file.rel}`, statSync(file.abs).size])
      }
    }

    const reportsDir = join(tempDir, 'tests', 'reports')
    mkdirSync(reportsDir, { recursive: true })
    const reportsRoot = resolve(cwd, 'project/tests/reports')
    if (isDirectory(reportsRoot)) {
      const names = readdirSync(reportsRoot).filter(name => name.endsWith('.md')).sort()
      for (const name of names) {
        const source = join(reportsRoot, name)
        if (!isFile(source)) continue
        copyPreserve(source, join(reportsDir, name))
        manifest.push([`tests/reports/${name}`, statSync(source).size])
      }
    }

    const staticRoot = resolve(cwd, 'project/tests/static')
    if (isDirectory(staticRoot)) {
      const staticDir = join(tempDir, 'tests', 'static')
      copyTree(staticRoot, staticDir)
      for (const file of walkFiles(staticDir)) {
        manifest.push([`tests/static/${file.rel}`, statSync(file.abs).size])
      }
    }

    const entries: ZipEntry[] = walkFiles(tempDir).map(file => ({
      name: file.rel,
      data: readFileSync(file.abs),
      mtime: statSync(file.abs).mtime,
    }))
    writeZip(zipPath, entries)
  } catch (error) {
    return { exitCode: 1, output: `ERROR: ${errorMessage(error)}` }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }

  const totalKb = Math.floor(statSync(zipPath).size / 1024)
  const lines = [
    '',
    `Passed: ${zipPath} (${totalKb} KB)`,
    '',
    `交付物清单 (${manifest.length} 个文件):`,
    ...manifest.map(([name, size]) => {
      const value = size >= 1024 ? Math.floor(size / 1024) : size
      const unit = size >= 1024 ? 'KB' : 'B'
      return `  ${name} (${value} ${unit})`
    }),
  ]
  return {
    exitCode: 0,
    output: lines.join('\n'),
    data: { zipPath, totalKb, manifest },
  }
}

/**
 * Run the release packager through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed manifest, and zip metadata on success.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  return pack(args.version, args.report, args.out, ctx.cwd)
}
