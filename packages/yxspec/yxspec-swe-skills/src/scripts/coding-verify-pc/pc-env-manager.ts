/**
 * PC Twins environment baseline management: save, diff, revert, cleanup, and setup.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-verify-pc/pc-env-manager
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** One pulled-file specification. */
export interface PullSpec {
  path: string
  platform: string
  kind: string
}

/** Legacy pull specification used only when params.yaml has no pc_env.pull_specs. */
export const LEGACY_PULL_SPECS: readonly PullSpec[] = [
  { path: 'al/win/', platform: 'win', kind: 'pull' },
  { path: 'al/api/', platform: 'win', kind: 'pull' },
  { path: 'letter-shell/', platform: 'win', kind: 'pull' },
  { path: 'common/fw/fw_main.c', platform: 'win', kind: 'pull' },
  { path: 'build.py', platform: 'win', kind: 'pull' },
  { path: 'scripts/preflight-win-host.py', platform: 'win', kind: 'pull' },
  { path: 'scripts/install-win-deps.py', platform: 'win', kind: 'pull' },
  { path: 'docs/Windows构建依赖清单.md', platform: 'win', kind: 'pull' },
  { path: '.gitignore', platform: 'win', kind: 'pull' },
  { path: 'al/linux/', platform: 'linux', kind: 'pull' },
  { path: 'scripts/preflight-linux-host.sh', platform: 'linux', kind: 'pull' },
  { path: 'Makefile', platform: 'all', kind: 'pull' },
  { path: 'config/build.mk', platform: 'all', kind: 'pull' },
  { path: 'common/system/sys_ntp.c', platform: 'win', kind: 'patch' },
  { path: 'features/net/net_tcp.c', platform: 'win', kind: 'patch' },
]

/** Find project/params.yaml by walking up from proj.
 * @param proj - parameter.
 * @returns string | null.
 */
