/**
 * Screen deduplication by pixel comparison: groups reference screenshots into
 * exact, near, variant, and distinct buckets. Converted from `screen_dedup.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/screen-dedup
 */

import { globSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  isDir,
  pyFixed,
  pyFloat,
  pyRound,
  readRgbImage,
} from './uiue-verify.ts'
import type { RgbImage } from './uiue-verify.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Process-style exit codes. */
const EXIT_OK = 0
const EXIT_INPUT = 2

/** One near-duplicate candidate pair. */
interface DedupPair {
  a: string
  b: string
  mean: number
  local_frac: number
}

/** One screen dedup group. */
interface DedupGroup {
  bucket: 'A' | 'B' | 'C' | 'D'
  size: number
  members: string[]
  max_mean: number
  representative: string
  action: string
}

/** Action text per dedup bucket. */
const ACTIONS: Record<DedupGroup['bucket'], string> = {
  A: '只做代表屏；其余复用 + 开头 alias 说明（⚠ 素材 file 指向一起处理）',
  B: '代表屏照做；副本屏复用 + 「差异说明」小节（差异区坐标+内容+原因）',
  C: '各自独立做（不同挡位/模式/图标点亮组合/电量状态的设计帧）',
  D: '独立做',
}

/** Compare two strings by code point order. */
function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** Compare two string lists lexicographically. */
function compareLists(left: readonly string[], right: readonly string[]): number {
  const length = Math.min(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    const result = compareStrings(left[index] ?? '', right[index] ?? '')
    if (result !== 0) return result
  }
  return left.length - right.length
}

/** Build the optional domain filter set. */
function domainFilter(names: readonly string[], only: string, exclude: string): Set<string> | null {
  let selected: Set<string> | null = null
  if (only) {
    selected = new Set(only.split(',').map(item => item.trim()).filter(item => item.length > 0))
  }
  if (exclude) {
    const excluded = new Set(exclude.split(',').map(item => item.trim()).filter(item => item.length > 0))
    const base = selected ?? new Set(names.map(name => name.split('/')[0] ?? ''))
    selected = new Set([...base].filter(item => !excluded.has(item)))
  }
  return selected
}

/** Model-facing description of the screen dedup scan. */
export const description = 'Compare UI reference screenshots pairwise and classify exact, near, variant, and '
  + 'distinct screen groups for deduplication planning.'

