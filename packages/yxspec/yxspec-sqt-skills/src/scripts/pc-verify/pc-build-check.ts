/**
 * PC build check: invoke CMake or legacy make, parse GCC/linker diagnostics, and
 * emit structured results with deterministic fix hints.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/pc-verify/pc-build-check
 */

import { existsSync, readdirSync } from 'node:fs'
import { delimiter, dirname, join, relative } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  expandUser,
  findProjectRoot as sharedFindProjectRoot,
  isDir,
  isFile,
  isRecord,
  isWindows,
  pyJsonDumps,
  pyReadText,
  pySplitLines,
  resolveFrom,
  spawnSyncCapture,
  stripQuotes,
  which,
} from './pc-verify-shared.ts'

/** One parsed compiler diagnostic. */
export interface GccError {
  /** Source file path. */
  file: string
  /** Line number. */
  line: number
  /** Column number. */
  col: number
  /** Diagnostic severity (`error` or `warning`). */
  severity: string
  /** Diagnostic message. */
  message: string
}

/** Header declaration location. */
export interface HeaderDeclaration {
  /** Header path relative to the project root. */
  header: string
  /** Line number. */
  line: number
}

/** Deterministic fix hint attached to a build failure. */
export interface FixHint {
  /** Index in the error array, or -1 for linker diagnostics. */
  error_index: number
  /** Hint category. */
  type: string
  /** Symbol name when known. */
  symbol: string | null
  /** Header declarations for the symbol, when resolved. */
  declared_in?: HeaderDeclaration[]
  /** Actionable suggestion text. */
  suggestion?: string
}

/** Arguments for {@link runBuild}. */
export interface BuildArgs {
  /** Target build platform. */
  platform?: 'win' | 'linux'
  /** Project root override. */
  projectRoot?: string
  /** Emit JSON instead of human text. */
  json?: boolean
}

/** Outcome of the CMake build path. */
type CmakeOutcome =
  | { done: true; exitCode: number; output: string; data?: Record<string, unknown> }
  | { done: false; output: string; rc: number | null }

/** Extract a string field or an empty string. */
function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** Extract a numeric process error code when present. */
function errorCode(error: Error | undefined): string | undefined {
  if (error === undefined) return undefined
  const candidate = error as Error & { code?: unknown }
  return typeof candidate.code === 'string' ? candidate.code : undefined
}

/**
 * Find the nearest ancestor containing `project/`.
 * @param cwd - Directory to search from.
 * @returns Project root path.
 */
export function findProjectRoot(cwd = '.'): string {
  return sharedFindProjectRoot(cwd, 6)
}

/**
 * Parse the `pc_sim` section of `params.yaml` with the line-based subset parser.
 * @param proj - Project root.
 * @returns Parsed `pc_sim` values with nested maps.
 */
export function loadParams(proj: string): Record<string, unknown> {
  const path = join(proj, 'project', 'params.yaml')
  const cfg: Record<string, unknown> = {}
  if (!isFile(path)) return cfg
  let lines: string[]
  try {
    lines = pySplitLines(pyReadText(path))
  } catch (_error) {
    return cfg
  }
  let inPcSim = false
  let sub: string | null = null
  for (const raw of lines) {
    const hashIndex = raw.indexOf('#')
    const line = (hashIndex === -1 ? raw : raw.slice(0, hashIndex)).trimEnd()
    if (!line.trim()) continue
    const indent = line.length - line.trimStart().length
    const stripped = line.trim()
    if (indent === 0) {
      inPcSim = stripped.startsWith('pc_sim:')
      sub = null
      continue
    }
    if (!inPcSim) continue
    if (!stripped.includes(':')) continue
    const colon = stripped.indexOf(':')
    const key = stripped.slice(0, colon).trim()
    const val = stripQuotes(stripped.slice(colon + 1))
    if (indent <= 2) {
      sub = val ? null : key
      if (val) cfg[key] = val
    } else if (sub && val) {
      const existing = cfg[sub]
      const nested: Record<string, unknown> = isRecord(existing) ? existing : {}
      nested[key] = val
      cfg[sub] = nested
      if (sub === 'target') {
        const existingTarget = cfg.target_map
        const targetMap: Record<string, unknown> = isRecord(existingTarget) ? existingTarget : {}
        targetMap[key] = val
        cfg.target_map = targetMap
      }
    }
  }
  return cfg
}

