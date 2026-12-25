/**
 * Create a step-level git snapshot (commit plus optional tag) and append its row.
 * @module @deepseek-ai/dsh-yxspec-skill-runtime/src/protocol/snapshot-checkpoint
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { latestRun, localDateTime } from './shared.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

const TABLE = 'snapshots.md'
const HEADER = '# 步级快照表 — 全局回溯点\n'
  + '| # | 步 | 时间 | 提交 | tag | 变更 | 说明 |\n'
  + '|---|---|---|---|---|---|---|\n'
const ZERO = /^0+$/

interface GitResult {
  status: number | null
  stdout: string
  stderr: string
}

/**
 * Run git with an optional `-C` base directory.
 * @param repo - directory passed through `git -C`.
 * @param args - git arguments.
 * @returns exit status and captured streams.
 */
function git(repo: string | undefined, args: readonly string[]): GitResult {
  const command = ['git', ...(repo !== undefined ? ['-C', repo] : []), ...args]
  const result = spawnSync(command[0] as string, command.slice(1), {
    encoding: 'utf8',
    windowsHide: true,
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? (result.error !== undefined ? result.error.message : ''),
  }
}

/** Last diagnostic line of a failed git command. */
function errTail(probe: GitResult): string {
  const lines = (probe.stderr.length > 0 ? probe.stderr : probe.stdout).trim().split(/\r?\n/)
  return lines.at(-1) ?? '未知错误'
}

/**
 * Locate the git repository whose root contains the step outputs.
 * @param explicit - explicit repository override, or empty for cwd discovery.
 * @param cwd - workspace working directory.
 * @returns repository root or undefined, plus a diagnostic.
 */
function locateRepo(explicit: string, cwd: string): { repo: string | undefined; diag: string } {
  const base = explicit.length > 0 ? resolve(cwd, explicit) : cwd
  const probe = git(base, ['rev-parse', '--show-toplevel'])
  if (probe.status !== 0) {
    const lines = (probe.stderr.length > 0 ? probe.stderr : probe.stdout)
      .trim().split(/\r?\n/).filter(line => line.trim().length > 0)
    return { repo: undefined, diag: lines[0] ?? 'git rev-parse 失败' }
  }
  const top = probe.stdout.trim()
  return { repo: top.length > 0 ? top : cwd, diag: '' }
}

/** Short commit hash with the root-commit dash. */
function shortHash(hash: string): string {
  return hash.length === 0 || ZERO.test(hash) ? '—' : hash.slice(0, 12)
}

/** Short hash of the parent commit. */
function compactParent(repo: string): string {
  const probe = git(repo, ['rev-parse', 'HEAD^'])
  return probe.status === 0 ? shortHash(probe.stdout.trim()) : '—'
}

/** Current branch name or detached marker. */
function branch(repo: string): string {
  const probe = git(repo, ['symbolic-ref', '--short', '-q', 'HEAD'])
  return probe.status === 0 && probe.stdout.trim().length > 0 ? probe.stdout.trim() : '(detached)'
}

/** Staged changed paths for the given repository-relative paths. */
function changed(repo: string, paths: readonly string[]): string[] {
  const probe = git(repo, ['diff', '--cached', '--name-only', '-z', '--', ...paths])
  return probe.stdout.split('\0').filter(part => part.length > 0)
}

/**
 * Append a row to the snapshot table, creating the header when absent.
 * @param table - snapshots.md path.
 * @param cells - row cells after the number column.
 * @returns the one-based row number.
 */
export function appendRow(table: string, cells: readonly string[]): string {
  mkdirSync(dirname(table), { recursive: true })
  const isNew = !existsSync(table)
  let num = 0
  if (!isNew) {
    try {
      const matches = readFileSync(table, 'utf8').match(/^\| /gm)
      num = (matches?.length ?? 0) - 1
    } catch (_error) {
      // An unreadable table starts from row one.
      num = 0
    }
  }
  const prefix = isNew ? HEADER : ''
  appendFileSync(table, `${prefix}| ${[String(num + 1), ...cells].join(' | ')} |\n`, 'utf8')
  return String(num + 1)
}

/** Model-facing description of the git snapshot operation. */
export const description = 'Commit the step outputs as a snapshot, tag the run, and append '
  + 'the snapshot row to snapshots.md.'

/** Operation parameters mirroring the original `snapshot-git-checkpoint.py` CLI flags. */
export const parameters = {
  traceRoot: {
    type: 'string',
    required: true,
    description: 'Ledger root (project/traceability).',
  },
  stage: {
    type: 'string',
    required: true,
    description: 'Stage name.',
  },
  node: {
    type: 'string',
    required: true,
    description: 'Name of the step node.',
  },
  outputs: {
    type: 'array',
    items: { type: 'string' },
    description: 'Paths of the artifacts this step produced.',
  },
  repo: {
    type: 'string',
    description: 'Repository override; omit to use the git repository containing cwd.',
  },
  runId: {
    type: 'string',
    description: 'Run identifier override; omit to use the latest RUN-* directory.',
  },
  tag: {
    type: 'boolean',
    description: 'Whether to tag the snapshot commit; defaults to true.',
  },
  tagPrefix: {
    type: 'string',
    description: 'Tag prefix (<prefix>/<run_id>/<node>); defaults to yxspec.',
  },
  summary: {
    type: 'string',
    description: 'One-line step summary included in the commit message and table.',
  },
  strict: {
    type: 'boolean',
    description: 'Return a non-zero exit code when no snapshot is taken.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the git snapshot checkpoint.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and the printed line.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = resolve(ctx.cwd)
  const traceDir = resolve(cwd, args.traceRoot, args.stage)
  const table = join(traceDir, TABLE)
  const run = args.runId !== undefined && args.runId.trim().length > 0
    ? args.runId.trim()
    : (latestRun(resolve(cwd, args.traceRoot), args.stage) ?? 'unknown')
  const paths = args.outputs ?? []
  const now = localDateTime()
  let status = 'ok'
  let note = ''
  let head = ''
  let tag = ''
  let changedPaths: string[] = []
  let repo: string | undefined

  if (paths.length === 0) {
    status = 'no-change'
    note = '本步无 io.outputs 产物路径，无快照'
  } else {
    const located = locateRepo(args.repo ?? '', cwd)
    repo = located.repo
    if (repo === undefined) {
      status = 'no-repo'
      note = `未定位到 git 仓（${located.diag}）——本步无快照`
    } else {
      let rel: string[]
      try {
        const repoResolved = realpathSync.native(repo)
        const cwdResolved = realpathSync.native(cwd)
        rel = paths.map(item => relative(repoResolved, resolve(cwdResolved, item)))
      } catch (_error) {
        // Path resolution failure keeps the authored paths untouched.
        rel = [...paths]
      }
      const add = git(repo, ['add', '-A', '--', ...rel])
      if (add.status !== 0) {
        status = 'error'
        note = `git add 失败：${errTail(add)}`
      } else {
        changedPaths = changed(repo, rel)
        if (changedPaths.length === 0) {
          status = 'no-change'
          note = '重跑无变更（幂等），不产空提交'
        } else {
          let msg = `snapshot(${args.stage}/${args.node}): run ${run} — 本步产物 ${changedPaths.length} 项`
          const summary = args.summary?.trim() ?? ''
          if (summary.length > 0) msg += `\n\n${summary}`
          const commit = git(repo, ['commit', '-m', msg])
          if (commit.status !== 0) {
            status = 'error'
            note = `git commit 失败：${errTail(commit)}`
          } else {
            head = git(repo, ['rev-parse', 'HEAD']).stdout.trim()
            if (args.tag !== false) {
              const prefix = args.tagPrefix ?? 'yxspec'
              const tagName = `${prefix}/${run}/${args.node}`
              if (git(repo, ['tag', '-f', tagName, head]).status === 0) tag = tagName
              else note = 'tag 打点失败（提交已入库，仅缺 tag）'
            }
          }
        }
      }
    }
  }

  if (status !== 'ok') {
    note = note.length > 0 ? note : status
  } else if (note.length === 0) {
    const br = repo !== undefined ? branch(repo) : ''
    note = `${br.length > 0 ? `分支 ${br}；` : ''}快照=执行完本步之后`
  }
  const summary = args.summary?.trim() ?? ''
  if (summary.length > 0) note = `${summary}；${note}`

  const num = appendRow(table, [
    args.node,
    now,
    head.length > 0 && repo !== undefined
      ? `\`${shortHash(head)}\`（父 ${compactParent(repo)}）`
      : '—',
    tag.length > 0 ? `\`${tag}\`` : '—',
    status === 'ok' ? String(changedPaths.length) : '—',
    note,
  ])
  const output = status === 'ok'
    ? `snapshot: ${args.node} → ${shortHash(head)}${tag.length > 0 ? `（tag: ${tag}）` : ''}`
      + `，本步产物 ${changedPaths.length} 项 → ${table}（第 ${num} 行）`
    : `snapshot: ${args.node} ${status} — ${note} → ${table}（第 ${num} 行）`
  return { exitCode: args.strict === true && status !== 'ok' ? 1 : 0, output }
}
