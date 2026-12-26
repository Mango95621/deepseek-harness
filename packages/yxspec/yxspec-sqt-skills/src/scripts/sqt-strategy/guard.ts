/**
 * Fresh archive guard for SQT-TP: move `sqt-tp-*.md` main files into the archive
 * root after protected-file/directory red-line checks, updating .gitignore.
 * Converted from `guard.py`.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-strategy/guard
 */

import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/* jscpd:ignore-start -- Python-compatible path and text helpers. */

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

/** Whether a path is a file relative to the workspace root. */
function isFileAt(cwd: string, path: string): boolean {
  try {
    return statSync(resolve(cwd, path)).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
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

/* jscpd:ignore-end */

/** Whether `child` equals or lies below `parent` after resolution. */
function within(cwd: string, child: string, parent: string): boolean {
  const childPath = resolve(cwd, child)
  const parentPath = resolve(cwd, parent)
  if (childPath === parentPath) return true
  const rel = relative(parentPath, childPath)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** Check archive red lines against protected files and directories. */
function checkProtected(
  cwd: string,
  specsTpDir: string,
  archiveRoot: string,
  mainFiles: readonly string[],
  protectedFiles: readonly string[],
  protectedDirs: readonly string[],
): [string[], string[]] {
  const hits: string[] = []
  const issues: string[] = []
  for (const name of protectedFiles) {
    const path = joinPath(specsTpDir, name)
    if (!existsAt(cwd, path)) continue
    hits.push(toPosix(path))
    if (mainFiles.some(main => resolve(cwd, main) === resolve(cwd, path))) {
      issues.push(`受保护文件命中归档清单（严禁 mv）: ${toPosix(path)}`)
    }
  }
  const lexical: string[] = []
  for (const directory of protectedDirs) {
    if (within(cwd, archiveRoot, directory)) {
      lexical.push(`${toPosix(archiveRoot)} ⊂ ${toPosix(directory)}`)
    }
    if (within(cwd, specsTpDir, directory)) {
      lexical.push(`${toPosix(specsTpDir)} ⊂ ${toPosix(directory)}`)
    }
    for (const main of mainFiles) {
      if (within(cwd, main, directory)) {
        lexical.push(`${toPosix(main)} ⊂ ${toPosix(directory)}`)
      }
    }
  }
  hits.push(...lexical)
  if (lexical.length > 0) {
    issues.push('归档源或归档落点落在受保护目录内，严禁归档（fresh 红线）: ' + lexical.join(', '))
  }
  return [hits, issues]
}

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
export const description = 'Archive SQT-TP main files into the fresh archive root after protected-object '
  + 'red-line checks, using .OLD.md names and updating .gitignore.'

/** Operation parameters mirroring the original `guard.py` CLI flags. */
export const parameters = {
  specsTpDir: {
    type: 'string',
    required: true,
    description: 'SQT-TP artifact directory (main file location).',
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
  protectedFiles: {
    type: 'string',
    required: true,
    description: 'Comma-separated protected filenames.',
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

/**
 * Run the fresh archive guard.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  if (!isDirAt(cwd, args.specsTpDir)) {
    return emit({
      ok: false,
      stats: {},
      issues: [`SQT-TP 产物目录不存在: ${args.specsTpDir}`],
    })
  }
  const protectedFiles = args.protectedFiles.split(',').map(item => item.trim()).filter(item => item.length > 0)
  const protectedDirs = args.protectedDirs.split(',').map(item => item.trim()).filter(item => item.length > 0)

  let names: string[] = []
  try {
    names = readdirSync(resolve(cwd, args.specsTpDir))
  } catch (_error) {
    // Directory listing failure surfaces as an empty archive candidate set.
    names = []
  }
  const candidates = names.map(name => joinPath(args.specsTpDir, name)).sort()
  const mainFiles = candidates.filter((path) => {
    if (!isFileAt(cwd, path)) return false
    const base = posix.basename(toPosix(path))
    return base.startsWith('sqt-tp-') && base.endsWith('.md')
  })
  if (mainFiles.length === 0) {
    return emit({
      ok: false,
      stats: { protected_hit: [] },
      issues: [`无 sqt-tp-*.md 主文件可归档（${args.specsTpDir}）`],
    })
  }

  const [protectedHit, redline] = checkProtected(
    cwd,
    args.specsTpDir,
    args.archiveRoot,
    mainFiles,
    protectedFiles,
    protectedDirs,
  )
  const issues: string[] = [...redline]
  const moved: string[] = []
  const dstDir = joinPath(args.archiveRoot, args.runId)
  for (const src of mainFiles) {
    const dst = joinPath(dstDir, `${stemOf(src)}.OLD.md`)
    if (existsAt(cwd, dst)) {
      issues.push(`归档位已占用（防重复归档）: ${dst}`)
      continue
    }
    if (issues.length === 0) {
      mkdirSync(resolve(cwd, dstDir), { recursive: true })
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
      protected_hit: protectedHit,
      gitignore: gitignoreAction,
      archive_dir: dstDir,
    },
    issues: [],
  })
}
