/**
 * Converted mode-gate strategy runner: evaluates Gates 1-5 and normalizes the
 * active mode list for one sqt-script-gen invocation.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-script-gen/gate
 */

import { mkdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  errorMessage,
  formatDateTime,
  globPaths,
  isDir,
  isFile,
  posixPath,
  pyRepr,
  pyStr,
  pyTruthy,
  readText,
  splitLines,
  spawnCommand,
} from './helpers.ts'

/** Ordered chain active when mode is `all`. */
const ALL_CHAIN = ['sync-api', 'sync-capability', 'sync-tc', 'gen-steps'] as const

/** Legal mode set including the independent release-freeze mode and `all`. */
const MODES = new Set<string>([...ALL_CHAIN, 'release-freeze', 'all'])

/** Model-facing description of the mode gate. */
export const description = 'Evaluate sqt-script-gen Gates 1-5, normalize the active mode list, '
  + 'write gate-status.json, and return the pretty JSON result.'

/** Operation parameters mirroring the original `gate.py` flags. */
export const parameters = {
  autoTestRoot: {
    type: 'string',
    required: true,
    description: 'auto_test project root (independent git submodule).',
  },
  tcDir: {
    type: 'string',
    required: true,
    description: 'SQT-TC test case directory (Gate 2).',
  },
  tpDir: {
    type: 'string',
    required: true,
    description: 'Capability document directory (Gate 4 parent).',
  },
  capApiDoc: {
    type: 'string',
    required: true,
    description: 'Capability document path checked by Gate 4.',
  },
  genCodeDir: {
    type: 'string',
    required: true,
    description: 'AutoGenesis engine directory (Gate 1).',
  },
  requiredScripts: {
    type: 'string',
    required: true,
    description: 'Gate 1 required scripts (comma separated).',
  },
  tcGlobs: {
    type: 'string',
    required: true,
    description: 'SQT-TC three subdirectories (comma separated).',
  },
  reviewGlob: {
    type: 'string',
    required: true,
    description: 'review-sqt_case_design-*.md glob (Gate 3).',
  },
  verdictOk: {
    type: 'string',
    required: true,
    description: 'Gate 3 accepted verdicts (comma separated).',
  },
  exemptWhen: {
    type: 'string',
    required: true,
    description: 'Gate 3 exempt parameter keys (comma separated).',
  },
  modeKey: {
    type: 'string',
    default: 'mode',
    description: 'Invocation parameter key holding mode (default mode).',
  },
  tagKey: {
    type: 'string',
    default: 'tag',
    description: 'Invocation parameter key holding release tag (default tag).',
  },
  arg: {
    type: 'array',
    items: { type: 'string' },
    description: 'Invocation parameters as repeated K=V pairs.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Gate result JSON output path (gate-status.json).',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Split a comma-separated string and trim/filter entries. */
function splitList(value: string): string[] {
  return value.split(',').map(item => item.trim()).filter(item => item.length > 0)
}

/** Active modes for one mode token. */
function modesActive(mode: string): string[] {
  if (mode === 'all') return [...ALL_CHAIN]
  return [mode]
}

/** Extract the newest review report verdict from a glob. */
function reviewVerdict(glob: string, cwd: string): [string | null, string | null] {
  const hits = globPaths(glob, cwd)
  if (hits.length === 0) return [null, null]
  const latest = hits[hits.length - 1] ?? ''
  const text = readText(resolve(cwd, latest))
  const machine = /^\s*(?:final_verdict|verdict)\s*[:：=]\s*([A-Za-z_-]+)/m.exec(text)
  const table = /^\|\s*\**(?:AI\s*)?审查结论\**\s*\|\s*\**([A-Za-z]+)\**/m.exec(text)
  const match = machine ?? table
  return [match?.[1]?.trim().toLowerCase() ?? 'missing', latest]
}

/** Whether `git tag --list <tag>` reports the tag in the auto_test repository. */
function tagExists(autoTestRoot: string, tag: string, cwd: string): boolean {
  const result = spawnCommand(['git', 'tag', '--list', tag], resolve(cwd, autoTestRoot), 30)
  if (result.missing || result.timedOut || result.rc !== 0) return false
  return splitLines(result.stdout).map(line => line.trim()).includes(tag)
}

/**
 * Run the mode gate and return the result object.
 * @param args - validated operation parameters.
 * @param cwd - workspace root used for all relative paths.
 * @returns gate result payload.
 */
export function runGate(args: Args, cwd: string): Record<string, unknown> {
  const issues: string[] = []
  const warnings: string[] = []
  const stats: Record<string, unknown> = {}
  const params: Record<string, string> = {}
  for (const pair of args.arg ?? []) {
    if (!pair.includes('=')) {
      issues.push(`入参格式非法（须 键=值）: ${pyRepr(pair)}`)
      continue
    }
    const separator = pair.indexOf('=')
    const key = pair.slice(0, separator).trim()
    const value = pair.slice(separator + 1).trim()
    params[key] = value
  }
  const modeKey = args.modeKey ?? 'mode'
  const tagKey = args.tagKey ?? 'tag'
  const allowedModes = [...MODES].sort().join('/')
  let mode = params[modeKey] ?? ''
  stats['mode'] = mode || null
  stats['run_parameters'] = params
  if (!mode) {
    issues.push(`入参 ${modeKey} 必填（${allowedModes}）`)
    mode = ''
  } else if (!MODES.has(mode)) {
    issues.push(`入参 ${modeKey} 非法: ${pyRepr(mode)}（允许 ${allowedModes}）`)
  }
  const active = MODES.has(mode) ? modesActive(mode) : []
  stats['modes_active'] = active

  const root = args.autoTestRoot
  stats['auto_test_root'] = isDir(resolve(cwd, root)) ? posixPath(root) : null
  if (!isDir(resolve(cwd, root))) {
    issues.push('Gate 1: project/tests/auto_test 工程不存在（独立 git 子模块）')
  } else {
    const gitMarker = resolve(cwd, root, '.git')
    if (!isDir(gitMarker) && !isFile(gitMarker)) {
      warnings.push('Gate 1: auto_test 目录未见 .git（非独立 git 子模块？提交语义将无处落）')
    }
  }
  if (isDir(resolve(cwd, root))) {
    const requiredScripts = splitList(args.requiredScripts)
    const missing = requiredScripts.filter(
      script => !isFile(resolve(cwd, args.genCodeDir, script)),
    )
    stats['required_scripts_missing'] = missing
    if (missing.length > 0) {
      issues.push('Gate 1: gen_code 必需脚本缺失 → 禁止替代实现，报错停止: ' + missing.join(', '))
    } else {
      stats['required_scripts_count'] = requiredScripts.length
    }
  }

  const tcFiles = (): string[] => {
    const hits: string[] = []
    for (const sub of splitList(args.tcGlobs)) {
      const pattern = `${posixPath(args.tcDir).replace(/\/+$/, '')}/${sub}/sqt-tc-*.md`
      hits.push(...globPaths(pattern, cwd).sort())
    }
    return hits
  }

  if (active.includes('sync-tc')) {
    const files = tcFiles()
    stats['tc_files_count'] = files.length
    if (files.length === 0) {
      issues.push('Gate 2: SQT-TC 用例缺失（sqt-tc-{func,if,nfr}/*.md 无命中），sync-tc 无法执行')
    }
  } else {
    stats['tc_files_count'] = tcFiles().length
  }

  if (active.includes('sync-tc')) {
    const exempt = splitList(args.exemptWhen).filter(key => pyTruthy(params[key]))
    stats['gate3_exempt_by'] = exempt
    const [verdict, reviewPath] = reviewVerdict(args.reviewGlob, cwd)
    stats['review_report'] = reviewPath
    stats['review_verdict'] = verdict
    if (exempt.length > 0) {
      warnings.push(
        `Gate 3: 豁免路径（${exempt.join(', ')}）跳过 verdict 硬门`
        + (verdict ? '' : '；review 报告缺失已登记'),
      )
    } else {
      const token = (verdict ?? '').toLowerCase()
      const accepted = splitList(args.verdictOk).some(item => token.includes(item.toLowerCase()))
      if (!accepted) {
        issues.push(
          'Gate 3: review-sqt_case_design verdict 未通过（'
          + pyStr(verdict) + '，需 approved/conditional 且非豁免路径）——'
          + '上游审查未通过不得执行 sync-tc',
        )
      }
    }
  } else {
    stats['gate3_exempt_by'] = []
  }

  if (active.includes('sync-api')) {
    const capPath = resolve(cwd, args.capApiDoc)
    let size = 0
    try {
      size = statSync(capPath).size
    } catch (_error) {
      // Missing or unreadable capability docs fail the gate below.
      size = 0
    }
    const ok = isFile(capPath) && size > 0
    stats['cap_api_doc'] = posixPath(args.capApiDoc)
    if (!ok) {
      issues.push(`Gate 4: 能力文档缺失（${posixPath(args.capApiDoc)}），sync-api 无法执行`)
    }
  } else {
    stats['cap_api_doc'] = posixPath(args.capApiDoc)
  }

  if (active.includes('release-freeze')) {
    const tag = params[tagKey] ?? ''
    stats['freeze_tag'] = tag || null
    if (!tag) {
      issues.push(`Gate 5: release-freeze 必填 --${tagKey}=<tag>（冻结源 = tag 指向的 commit）`)
    } else if (!tagExists(root, tag, cwd)) {
      issues.push(
        `Gate 5: tag ${tag} 在 auto_test 子模块不存在 → 提示用户先 commit + 打 tag，`
        + 'Claude 不代打 tag（tag 是用户对已测完的签字）',
      )
    } else {
      warnings.push(`Gate 5: tag 已确认（${tag}）；冻结源 = tag 指向的 commit，不是工作区`)
    }
  }

  const rc = issues.length > 0 ? 1 : 0
  return {
    ok: rc === 0,
    rc,
    stats,
    issues,
    warnings,
    checked_at: formatDateTime(),
  }
}

/**
 * Run the mode gate and write gate-status.json.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, pretty JSON output, and result payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const result = runGate(args, ctx.cwd)
    const outPath = resolve(ctx.cwd, args.out)
    mkdirSync(dirname(outPath), { recursive: true })
    const text = JSON.stringify(result, null, 2)
    writeFileSync(outPath, text, 'utf8')
    return { exitCode: result['ok'] === true ? 0 : 1, output: text, data: result }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