/**
 * Resolve the make target names and expected executable path from params.
 * @param proj - Project root.
 * @param platform - Target platform.
 * @returns Target name, expected executable path, and whether params were present.
 */
export function resolveBuildSpec(
  proj: string,
  platform: 'win' | 'linux',
): [string, string, boolean] {
  const cfg = loadParams(proj)
  const targetMap = isRecord(cfg.target_map) ? cfg.target_map : {}
  const targetDefault: Record<ProfilePlatform, string> = { win: 'win', linux: 'test' }
  const target = stringValue(targetMap[platform]) || targetDefault[platform] || 'win'
  let exeName = stringValue(cfg.exe_name) || 'sim_app'
  if (platform === 'win' && !exeName.toLowerCase().endsWith('.exe')) exeName += '.exe'
  const buildDirRaw = cfg.build_dir
  const buildDirString = isRecord(buildDirRaw)
    ? (pyString(buildDirRaw[platform]) || 'build')
    : (pyString(buildDirRaw) || '_build')
  const platformDir = stringValue(cfg.platform_dir)
  let exePath = join(proj, buildDirString, exeName)
  if (platformDir) exePath = join(proj, platformDir, buildDirString, exeName)
  return [target, exePath, Object.keys(cfg).length > 0]
}

type ProfilePlatform = 'win' | 'linux'

/** Convert a parsed YAML scalar to a string for path composition. */
function pyString(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return ''
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

/**
 * Check whether gcc and make are available.
 * @returns Availability flags and the first gcc version line.
 */
export function checkToolchain(): [boolean, boolean, string | null] {
  const gccResult = spawnSyncCapture('gcc', ['--version'], { timeout: 10_000 })
  const gccOk = gccResult.error === undefined && gccResult.status === 0
  let gccVersion: string | null = null
  if (gccOk) {
    const first = pySplitLines(gccResult.stdout)[0]
    gccVersion = first === undefined ? '' : first.trim()
  }
  const makeResult = spawnSyncCapture('make', ['--version'], { timeout: 10_000 })
  const makeOk = makeResult.error === undefined && makeResult.status === 0
  return [gccOk, makeOk, gccVersion]
}

/**
 * Parse gcc/clang diagnostics, including fatal errors.
 * @param output - Compiler output text.
 * @returns Parsed diagnostics.
 */
export function parseGccErrors(output: string): GccError[] {
  const errors: GccError[] = []
  const pattern = /^(.+?):(\d+):(\d+):\s*(?:fatal\s+)?(error|warning):\s*(.+)$/gm
  for (const match of output.matchAll(pattern)) {
    errors.push({
      file: (match[1] ?? '').trim(),
      line: Number.parseInt(match[2] ?? '0', 10),
      col: Number.parseInt(match[3] ?? '0', 10),
      severity: match[4] ?? '',
      message: (match[5] ?? '').trim(),
    })
  }
  return errors
}

/**
 * Parse linker duplicate/undefined errors from ld.lld and GNU ld output.
 * @param output - Linker output text.
 * @param projectRoot - Project root used to locate header declarations.
 * @returns Deduplicated linker fix hints.
 */
export function parseLinkerErrors(output: string, projectRoot: string): FixHint[] {
  const hints: FixHint[] = []
  const seen = new Set<string>()
  const add = (
    kind: string,
    symbol: string,
    suggestion: string,
    declaredIn?: HeaderDeclaration[],
  ): void => {
    if (!symbol || seen.has(`${kind}\0${symbol}`)) return
    seen.add(`${kind}\0${symbol}`)
    const hint: FixHint = {
      error_index: -1,
      type: kind,
      symbol,
      suggestion,
      ...(declaredIn === undefined ? {} : { declared_in: declaredIn }),
    }
    hints.push(hint)
  }
  const dupPatterns = [
    /duplicate symbol:\s+(\S+)/g,
    /multiple definition of\s+[`'"]([^'"`]+)[`'"]/g,
  ]
  for (const pattern of dupPatterns) {
    for (const match of output.matchAll(pattern)) {
      const symbol = match[1] ?? ''
      add(
        'linker_duplicate',
        symbol,
        `链接错误：${symbol} 重复定义。搜索所有定义位置后移除冗余拷贝`
          + '（ARM CC 弱符号合并 vs GCC ODR 严格检查）',
      )
    }
  }
  const undefPatterns = [
    /undefined symbol:\s+(\S+)/g,
    /undefined reference to\s+[`'"]([^'"`]+)[`'"]/g,
  ]
  for (const pattern of undefPatterns) {
    for (const match of output.matchAll(pattern)) {
      const symbol = match[1] ?? ''
      add(
        'linker_undefined',
        symbol,
        `链接错误：${symbol} 未定义。若为 public API → 实现函数体；若为 HAL 层 → out_of_pc_scope`,
        searchHeaderDeclarations(symbol, projectRoot),
      )
    }
  }
  return hints
}

