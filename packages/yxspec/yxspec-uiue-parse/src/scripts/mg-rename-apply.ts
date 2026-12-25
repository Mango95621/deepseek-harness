/**
 * Rename UIUE deliverable artifacts and rewrite links using a new name map or an explicit plan.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/mg-rename-apply
 */

import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'

const DEFAULT_ROOT = 'project/inputs/parsed_ui_ue'

/** Model-facing description of the rename operation. */
export const description = 'Rename UIUE deliverable artifacts and rewrite artifact links from a new name map or plan.'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  root: {
    type: 'string',
    description: `UIUE artifact root (default: ${DEFAULT_ROOT}).`,
  },
  old: {
    type: 'string',
    description: 'Path to the previous name_map.json when renaming by node id.',
  },
  new: {
    type: 'string',
    description: 'Path to the new name_map.json when renaming by node id.',
  },
  plan: {
    type: 'string',
    description: 'Path to an explicit move plan JSON; takes precedence over old and new.',
  },
  apply: {
    type: 'boolean',
    description: 'When true, perform the renames and link rewrites instead of only previewing them.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** One rename pair, carrying the old and new names only when old artifacts exist. */
type RenamePair =
  | { sid: string; has: true; odom: string; oname: string; ndom: string; nname: string }
  | { sid: string; has: false; odom: null; oname: null; ndom: string; nname: string }

/** A pair prepared for the placeholder phases. */
interface RenameOperation {
  i: number
  p: Extract<RenamePair, { has: true }>
  pu: string
  pe: string
  pc: string
}

/** A compiled boundary-aware token replacement. */
interface TokenReplacement {
  pattern: RegExp
  replacement: string
}

/** Whether a JSON value is a plain object record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a path names an existing directory. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths count as absent, matching Python's os.path.isdir.
    return false
  }
}

/** Whether a path names an existing file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths count as absent, matching Python's os.path.isfile.
    return false
  }
}

/** Read a required string field from a JSON record. */
function requireString(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value !== 'string') throw new Error(`Expected string field: ${key}`)
  return value
}

/** Python's repr for a string, used in the duplicate-mapping diagnostic. */
function pyReprString(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  let output = quote
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (character === '\\') output += '\\\\'
    else if (character === quote) output += `\\${quote}`
    else if (character === '\n') output += '\\n'
    else if (character === '\r') output += '\\r'
    else if (character === '\t') output += '\\t'
    else if (code < 0x20 || code === 0x7f) output += `\\x${code.toString(16).padStart(2, '0')}`
    else output += character
  }
  return output + quote
}

/** Describe an errno-style failure the way Python's strerror would summarize it. */
function errorReason(error: unknown): string {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = error.code
    if (typeof code === 'string') return code
  }
  return error instanceof Error ? error.message : String(error)
}

/** Escape a literal string for use inside a regular expression. */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Compile ordered literal replacements with Python word-boundary semantics. */
function compileTokens(pairs: readonly [string, string][]): TokenReplacement[] {
  return pairs.map(([from, to]) => ({
    pattern: new RegExp(`(?<![\\p{L}\\p{N}_\\-])${escapeRegExp(from)}(?![\\p{L}\\p{N}_\\-])`, 'gu'),
    replacement: to,
  }))
}

/** Apply compiled replacements in order. */
function applyTokens(text: string, tokens: readonly TokenReplacement[]): string {
  let result = text
  for (const { pattern, replacement } of tokens) {
    result = result.replace(pattern, () => replacement)
  }
  return result
}

/** Collect markdown and manifest files under a directory in walk order. */
function collectFiles(directory: string): string[] {
  const files: string[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name)
    if (entry.isDirectory()) {
      files.push(...collectFiles(full))
    } else if (entry.name.endsWith('.md') || entry.name === 'manifest.json') {
      files.push(full)
    }
  }
  return files
}

/** Load screen entries from a name_map file keyed by screen node id. */
function loadScreenIndex(path: string): Map<unknown, { deliverable: string; domain_code: string }> {
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (!isRecord(parsed) || !Array.isArray(parsed.screens)) throw new Error('Invalid name map file')
  const screens = new Map<unknown, { deliverable: string; domain_code: string }>()
  for (const item of parsed.screens) {
    if (!isRecord(item)) throw new Error('Invalid screen entry in name map')
    const key = item.screen_nodeId === undefined ? null : item.screen_nodeId
    screens.set(key, {
      deliverable: requireString(item, 'deliverable'),
      domain_code: requireString(item, 'domain_code'),
    })
  }
  return screens
}

