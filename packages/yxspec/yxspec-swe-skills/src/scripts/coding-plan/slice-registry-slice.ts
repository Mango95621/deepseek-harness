/**
 * Contract-slice pre-gate: validate a contract registry's status whitelist,
 * derive the spec id, and preview the next coding batch and its directory.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-plan/slice-registry-slice
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, isAbsolute, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { nextSeq } from '../../core/coding-batch.ts'
import { isRecord, pyRepr, withFileLock } from '../../core/plan-io.ts'
import { wildcardRegExp } from './resolve-zero-block.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Filename pattern used to derive the spec id from a registry path. */
const SPEC_ID_RE = /sw-contract-registry-(.+)\.json$/

/** Expand a Python glob pattern relative to a workspace root. */
function globPaths(pattern: string, cwd: string): string[] {
  const normalized = pattern.replaceAll('\\', '/')
  const absolute = isAbsolute(normalized)
  const leadingRoot = normalized.startsWith('/') ? '/' : ''
  const segments = normalized.split('/').filter(segment => segment !== '')
  let current: Array<{ display: string; abs: string }> = absolute
    ? [{ display: leadingRoot, abs: leadingRoot }]
    : [{ display: '', abs: cwd }]
  for (const segment of segments) {
    const next: Array<{ display: string; abs: string }> = []
    if (!/[*?[]/.test(segment)) {
      for (const entry of current) {
        const display = entry.display === '' ? segment
          : entry.display === '/' ? `/${segment}` : `${entry.display}/${segment}`
        next.push({ display, abs: join(entry.abs, segment) })
      }
    } else {
      const regex = wildcardRegExp(segment)
      for (const entry of current) {
        let names: string[]
        try {
          names = readdirSync(entry.abs)
        } catch (_error) {
          continue
        }
        for (const name of names) {
          if (!regex.test(name)) continue
          const display = entry.display === '' ? name
            : entry.display === '/' ? `/${name}` : `${entry.display}/${name}`
          next.push({ display, abs: join(entry.abs, name) })
        }
      }
    }
    current = next
  }
  return current
    .filter(entry => existsSync(entry.abs))
    .map(entry => entry.display)
}

/** Check registry existence and the `validation.status` whitelist. */
function checkRegistry(
  registryGlob: string,
  allowed: readonly string[],
  cwd: string,
): { ok: boolean; registry: string; issues: string[] } {
  const matches = globPaths(registryGlob, cwd).sort()
  if (matches.length === 0) {
    return {
      ok: false,
      registry: '',
      issues: [`无 ${registryGlob}（先执行 /yxspec:swe-arch-if 生成契约注册表）`],
    }
  }
  const reasons: string[] = []
  for (const match of matches) {
    let data: unknown
    try {
      data = JSON.parse(readFileSync(resolve(cwd, match), 'utf8'))
    } catch (error) {
      reasons.push(`${match} 解析失败: ${error instanceof Error ? error.message : String(error)}`)
      continue
    }
    let node: unknown = data
    for (const key of ['validation', 'status']) {
      node = isRecord(node) ? (Object.hasOwn(node, key) ? node[key] : null) : null
    }
    if (allowed.some(item => item === node)) {
      return { ok: true, registry: match, issues: [] }
    }
    reasons.push(`${match} validation.status=${pyRepr(node)} 不在白名单 ${pyRepr(allowed)}`)
  }
  return { ok: false, registry: '', issues: reasons }
}

/** Derive the spec id from the registry filename, falling back to the config. */
function deriveSpecId(registryFile: string, fallbackConfig: string, cwd: string): { specId: string; issues: string[] } {
  const match = SPEC_ID_RE.exec(basename(registryFile))
  if (match !== null && match[1]) return { specId: match[1], issues: [] }
  try {
    const parsed: unknown = JSON.parse(readFileSync(resolve(cwd, fallbackConfig), 'utf8'))
    if (isRecord(parsed)) {
      const rawSpec = parsed.spec_id
      const truthySpec = rawSpec === null || rawSpec === undefined || rawSpec === false
        || rawSpec === '' || rawSpec === 0
        ? null
        : rawSpec
      const sid = truthySpec === null ? '' : String(truthySpec)
      if (sid) {
        return {
          specId: sid,
          issues: [`registry 文件名未含 spec_id，回落 config spec_id=${sid}`],
        }
      }
    }
  } catch (_error) {
    // Missing or malformed config falls through to the missing-spec-id issue.
    void _error
  }
  return {
    specId: '',
    issues: ['无法确定 spec_id（registry 文件名与 config 均未提供）'],
  }
}

/** Preview the next batch sequence through the shared lock. */
function nextBatch(tasksRoot: string, cwd: string): { batch: string; bdir: string; issues: string[] } {
  const issues: string[] = []
  let token = ''
  const root = resolve(cwd)
  try {
    const lockPath = join(root, 'project', 'tasks', '.coding_batch.seq.lock')
    const result = withFileLock(lockPath, () => nextSeq(root))
    token = result.batch || ''
  } catch (error) {
    return {
      batch: '',
      bdir: '',
      issues: [`coding_batch next-seq 失败: ${error instanceof Error ? error.message : String(error)}`],
    }
  }
  if (!token) return { batch: '', bdir: '', issues: ['coding_batch 未返回批次 token'] }
  const bdir = `${tasksRoot.replace(/\/+$/, '')}/coding-${token}`
  if (!existsSync(resolve(cwd, bdir))) {
    issues.push(`批次目录 ${bdir} 尚未创建（本步落盘 INDEX 时由 init-index 建立）`)
  }
  return { batch: token, bdir, issues }
}

/** Model-facing description of the contract-slice gate. */
export const description = 'Verify a contract registry exists with an allowed validation status, derive the '
  + 'spec id, and preview the next coding batch directory for the contract-slice step.'

/** Operation parameters mirroring the original `slice-registry-slice.py` CLI flags. */
export const parameters = {
  registryGlob: {
    type: 'string',
    required: true,
    description: 'Glob for sw-contract-registry-*.json files.',
  },
  allowedStatus: {
    type: 'string',
    required: true,
    description: 'Comma-separated allowed validation.status values.',
  },
  codingBatch: {
    type: 'string',
    required: true,
    description: 'coding_batch.py copy path (accepted for CLI parity; the shared module is used).',
  },
  tasksRoot: {
    type: 'string',
    required: true,
    description: 'Batch root (project/tasks).',
  },
  specConfig: {
    type: 'string',
    required: true,
    description: 'Fallback spec_id configuration path.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the contract-slice gate.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const allowed = args.allowedStatus.split(',')
    .map(item => item.trim())
    .filter(item => item !== '')
  const result: {
    ok: boolean
    spec_id: string
    batch: string
    bdir: string
    registry: string
    issues: string[]
  } = { ok: false, spec_id: '', batch: '', bdir: '', registry: '', issues: [] }
  const registryCheck = checkRegistry(args.registryGlob, allowed, ctx.cwd)
  result.issues.push(...registryCheck.issues)
  if (!registryCheck.ok) {
    const payload = JSON.stringify(result, null, 2)
    const block = `[gate] BLOCK：${result.issues.join('；')}`
    return { exitCode: 2, output: `${payload}\n${block}`, data: result }
  }
  result.registry = registryCheck.registry

  const spec = deriveSpecId(registryCheck.registry, args.specConfig, ctx.cwd)
  result.spec_id = spec.specId
  result.issues.push(...spec.issues)
  if (!spec.specId) {
    return { exitCode: 1, output: JSON.stringify(result, null, 2), data: result }
  }

  const preview = nextBatch(args.tasksRoot, ctx.cwd)
  result.batch = preview.batch
  result.bdir = preview.bdir
  result.issues.push(...preview.issues)
  result.ok = true
  return { exitCode: 0, output: JSON.stringify(result, null, 2), data: result }
}
