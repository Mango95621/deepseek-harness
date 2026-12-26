/**
 * Batch snapshot producer for V pixel assertions: run scenes × themes through the
 * ui-autotune adapter and archive PPM output in the consumer naming convention.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/pc-verify/pc-snapshot-run
 */

import { spawn } from 'node:child_process'
import {
  copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { constants as osConstants } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  findProjectRoot as sharedFindProjectRoot,
  isDir,
  isFile,
  isWindows,
  normalizeNewlines,
  pyJsonDumps,
  pyReadText,
  pySplitLines,
  resolveFrom,
} from './pc-verify-shared.ts'

/**
 * Find the nearest ancestor containing `project/`.
 * @param cwd - Directory to search from.
 * @returns Project root path.
 */
export function findProjectRoot(cwd = '.'): string {
  return sharedFindProjectRoot(cwd, 6)
}

/**
 * Read `pc_sim` scalar keys from `project/params.yaml`.
 * @param proj - Project root.
 * @returns Scalar key/value map.
 */
export function loadParams(proj: string): Record<string, string> {
  const path = join(proj, 'project', 'params.yaml')
  const out: Record<string, string> = {}
  let text: string
  try {
    text = pyReadText(path)
  } catch (_error) {
    return out
  }
  let inSim = false
  for (const rawLine of pySplitLines(text)) {
    const hashIndex = rawLine.indexOf('#')
    const trimmed = (hashIndex === -1 ? rawLine : rawLine.slice(0, hashIndex)).trimEnd()
    const top = /^([A-Za-z_][A-Za-z0-9_]*):\s*$/.exec(trimmed)
    if (top) {
      inSim = top[1] === 'pc_sim'
      continue
    }
    if (!inSim) continue
    const match = /^\s{2}([a-z_]+):\s*(.*)$/.exec(trimmed)
    if (!match) continue
    let value = (match[2] ?? '').trim()
    value = value.replace(/^"+/, '').replace(/"+$/, '').replace(/^'+/, '').replace(/'+$/, '')
    if (value) out[match[1] ?? ''] = value
  }
  return out
}

/**
 * Collect scene ids from YAML files in the scenes directory.
 * @param scenesDir - Scenes directory.
 * @param only - Optional single scene filter.
 * @returns Ordered scene ids.
 */
export function sceneIds(scenesDir: string, only: string | null): string[] {
  let ids: string[] = []
  if (!isDir(scenesDir)) return ids
  let names: string[]
  try {
    names = readdirSync(scenesDir).filter(name => name.endsWith('.yaml')).sort()
  } catch (_error) {
    return ids
  }
  for (const name of names) {
    if (name.startsWith('_')) continue
    const file = join(scenesDir, name)
    let sid: string | null = null
    let text: string
    try {
      text = pyReadText(file)
    } catch (_error) {
      continue
    }
    for (const line of pySplitLines(text)) {
      const match = /^scene_id:\s*(\S+)\s*(?:#.*)?$/.exec(line.trim())
      if (match) {
        sid = match[1] ?? null
        break
      }
    }
    ids.push(sid ?? name.slice(0, -'.yaml'.length))
  }
  if (only) ids = ids.filter(id => id === only)
  return ids
}

/** Convert a Node signal name to a Python-style negative return code. */
function closingCode(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code
  if (signal !== null) {
    const signalNumber = (osConstants.signals as Record<string, number | undefined>)[signal]
    if (signalNumber !== undefined) return -signalNumber
  }
  return 1
}

/**
 * Run the adapter's `autotune_snapshot <screen> <out.ppm>` entry once.
 * @param adapter - Adapter script path in bash/WSL form.
 * @param workRoot - Adapter working root.
 * @param screen - Target screen id.
 * @param outPpm - Relative or absolute PPM output path.
 * @param extraEnv - Extra environment variables.
 * @param timeoutS - Per-snapshot timeout in seconds.
 * @param wslDistro - WSL distribution name on Windows.
 * @param workRootWsl - Working root in WSL path form.
 * @returns Return code and stderr tail.
 */
export function adapterSnapshot(
  adapter: string,
  workRoot: string,
  screen: string,
  outPpm: string,
  extraEnv: Record<string, string>,
  timeoutS: number,
  wslDistro: string | null,
  workRootWsl: string,
): Promise<[number, string]> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value
  }
  for (const [key, value] of Object.entries(extraEnv)) env[key] = value
  const outAbs = isAbsolute(outPpm)
    ? outPpm
    : `${workRootWsl}/${outPpm}`.replace(/\/\//g, '/')
  const slash = outAbs.lastIndexOf('/')
  const outDir = slash === -1 ? outAbs : (outAbs.slice(0, slash) || '/')
  const script = `set -e; cd "${workRootWsl}"; . "${adapter}"; `
    + `mkdir -p "${outDir}"; `
    + `autotune_snapshot "${screen}" "${outAbs}"`
  let command: string
  let args: string[]
  let cwd: string | undefined
  if (isWindows()) {
    if (!wslDistro) {
      return Promise.resolve([5, 'Windows 主机须指定 --wsl <发行版>（适配器需 WSL bash；Git Bash 不可用）'])
    }
    command = 'wsl'
    args = ['-d', wslDistro, '--', 'bash', '-c', script]
  } else {
    command = 'bash'
    args = ['-c', script]
    cwd = workRoot
  }
  return new Promise<[number, string]>((resolvePromise, rejectPromise) => {
    let settled = false
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const finish = (rc: number, errText: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise([rc, errText])
    }
    const timer = setTimeout(() => {
      timedOut = true
      try {
        child.kill('SIGKILL')
      } catch (_error) {
        // Child may already be gone.
      }
      if (settled) return
      settled = true
      clearTimeout(timer)
      const timeoutError = Object.assign(new Error(`超时（>${timeoutS}s）`), {
        code: 'ETIMEDOUT',
      })
      rejectPromise(timeoutError)
    }, timeoutS * 1000)
    child.stdout.on('data', (chunk: Buffer | string) => {
      stdout += chunk.toString()
    })
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString()
    })
    child.once('error', (error) => { finish(1, error.message) })
    child.once('close', (code, signal) => {
      void stdout
      if (timedOut) return
      const rc = closingCode(code, signal)
      if (rc !== 0) {
        const normalized = normalizeNewlines(stderr)
        const tail = pySplitLines(normalized.trim()).slice(-3).join(' | ')
        finish(rc, tail)
        return
      }
      finish(0, '')
    })
  })
}