/** Load rename pairs from an explicit plan file or two name maps. */
function loadPairs(oldPath: string, newPath: string, planPath: string, cwd: string): RenamePair[] {
  if (planPath) {
    const planFile = resolve(cwd, planPath)
    const parsed: unknown = JSON.parse(readFileSync(planFile, 'utf8'))
    if (!isRecord(parsed) || !Array.isArray(parsed.plan)) throw new Error('Invalid rename plan file')
    const pairs: RenamePair[] = []
    for (const item of parsed.plan) {
      if (!isRecord(item)) throw new Error('Invalid rename plan entry')
      pairs.push({
        sid: typeof item.sid === 'string' ? item.sid : '',
        odom: requireString(item, 'odom'),
        oname: requireString(item, 'oname'),
        ndom: requireString(item, 'ndom'),
        nname: requireString(item, 'nname'),
        has: true,
      })
    }
    return pairs
  }
  const oldScreens = loadScreenIndex(resolve(cwd, oldPath))
  const newScreens = loadScreenIndex(resolve(cwd, newPath))
  const pairs: RenamePair[] = []
  for (const [sid, next] of newScreens) {
    const previous = oldScreens.get(sid)
    if (previous && previous.deliverable === next.deliverable && previous.domain_code === next.domain_code) continue
    const sidText = typeof sid === 'string' ? sid : String(sid ?? '')
    if (previous) {
      pairs.push({
        sid: sidText,
        odom: previous.domain_code,
        oname: previous.deliverable,
        ndom: next.domain_code,
        nname: next.deliverable,
        has: true,
      })
    } else {
      pairs.push({
        sid: sidText,
        odom: null,
        oname: null,
        ndom: next.domain_code,
        nname: next.deliverable,
        has: false,
      })
    }
  }
  return pairs
}