/**
 * Extract the first make-level fatal error message.
 * @param output - Build output text.
 * @returns Formatted error line or an empty string.
 */
export function parseMakeError(output: string): string {
  let match = /make(?:\[(\d+)\])?:\s*\*\*\*?\s*\[(.+?)\]\s*(.+?)(?:\n|$)/.exec(output)
  if (match) {
    return `make${match[1] ?? ''}: *** [${match[2]}] ${(match[3] ?? '').trim()}`
  }
  match = /make(?:\[(\d+)\])?:\s*\*\*\*?\s*(.+?)(?:\n|$)/.exec(output)
  if (match) {
    return `make${match[1] ?? ''}: *** ${(match[2] ?? '').trim()}`
  }
  return ''
}

/**
 * Read `pc_sim.verify_scope.dirs` from `params.yaml`.
 * @param projectRoot - Project root.
 * @returns Directory list, or null when unresolved.
 */
export function loadVerifyScopeDirs(projectRoot: string): string[] | null {
  const path = join(projectRoot, 'project', 'params.yaml')
  let text: string
  try {
    text = pyReadText(path)
  } catch (_error) {
    return null
  }
  let inSim = false
  let inScope = false
  let inDirs = false
  const dirs: string[] = []
  for (const line of pySplitLines(text)) {
    const stripped = line.trimEnd()
    const top = /^([A-Za-z_][A-Za-z0-9_]*):\s*(?:#.*)?$/.exec(stripped)
    if (top) {
      inSim = top[1] === 'pc_sim'
      inScope = false
      inDirs = false
      continue
    }
    if (!inSim) continue
    if (/^\s{2}verify_scope:\s*(?:#.*)?$/.test(stripped)) {
      inScope = true
      continue
    }
    if (!inScope) continue
    if (/^\S/.test(stripped)) {
      inScope = false
      inDirs = false
      continue
    }
    if (/^\s{4}dirs:\s*(?:#.*)?$/.test(stripped)) {
      inDirs = true
      continue
    }
    if (inDirs) {
      const match = /^\s*-\s*(.+?)\s*(?:#.*)?$/.exec(stripped)
      if (match) {
        dirs.push(trimBothQuotes((match[1] ?? '').trim()))
      } else if (/^\s{4}\S/.test(stripped)) {
        inDirs = false
      }
    }
  }
  return dirs.length > 0 ? dirs : null
}

/** Remove square quotes and both single/double quotes from both ends. */
function trimBothQuotes(value: string): string {
  let out = value
  while (out.startsWith('"') || out.endsWith('"')) {
    if (out.startsWith('"')) out = out.slice(1)
    if (out.endsWith('"')) out = out.slice(0, -1)
  }
  while (out.startsWith("'") || out.endsWith("'")) {
    if (out.startsWith("'")) out = out.slice(1)
    if (out.endsWith("'")) out = out.slice(0, -1)
  }
  return out
}

/**
 * Search project headers for a symbol declaration using grep.
 * @param symbol - Symbol name.
 * @param projectRoot - Project root.
 * @returns Up to five declaration locations.
 */
export function searchHeaderDeclarations(symbol: string, projectRoot: string): HeaderDeclaration[] {
  const scopeDirs = loadVerifyScopeDirs(projectRoot) ?? []
  const searchDirs = scopeDirs
    .map(dir => join(projectRoot, dir))
    .filter(dir => isDir(dir))
  if (searchDirs.length === 0) return []
  const result = spawnSyncCapture(
    'grep',
    ['-rn', '--include=*.h', symbol, ...searchDirs],
    { timeout: 5000 },
  )
  if (result.error !== undefined) return []
  if (result.status !== 0 && result.status !== 1) return []
  const hits: HeaderDeclaration[] = []
  const lines = result.stdout.trim().split('\n').slice(0, 5)
  for (const line of lines) {
    if (!line) continue
    const lastColon = line.lastIndexOf(':')
    const previousColon = lastColon === -1 ? -1 : line.lastIndexOf(':', lastColon - 1)
    if (lastColon === -1 || previousColon === -1) continue
    const pathPart = line.slice(0, previousColon)
    const linePart = line.slice(previousColon + 1, lastColon)
    if (!/^\d+$/.test(linePart)) continue
    hits.push({
      header: relative(projectRoot, pathPart).replace(/\\/g, '/'),
      line: Number.parseInt(linePart, 10),
    })
  }
  return hits
}

/** Extract a symbol name from a compiler message pattern. */
function extractSymbolFromMessage(message: string, errorType: string): string | null {
  if (errorType === 'implicit_function_declaration') {
    const match = /implicit declaration of function '(\w+)'/.exec(message)
    return match?.[1] ?? null
  }
  if (errorType === 'undefined_reference') {
    const match = /undefined reference to [`'](\w+)'/.exec(message)
    return match?.[1] ?? null
  }
  return null
}

/**
 * Generate deterministic fix hints for compiler errors.
 * @param errors - Compiler diagnostics.
 * @param projectRoot - Project root.
 * @returns At most one hint per recognizable error.
 */
export function generateFixHints(errors: readonly GccError[], projectRoot: string): FixHint[] {
  const hints: FixHint[] = []
  errors.forEach((error, index) => {
    const message = error.message
    let hint: FixHint | null = null
    if (message.includes('implicit declaration of function')) {
      const symbol = extractSymbolFromMessage(message, 'implicit_function_declaration')
      if (symbol) {
        const declarations = searchHeaderDeclarations(symbol, projectRoot)
        hint = {
          error_index: index,
          type: 'missing_include',
          symbol,
          declared_in: declarations,
          suggestion: declarations.length > 0
            ? `添加 #include "${declarations[0]?.header ?? ''}" 到 ${error.file}`
            : `在项目头文件中未找到 ${symbol} 的声明，请检查函数名拼写`,
        }
      }
    } else if (message.includes('undefined reference to')) {
      const symbol = extractSymbolFromMessage(message, 'undefined_reference')
      if (symbol) {
        hint = {
          error_index: index,
          type: 'missing_link',
          symbol,
          declared_in: [],
          suggestion: `检查 ${symbol} 是否参与编译链接`,
        }
      }
    } else if (message.includes("discards 'const' qualifier")) {
      hint = {
        error_index: index,
        type: 'const_mismatch',
        symbol: null,
        declared_in: [],
        suggestion: '被调函数签名缺少 const 限定符，在对应参数类型前添加 const',
      }
    }
    if (hint) hints.push(hint)
  })
  return hints
}

/**
 * Read `pc_platform.make_fallback.enabled` from `params.yaml`.
 * @param proj - Project root.
 * @returns Lowercased value, defaulting to `false`.
 */
export function loadMakeFallback(proj: string): string {
  const path = join(proj, 'project', 'params.yaml')
  if (!isFile(path)) return 'false'
  let lines: string[]
  try {
    lines = pySplitLines(pyReadText(path))
  } catch (_error) {
    return 'false'
  }
  let inPlatform = false
  let inMakeFallback = false
  for (const raw of lines) {
    const hashIndex = raw.indexOf('#')
    const line = (hashIndex === -1 ? raw : raw.slice(0, hashIndex)).trimEnd()
    if (!line.trim()) continue
    const stripped = line.trim()
    if (!stripped.includes(':')) continue
    const colon = stripped.indexOf(':')
    const key = stripped.slice(0, colon).trim()
    const val = stripped.slice(colon + 1).trim()
    const indent = line.length - line.trimStart().length
    if (indent === 0) {
      inPlatform = false
      inMakeFallback = false
      continue
    }
    if (indent <= 2) {
      inPlatform = key === 'pc_platform'
      inMakeFallback = false
      continue
    }
    if (!inPlatform) continue
    if (indent <= 4) {
      inMakeFallback = key === 'make_fallback'
      continue
    }
    if (inMakeFallback && key === 'enabled') {
      return stripQuotes(val).toLowerCase()
    }
  }
  return 'false'
}

/**
 * Locate a pip-installed ninja executable when it is absent from PATH.
 * @returns Path to ninja.exe, or null when unavailable or already on PATH.
 */
export function prependNinjaPath(): string | null {
  if (which('ninja')) return null
  const candidates: string[] = []
  const execDir = dirname(process.execPath)
  for (const base of [dirname(execDir), execDir]) {
    candidates.push(join(base, 'Scripts', 'ninja.exe'))
  }
  if (isWindows()) {
    const localPython = expandUser('~/AppData/Local/Python')
    try {
      if (isDir(localPython)) {
        for (const name of readdirSync(localPython).sort()) {
          candidates.push(join(localPython, name, 'Scripts', 'ninja.exe'))
        }
      }
    } catch (_error) {
      // Ignore unreadable per-user Python directories.
    }
  }
  for (const candidate of candidates) {
    if (isFile(candidate)) return candidate
  }
  return null
}

/** Resolve the platform-specific build directory string. */
function resolveBuildDir(cfg: Record<string, unknown>, platform: 'win' | 'linux'): string {
  const raw = cfg.build_dir
  if (isRecord(raw)) {
    const chosen = pyString(raw[platform]) || 'build'
    return chosen
  }
  return pyString(raw) || 'build'
}

/** Run the CMake configure/build stages. */
function runCmakeBuild(
  proj: string,
  cfg: Record<string, unknown>,
  gccVersion: string | null,
  options: { platform: 'win' | 'linux'; json: boolean },
): CmakeOutcome {
  const platformDir = stringValue(cfg.platform_dir)
  const buildDir = resolveBuildDir(cfg, options.platform)
  const simDir = platformDir ? join(proj, platformDir) : proj
  const buildPath = join(simDir, buildDir)
  let generator = stringValue(cfg.cmake_generator)
  if (options.platform === 'linux' && generator.toLowerCase() === 'ninja') generator = ''
  const env: NodeJS.ProcessEnv = { ...process.env }
  const ninjaExe = prependNinjaPath()
  if (ninjaExe) env.PATH = dirname(ninjaExe) + delimiter + (env.PATH ?? '')
  if (
    generator
    && generator.toLowerCase() === 'ninja'
    && which('ninja', env.PATH) === null
  ) {
    const result = {
      result: 'toolchain_error',
      platform: options.platform,
      target: 'cmake (Ninja)',
      gcc_version: gccVersion,
      errors: [{
        file: '',
        line: 0,
        col: 0,
        severity: 'error',
        message: 'Ninja 生成器要求 ninja 可执行（pip install ninja 后注入 PATH）',
      }],
    }
    return {
      done: true,
      exitCode: 2,
      output: options.json ? pyJsonDumps(result, { ensureAscii: false }) : '',
      data: result,
    }
  }
  const commands: string[][] = []
  if (generator) commands.push(['cmake', '-S', simDir, '-B', buildPath, '-G', generator])
  else commands.push(['cmake', '-S', simDir, '-B', buildPath])
  commands.push(['cmake', '--build', buildPath, '-j', '8'])
  let output = ''
  let rc: number | null = null
  for (const command of commands) {
    const result = spawnSyncCapture(command[0] ?? 'cmake', command.slice(1), {
      cwd: proj,
      env,
      timeout: 600_000,
    })
    if (result.error !== undefined) {
      if (errorCode(result.error) === 'ETIMEDOUT') {
        const payload = {
          result: 'failed',
          platform: options.platform,
          target: 'cmake build',
          gcc_version: gccVersion,
          errors: [{
            file: '',
            line: 0,
            col: 0,
            severity: 'error',
            message: '编译超时 (600s)',
          }],
        }
        return {
          done: true,
          exitCode: 1,
          output: options.json ? pyJsonDumps(payload, { ensureAscii: false }) : '',
          data: payload,
        }
      }
      const payload = {
        result: 'toolchain_error',
        platform: options.platform,
        target: 'cmake',
        gcc_version: gccVersion,
        errors: [{
          file: '',
          line: 0,
          col: 0,
          severity: 'error',
          message: `cmake 不可用: ${result.error.message}`,
        }],
      }
      return {
        done: true,
        exitCode: 2,
        output: options.json ? pyJsonDumps(payload, { ensureAscii: false }) : '',
        data: payload,
      }
    }
    output += result.stdout + result.stderr
    if (command[1] === '--build') {
      rc = result.status
    } else if (result.status !== 0) {
      const errors = parseGccErrors(output)
      const payload = {
        result: 'failed',
        platform: options.platform,
        target: `cmake configure (${generator || 'default'})`,
        gcc_version: gccVersion,
        errors: errors.length > 0
          ? errors
          : [{
            file: '',
            line: 0,
            col: 0,
            severity: 'error',
            message: output.trim().slice(-400),
          }],
        cmake_output: output.slice(-2000),
      }
      const text = options.json
        ? pyJsonDumps(payload, { ensureAscii: false })
        : `❌ CMake configure 失败: ${output.trim().slice(-300)}`
      return { done: true, exitCode: 1, output: text, data: payload }
    }
  }
  return { done: false, output, rc }
}

/**
 * Execute one build check.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, result output, and structured payload.
 */
export async function runBuild(args: BuildArgs, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const platform = args.platform ?? 'win'
  const proj = args.projectRoot
    ? resolveFrom(ctx.cwd, args.projectRoot)
    : findProjectRoot(ctx.cwd)
  const [gccOk, makeOk, gccVersion] = checkToolchain()
  if (!gccOk || !makeOk) {
    const result = {
      result: 'toolchain_error',
      platform,
      gcc_available: gccOk,
      make_available: makeOk,
      errors: [],
    }
    const output = args.json
      ? pyJsonDumps(result, { ensureAscii: false })
      : `❌ 工具链不可用: gcc=${gccOk ? '✓' : '✗'}, make=${makeOk ? '✓' : '✗'}`
    return { exitCode: 2, output, data: result }
  }

  const cfg = loadParams(proj)
  const missing: string[] = []
  if (!cfg.exe_name) missing.push('pc_sim.exe_name')
  if (loadVerifyScopeDirs(proj) === null) missing.push('pc_sim.verify_scope.dirs')
  if (missing.length > 0) {
    const result = {
      result: 'config_error',
      platform,
      reason: `params.yaml 缺必填字段: ${missing.join(', ')}`
        + '（先跑 init_pc_verify.sh 生成骨架并补全，勿依赖历史回退值）',
      errors: [],
    }
    const output = args.json
      ? pyJsonDumps(result, { ensureAscii: false })
      : `❌ 配置缺字段: ${missing.join(', ')}（project/params.yaml）`
    return { exitCode: 2, output, data: result }
  }

  const [target, exePath] = resolveBuildSpec(proj, platform)

  if (loadMakeFallback(proj) !== 'true') {
    const outcome = runCmakeBuild(proj, cfg, gccVersion, { platform, json: args.json ?? false })
    if (outcome.done) {
      return { exitCode: outcome.exitCode, output: outcome.output, data: outcome.data }
    }
    const output = outcome.output
    const rc = outcome.rc
    const errors = parseGccErrors(output)
    const makeErr = parseMakeError(output)
    if (rc === 0) {
      const exeExists = existsSync(exePath)
      const result = {
        result: exeExists ? 'passed' : 'failed',
        platform,
        target: 'cmake build',
        gcc_version: gccVersion,
        exe: exePath,
        exe_exists: exeExists,
        errors: exeExists
          ? []
          : [{
            file: '',
            line: 0,
            col: 0,
            severity: 'error',
            message: `编译返回 0 但产物缺失: ${exePath}`,
          }],
      }
      const text = args.json
        ? pyJsonDumps(result, { ensureAscii: false })
        : `✅ CMake 编译通过${exeExists ? '，产物存在' : '，但产物缺失!'} (${exePath})`
      return { exitCode: exeExists ? 0 : 1, output: text, data: result }
    }
    const result = {
      result: 'failed',
      platform,
      target: 'cmake build',
      gcc_version: gccVersion,
      build_output_tail: output.slice(-600),
      errors,
      make_error: makeErr,
    }
    const text = args.json
      ? pyJsonDumps(result, { ensureAscii: false })
      : `❌ 编译失败: ${errors[0]?.message ?? output.slice(-200)}`
    return { exitCode: 1, output: text, data: result }
  }

  const makeResult = spawnSyncCapture(`make ${target} -k`, [], {
    shell: true,
    cwd: proj,
    timeout: 600_000,
  })
  if (makeResult.error !== undefined && errorCode(makeResult.error) === 'ETIMEDOUT') {
    const result = {
      result: 'failed',
      platform,
      target: `make ${target}`,
      gcc_version: gccVersion,
      errors: [{
        file: '',
        line: 0,
        col: 0,
        severity: 'error',
        message: '编译超时 (600s)',
      }],
    }
    return {
      exitCode: 1,
      output: args.json ? pyJsonDumps(result, { ensureAscii: false }) : '',
      data: result,
    }
  }
  const output = makeResult.stdout + makeResult.stderr
  const errors = parseGccErrors(output)
  const makeErr = parseMakeError(output)
  const returncode = makeResult.status

  if (returncode === 0) {
    const exeExists = existsSync(exePath)
    const warnings = errors.filter(error => error.severity === 'warning')
    const result = {
      result: exeExists ? 'passed' : 'failed',
      platform,
      target: `make ${target}`,
      gcc_version: gccVersion,
      exe_path: exePath,
      exe_exists: exeExists,
      warnings,
      warning_count: warnings.length,
      errors: exeExists
        ? []
        : [{
          file: '',
          line: 0,
          col: 0,
          severity: 'error',
          message: `make rc=0 但产物缺失: ${exePath}（链接器产物名/路径配置错？）`,
        }],
    }
    if (!exeExists) {
      const text = args.json
        ? pyJsonDumps(result, { ensureAscii: false })
        : `❌ PC 编译产物缺失 (${platform}): ${exePath}`
      return { exitCode: 1, output: text, data: result }
    }
    const lines: string[] = []
    if (args.json) lines.push(pyJsonDumps(result, { ensureAscii: false }))
    else {
      lines.push(`✅ PC 编译成功 (${platform})`)
      if (warnings.length > 0) lines.push(`⚠ 警告: ${warnings.length} 条`)
    }
    return { exitCode: 0, output: lines.join('\n'), data: result }
  }

  const errorErrors = errors.filter(error => error.severity === 'error')
  const result = {
    result: 'failed',
    platform,
    target: `make ${target}`,
    gcc_version: gccVersion,
    make_error: makeErr,
    errors: errorErrors,
    error_count: errorErrors.length,
    full_output_tail: pySplitLines(output).slice(-50).join('\n'),
    fix_hints: [
      ...generateFixHints(errorErrors, proj),
      ...parseLinkerErrors(output, proj),
    ],
  }
  const lines: string[] = []
  if (args.json) lines.push(pyJsonDumps(result, { ensureAscii: false }))
  else {
    lines.push(`❌ PC 编译失败 (${platform}): ${errorErrors.length} 个错误`)
    for (const error of errorErrors.slice(0, 10)) {
      lines.push(`  ${error.file}:${error.line}:${error.col}: error: ${error.message}`)
    }
    if (errorErrors.length > 10) lines.push(`  ... 共 ${errorErrors.length} 个错误`)
  }
  return { exitCode: 1, output: lines.join('\n'), data: result }
}

/** Model-facing description of the PC build check. */
export const description = 'Run the PC build (CMake by default or legacy make), parse compiler '
  + 'and linker diagnostics, and report structured errors with fix hints.'

/** Operation parameters mirroring the original `pc_build_check.py` CLI flags. */
export const parameters = {
  platform: {
    type: 'string',
    enum: ['win', 'linux'],
    description: 'Target platform (default win).',
  },
  projectRoot: {
    type: 'string',
    description: 'Project root; defaults to the nearest ancestor containing project/.',
  },
  json: {
    type: 'boolean',
    description: 'Emit JSON instead of human-readable text.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the build check through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, output, and structured build result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  return runBuild(args, ctx)
}
