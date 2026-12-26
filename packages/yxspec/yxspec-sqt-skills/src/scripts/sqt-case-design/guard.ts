/**
 * Fresh archive guard for SQT-TC outputs: scope matching, protected-object
 * validation, isolated moves into the archive root, and .gitignore isolation.
 * Converted from `guard.py`.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-case-design/guard
 */

import { appendFileSync, cpSync, existsSync, globSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, posix, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/* jscpd:ignore-start -- Python-compatible path, glob, and text helpers. */

/** Convert paths to forward slashes. */
function toPosix(path: string): string {
  return path.replaceAll('\\', '/')
}

/** Join paths with Python `os.path.join` semantics and POSIX separators. */
function joinPath(...parts: string[]): string {
  const last = parts[parts.length - 1] ?? ''
  if (isAbsolute(last)) return toPosix(last)
  return toPosix(join(...parts))
}

/** List one glob pattern sorted and POSIX-normalized. */
function listGlob(cwd: string, pattern: string): string[] {
  return globSync(toPosix(pattern), { cwd }).map(toPosix).sort()
}

/** Whether a path exists relative to the workspace root. */
function existsAt(cwd: string, path: string): boolean {
  return existsSync(resolve(cwd, path))
}

/** Whether a path is a directory relative to the workspace root. */
function isDirAt(cwd: string, path: string): boolean {
  try {
    return statSync(resolve(cwd, path)).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths are not directories.
    return false
  }
}

/** Split lines keeping no trailing newline entry. */
function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split(/\r\n|\n|\r/)
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** Python truthiness for parsed JSON values. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Format a value the way Python `str()` does for common JSON values. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'object') return JSON.stringify(value)
  if (typeof value === 'symbol') return value.toString()
  return 'None'
}

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/* jscpd:ignore-end */

/** Ensure an entry is present in .gitignore, appending when missing. */
function ensureGitignored(cwd: string, gitignore: string, entry: string): string {
  const target = resolve(cwd, gitignore)
  const exists = existsSync(target)
  if (exists) {
    const text = readFileSync(target, 'utf8')
    for (const line of splitLines(text)) {
      if (line.trim() === entry) return 'present'
    }
  } else {
    mkdirSync(dirname(target), { recursive: true })
  }
  const existing = exists ? readFileSync(target, 'utf8') : ''
  const prefix = exists && existing.trim().length > 0 && !existing.endsWith('\n') ? '\n' : ''
  appendFileSync(target, `${prefix}${entry}\n`, 'utf8')
  return 'appended'
}

/** Read `spec_id` from JSON or simple flat-YAML config. */
function readSpecId(cwd: string, specConfig: string): string {
  let text: string
  try {
    text = readFileSync(resolve(cwd, specConfig), 'utf8')
  } catch (_error) {
    // Missing or unreadable config yields no spec_id.
    return ''
  }
  try {
    const data: unknown = JSON.parse(text)
    if (isRecord(data)) {
      const sid = data['spec_id']
      if (pyTruthy(sid)) return pyStr(sid)
      return ''
    }
  } catch (_error) {
    // Non-JSON configs fall through to the YAML scalar line parser.
    void _error
  }
  for (const line of splitLines(text)) {
    const match = /^\s*spec_id\s*:\s*(.*)$/.exec(line)
    if (!match) continue
    let value = (match[1] ?? '').trim()
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value[value.length - 1] === value[0]) {
      value = value.slice(1, -1)
    } else {
      value = value.replace(/\s+#.*$/, '').trim()
    }
    if (value.length === 0 || value === 'null' || value === '~') return ''
    return value
  }
  return ''
}

/** Compute a POSIX relative path when `src` is under `base`. */
function relativeTo(src: string, base: string): string | null {
  const srcNorm = posix.normalize(toPosix(src))
  const baseNorm = posix.normalize(toPosix(base))
  if (srcNorm === baseNorm) return '.'
  const prefix = baseNorm.endsWith('/') ? baseNorm : `${baseNorm}/`
  if (srcNorm.startsWith(prefix)) return srcNorm.slice(prefix.length)
  const rel = posix.relative(baseNorm, srcNorm)
  if (rel === '..' || rel.startsWith('../') || posix.isAbsolute(rel)) return null
  return rel
}