/**
 * Convert a Windows drive path to `/mnt/<drive>/...`.
 * @param path - Input path.
 * @returns WSL-compatible path.
 */
export function toWslPath(path: string): string {
  const value = path.replace(/\\/g, '/')
  const match = /^([A-Za-z]):\/(.*)$/.exec(value)
  if (match) return `/mnt/${(match[1] ?? '').toLowerCase()}/${match[2] ?? ''}`
  return value
}

/** Move a file across directories, falling back to copy+delete across devices. */
function moveFile(source: string, destination: string): void {
  try {
    renameSync(source, destination)
  } catch (_error) {
    copyFileSync(source, destination)
    unlinkSync(source)
  }
}

/** Model-facing description of the snapshot producer. */
export const description = 'Produce V-scope snapshots for scenes × themes through the '
  + 'ui-autotune adapter, archiving `<exe>__<scene>__<n>.ppm` files by theme.'

/** Operation parameters mirroring the original `pc_snapshot_run.py` CLI flags. */
export const parameters = {
  projectRoot: {
    type: 'string',
    description: 'Project root; defaults to the nearest ancestor containing project/.',
  },
  scenesDir: {
    type: 'string',
    description: 'Scenes directory relative to project root (default project/scenes).',
  },
  themes: {
    type: 'array',
    items: { type: 'string' },
    description: 'Theme list (default [default]).',
  },
  outDir: {
    type: 'string',
    description: 'Snapshot root relative to project root (default pc_verify_out/snap).',
  },
  onlyScene: {
    type: 'string',
    description: 'Run only this scene for diagnosis.',
  },
  themeEnv: {
    type: 'string',
    description: 'Theme switch environment variable name (e.g. SIM_THEME).',
  },
  adapter: {
    type: 'string',
    description: 'ui-autotune adapter path; defaults from params or pc_sim/scripts.',
  },
  wsl: {
    type: 'string',
    description: 'WSL distribution name on Windows hosts.',
  },
  timeoutPerScene: {
    type: 'integer',
    description: 'Per-snapshot timeout in seconds (default 180).',
  },
  frames: {
    type: 'integer',
    description: 'Frames per scene (default 1).',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
  out: {
    type: 'string',
    description: 'Optional JSON result output path.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Produce snapshot batches through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON report, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const proj = args.projectRoot
    ? resolveFrom(ctx.cwd, args.projectRoot)
    : findProjectRoot(ctx.cwd)
  const params = loadParams(proj)
  const exeName = params.exe_name ?? 'sim'
  const adapter = args.adapter
    ? resolveFrom(ctx.cwd, args.adapter)
    : join(proj, 'pc_sim', 'scripts', 'ui_autotune_adapter.sh')
  const workRoot = join(proj, 'pc_sim')
  const scenesDir = resolve(proj, args.scenesDir ?? 'project/scenes')
  const outRoot = resolve(proj, args.outDir ?? 'pc_verify_out/snap')
  const themes = args.themes ?? ['default']
  const timeoutPerScene = args.timeoutPerScene ?? 180
  const frames = args.frames ?? 1
  const result: Record<string, unknown> = {
    tool: 'pc_snapshot_run',
    project_root: proj,
    scenes_dir: scenesDir,
    out_dir: outRoot,
    exe_name: exeName,
    themes,
    theme_entry: args.themeEnv ? `env:${args.themeEnv}` : 'absent',
    scenes: [],
    summary: {},
  }
  const printResult = (): string => pyJsonDumps(result, { ensureAscii: false, indent: 1 })

  if (!isFile(adapter)) {
    result.status = 'config_error'
    result.reason = `适配器不存在: ${adapter}`
    return { exitCode: 2, output: printResult(), data: result }
  }
  const recipeYaml = join(workRoot, 'scripts', 'ui_autotune_screens.yaml')
  if (!isFile(recipeYaml)) {
    result.status = 'config_error'
    result.reason = `渲染配方不存在: ${recipeYaml}`
    return { exitCode: 2, output: printResult(), data: result }
  }
  const scenes = sceneIds(scenesDir, args.onlyScene ?? null)
  if (scenes.length === 0) {
    result.status = 'config_error'
    result.reason = `无场景可跑: ${scenesDir}`
    return { exitCode: 2, output: printResult(), data: result }
  }

  const failed: Array<Record<string, unknown>> = []
  let done = 0
  let skippedTheme = 0
  const sceneResults = result.scenes as Array<Record<string, unknown>>
  for (const theme of themes) {
    const themeDir = join(outRoot, theme)
    if (themes.indexOf(theme) > 0 && !args.themeEnv) {
      skippedTheme += scenes.length
      for (const scene of scenes) {
        sceneResults.push({ scene, theme, result: 'skipped_no_theme_entry' })
      }
      continue
    }
    mkdirSync(themeDir, { recursive: true })
    const extraEnv: Record<string, string> = args.themeEnv ? { [args.themeEnv]: theme } : {}
    const workRootWsl = toWslPath(workRoot)
    const adapterWsl = toWslPath(adapter)
    for (const scene of scenes) {
      let okAllFrames = true
      let lastErr = ''
      let finalPpm = join(themeDir, `${exeName}__${scene}__1.ppm`)
      for (let n = 1; n <= frames; n += 1) {
        finalPpm = join(themeDir, `${exeName}__${scene}__${n}.ppm`)
        const staging = join(workRoot, 'snap_staging')
        mkdirSync(staging, { recursive: true })
        const stagePpm = join(staging, `${exeName}__${scene}__${n}.ppm`)
        const stageRel = relative(workRoot, stagePpm)
        let rc: number
        let err: string
        try {
          [rc, err] = await adapterSnapshot(
            adapterWsl,
            workRootWsl,
            scene,
            stageRel,
            extraEnv,
            timeoutPerScene,
            args.wsl ?? null,
            workRootWsl,
          )
        } catch (error) {
          const code = (error as { code?: unknown }).code
          if (code === 'ETIMEDOUT') {
            rc = 4
            err = `超时（>${timeoutPerScene}s）`
          } else {
            throw error
          }
        }
        if (rc !== 0 || !existsSync(stagePpm) || statSync(stagePpm).size === 0) {
          okAllFrames = false
          lastErr = err || `rc=${rc}`
          if (existsSync(stagePpm) && statSync(stagePpm).size === 0) {
            try {
              unlinkSync(stagePpm)
            } catch (_error) {
              // Best-effort cleanup of an empty staging artifact.
            }
          }
          if (existsSync(finalPpm)) {
            try {
              unlinkSync(finalPpm)
            } catch (_error) {
              // Best-effort cleanup of a previous output artifact.
            }
          }
          break
        }
        moveFile(stagePpm, finalPpm)
      }
      const entry: Record<string, unknown> = {
        scene,
        theme,
        result: okAllFrames ? 'ok' : 'failed',
      }
      if (!okAllFrames) entry.error = lastErr
      entry.file = okAllFrames ? basename(finalPpm) : null
      sceneResults.push(entry)
      if (okAllFrames) done += 1
      else failed.push(entry)
    }
  }
  result.summary = {
    total: scenes.length * themes.length,
    produced: done,
    failed: failed.length,
    skipped_no_theme_entry: skippedTheme,
  }
  result.status = failed.length > 0 ? 'partial' : 'ok'
  if (args.out) {
    const outPath = resolveFrom(ctx.cwd, args.out)
    mkdirSync(dirname(outPath) || '.', { recursive: true })
    writeFileSync(outPath, printResult(), 'utf8')
  }
  return {
    exitCode: failed.length > 0 ? 1 : 0,
    output: printResult(),
    data: result,
  }
}