/**
 * Run the rename operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, and no structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  const log = (line: string): void => {
    lines.push(line)
  }
  try {
    const root = resolve(ctx.cwd, args.root ?? DEFAULT_ROOT)
    const apply = args.apply ?? false
    const pairs = loadPairs(args.old ?? '', args.new ?? '', args.plan ?? '', ctx.cwd)

    const withOld = pairs.filter(pair => pair.has).length
    const moved = pairs.filter(pair => pair.has && pair.odom !== pair.ndom).length
    const added = pairs.filter(pair => !pair.has).length
    log(`[rename] 需处理 ${pairs.length} 条（含旧产物的 ${withOld}，其中跨域 ${moved}；产物中尚无的新增屏 ${added}）`)

    for (const pair of pairs) {
      if (!pair.has) {
        log(`   ⚠ 新增屏（产物中尚无，本次不改名，需另行导出+生成文档）：${pair.nname}`)
      }
    }

    const seen = new Map<string, { odom: string; oname: string; names: string[] }>()
    for (const pair of pairs) {
      if (!pair.has) continue
      const key = JSON.stringify([pair.odom, pair.oname])
      let entry = seen.get(key)
      if (entry === undefined) {
        entry = { odom: pair.odom, oname: pair.oname, names: [] }
        seen.set(key, entry)
      }
      entry.names.push(pair.nname)
    }
    const bad = [...seen.values()].filter(entry => entry.names.length > 1)
    if (bad.length > 0) {
      const repr = `{${bad
        .map(entry => `(${pyReprString(entry.odom)}, ${pyReprString(entry.oname)}): [${entry.names.map(pyReprString).join(', ')}]`)
        .join(', ')}}`
      log(`✗ 同一旧交付名映射到多个新名，拒绝执行： ${repr}`)
      return { exitCode: 2, output: lines.join('\n') }
    }

    if (!apply) {
      for (const pair of pairs) {
        if (!pair.has) continue
        const arrow = `ui/${pair.odom}/${pair.oname}  →  ui/${pair.ndom}/${pair.nname}`
        log(`   [预演] ${arrow}${pair.odom !== pair.ndom ? '   ← 跨域' : ''}`)
      }
      return { exitCode: 0, output: lines.join('\n') }
    }

    /** Build the placeholder used during the two-phase rename. */
    const placeholder = (index: number, kind: string): string => `@@RN${kind}${String(index).padStart(4, '0')}@@`

    let operations: RenameOperation[] = []
    for (let i = 0; i < pairs.length; i++) {
      const pair = pairs[i]
      if (pair === undefined || !pair.has) continue
      operations.push({
        i,
        p: pair,
        pu: placeholder(i, 'U'),
        pe: placeholder(i, 'E'),
        pc: placeholder(i, 'C'),
      })
    }

    let directoriesRenamed = 0
    let filesRenamed = 0
    const skipped: [string, string][] = []

    const safeRename = async (source: string, target: string): Promise<boolean> => {
      let last: unknown = null
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          renameSync(source, target)
          return true
        } catch (error) {
          last = error
          await new Promise(resolveDelay => setTimeout(resolveDelay, 400))
        }
      }
      log(`⚠ 跳过（${errorReason(last)}）：${source}`)
      skipped.push([source, target])
      return false
    }

    // Phase 1: old paths to placeholders.
    for (const { p, pu, pe, pc } of operations) {
      let source = join(root, 'ui', p.odom, p.oname)
      if (isDirectory(source)) {
        await safeRename(source, join(root, 'ui', p.odom, pu))
        directoriesRenamed += 1
      }
      source = join(root, 'ue', p.odom, `${p.oname}.md`)
      if (isFile(source)) {
        await safeRename(source, join(root, 'ue', p.odom, `${pe}.md`))
        filesRenamed += 1
      }
      source = join(root, '澄清', p.odom, `${p.oname}-澄清.md`)
      if (isFile(source)) {
        await safeRename(source, join(root, '澄清', p.odom, `${pc}-澄清.md`))
        filesRenamed += 1
      }
    }

    const skippedIndices = new Set<number>()
    for (const [, target] of skipped) {
      for (const { i, p, pu } of operations) {
        if (join(root, 'ui', p.odom, pu) === target) skippedIndices.add(i)
      }
    }
    operations = operations.filter(operation => !skippedIndices.has(operation.i))
    if (skippedIndices.size > 0) {
      log(`[rename] 跳过 ${skippedIndices.size} 个（其目录名未改，链接改写亦排除）`)
    }

    // Phase 2: placeholders to new paths.
    for (const { p, pu, pe, pc } of operations) {
      const directory = join(root, 'ui', p.odom, pu)
      if (isDirectory(directory)) {
        const targetDir = join(root, 'ui', p.ndom, p.nname)
        mkdirSync(dirname(targetDir), { recursive: true })
        await safeRename(directory, targetDir)
        const innerPlaceholder = join(targetDir, `${pu}.md`)
        if (isFile(innerPlaceholder)) {
          await safeRename(innerPlaceholder, join(targetDir, `${p.nname}.md`))
        }
      }
      let source = join(root, 'ue', p.odom, `${pe}.md`)
      if (isFile(source)) {
        mkdirSync(join(root, 'ue', p.ndom), { recursive: true })
        await safeRename(source, join(root, 'ue', p.ndom, `${p.nname}.md`))
      }
      source = join(root, '澄清', p.odom, `${pc}-澄清.md`)
      if (isFile(source)) {
        mkdirSync(join(root, '澄清', p.ndom), { recursive: true })
        await safeRename(source, join(root, '澄清', p.ndom, `${p.nname}-澄清.md`))
      }
    }

    // Phase 3: update manifest screen fields.
    for (const { p } of operations) {
      const manifestPath = join(root, 'ui', p.ndom, p.nname, 'manifest.json')
      if (!isFile(manifestPath)) continue
      const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (!isRecord(parsed)) continue
      if (parsed.screen === p.oname) {
        parsed.screen = p.nname
        writeFileSync(manifestPath, JSON.stringify(parsed, null, 1), 'utf8')
      }
    }

    // Phase 4: rewrite text references with two-phase, longest-token-first replacements.
    const oldTokens: [string, string][] = []
    const newTokens: [string, string][] = []
    for (const { i, p } of operations) {
      const tokenPairs: [string, string][] = [
        [`ui/${p.odom}/${p.oname}`, `ui/${p.ndom}/${p.nname}`],
        [`ue/${p.odom}/${p.oname}`, `ue/${p.ndom}/${p.nname}`],
        [`澄清/${p.odom}/${p.oname}`, `澄清/${p.ndom}/${p.nname}`],
        [`${p.oname}-澄清`, `${p.nname}-澄清`],
        [p.oname, p.nname],
      ]
      for (const [oldToken, newToken] of tokenPairs) {
        const tokenIndex = oldTokens.length
        const tokenPlaceholder = placeholder(i, `T${tokenIndex}`)
        oldTokens.push([oldToken, tokenPlaceholder])
        newTokens.push([tokenPlaceholder, newToken])
      }
    }

    const compiledOld = compileTokens(
      [...oldTokens].sort((left, right) => [...right[0]].length - [...left[0]].length),
    )
    const compiledNew = compileTokens(newTokens)
    const files = collectFiles(root)
    let changedFiles = 0
    for (const path of files) {
      const original = readFileSync(path, 'utf8')
      let text = applyTokens(original, compiledOld)
      text = applyTokens(text, compiledNew)
      if (text !== original) {
        writeFileSync(path, text, 'utf8')
        changedFiles += 1
      }
    }

    log(`[rename] APPLY 完成：目录改名 ${directoriesRenamed}  文件改名 ${filesRenamed}  文本被改写 ${changedFiles} 个文件`)
    if (skipped.length > 0) {
      log(`[rename] ⚠ 被跳过 ${skipped.length} 项（句柄占用），解除占用后重跑本脚本即可补上：`)
      for (const [source] of skipped) log(`    - ${source}`)
    }
    return { exitCode: 0, output: lines.join('\n') }
  } catch (error) {
    lines.push(error instanceof Error ? error.message : String(error))
    return { exitCode: 1, output: lines.join('\n') }
  }
}
