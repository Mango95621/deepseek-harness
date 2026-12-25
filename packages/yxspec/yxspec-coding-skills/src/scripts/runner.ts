/**
 * Cross-platform Cppcheck static analysis runner with encoding conversion.
 * @module @deepseek-ai/dsh-yxspec-coding-skills/src/scripts/runner
 */

import {
  accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync,
  readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import type { Stats } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { basename, delimiter, dirname, extname, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const SKILL_DIR = resolve(SCRIPT_DIR, '..', '..')
const CONFIGS_DIR = join(SKILL_DIR, 'configs')
const DEPS_DIR = join(SKILL_DIR, 'deps')

/** Model-facing description of the Cppcheck runner. */
export const description = 'Cppcheck 跨平台静态分析扫描'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  src: {
    type: 'string',
    required: true,
    description: '源码目录，逗号分隔多个',
  },
  inc: {
    type: 'string',
    description: '额外头文件目录，逗号分隔多个',
  },
  roundDir: {
    type: 'string',
    required: true,
    description: '本轮输出目录（由 SKILL.md 创建）',
  },
  title: {
    type: 'string',
    description: '报告标题，默认 CHECK REPORT',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Exit request raised inside the runner flow. */
class ScriptExit extends Error {
  /** Process-style exit code. */
  readonly code: number

  /**
   * Create an exit request.
   * @param code - exit code to return.
   */
  constructor(code: number) {
    super(`exit ${code}`)
    this.code = code
  }
}

/** Split a comma-separated argument list, trimming empty entries. */
function splitList(value: string): string[] {
  return value.split(',').map(item => item.trim()).filter(item => item.length > 0)
}

/** Stat a path, treating missing or unreadable paths as absent. */
function tryStat(path: string): Stats | null {
  try {
    return statSync(path)
  } catch (_error) {
    // Missing or unreadable paths count as absent, matching Python's path checks.
    return null
  }
}

/** Whether a path exists as a directory. */
function isDirectory(path: string): boolean {
  const stats = tryStat(path)
  return stats !== null && stats.isDirectory()
}

/** Whether a path is an executable file. */
function isExecutableFile(path: string): boolean {
  const stats = tryStat(path)
  if (stats === null || !stats.isFile()) return false
  if (process.platform === 'win32') return true
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch (_error) {
    // Non-executable candidates are skipped, matching shutil.which.
    return false
  }
}

/** Locate an executable on PATH, mirroring shutil.which. */
function which(command: string): string | null {
  if (command.length === 0) return null
  if (command.includes('/') || command.includes('\\')) {
    const absolute = resolve(command)
    return isExecutableFile(absolute) ? absolute : null
  }
  const pathEnv = process.env.PATH ?? ''
  const directories = pathEnv.split(delimiter).filter(dir => dir.length > 0)
  const pathExt = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(ext => ext.length > 0)
    : ['']
  const alreadyHasExt = process.platform === 'win32'
    && pathExt.some(ext => command.toLowerCase().endsWith(ext.toLowerCase()))
  const extensions = alreadyHasExt ? [''] : pathExt
  for (const dir of directories) {
    for (const ext of extensions) {
      const candidate = join(dir, `${command}${ext}`)
      if (isExecutableFile(candidate)) return candidate
    }
  }
  return null
}

/** Return the first existing candidate path, resolved to absolute form. */
function firstExisting(candidates: string[]): string | null {
  for (const candidate of candidates) {
    if (existsSync(candidate)) return resolve(candidate)
  }
  return null
}

/** Candidate misra.py paths bundled with the skill or mounted in the workspace. */
function misraPyCandidates(cwd: string): string[] {
  return [
    join(DEPS_DIR, 'misra.py'),
    join(SKILL_DIR, 'scripts', 'misra.py'),
    join(cwd, 'project', 'traceability', 'mounts', 'deps', 'misra.py'),
    join(cwd, 'project', 'traceability', 'mounts', 'scripts', 'misra.py'),
    join(cwd, 'project', 'traceability', 'mounts', 'assets', 'scan-cppcheck', 'deps', 'misra.py'),
    join(cwd, 'yxspec-skills', 'yxspec', 'yxspec-swe-static-verify', 'deps', 'misra.py'),
    join(cwd, 'yxspec-skills', 'yxspec', 'yxspec-swe-static-verify', 'scripts', 'misra.py'),
    join(cwd, 'deps', 'misra.py'),
    join(cwd, 'scripts', 'misra.py'),
  ]
}

/** Candidate cppcheck-htmlreport paths bundled with the skill or mounted in the workspace. */
function htmlreportCandidates(cwd: string): string[] {
  return [
    join(DEPS_DIR, 'cppcheck-htmlreport'),
    join(cwd, 'project', 'traceability', 'mounts', 'deps', 'cppcheck-htmlreport'),
    join(cwd, 'project', 'traceability', 'mounts', 'assets', 'scan-cppcheck', 'deps', 'cppcheck-htmlreport'),
    join(cwd, 'yxspec-skills', 'yxspec', 'yxspec-swe-static-verify', 'assets', 'scan-cppcheck', 'deps', 'cppcheck-htmlreport'),
    join(cwd, 'deps', 'cppcheck-htmlreport'),
    join(cwd, 'assets', 'scan-cppcheck', 'deps', 'cppcheck-htmlreport'),
  ]
}

/** Candidate misra_template.json paths. */
function misraTemplateCandidates(cwd: string): string[] {
  return [
    join(CONFIGS_DIR, 'misra_template.json'),
    join(cwd, 'configs', 'misra_template.json'),
    join(cwd, 'project', 'traceability', 'mounts', 'configs', 'misra_template.json'),
    join(cwd, 'project', 'traceability', 'mounts', 'assets', 'scan-cppcheck', 'misra_template.json'),
    join(cwd, 'yxspec-skills', 'yxspec', 'yxspec-swe-static-verify', 'assets', 'scan-cppcheck', 'misra_template.json'),
    join(cwd, 'assets', 'scan-cppcheck', 'misra_template.json'),
  ]
}

/** Candidate MISRA_C_2012.txt paths. */
function misraRulesCandidates(cwd: string): string[] {
  return [
    join(CONFIGS_DIR, 'MISRA_C_2012.txt'),
    join(cwd, 'configs', 'MISRA_C_2012.txt'),
    join(cwd, 'project', 'traceability', 'mounts', 'configs', 'MISRA_C_2012.txt'),
    join(cwd, 'project', 'traceability', 'mounts', 'assets', 'scan-cppcheck', 'MISRA_C_2012.txt'),
    join(cwd, 'yxspec-skills', 'yxspec', 'yxspec-swe-static-verify', 'assets', 'scan-cppcheck', 'MISRA_C_2012.txt'),
    join(cwd, 'assets', 'scan-cppcheck', 'MISRA_C_2012.txt'),
  ]
}

/** Locate the cppcheck executable. */
function getCppcheckBinary(): string {
  if (process.platform === 'win32') {
    const candidates = [
      which('cppcheck'),
      'C:\\Program Files\\Cppcheck\\cppcheck.exe',
      'C:\\Program Files (x86)\\Cppcheck\\cppcheck.exe',
    ]
    for (const candidate of candidates) {
      if (candidate !== null && existsSync(candidate)) return candidate
    }
    return 'cppcheck'
  }
  return which('cppcheck') ?? '/usr/local/bin/cppcheck'
}

/** Locate misra.py or raise the original error output. */
function getMisraPy(cwd: string, lines: string[]): string {
  const bundled = firstExisting(misraPyCandidates(cwd))
  if (bundled !== null) return bundled
  const cppcheckBin = getCppcheckBinary()
  if (existsSync(cppcheckBin)) {
    const cppcheckDir = dirname(cppcheckBin)
    const candidates = [
      join(cppcheckDir, 'addons', 'misra.py'),
      join(cppcheckDir, 'misra.py'),
      join(dirname(cppcheckDir), 'addons', 'misra.py'),
      join(dirname(cppcheckDir), 'share', 'cppcheck', 'addons', 'misra.py'),
    ]
    for (const candidate of candidates) {
      if (existsSync(candidate)) return resolve(candidate)
    }
  }
  const found = which('misra.py')
  if (found !== null) return found
  lines.push('错误: 未找到 misra.py（cppcheck MISRA addon）')
  lines.push('  请确认 cppcheck 是否完整安装，addons 目录是否存在：')
  lines.push('  Windows: C:\\Program Files\\Cppcheck\\addons\\misra.py')
  lines.push('  Linux:   /usr/share/cppcheck/addons/misra.py')
  throw new ScriptExit(1)
}

/** Locate a Python interpreter for running cppcheck-htmlreport. */
function getPythonExecutable(): string {
  return which('python3') ?? which('python') ?? 'python'
}

/** Locate the cppcheck-htmlreport command or raise the original error output. */
function getHtmlreportCmd(cwd: string, lines: string[]): string[] {
  const python = getPythonExecutable()
  const bundled = firstExisting(htmlreportCandidates(cwd))
  if (bundled !== null) return [python, bundled]
  const cppcheckBin = getCppcheckBinary()
  const candidates: Array<string | null> = []
  if (existsSync(cppcheckBin)) {
    const cppcheckDir = dirname(cppcheckBin)
    candidates.push(
      join(cppcheckDir, 'htmlreport', 'cppcheck-htmlreport'),
      join(dirname(cppcheckDir), 'htmlreport', 'cppcheck-htmlreport'),
      join(dirname(cppcheckDir), 'share', 'cppcheck', 'htmlreport', 'cppcheck-htmlreport'),
    )
  }
  if (process.platform === 'win32') {
    candidates.push(
      which('cppcheck-htmlreport'),
      'C:\\Program Files\\Cppcheck\\htmlreport\\cppcheck-htmlreport',
      'C:\\Program Files (x86)\\Cppcheck\\htmlreport\\cppcheck-htmlreport',
    )
  } else {
    candidates.push(
      which('cppcheck-htmlreport'),
      '/usr/local/bin/cppcheck-htmlreport',
      '/usr/share/cppcheck/htmlreport/cppcheck-htmlreport',
    )
  }
  for (const candidate of candidates) {
    if (candidate !== null && existsSync(candidate)) return [python, candidate]
  }
  lines.push('错误: 未找到 cppcheck-htmlreport')
  lines.push('  请确认 cppcheck 是否完整安装，htmlreport 目录是否存在：')
  lines.push('  Windows: C:\\Program Files\\Cppcheck\\htmlreport\\')
  lines.push('  Linux:   sudo apt install cppcheck  或  pip install cppcheck-htmlreport')
  throw new ScriptExit(1)
}

/** Make one path writable, ignoring entries that cannot be changed. */
function tryChmod(path: string, mode: number): void {
  try {
    chmodSync(path, mode)
  } catch (_error) {
    // Removal retries report any entry that remains unwritable.
  }
}

/** Recursively clear read-only permissions before removal. */
function makeWritable(target: string): void {
  const stats = tryStat(target)
  if (stats === null) return
  tryChmod(target, 0o777)
  if (stats.isDirectory()) {
    for (const entry of readdirSync(target)) makeWritable(join(target, entry))
  }
}

/** Attempt one recursive removal, reporting whether it succeeded. */
function tryRemoveTree(path: string): boolean {
  try {
    rmSync(path, { recursive: true, force: true })
    return true
  } catch (_error) {
    // Read-only entries are retried after permissions are cleared.
    return false
  }
}

/** Remove a directory tree, retrying after clearing read-only permissions. */
function rmtreeSafe(path: string): void {
  if (tryRemoveTree(path)) return
  makeWritable(path)
  rmSync(path, { recursive: true, force: true })
}

/** Copy a non-source file, silently ignoring failures like the original script. */
function copyFileSafe(source: string, destination: string): void {
  try {
    copyFileSync(source, destination)
  } catch (_error) {
    // Python silently ignores copy failures for non-source files.
  }
}

/** Recursively list files under a root, returning absolute and relative paths. */
function collectFiles(root: string, relative = ''): Array<{ abs: string; rel: string }> {
  let entries
  try {
    entries = readdirSync(join(root, relative), { withFileTypes: true })
  } catch (_error) {
    // Missing or unreadable directories yield no files, matching Path.rglob on a missing root.
    return []
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  const files: Array<{ abs: string; rel: string }> = []
  for (const entry of entries) {
    const rel = relative.length > 0 ? join(relative, entry.name) : entry.name
    const abs = join(root, rel)
    if (entry.isDirectory()) {
      files.push(...collectFiles(root, rel))
    } else if (entry.isFile()) {
      files.push({ abs, rel })
    } else {
      const stats = tryStat(abs)
      if (stats !== null && stats.isFile()) files.push({ abs, rel })
    }
  }
  return files
}

/** Decode with a fatal UTF-8-like decoder, returning null on invalid input or unsupported encoding. */
function tryDecodeFatal(raw: Buffer, encoding: string): string | null {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(raw)
  } catch (_error) {
    // Invalid bytes or an unsupported encoding fall through to the next candidate.
    return null
  }
}

/** Result of lightweight source encoding detection. */
interface DetectedEncoding {
  copy: boolean
  encoding?: string
  label?: string
  text?: string
}

/** Detect whether a source file is UTF-8-compatible or needs conversion. */
function detectEncoding(raw: Buffer): DetectedEncoding {
  if (raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) return { copy: true }
  if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) {
    return {
      copy: false,
      encoding: 'utf-16le',
      label: 'UTF-16LE',
      text: new TextDecoder('utf-16le').decode(raw),
    }
  }
  if (raw.length >= 2 && raw[0] === 0xfe && raw[1] === 0xff) {
    return {
      copy: false,
      encoding: 'utf-16be',
      label: 'UTF-16BE',
      text: new TextDecoder('utf-16be').decode(raw),
    }
  }
  if (tryDecodeFatal(raw, 'utf-8') !== null) return { copy: true }
  const candidates: Array<[string, string]> = [
    ['gb18030', 'GB2312'],
    ['big5', 'Big5'],
    ['shift_jis', 'SHIFT_JIS'],
    ['euc-kr', 'EUC-KR'],
  ]
  for (const [encoding, label] of candidates) {
    const text = tryDecodeFatal(raw, encoding)
    if (text !== null) return { copy: false, encoding, label, text }
  }
  return {
    copy: false,
    encoding: 'windows-1252',
    label: 'Windows-1252',
    text: new TextDecoder('windows-1252').decode(raw),
  }
}

/** Convert non-UTF-8 source files into the temporary directory. */
function convertEncoding(
  srcDirs: string[],
  tempDirAbs: string,
  cwd: string,
  lines: string[],
): string[] {
  let converted = 0
  let copied = 0
  let failed = 0
  let total = 0
  const outputDirs: string[] = []
  for (const src of srcDirs) {
    const srcAbs = resolve(cwd, src)
    const srcDisplay = normalize(src)
    const srcName = basename(srcAbs)
    const dstAbs = join(tempDirAbs, srcName)
    mkdirSync(dstAbs, { recursive: true })
    outputDirs.push(dstAbs)
    for (const file of collectFiles(srcAbs)) {
      if (file.abs.split(/[\\/]/).includes('.git')) continue
      const dstFile = join(dstAbs, file.rel)
      mkdirSync(dirname(dstFile), { recursive: true })
      const suffix = extname(file.abs).toLowerCase()
      if (!['.c', '.cpp', '.h', '.hpp'].includes(suffix)) {
        copyFileSafe(file.abs, dstFile)
        continue
      }
      total += 1
      const fileDisplay = join(srcDisplay, file.rel)
      try {
        const raw = readFileSync(file.abs)
        const detected = detectEncoding(raw)
        if (detected.copy) {
          copyFileSync(file.abs, dstFile)
          copied += 1
        } else {
          const text = (detected.text ?? '').replace(/^\ufeff/, '')
          writeFileSync(dstFile, text, 'utf8')
          converted += 1
          lines.push(`  转换: ${fileDisplay} (${detected.label ?? 'unknown'} → UTF-8)`)
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        lines.push(`  警告: 无法处理 ${fileDisplay}: ${detail}`)
        copyFileSafe(file.abs, dstFile)
        failed += 1
      }
    }
  }
  lines.push(`编码转换: 共 ${total} 个源文件，转换 ${converted} 个，复制 ${copied} 个，失败 ${failed} 个`)
  return outputDirs
}

/** Recursively find `.c`/`.cpp` files and directories containing headers. */
function findSourceFiles(
  srcDirs: string[],
  lines: string[],
): { cFiles: string[]; hDirs: string[] } {
  const cFiles: string[] = []
  const hDirs = new Set<string>()
  for (const src of srcDirs) {
    if (!isDirectory(src)) {
      lines.push(`警告: 目录 ${src} 不存在，跳过`)
      continue
    }
    const files = collectFiles(src)
    for (const suffix of ['.c', '.cpp']) {
      for (const file of files) {
        if (extname(file.abs).toLowerCase() === suffix) cFiles.push(file.abs)
      }
    }
    for (const file of files) {
      const suffix = extname(file.abs).toLowerCase()
      if (suffix === '.h' || suffix === '.hpp') hDirs.add(dirname(file.abs))
    }
  }
  return { cFiles, hDirs: [...hDirs] }
}

/** Collect extra include directories and their header subdirectories. */
function findIncDirs(incDirs: string[], cwd: string, lines: string[]): string[] {
  const hDirs = new Set<string>()
  for (const inc of incDirs) {
    const incAbs = resolve(cwd, inc)
    if (!isDirectory(incAbs)) {
      lines.push(`警告: 头文件目录 ${inc} 不存在，跳过`)
      continue
    }
    hDirs.add(incAbs)
    for (const file of collectFiles(incAbs)) {
      const suffix = extname(file.abs).toLowerCase()
      if (suffix === '.h' || suffix === '.hpp') hDirs.add(dirname(file.abs))
    }
  }
  return [...hDirs]
}

/** Write the runtime misra.json addon descriptor with absolute paths. */
function makeRuntimeMisraJson(
  roundDirAbs: string,
  cwd: string,
  misraPy: string,
  lines: string[],
): string {
  const templatePath = firstExisting(misraTemplateCandidates(cwd)) ?? join(CONFIGS_DIR, 'misra_template.json')
  const rulesPath = firstExisting(misraRulesCandidates(cwd)) ?? join(CONFIGS_DIR, 'MISRA_C_2012.txt')
  const content = readFileSync(templatePath, 'utf8')
  const rulesPathNormalized = resolve(rulesPath).replaceAll('\\', '/')
  const misraPyNormalized = misraPy.replaceAll('\\', '/')
  const runtimeContent = content
    .replaceAll('__MISRA_RULES_PATH__', rulesPathNormalized)
    .replaceAll('__MISRA_PY_PATH__', misraPyNormalized)
  const runtimePath = join(roundDirAbs, 'misra_runtime.json')
  writeFileSync(runtimePath, runtimeContent, 'utf8')
  lines.push(`misra.py 路径: ${misraPyNormalized}`)
  return runtimePath
}

/** Append captured process output lines to the operation log. */
function appendProcessOutput(text: string, lines: string[]): void {
  if (text.length === 0) return
  const normalized = text.replace(/\r\n?/g, '\n')
  const outputLines = normalized.split('\n')
  if (outputLines.at(-1) === '') outputLines.pop()
  lines.push(...outputLines)
}

/** Run cppcheck with the MISRA addon, writing stderr XML to disk. */
function runCppcheck(
  cFilelist: string,
  hDirs: string[],
  outputXml: string,
  addonPath: string,
  misraPy: string,
  cwd: string,
  lines: string[],
): number {
  const cppcheck = getCppcheckBinary()
  const includeArgs: string[] = []
  for (const hd of hDirs) includeArgs.push('-I', hd)
  const cmd = [
    cppcheck,
    '--force',
    `--file-list=${cFilelist}`,
    ...includeArgs,
    '--xml',
    '--enable=all,style,performance,portability,information',
    '--xml-version=2',
    '-j', '16',
    '--platform=unix32',
    '--check-level=exhaustive',
    `--addon=${addonPath}`,
    '--suppress=missingInclude',
    '--suppress=missingIncludeSystem',
    '--suppress=unusedFunction',
    '--suppress=unusedStructMember',
    '--suppress=misra-config',
  ]
  lines.push(`cppcheck 路径: ${cppcheck}`)
  lines.push(`扫描命令（前5项）: ${cmd.slice(0, 5).join(' ')} ...`)
  const env = { ...process.env }
  const misraDir = dirname(resolve(misraPy))
  const existingPythonPath = env.PYTHONPATH ?? ''
  env.PYTHONPATH = existingPythonPath.length > 0
    ? `${misraDir}${delimiter}${existingPythonPath}`
    : misraDir
  writeFileSync(outputXml, '', 'utf8')
  const command = cmd[0]
  if (command === undefined) throw new Error('cppcheck command is empty')
  const result = spawnSync(command, cmd.slice(1), {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 1024 * 1024 * 1024,
  })
  if (result.error !== undefined) throw result.error
  const stdout = result.stdout instanceof Buffer ? result.stdout : Buffer.alloc(0)
  const stderr = result.stderr instanceof Buffer ? result.stderr : Buffer.alloc(0)
  appendProcessOutput(stdout.toString('utf8'), lines)
  writeFileSync(outputXml, stderr.toString('utf8'), 'utf8')
  const rc = result.status ?? -1
  if (rc !== 0) lines.push(`警告: cppcheck 退出码 ${rc}`)
  return rc
}

/** Run cppcheck-htmlreport over the generated XML. */
function runHtmlreport(
  outputXml: string,
  htmlDir: string,
  title: string,
  cwd: string,
  lines: string[],
): number {
  const cmd = [
    ...getHtmlreportCmd(cwd, lines),
    `--file=${outputXml}`,
    `--title=${title}`,
    `--report-dir=${htmlDir}`,
    '--source-dir=.',
    '--source-encoding=UTF-8',
  ]
  lines.push(`htmlreport 命令: ${cmd.slice(0, 3).join(' ')} ...`)
  const command = cmd[0]
  if (command === undefined) throw new Error('htmlreport command is empty')
  const result = spawnSync(command, cmd.slice(1), {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 1024 * 1024 * 1024,
  })
  if (result.error !== undefined) throw result.error
  const rc = result.status ?? -1
  if (rc !== 0) {
    lines.push(`警告: htmlreport 退出码 ${rc}`)
    const stderr = result.stderr instanceof Buffer ? result.stderr.toString('utf8') : ''
    if (stderr.length > 0) lines.push(stderr.slice(0, 500))
  }
  return rc
}

/**
 * Run Cppcheck over the source directories and generate XML and HTML reports.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, output lines, and standard result markers.
 */
export function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  let exitCode = 0
  let cFiles: string[] = []
  const srcDirs = splitList(args.src)
  const incDirs = splitList(args.inc ?? '')
  const title = args.title ?? 'CHECK REPORT'
  const roundDirAbs = resolve(ctx.cwd, args.roundDir)
  const roundDirDisplay = normalize(args.roundDir)
  const htmlDirAbs = join(roundDirAbs, 'html')
  const htmlDirDisplay = join(roundDirDisplay, 'html')
  const analysisXmlAbs = join(roundDirAbs, 'analysis.xml')
  const analysisXmlDisplay = join(roundDirDisplay, 'analysis.xml')
  const tempDirAbs = join(roundDirAbs, '.tmp')
  const tempDirDisplay = join(roundDirDisplay, '.tmp')
  try {
    mkdirSync(roundDirAbs, { recursive: true })
    mkdirSync(htmlDirAbs, { recursive: true })
    if (existsSync(tempDirAbs)) {
      lines.push(`清理旧临时目录: ${tempDirDisplay}`)
      rmtreeSafe(tempDirAbs)
    }
    mkdirSync(tempDirAbs, { recursive: true })
    try {
      lines.push('', '=== 编码转换 ===')
      const convertedSrcDirs = convertEncoding(srcDirs, tempDirAbs, ctx.cwd, lines)
      lines.push('', '=== 查找源文件 ===')
      const sourceFiles = findSourceFiles(convertedSrcDirs, lines)
      cFiles = sourceFiles.cFiles
      const incHDirs = findIncDirs(incDirs, ctx.cwd, lines)
      const allHDirs = [...new Set([...sourceFiles.hDirs, ...incHDirs])]
      lines.push(`找到 ${cFiles.length} 个 .c/.cpp 文件，${allHDirs.length} 个头文件目录`)
      if (cFiles.length === 0) {
        lines.push('错误: 未找到任何 .c/.cpp 文件')
        throw new ScriptExit(1)
      }
      const cFilelist = join(roundDirAbs, 'c_filelist.txt')
      writeFileSync(cFilelist, `${cFiles.join('\n')}\n`, 'utf8')
      const misraPy = getMisraPy(ctx.cwd, lines)
      const addonPath = makeRuntimeMisraJson(roundDirAbs, ctx.cwd, misraPy, lines)
      lines.push('', '=== 运行 cppcheck ===')
      runCppcheck(cFilelist, allHDirs, analysisXmlAbs, addonPath, misraPy, ctx.cwd, lines)
      lines.push('', '=== 生成 HTML 报告 ===')
      runHtmlreport(analysisXmlAbs, htmlDirAbs, title, ctx.cwd, lines)
    } catch (error) {
      if (error instanceof ScriptExit) {
        exitCode = error.code
      } else {
        lines.push(error instanceof Error ? error.message : String(error))
        exitCode = 1
      }
    } finally {
      if (existsSync(tempDirAbs)) {
        lines.push('', `清理临时目录: ${tempDirDisplay}`)
        try {
          rmtreeSafe(tempDirAbs)
        } catch (error) {
          lines.push(error instanceof Error ? error.message : String(error))
          exitCode = 1
        }
      }
    }
  } catch (error) {
    lines.push(error instanceof Error ? error.message : String(error))
    return Promise.resolve({ exitCode: 1, output: lines.join('\n') })
  }
  if (exitCode !== 0) return Promise.resolve({ exitCode, output: lines.join('\n') })
  lines.push('', '=== 完成 ===')
  lines.push(`HTML 报告: ${join(htmlDirDisplay, 'index.html')}`)
  lines.push(`原始 XML:  ${analysisXmlDisplay}`)
  lines.push(`ROUND_DIR=${roundDirDisplay}`)
  lines.push(`ANALYSIS_XML=${analysisXmlDisplay}`)
  lines.push(`FILE_COUNT=${cFiles.length}`)
  return Promise.resolve({
    exitCode: 0,
    output: lines.join('\n'),
    data: { roundDir: roundDirDisplay, analysisXml: analysisXmlDisplay, fileCount: cFiles.length },
  })
}
