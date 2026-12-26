/**
 * Detect WSL, locate the Linux cross-toolchain source, and idempotently sync it
 * into the native ext4 filesystem for fast builds.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-do/wsl-toolchain-sync
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Relative path expected below a cross root for the RISC-V toolchain. */
export const LINUX_TC_REL = 'prebuilts/linux/riscv64-elf-tools'

/** GCC version matching project/source/app_src/build.py. */
export const GCC_VERSION = '10.2.0'

/** Subtree synced into the ext4 cache. */
export const SYNC_SUBDIRS: readonly string[] = ['prebuilts/linux']

/** Default ext4 destination root. */
export const DEFAULT_DEST_ROOT = join(homedir(), '.cache', 'cross_toolchain')

/** Candidate source roots; none are bundled by default. */
export const CANDIDATE_SRCS: readonly string[] = []

const FINGERPRINT_FILES = [
  'riscv64-unknown-elf-gcc',
  'riscv64-unknown-elf-ld',
  'riscv64-unknown-elf-ar',
  'riscv64-unknown-elf-objcopy',
] as const

const POWERSHELL_EXE = '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'

/** Result of ensuring a native toolchain. */
export interface EnsureToolchainResult {
  active: boolean
  cross_root: string | null
  ninja_dir: string | null
  cmake_dir: string | null
  action: string
  src: string | null
  dest: string | null
  note: string
  sync_elapsed_s: number
}

/** Read /proc/version lowercased, or an empty string when unavailable. */
function readProcVersion(): string {
  try {
    return readFileSync('/proc/version', 'utf8').toLowerCase()
  } catch (_error) {
    // Non-Linux hosts have no /proc/version.
    return ''
  }
}

/** Whether the current process runs inside WSL.
 * @returns boolean.
 */
export function isWsl(): boolean {
  if (readProcVersion().includes('microsoft')) return true
  return Boolean(process.env.WSL_DISTRO_NAME)
}

/** Return the expected gcc binary path below a cross root. */
function gccPath(crossRoot: string): string {
  return join(crossRoot, LINUX_TC_REL, GCC_VERSION, 'bin', 'riscv64-unknown-elf-gcc')
}

/** Whether a cross root contains the expected Linux toolchain binary. */
function hasLinuxTc(crossRoot: string): boolean {
  return existsSync(gccPath(crossRoot))
}

