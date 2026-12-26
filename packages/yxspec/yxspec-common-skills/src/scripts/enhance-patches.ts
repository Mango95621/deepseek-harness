/**
 * defect-enhance step entry: generate enhancement patches, apply each shard,
 * verify the finalized anchors, clean enhancement process artifacts, and write
 * enhance-status.json.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/scripts/enhance-patches
 */

import { copyFileSync, globSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'
import * as applyEnhancementPatches from './apply-enhancement-patches.ts'
import * as generateEnhancementPatches from './generate-enhancement-patches.ts'
import * as verifyDefectEnhancement from './verify-defect-enhancement.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

const PROCESS_PATTERNS = [
  'enhancement*.json',
  '*enhance*.py',
  '*enhancement*.py',
  'temp*enhance*',
  'temp*enhancement*',
] as const
const GEN_FAILURE_POLICIES = ['degrade', 'stop'] as const

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Whether a path exists and is a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/** Whether a path exists and is a directory. */
function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths are not directories.
    return false
  }
}

/** Convert a basename glob pattern to a regular expression. */
function globPattern(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`)
}

/** Find the newest batch directory whose summary matches a glob. */
function newestBatch(summaryGlob: string, cwd: string): string | null {
  let hits: string[]
  try {
    hits = globSync(summaryGlob, { cwd })
  } catch (_error) {
    // Invalid glob patterns match nothing.
    return null
  }
  if (hits.length === 0) return null
  hits.sort()
  const newest = hits.at(-1) ?? ''
  return dirname(newest)
}

/** Walk a directory recursively and collect files matching a predicate. */
function walkFiles(dir: string, matches: (name: string) => boolean, out: string[], baseDisplay: string, baseAbs: string): void {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (_error) {
    // Unreadable directories contribute no files.
    return
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!entry.isSymbolicLink()) walkFiles(full, matches, out, baseDisplay, baseAbs)
      continue
    }
    if (!entry.isFile()) continue
    if (matches(entry.name)) {
      out.push(join(baseDisplay, relative(baseAbs, full)))
    }
  }
}

/** List enhancement process artifacts remaining under the batch directory. */
function processArtifacts(batchDirDisplay: string, cwd: string): string[] {
  const batchAbs = resolve(cwd, batchDirDisplay)
  const patterns = PROCESS_PATTERNS.map(globPattern)
  const found: string[] = []
  walkFiles(batchAbs, name => patterns.some(pattern => pattern.test(name)), found, batchDirDisplay, batchAbs)
  return [...new Set(found)].sort()
}

/** List immediate enhancement-patches-*.json entries under the batch directory. */
function shards(batchDirDisplay: string, cwd: string): string[] {
  let entries
  try {
    entries = readdirSync(resolve(cwd, batchDirDisplay), { withFileTypes: true })
  } catch (_error) {
    // Unreadable batch directories contain no shards.
    return []
  }
  return entries
    .filter(entry => entry.name.startsWith('enhancement-patches-') && entry.name.endsWith('.json'))
    .map(entry => join(batchDirDisplay, entry.name))
    .sort()
}

/** Write enhance-status.json, creating its parent directory. */
function writeStatus(outDisplay: string, status: JsonRecord, cwd: string): void {
  const outAbs = resolve(cwd, outDisplay)
  mkdirSync(dirname(outAbs), { recursive: true })
  writeFileSync(outAbs, JSON.stringify(status, null, 2), 'utf8')
}

/** Model-facing description of the defect-enhance wrapper. */
export const description = 'Generate, apply, and verify AI enhancement patches for a defect-report batch, '
  + 'clean enhancement process artifacts, and write enhance-status.json.'

/** Operation parameters mirroring the original `enhance-patches.py` CLI flags. */
export const parameters = {
  batchDir: {
    type: 'string',
    description: 'Batch directory; omitted selects the newest batch by batchSummaryGlob.',
  },
  batchSummaryGlob: {
    type: 'string',
    required: true,
    description: 'Batch locator glob (for example project/tests/defect-reports/*/defect-summary-*.md).',
  },
  shardSize: {
    type: 'integer',
    default: 10,
    description: 'Maximum DEFs per patch shard (default 10).',
  },
  patchFile: {
    type: 'array',
    items: { type: 'string' },
    description: 'Explicit patch shards (repeatable); defaults to every shard in the batch.',
  },
  genFailurePolicy: {
    type: 'string',
    enum: GEN_FAILURE_POLICIES,
    default: 'degrade',
    description: 'Generator failure handling: degrade marks status and continues; stop halts.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'enhance-status.json path.',
  },
  context: {
    type: 'string',
    description: 'def-ctx.json copy destination inside the batch.',
  },
  json: {
    type: 'boolean',
    description: 'Print a JSON count payload to stdout.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the defect-enhance wrapper.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and the status payload when written.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  const output: string[] = []
  const finish = (exitCode: number, data?: unknown): ScriptResult =>
    (data === undefined
      ? { exitCode, output: output.join('\n') }
      : { exitCode, output: output.join('\n'), data })
  try {
    const batchDirDisplay = typeof args.batchDir === 'string' && args.batchDir.length > 0
      ? args.batchDir
      : newestBatch(args.batchSummaryGlob, cwd)
    if (batchDirDisplay === null || !isDir(resolve(cwd, batchDirDisplay))) {
      output.push(`[ERR] 未定位到缺陷批次目录（glob: ${args.batchSummaryGlob}）；先完成 defect-report-gen 步`)
      return finish(1)
    }
    const ctxPathDisplay = join(batchDirDisplay, 'def-ctx.json')
    if (!isFile(resolve(cwd, ctxPathDisplay))) {
      output.push(`[ERR] 批次内 def-ctx.json 缺失：${ctxPathDisplay}`)
      return finish(1)
    }

    const notes: string[] = []
    const applyFailed: string[] = []
    let appliedCount = 0
    const status: JsonRecord = {
      step: 'defect-enhance',
      batch_dir: batchDirDisplay,
      gen_rc: 0,
      shards: 0,
      applied: 0,
      apply_failed: applyFailed,
      verify_ok: false,
      cleanup_deleted: 0,
      cleanup_remaining: 0,
      degraded: false,
      notes,
    }

    const shardSize = args.shardSize ?? 10
    output.push(`+ generate-enhancement-patches --batch-dir ${batchDirDisplay} --shard-size ${shardSize}`)
    const generated = await generateEnhancementPatches.run({ batchDir: batchDirDisplay, shardSize }, { cwd })
    if (generated.output.length > 0) output.push(generated.output)
    const genRc = generated.exitCode
    status.gen_rc = genRc
    const found = shards(batchDirDisplay, cwd)
    if (genRc !== 0 || found.length === 0) {
      status.degraded = true
      notes.push(genRc !== 0 ? 'AI增强: failed — 脚本异常' : 'AI增强: failed — 未产出分片')
      if (genRc !== 0 && args.genFailurePolicy === 'stop') {
        output.push('[ERR] generate_enhancement_patches.py rc≠0（--gen-failure-policy=stop）')
        return finish(genRc)
      }
      writeStatus(args.out, status, cwd)
      output.push(`[WARN] 增强降级：产出中已标注 ${notes.at(-1) ?? ''}；仍允许进入下游`)
      return finish(0, status)
    }

    const patchFiles = Array.isArray(args.patchFile) && args.patchFile.length > 0 ? args.patchFile : found
    status.shards = patchFiles.length
    for (const patch of patchFiles) {
      if (!isFile(resolve(cwd, patch))) {
        applyFailed.push(patch)
        continue
      }
      output.push(`+ apply-enhancement-patches --batch-dir ${batchDirDisplay} --patch-file ${patch}`)
      const applied = await applyEnhancementPatches.run({ batchDir: batchDirDisplay, patchFile: patch }, { cwd })
      if (applied.output.length > 0) output.push(applied.output)
      if (applied.exitCode === 0) appliedCount += 1
      else applyFailed.push(patch)
    }
    status.applied = appliedCount

    output.push(`+ verify-defect-enhancement --batch-dir ${batchDirDisplay} --require-enhanced`)
    const verified = await verifyDefectEnhancement.run({ batchDir: batchDirDisplay, requireEnhanced: true }, { cwd })
    if (verified.output.length > 0) output.push(verified.output)
    const verifyRc = verified.exitCode
    status.verify_ok = verifyRc === 0
    if (verifyRc !== 0) {
      notes.push('增强校验失败：修复增强内容或回退锚点修改后重跑本步，不得带病进入下游闭环')
      writeStatus(args.out, status, cwd)
      output.push(`[ERR] verify_defect_enhancement.py rc=${verifyRc}；停步上报`)
      return finish(verifyRc !== 0 ? verifyRc : 1, status)
    }

    let deleted = 0
    for (const artifact of processArtifacts(batchDirDisplay, cwd)) {
      try {
        unlinkSync(resolve(cwd, artifact))
        deleted += 1
      } catch (_error) {
        // Artifacts that cannot be deleted remain for the residual check.
        void _error
      }
    }
    const remaining = processArtifacts(batchDirDisplay, cwd)
    status.cleanup_deleted = deleted
    status.cleanup_remaining = remaining.length
    if (remaining.length > 0) {
      notes.push(`过程文件残留：${remaining.slice(0, 5).join(', ')}`)
      writeStatus(args.out, status, cwd)
      output.push(`[ERR] enhanced 过程文件残留 ${remaining.length} 个；正式交付禁止保留`)
      return finish(1, status)
    }

    if (typeof args.context === 'string' && args.context.length > 0) {
      const ctxAbs = resolve(cwd, ctxPathDisplay)
      const contextAbs = resolve(cwd, args.context)
      if (ctxAbs !== contextAbs) {
        mkdirSync(dirname(contextAbs), { recursive: true })
        copyFileSync(ctxAbs, contextAbs)
      }
    }

    status.ok = true
    writeStatus(args.out, status, cwd)
    const payload: JsonRecord = { ...status, rc: 0 }
    if (args.json === true) {
      output.push(JSON.stringify(payload, null, 2))
    } else {
      output.push(`enhanced batch=${batchDirDisplay} shards=${String(status.shards)} applied=${String(status.applied)} cleanup_deleted=${deleted} remaining=0`)
    }
    return finish(0, payload)
  } catch (error) {
    output.push(errorMessage(error))
    return finish(1)
  }
}
