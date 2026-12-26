/**
 * Fresh archive guard for SQT-TR outputs: whitelist glob matching, containment
 * and protected-directory red lines, isolated moves with `.OLD.md` naming, and
 * .gitignore isolation.
 * Converted from `guard.py`.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-tr-analysis/guard
 */

import {
  appendFileSync,
  cpSync,
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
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

/** Render a string like Python's `repr()`. */
function pyRepr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  let out = ''
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (character === '\\') out += '\\\\'
    else if (character === quote) out += `\\${quote}`
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, '0')}`
    else out += character
  }
  return `${quote}${out}${quote}`
}

/** Render a list of strings like Python's `str(list)`. */
function pyStringList(values: readonly string[]): string {
  return `[${values.map(pyRepr).join(', ')}]`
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

/** Whether `child` is equal to or below `parent` (resolved absolute paths). */
function isWithin(child: string, parent: string): boolean {
  if (child === parent) return true
  const rel = relative(parent, child)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** Return the filename stem like Python `Path.stem`. */
function stemOf(path: string): string {
  const base = posix.basename(toPosix(path))
  const index = base.lastIndexOf('.')
  return index > 0 ? base.slice(0, index) : base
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

/** Build a guard result with exit code derived from `ok`. */
function emit(result: Record<string, unknown>): ScriptResult {
  return {
    exitCode: result['ok'] === true ? 0 : 1,
    output: JSON.stringify(result, null, 2),
    data: result,
  }
}

/** Model-facing description of the fresh archive guard. */
export const description = 'Archive SQT-TR whitelist matches into the fresh archive root with '
  + 'containment and protected-directory checks, using .OLD.md names and updating .gitignore.'

/** Operation parameters mirroring the original `guard.py` CLI flags. */
export const parameters = {
  specsTrDir: {
    type: 'string',
    required: true,
    description: 'SQT-TR artifact directory (archive source root).',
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
  patterns: {
    type: 'string',
    required: true,
    description: 'Comma-separated whitelist glob patterns for this scope.',
  },
  protectedDirs: {
    type: 'string',
    required: true,
    description: 'Comma-separated protected upstream input directories.',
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

/**
 * Run the fresh archive guard.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  if (!isDirAt(cwd, args.specsTrDir)) {
    return emit({
      ok: false,
      stats: {},
      issues: [`SQT-TR 产物目录不存在: ${args.specsTrDir}`],
    })
  }

  const issues: string[] = []
  const moved: string[] = []
  const protectedHit: string[] = []
  const escaped: string[] = []
  const patterns = args.patterns.split(',').map(item => item.trim()).filter(item => item.length > 0)
  const protectedDirs = args.protectedDirs.split(',').map(item => item.trim()).filter(item => item.length > 0)
  const trRoot = resolve(cwd, args.specsTrDir)
  const protRoots = protectedDirs.map(directory => resolve(cwd, directory))

  const candidateSet = new Set<string>()
  for (const pattern of patterns) {
    const globPattern = pattern.includes('/')
      ? join(args.specsTrDir, pattern)
      : join(args.specsTrDir, '**', pattern)
    for (const path of globSync(toPosix(globPattern), { cwd }).map(toPosix).sort()) {
      candidateSet.add(path)
    }
  }
  const candidates = [...candidateSet].sort()
  if (candidates.length === 0) {
    return emit({
      ok: false,
      stats: { moved: [], protected_hit: [] },
      issues: [`归档清单为空（${args.specsTrDir} 下白名单 ${pyStringList(patterns)} 无命中；`
        + 'scope 内无旧产物 = 无需归档，请核对 --top/--domain/--all 口径）'],
    })
  }

  for (const src of candidates) {
    const resolved = resolve(cwd, src)
    if (resolved !== trRoot && !isWithin(resolved, trRoot)) escaped.push(toPosix(resolved))
  }
  if (escaped.length > 0) {
    issues.push('归档候选越出 SQT-TR 产物目录（fresh 红线·防误归档）: ' + [...escaped].sort().join(', '))
  }
  for (const src of candidates) {
    const resolved = resolve(cwd, src)
    for (const protectedRoot of protRoots) {
      if ((resolved === protectedRoot || isWithin(resolved, protectedRoot))
        && !protectedHit.includes(toPosix(protectedRoot))) {
        protectedHit.push(toPosix(protectedRoot))
      }
    }
  }
  if (protectedHit.length > 0) {
    issues.push('受保护上游输入目录在可移动集内，严禁归档（fresh 红线）: ' + protectedHit.join(', '))
  }

  const dstDir = joinPath(args.archiveRoot, args.runId)
  for (const src of candidates) {
    if (issues.length > 0) break
    const relRaw = relative(trRoot, resolve(cwd, src))
    if (relRaw === '' || relRaw === '..' || relRaw.startsWith(`..${sep}`) || isAbsolute(relRaw)) continue
    const rel = toPosix(relRaw)
    const dst = posix.join(toPosix(dstDir), posix.dirname(rel), `${stemOf(src)}.OLD.md`)
    if (existsAt(cwd, dst)) {
      issues.push(`归档位已占用（防重复归档）: ${dst}`)
      continue
    }
    movePath(cwd, src, dst)
    moved.push(`${toPosix(src)} -> ${dst}`)
  }

  if (issues.length > 0) {
    return emit({
      ok: false,
      stats: { moved, protected_hit: protectedHit, escaped: [...escaped].sort() },
      issues,
    })
  }

  const gitignoreAction = ensureGitignored(cwd, args.gitignore, toPosix(args.archiveRoot))
  return emit({
    ok: true,
    stats: {
      moved,
      moved_count: moved.length,
      patterns,
      protected_hit: protectedHit,
      gitignore: gitignoreAction,
      archive_dir: dstDir,
    },
    issues: [],
  })
}