/** Move a file or directory, creating the destination parent. */
function movePath(cwd: string, src: string, dst: string): void {
  const from = resolve(cwd, src)
  const to = resolve(cwd, dst)
  mkdirSync(dirname(to), { recursive: true })
  try {
    renameSync(from, to)
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
    if (code === 'EXDEV') {
      cpSync(from, to, { recursive: true })
      rmSync(from, { recursive: true, force: true })
    } else {
      throw error
    }
  }
}

/** Select archive candidates for the requested scope. */
function scopeHits(
  cwd: string,
  tcDir: string,
  briefsDir: string,
  scope: string,
  domain: string,
  subtype: string,
  protocol: string,
  specId: string,
): string[] {
  const hits: string[] = []
  let func = false
  let nfr = false
  let ifc = false
  if (scope === 'all') {
    func = true
    nfr = true
    ifc = true
  } else if (scope === 'func') {
    func = true
  } else if (scope === 'nfr') {
    nfr = true
  } else if (scope === 'if') {
    ifc = true
  }
  const addDir = (sub: string, patterns: readonly string[]): void => {
    const base = joinPath(tcDir, sub)
    if (!isDirAt(cwd, base)) return
    for (const pattern of patterns) {
      hits.push(...listGlob(cwd, joinPath(base, pattern)))
    }
  }
  if (func) {
    if (domain !== '') addDir('func', [`sqt-tc-func-${domain}-*.md`])
    else addDir('func', ['sqt-tc-func-*.md'])
  }
  if (nfr) {
    if (subtype !== '') addDir('nfr', [`sqt-tc-nfr-${subtype}-*.md`])
    else addDir('nfr', ['sqt-tc-nfr-*.md'])
  }
  if (ifc) {
    if (protocol !== '') addDir('if', [`sqt-tc-if-${protocol}*.md`])
    else addDir('if', ['sqt-tc-if-*.md'])
  }
  if (isDirAt(cwd, briefsDir)) {
    if (domain !== '') hits.push(...listGlob(cwd, joinPath(briefsDir, `sqt-tc-brief-func-${domain}-*.md`)))
    else if (subtype !== '') hits.push(...listGlob(cwd, joinPath(briefsDir, `sqt-tc-brief-nfr-${subtype}-*.md`)))
    else if (protocol !== '') hits.push(...listGlob(cwd, joinPath(briefsDir, `sqt-tc-brief-if-${protocol}-*.md`)))
    else if (scope === 'all') hits.push(...listGlob(cwd, joinPath(briefsDir, 'sqt-tc-brief-*.md')))
  }
  if (specId !== '') {
    const main = joinPath(tcDir, `sqt-tc-${specId}.md`)
    if (existsAt(cwd, main)) hits.push(main)
  }
  return [...new Set(hits)].sort()
}

/** Model-facing description of the fresh archive guard. */
export const description = 'Archive SQT-TC outputs for the requested scope into the fresh archive root '
  + 'after protected-object validation, updating .gitignore.'