/** Operation parameters mirroring the original `screen_dedup.py` CLI flags. */
export const parameters = {
  uiDir: {
    type: 'string',
    required: true,
    description: 'UI tree root containing <domain>/<screen>/效果图.png.',
  },
  sameMax: {
    type: 'number',
    description: 'Bucket A upper bound on mean diff (default 0.0).',
  },
  nearMax: {
    type: 'number',
    description: 'Bucket B upper bound on max mean diff (default 1.0).',
  },
  variantMax: {
    type: 'number',
    description: 'Bucket C upper bound on max mean diff (default 15.0).',
  },
  only: {
    type: 'string',
    description: 'Comma-separated domains to scan.',
  },
  exclude: {
    type: 'string',
    description: 'Comma-separated domains to exclude.',
  },
  json: {
    type: 'boolean',
    description: 'Suppress the human-readable summary.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Whether a path exists as a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/**
 * Run the screen dedup scan.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code (2 when the root or screenshots are missing), report, and JSON summary.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const sameMax = args.sameMax ?? 0.0
  const nearMax = args.nearMax ?? 1.0
  const variantMax = args.variantMax ?? 15.0
  const ui = resolve(ctx.cwd, args.uiDir)
  const emitError = (message: string): ScriptResult => {
    const payload = { ok: false, error: message }
    return { exitCode: EXIT_INPUT, output: JSON.stringify(payload), data: payload }
  }
  if (!isDir(ui)) return emitError(`ui_dir_not_found: ${ui}`)
  let paths: string[] = []
  try {
    paths = globSync('*/*/效果图.png', { cwd: ui })
      .map(rel => join(ui, rel))
      .filter(path => isFile(path))
      .sort((left, right) => compareStrings(left, right))
  } catch (_error) {
    // Patterns that cannot be scanned match no screenshots.
    paths = []
  }
  if (paths.length === 0) return emitError(`no_shot: ${ui}/*/*/效果图.png`)

  let names = paths.map(path => `${basename(dirname(dirname(path)))}/${basename(dirname(path))}`)
  let shots = [...paths]
  const selected = domainFilter(names, args.only ?? '', args.exclude ?? '')
  if (selected !== null) {
    const keep = names.map((name, index) => ({ name, path: shots[index] ?? '' }))
      .filter(item => selected.has(item.name.split('/')[0] ?? ''))
    names = keep.map(item => item.name)
    shots = keep.map(item => item.path)
  }

  const lines: string[] = []
  const images = new Map<string, RgbImage>()
  for (let index = 0; index < names.length; index += 1) {
    const name = names[index] ?? ''
    const path = shots[index] ?? ''
    try {
      images.set(name, await readRgbImage(path))
    } catch (error) {
      lines.push(`[WARN] 读图失败 ${name}: ${error instanceof Error ? error.name : 'Error'}: `
        + `${error instanceof Error ? error.message : String(error)}`)
    }
  }
  const keys = [...images.keys()].sort(compareStrings)
  const pairs: DedupPair[] = []
  for (let i = 0; i < keys.length; i += 1) {
    for (let j = i + 1; j < keys.length; j += 1) {
      const keyA = keys[i] ?? ''
      const keyB = keys[j] ?? ''
      const imageA = images.get(keyA)
      const imageB = images.get(keyB)
      if (imageA === undefined || imageB === undefined) continue
      const pixels = Math.min(imageA.width * imageA.height, imageB.width * imageB.height)
      let sum = 0
      let localCount = 0
      for (let index = 0; index < pixels; index += 1) {
        const offset = index * 3
        const dr = Math.abs((imageA.data[offset] ?? 0) - (imageB.data[offset] ?? 0))
        const dg = Math.abs((imageA.data[offset + 1] ?? 0) - (imageB.data[offset + 1] ?? 0))
        const db = Math.abs((imageA.data[offset + 2] ?? 0) - (imageB.data[offset + 2] ?? 0))
        sum += dr + dg + db
        if ((dr + dg + db) / 3 > 25) localCount += 1
      }
      const mean = sum / Math.max(1, pixels * 3)
      if (mean > variantMax) continue
      pairs.push({
        a: keyA,
        b: keyB,
        mean: pyRound(mean, 4),
        local_frac: pyRound(100.0 * localCount / Math.max(1, pixels), 2),
      })
    }
  }

  const parent = new Map<string, string>()
  for (const name of images.keys()) parent.set(name, name)
  const find = (value: string): string => {
    let current = value
    while ((parent.get(current) ?? current) !== current) {
      const next = parent.get(current) ?? current
      parent.set(current, parent.get(next) ?? next)
      current = parent.get(current) ?? next
    }
    return current
  }
  for (const pair of pairs) {
    const rootA = find(pair.a)
    const rootB = find(pair.b)
    if (rootA !== rootB) parent.set(rootB, rootA)
  }
  const buckets = new Map<string, string[]>()
  for (const name of images.keys()) {
    const root = find(name)
    const list = buckets.get(root)
    if (list === undefined) buckets.set(root, [name])
    else list.push(name)
  }
  const groups: DedupGroup[] = []
  for (const rawMembers of buckets.values()) {
    const members = [...rawMembers].sort(compareStrings)
    const means = pairs
      .filter(pair => members.includes(pair.a) && members.includes(pair.b))
      .map(pair => pair.mean)
    const maxMean = means.length > 0 ? Math.max(...means) : 0.0
    let bucket: DedupGroup['bucket']
    if (members.length === 1) bucket = 'D'
    else if (maxMean <= sameMax) bucket = 'A'
    else if (maxMean < nearMax) bucket = 'B'
    else bucket = 'C'
    groups.push({
      bucket,
      size: members.length,
      members,
      max_mean: pyRound(maxMean, 4),
      representative: members[0] ?? '',
      action: ACTIONS[bucket],
    })
  }
  groups.sort((left, right) => compareStrings(left.bucket, right.bucket)
    || compareLists(left.members, right.members))

  if (!args.json) {
    lines.push(`扫描 ${images.size} 屏，${pairs.length} 对 mean ≤ ${pyFloat(variantMax)}`)
    for (const group of groups) {
      if (group.size > 1) {
        lines.push(`[${group.bucket}] max_mean=${pyFixed(group.max_mean, 3)}  ${group.members.join(' ≡ ')}`)
      }
    }
  }
  const payload = {
    ok: true,
    scanned: images.size,
    pair_count: pairs.length,
    near_pairs: pairs,
    groups,
    bucket_counts: {
      A: groups.filter(group => group.bucket === 'A').length,
      B: groups.filter(group => group.bucket === 'B').length,
      C: groups.filter(group => group.bucket === 'C').length,
      D: groups.filter(group => group.bucket === 'D').length,
    },
  }
  lines.push(JSON.stringify(payload))
  return { exitCode: EXIT_OK, output: lines.join('\n'), data: payload }
}