/** Resolve an executable through PATH, following the conservative `which` check. */
function which(exe: string): string | undefined {
  const pathVar = process.env.PATH ?? ''
  const extensions = process.platform === 'win32'
    ? ['.exe', '.cmd', '.bat', '']
    : ['']
  for (const dir of pathVar.split(delimiter)) {
    if (dir === '') continue
    for (const ext of extensions) {
      const candidate = join(dir, exe.endsWith(ext) ? exe : exe + ext)
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

/** Run a command quietly and return stdout, or undefined on failure. */
function capture(command: readonly string[], timeoutMs: number): string | undefined {
  const result = spawnSync(command[0] ?? '', command.slice(1), {
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  })
  if (result.error !== undefined || result.status !== 0) return undefined
  return result.stdout
}

/** Read a Windows user/machine environment variable through PowerShell, converted to a WSL path. */
function readWinEnvVar(name: string): string | undefined {
  if (!isWsl()) return undefined
  const ps = which('powershell.exe') ?? POWERSHELL_EXE
  try {
    for (const scope of ['User', 'Machine'] as const) {
      const stdout = capture([
        ps, '-NoProfile', '-Command',
        `[Environment]::GetEnvironmentVariable('${name}','${scope}')`,
      ], 10_000)
      let value = (stdout ?? '').trim()
      if (!value) continue
      value = value.replace(/[\\/]+$/, '').trim()
      const wslOut = capture(['wslpath', value], 5_000)
      const wslValue = (wslOut ?? '').trim()
      if (wslValue && existsSync(wslValue)) return wslValue
    }
  } catch (_error) {
    // Interop failures fall back to the remaining source candidates.
    return undefined
  }
  return undefined
}

/** Locate the source toolchain cross root.
 * @returns string | undefined.
 */
export function findSourceRoot(): string | undefined {
  const envRoot = (process.env.CROSS_TOOLCHAIN_ROOT ?? '').trim()
  if (envRoot && hasLinuxTc(envRoot)) return envRoot
  const winRoot = readWinEnvVar('CROSS_TOOLCHAIN_ROOT')
  if (winRoot && hasLinuxTc(winRoot)) return winRoot
  for (const candidate of CANDIDATE_SRCS) {
    if (hasLinuxTc(candidate)) return candidate
  }
  return undefined
}

/** Compute the sha1 fingerprint of key toolchain binaries (stat only). */
function sourceFingerprint(srcRoot: string): string | undefined {
  const binDir = join(srcRoot, LINUX_TC_REL, GCC_VERSION, 'bin')
  const parts: string[] = []
  for (const name of FINGERPRINT_FILES) {
    try {
      const st = statSync(join(binDir, name))
      parts.push(`${name}:${st.size}:${Math.trunc(st.mtimeMs / 1000)}`)
    } catch (_error) {
      return undefined
    }
  }
  return createHash('sha1').update(parts.join('|')).digest('hex')
}

/** Sync one subtree from src to dst, preferring rsync. */
function syncOne(src: string, dst: string): string {
  mkdirSync(join(dst, '..'), { recursive: true })
  if (which('rsync') !== undefined) {
    const result = spawnSync('rsync', ['-a', '--delete', `${src}/`, `${dst}/`], {
      encoding: 'utf8',
      windowsHide: true,
    })
    if (result.error !== undefined || result.status !== 0) {
      throw new Error(`rsync failed: ${result.error !== undefined ? result.error.message : result.stderr}`)
    }
    return 'rsync'
  }
  if (existsSync(dst)) rmSync(dst, { recursive: true, force: true })
  cpSync(src, dst, { recursive: true })
  return 'cp'
}

/** Fill ninja_dir/cmake_dir path hints into the result. */
function fillPathDirs(result: EnsureToolchainResult, crossRoot: string): EnsureToolchainResult {
  const base = join(crossRoot, 'prebuilts', 'linux')
  const ninjaDir = join(base, 'ninja')
  const cmakeDir = join(base, 'cmake', 'bin')
  if (existsSync(ninjaDir) && statSync(ninjaDir).isDirectory()) result.ninja_dir = ninjaDir
  if (existsSync(cmakeDir) && statSync(cmakeDir).isDirectory()) result.cmake_dir = cmakeDir
  return result
}

/** Ensure the WSL toolchain exists on ext4; returns inactive for non-WSL hosts.
 * @returns EnsureToolchainResult.
 */
export function ensureNativeToolchain(): EnsureToolchainResult {
  const result: EnsureToolchainResult = {
    active: false,
    cross_root: null,
    ninja_dir: null,
    cmake_dir: null,
    action: 'not_wsl',
    src: null,
    dest: null,
    note: '',
    sync_elapsed_s: 0.0,
  }

  if (!isWsl()) {
    result.note = '非 WSL，跳过工具链同步'
    return result
  }

  const srcRoot = findSourceRoot()
  if (srcRoot === undefined) {
    result.action = 'source_not_found'
    result.note = 'WSL 下未在 /mnt 找到 Linux 工具链源，保持现状'
    return result
  }

  if (!srcRoot.startsWith('/mnt/')) {
    result.active = true
    result.action = 'skipped_already_native'
    result.cross_root = srcRoot
    result.src = srcRoot
    result.note = `源工具链已在原生文件系统，直接复用 ${srcRoot}`
    return fillPathDirs(result, srcRoot)
  }

  const baseName = srcRoot.split('/').filter(Boolean).at(-1) ?? srcRoot
  const destRoot = join(DEFAULT_DEST_ROOT, baseName)
  const marker = join(destRoot, '.sync_marker')
  const fp = sourceFingerprint(srcRoot)
  if (fp === undefined) {
    result.action = 'source_incomplete'
    result.src = srcRoot
    result.note = '源工具链不完整（缺关键二进制），保持现状'
    return result
  }

  if (existsSync(marker) && readFileSync(marker, 'utf8').trim() === fp) {
    result.active = true
    result.action = 'skipped_uptodate'
    result.cross_root = destRoot
    result.src = srcRoot
    result.dest = destRoot
    result.note = '工具链已是最新（指纹命中），复用 ext4 副本'
    return fillPathDirs(result, destRoot)
  }

  const methods: string[] = []
  const t0 = Date.now()
  for (const sub of SYNC_SUBDIRS) {
    const srcSub = join(srcRoot, sub)
    if (!existsSync(srcSub)) continue
    methods.push(syncOne(srcSub, join(destRoot, sub)))
  }
  const elapsed = Math.round((Date.now() - t0) / 100) / 10

  mkdirSync(destRoot, { recursive: true })
  writeFileSync(marker, fp, 'utf8')

  result.active = true
  result.action = 'synced'
  result.cross_root = destRoot
  result.src = srcRoot
  result.dest = destRoot
  result.sync_elapsed_s = elapsed
  result.note = `已同步工具链到 ext4（${methods.join(',')}，${elapsed}s）→ ${destRoot}`
  return fillPathDirs(result, destRoot)
}

/** Model-facing description of the WSL toolchain sync. */
export const description = 'Detect WSL and idempotently sync the cross-toolchain into ext4, '
  + 'printing cross_root, ninja_dir, or the JSON result.'

/** Operation parameters mirroring the CLI flags. */
export const parameters = {
  printRoot: { type: 'boolean', description: 'Print only cross_root (empty when inactive).' },
  printNinjaDir: { type: 'boolean', description: 'Print only ninja_dir (empty when unavailable).' },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the toolchain sync CLI through the skill tool contract.
 * @param args - validated operation parameters.
 * @param _ctx - workspace root and cancellation (unused by this host-level sync).
 * @returns exit code, printed output, and result object.
 */
export async function run(args: Args, _ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const result = ensureNativeToolchain()
  if (args.printRoot === true) {
    return { exitCode: 0, output: result.cross_root ?? '', data: result }
  }
  if (args.printNinjaDir === true) {
    return { exitCode: 0, output: result.ninja_dir ?? '', data: result }
  }
  return { exitCode: 0, output: JSON.stringify(result, null, 2), data: result }
}