/** Operation parameters mirroring the original `guard.py` CLI flags. */
export const parameters = {
  specsTcDir: {
    type: 'string',
    required: true,
    description: 'SQT-TC artifact directory (split files and main index).',
  },
  briefsDir: {
    type: 'string',
    required: true,
    description: 'Briefing Pack directory archived with the scope.',
  },
  archiveRoot: {
    type: 'string',
    required: true,
    description: 'Archive root (project/.fresh-archive).',
  },
  runId: {
    type: 'string',
    required: true,
    description: 'Archive subdirectory for this run (fresh-YYYYMMDD-HHMMSS).',
  },
  scope: {
    type: 'string',
    required: true,
    enum: ['all', 'func', 'nfr', 'if'],
    description: 'Archive scope.',
  },
  domain: {
    type: 'string',
    default: '',
    description: 'Single function-domain short code (optional).',
  },
  subtype: {
    type: 'string',
    default: '',
    description: 'Single NFR subtype (optional).',
  },
  protocol: {
    type: 'string',
    default: '',
    description: 'Single protocol type (optional).',
  },
  specConfig: {
    type: 'string',
    required: true,
    description: 'project/config/yxspec.json (main index naming).',
  },
  protectedFiles: {
    type: 'string',
    required: true,
    description: 'Comma-separated protected file names.',
  },
  protectedDirs: {
    type: 'string',
    required: true,
    description: 'Comma-separated protected directories.',
  },
  gitignore: {
    type: 'string',
    required: true,
    description: 'Project .gitignore path.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is already JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Build a guard result with exit code derived from `ok`. */
function emit(result: Record<string, unknown>): ScriptResult {
  return {
    exitCode: result['ok'] === true ? 0 : 1,
    output: JSON.stringify(result, null, 2),
    data: result,
  }
}

/**
 * Run the fresh archive guard.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  const scope = args.scope
  const domain = args.domain ?? ''
  const subtype = args.subtype ?? ''
  const protocol = args.protocol ?? ''
  const protectedFiles = args.protectedFiles.split(',').map(item => item.trim()).filter(item => item.length > 0)
  const protectedDirs = args.protectedDirs.split(',').map(item => item.trim()).filter(item => item.length > 0)
  const specId = readSpecId(cwd, args.specConfig)

  if (!isDirAt(cwd, args.specsTcDir)) {
    return emit({
      ok: false,
      stats: {},
      issues: [`SQT-TC 产物目录不存在: ${args.specsTcDir}`],
    })
  }

  const issues: string[] = []
  const moved: string[] = []
  const protectedHit: string[] = []
  const candidates = scopeHits(cwd, args.specsTcDir, args.briefsDir, scope, domain, subtype, protocol, specId)
  if (candidates.length === 0) {
    return emit({
      ok: false,
      stats: { protected_hit: [] },
      issues: [`归档清单 scope=${scope} 无命中文件可归档（${args.specsTcDir}）——核对 scope/domain/subtype/protocol 参数`],
    })
  }
  for (const name of protectedFiles) {
    const path = joinPath(args.specsTcDir, name)
    if (existsAt(cwd, path)) protectedHit.push(toPosix(path))
  }
  for (const directory of protectedDirs) {
    if (existsAt(cwd, directory)) protectedHit.push(toPosix(directory))
  }
  if (protectedHit.length > 0) {
    issues.push(`命中跨阶段权威输入，严禁归档（fresh 红线）: ${protectedHit.join(', ')}`)
  }

  const dstDir = joinPath(args.archiveRoot, args.runId)
  const baseCandidates = [posix.dirname(posix.normalize(toPosix(args.specsTcDir))),
    posix.dirname(posix.normalize(toPosix(args.briefsDir)))]
  for (const src of candidates) {
    let rel: string | null = null
    for (const base of baseCandidates) {
      const candidate = relativeTo(src, base)
      if (candidate !== null) {
        rel = candidate
        break
      }
    }
    const dst = joinPath(dstDir, rel !== null ? rel : posix.basename(toPosix(src)))
    if (existsAt(cwd, dst)) {
      issues.push(`归档位已占用（防重复归档）: ${dst}`)
      continue
    }
    if (issues.length === 0) {
      movePath(cwd, src, dst)
      moved.push(`${toPosix(src)} -> ${dst}`)
    }
  }

  if (issues.length > 0) {
    return emit({
      ok: false,
      stats: { moved, protected_hit: protectedHit },
      issues,
    })
  }

  const gitignoreAction = ensureGitignored(cwd, args.gitignore, toPosix(args.archiveRoot))
  return emit({
    ok: true,
    stats: {
      moved,
      moved_count: moved.length,
      scope,
      domain,
      subtype,
      protocol,
      protected_hit: protectedHit,
      gitignore: gitignoreAction,
      archive_dir: dstDir,
    },
    issues: [],
  })
}