export function findParamsFile(proj: string): string | null {
  let current = resolve(proj)
  for (;;) {
    const candidate = join(current, 'project', 'params.yaml')
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

/** Result of loading pull specs with a source marker. */
export interface LoadedPullSpecs {
  specs: PullSpec[]
  specSource: 'params' | 'legacy_fallback'
  warnings: string[]
}

/** Strip surrounding double or single quotes. */
function stripQuotes(value: string): string {
  return value.trim().replace(/^["']+|["']+$/g, '')
}

/** Load pc_env.pull_specs from params.yaml, falling back to the legacy list.
 * @param proj - parameter.
 * @returns LoadedPullSpecs.
 */
export function loadPullSpecs(proj: string): LoadedPullSpecs {
  const warnings: string[] = []
  const fallback = (reason: string): LoadedPullSpecs => {
    warnings.push(`[pc_env] ⚠ ${reason}，回退 legacy 专用清单——新项目必须声明 `
      + 'pc_env.pull_specs（init_pc_verify.sh 可生成骨架），禁止依赖回退值')
    return { specs: [...LEGACY_PULL_SPECS], specSource: 'legacy_fallback', warnings }
  }
  const path = findParamsFile(proj)
  if (path === null) {
    return fallback(`params.yaml 不可读（${resolve(proj)} 起向上无 project/params.yaml）`)
  }
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (_error) {
    return fallback(`params.yaml 不可读: ${path}`)
  }

  let inPcEnv = false
  let inPullSpecs = false
  let pullSpecsDeclared = false
  const specs: PullSpec[] = []
  const itemRe = /^\s*-\s*\{? *path:\s*(?<path>[^,}]+),\s*platform:\s*(?<platform>[^,}]+),\s*kind:\s*(?<kind>[^,}]+)\s*\}?\s*(?:#.*)?$/
  for (const line of text.split(/\r\n|[\n\r]/)) {
    const stripped = line.trimEnd()
    const top = /^([A-Za-z_][A-Za-z0-9_]*):\s*(?:#.*)?$/.exec(stripped)
    if (top) {
      inPcEnv = top[1] === 'pc_env'
      inPullSpecs = false
      continue
    }
    if (!inPcEnv) continue
    if (/^\s{2}pull_specs:\s*\[\]\s*(?:#.*)?$/.test(stripped)) {
      return { specs: [], specSource: 'params', warnings }
    }
    if (/^\s{2}pull_specs:\s*(?:#.*)?$/.test(stripped)) {
      inPullSpecs = true
      pullSpecsDeclared = true
      continue
    }
    if (!inPullSpecs) continue
    if (/^\S/.test(stripped)) {
      inPcEnv = false
      inPullSpecs = false
      continue
    }
    const item = itemRe.exec(stripped)
    if (item?.groups) {
      specs.push({
        path: stripQuotes(item.groups.path ?? ''),
        platform: stripQuotes(item.groups.platform ?? ''),
        kind: stripQuotes(item.groups.kind ?? ''),
      })
    }
  }
  if (specs.length > 0) return { specs, specSource: 'params', warnings }
  if (pullSpecsDeclared) return { specs: [], specSource: 'params', warnings }
  return fallback('pc_env.pull_specs 未声明')
}

/** Select specs applicable to a platform (including `all`).
 * @param platform - parameter.
 * @param specs - parameter.
 * @returns PullSpec[].
 */
export function specsForPlatform(platform: string, specs?: readonly PullSpec[]): PullSpec[] {
  const source = specs ?? LEGACY_PULL_SPECS
  return source.filter(spec => spec.platform === platform || spec.platform === 'all')
}

/** Return sorted unique baseline paths.
 * @param platform - parameter.
 * @param specs - parameter.
 * @returns string[].
 */
export function baselinePaths(platform: string, specs?: readonly PullSpec[]): string[] {
  return [...new Set(specsForPlatform(platform, specs).map(spec => spec.path))].sort()
}

/** Whether a path is declared as a business patch.
 * @param path - parameter.
 * @param specs - parameter.
 * @returns boolean.
 */
export function isPatchPath(path: string, specs: readonly PullSpec[]): boolean {
  return specs.some(spec => spec.path === path && spec.kind === 'patch')
}

/** Synchronous command result with Python-like fields. */
interface RunResult {
  returncode: number
  stdout: string
  stderr: string
}

/** Execute a command without a shell. */
function runCommand(cmd: readonly string[], cwd: string): RunResult {
  const result = spawnSync(cmd[0] ?? '', cmd.slice(1), {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  })
  if (result.error !== undefined) {
    const message = result.error.message
    return { returncode: 1, stdout: '', stderr: message }
  }
  return {
    returncode: result.status ?? -1,
    stdout: result.stdout,
    stderr: result.stderr,
  }
}

/** baseline-save subcommand. */
function cmdBaselineSave(
  args: { baseline?: string; projectRoot?: string; platform?: string },
  cwd: string,
): ScriptResult {
  if (!args.baseline) return { exitCode: 1, output: 'baseline-save requires --baseline' }
  const proj = args.projectRoot ? resolve(cwd, args.projectRoot) : cwd
  const loaded = loadPullSpecs(proj)
  const baselinePath = resolve(cwd, args.baseline)
  mkdirSync(dirname(baselinePath) || '.', { recursive: true })
  const platform = args.platform ?? 'win'
  const allFiles: string[] = []
  for (const path of baselinePaths(platform, loaded.specs)) {
    const result = runCommand(['git', 'ls-files', '--', path], proj)
    if (result.stdout.trim()) allFiles.push(...result.stdout.trim().split(/\r\n|[\n\r]/))
  }
  const unique = [...new Set(allFiles)].sort()
  writeFileSync(baselinePath, `${unique.join('\n')}\n`, 'utf8')
  const payload = {
    status: 'ok',
    file_count: unique.length,
    spec_source: loaded.specSource,
    baseline: args.baseline,
  }
  return {
    exitCode: 0,
    output: [...loaded.warnings, JSON.stringify(payload)].join('\n'),
    data: payload,
  }
}

/** Read non-empty stripped lines from a file, or an empty set when absent. */
function readLineSet(path: string): Set<string> {
  if (!existsSync(path)) return new Set()
  const lines = readFileSync(path, 'utf8').split(/\r\n|[\n\r]/)
    .map(line => line.trim()).filter(line => line.length > 0)
  return new Set(lines)
}

/** baseline-diff subcommand. */
function cmdBaselineDiff(
  args: { before?: string; after?: string },
  cwd: string,
): ScriptResult {
  if (!args.before || !args.after) {
    return { exitCode: 2, output: 'baseline-diff requires --before and --after' }
  }
  const before = readLineSet(resolve(cwd, args.before))
  const after = readLineSet(resolve(cwd, args.after))
  const added = [...after].filter(item => !before.has(item)).sort()
  const preExisting = [...before].filter(item => after.has(item)).sort()
  const removed = [...before].filter(item => !after.has(item)).sort()
  const payload = {
    added,
    pre_existing: preExisting,
    removed,
    added_count: added.length,
    pre_existing_count: preExisting.length,
    removed_count: removed.length,
  }
  return { exitCode: 0, output: JSON.stringify(payload), data: payload }
}

/** revert subcommand. */
function cmdRevert(
  args: {
    diff?: string
    platform?: string
    projectRoot?: string
    dryRun?: boolean
  },
  cwd: string,
): ScriptResult {
  const proj = args.projectRoot ? resolve(cwd, args.projectRoot) : cwd
  const loaded = loadPullSpecs(proj)
  const logs: string[] = [...loaded.warnings]

  if (args.platform) {
    const reverted: Array<Record<string, unknown>> = []
    const failed: Array<Record<string, unknown>> = []
    const warnPatches: string[] = []
    for (const spec of specsForPlatform(args.platform, loaded.specs)) {
      const fpath = spec.path
      if (isPatchPath(fpath, loaded.specs)) warnPatches.push(fpath)
      const result = runCommand(['git', 'checkout', 'HEAD', '--', fpath], proj)
      if (result.returncode === 0) {
        reverted.push({ file: fpath, action: 'git-checkout-HEAD', kind: spec.kind })
        continue
      }
      const absPath = join(proj, fpath)
      if (existsSync(absPath) && statSync(absPath).isDirectory()) {
        rmSync(absPath, { recursive: true, force: true })
        reverted.push({ file: fpath, action: 'rmtree' })
      } else if (existsSync(absPath)) {
        try {
          unlinkSync(absPath)
          reverted.push({ file: fpath, action: 'os-remove' })
        } catch (error) {
          failed.push({ file: fpath, error: error instanceof Error ? error.message : String(error) })
        }
      } else {
        reverted.push({ file: fpath, action: 'already-gone' })
      }
    }
    const payload = {
      status: failed.length === 0 ? 'ok' : 'partial',
      mode: 'platform',
      platform: args.platform,
      spec_source: loaded.specSource,
      reverted,
      reverted_count: reverted.length,
      failed,
      warn_patches: warnPatches,
    }
    logs.push(JSON.stringify(payload))
    if (warnPatches.length > 0) {
      logs.push(`WARNING: 以下业务补丁文件已还原为 HEAD 版本，请人工检查: ${warnPatches.join(', ')}`)
    }
    return { exitCode: failed.length === 0 ? 0 : 1, output: logs.join('\n'), data: payload }
  }

  if (!args.diff || !existsSync(resolve(cwd, args.diff))) {
    const payload = {
      status: 'error',
      reason: 'revert 需要 --platform <win|linux> 或存在的 --diff <file>',
    }
    return { exitCode: 1, output: JSON.stringify(payload), data: payload }
  }

  const diffData: unknown = JSON.parse(readFileSync(resolve(cwd, args.diff), 'utf8'))
  const diffRecord = typeof diffData === 'object' && diffData !== null && !Array.isArray(diffData)
    ? diffData as Record<string, unknown>
    : {}
  const added: unknown[] = Array.isArray(diffRecord.added) ? diffRecord.added : []
  const reverted: Array<Record<string, unknown>> = []
  const skipped: Array<Record<string, unknown>> = []
  const failed: Array<Record<string, unknown>> = []
  const warnPatches: string[] = []

  for (const rawPath of added) {
    const fpath = String(rawPath)
    if (isPatchPath(fpath, loaded.specs)) {
      warnPatches.push(fpath)
      if (args.dryRun === true) {
        skipped.push({ file: fpath, reason: 'business_patch_would_revert' })
      } else {
        const result = runCommand(['git', 'checkout', 'HEAD', '--', fpath], proj)
        if (result.returncode === 0) {
          reverted.push({ file: fpath, note: '业务补丁已还原为 HEAD 版本' })
        } else {
          failed.push({ file: fpath, error: result.stderr.trim() })
        }
      }
      continue
    }
    if (args.dryRun === true) {
      skipped.push({ file: fpath, reason: 'dry_run' })
      continue
    }
    const result = runCommand(['git', 'checkout', 'HEAD', '--', fpath], proj)
    if (result.returncode === 0) {
      reverted.push({ file: fpath, action: 'git-checkout' })
    } else {
      const absPath = join(proj, fpath)
      try {
        unlinkSync(absPath)
        reverted.push({ file: fpath, action: 'os-remove' })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        failed.push({
          file: fpath,
          error: `checkout: ${result.stderr.trim()}; os.remove: ${message}`,
        })
      }
    }
  }
  const payload = {
    status: failed.length === 0 ? 'ok' : 'partial',
    reverted,
    reverted_count: reverted.length,
    skipped,
    failed,
    warn_patches: warnPatches,
  }
  logs.push(JSON.stringify(payload))
  if (warnPatches.length > 0) {
    logs.push(`WARNING: 以下业务补丁文件已还原为 HEAD 版本，请人工检查: ${warnPatches.join(', ')}`)
  }
  return { exitCode: failed.length === 0 ? 0 : 1, output: logs.join('\n'), data: payload }
}

/** cleanup subcommand. */
function cmdCleanup(
  args: { baseline?: string; diff?: string; pidFile?: string },
  cwd: string,
): ScriptResult {
  const removed: string[] = []
  for (const raw of [args.baseline, args.diff, args.pidFile]) {
    if (!raw) continue
    const path = resolve(cwd, raw)
    if (existsSync(path)) {
      unlinkSync(path)
      removed.push(raw)
    }
  }
  const payload = { status: 'ok', removed }
  return { exitCode: 0, output: JSON.stringify(payload), data: payload }
}

/** Resolve the local or origin platform branch. */
function resolveSource(platform: string, proj: string): string | null {
  const branch = `develop/platform/${platform}`
  if (runCommand(['git', 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`], proj).returncode === 0) {
    return branch
  }
  if (runCommand(['git', 'show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`], proj).returncode === 0) {
    return `origin/${branch}`
  }
  return null
}

/** setup subcommand. */
function cmdSetup(
  args: { platform?: string; projectRoot?: string },
  cwd: string,
): ScriptResult {
  const proj = args.projectRoot ? resolve(cwd, args.projectRoot) : cwd
  const loaded = loadPullSpecs(proj)
  const platform = args.platform ?? 'win'
  const logs: string[] = [...loaded.warnings]
  if (loaded.specSource === 'params' && loaded.specs.length === 0) {
    const payload = {
      status: 'ok',
      source: null,
      spec_source: loaded.specSource,
      pulled: [],
      failed: [],
      note: 'pc_env.pull_specs 显式为空（平台层自包含），无可拉取',
    }
    logs.push(JSON.stringify(payload))
    return { exitCode: 0, output: logs.join('\n'), data: payload }
  }
  const source = resolveSource(platform, proj)
  if (source === null) {
    const payload = {
      status: 'error',
      reason: `分支 develop/platform/${platform} 本地与 origin 均不存在`,
    }
    return { exitCode: 1, output: [...logs, JSON.stringify(payload)].join('\n'), data: payload }
  }
  const pulled: Array<Record<string, unknown>> = []
  const failed: Array<Record<string, unknown>> = []
  for (const spec of specsForPlatform(platform, loaded.specs)) {
    const result = runCommand(['git', 'checkout', source, '--', spec.path], proj)
    if (result.returncode === 0) pulled.push({ path: spec.path })
    else failed.push({ path: spec.path, error: result.stderr.trim() })
    runCommand(['git', 'reset', '-q', '--', spec.path], proj)
  }
  const payload = {
    status: failed.length === 0 ? 'ok' : 'partial',
    source,
    spec_source: loaded.specSource,
    pulled,
    failed,
  }
  logs.push(JSON.stringify(payload))
  return { exitCode: failed.length === 0 ? 0 : 1, output: logs.join('\n'), data: payload }
}

/** Model-facing description of the PC environment manager. */
export const description = 'Manage PC Twins environment baselines and pull specs: baseline-save, '
  + 'baseline-diff, revert (platform or diff), cleanup, and setup subcommands.'

/** Operation parameters mirroring the original `pc_env_manager.py` CLI flags. */
export const parameters = {
  command: {
    type: 'string',
    enum: ['baseline-save', 'baseline-diff', 'revert', 'cleanup', 'setup'],
    required: true,
    description: 'Subcommand to run.',
  },
  baseline: { type: 'string', description: 'Baseline file path.' },
  projectRoot: { type: 'string', description: 'Project root (app_src checkout).' },
  platform: { type: 'string', enum: ['win', 'linux'], description: 'Platform target.' },
  before: { type: 'string', description: 'Before baseline file for baseline-diff.' },
  after: { type: 'string', description: 'After baseline file for baseline-diff.' },
  diff: { type: 'string', description: 'Diff JSON file for revert/cleanup.' },
  pidFile: { type: 'string', description: 'PID file to remove during cleanup.' },
  dryRun: { type: 'boolean', description: 'Report revert actions without applying them.' },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run one environment-manager subcommand through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed output, and command payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  switch (args.command) {
    case 'baseline-save':
      return cmdBaselineSave(args, ctx.cwd)
    case 'baseline-diff':
      return cmdBaselineDiff(args, ctx.cwd)
    case 'revert':
      return cmdRevert(args, ctx.cwd)
    case 'cleanup':
      return cmdCleanup(args, ctx.cwd)
    case 'setup':
      return cmdSetup(args, ctx.cwd)
    default:
      return { exitCode: 1, output: `unknown command: ${String(args.command)}` }
  }
}

/** Convenience helper for tests: run a git command in a directory.
 * @param args - parameter.
 * @param cwd - parameter.
 * @returns RunResult.
 */
export function runGitCommand(args: readonly string[], cwd: string): RunResult {
  return runCommand(['git', ...args], cwd)
}
