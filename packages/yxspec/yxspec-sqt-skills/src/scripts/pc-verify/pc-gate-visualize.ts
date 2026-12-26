/**
 * Windowed detection visualization driver: start a real sim window per screen,
 * detect/diff elements, and draw GATE annotations inside the LVGL window.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/pc-verify/pc-gate-visualize
 */

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import {
  appendFileSync, closeSync, mkdirSync, openSync, readFileSync, readSync,
  statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  engineDir,
  findProjectRoot,
  loadPosGateParams,
  resolvePath,
  wslPath,
} from './pc-pos-gate.ts'
import {
  isFile,
  isRecord,
  pyFloatStr,
  pyInt,
  pyJsonDumps,
  pyRound,
  pySplitLines,
  pyStr,
  runPythonScriptSync,
  shlexQuote,
  sleepMs,
  sleepSeconds,
} from './pc-verify-shared.ts'

/** Tuple verdict labels used in GATE commands and HUD text. */
export const VERDICT_CN: Record<string, string> = {
  OK: 'OK',
  SHIFTED: 'SHIFT',
  MISSING: 'MISS',
  IDENTITY_MISMATCH: 'MISMATCH',
  IDENTITY_DUP: 'DUP',
}

/** Screen id → Chinese HUD title. */
export const SCREEN_CN: Record<string, string> = {
  selfcheck: '自检',
  main: '主页',
  gear_p: 'P档主页',
  gear_d: 'D档行驶',
  charging: '充电',
  password: '密码',
  power_off: '关机',
  cast: '投屏',
  island_music: '灵动岛·音乐',
  menu_music: 'P档音乐面板',
  upgrade: '升级',
  motion_alert: '异动报警',
  power_on: '上电',
}

/**
 * Map a screen id to its Chinese HUD title.
 * @param screen - Screen id.
 * @returns Chinese title or the original id.
 */
export function screenCn(screen: string): string {
  return SCREEN_CN[screen] ?? screen
}

/** Append one `[VIS]` log line to the accumulator. */
function log(lines: string[], message: string): void {
  lines.push(`[VIS] ${message}`)
}

/** Whether a child process has exited or been signaled. */
function processExited(proc: ChildProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null
}

/** Wait for a child process to exit, up to the timeout. */
async function waitChild(proc: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (processExited(proc)) return true
  return await new Promise<boolean>((resolvePromise) => {
    let settled = false
    const finish = (value: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      proc.removeListener('exit', onExit)
      resolvePromise(value)
    }
    const onExit = (): (void) => { finish(true) }
    const timer = setTimeout(() => { finish(false) }, timeoutMs)
    proc.once('exit', onExit)
  })
}

/** Read a text file offset, returning null when the file cannot be read yet. */
function readFromOffsetOptional(path: string, offset: number): string | null {
  try {
    return readFromOffset(path, offset)
  } catch (_error) {
    return null
  }
}

/** Read newly appended bytes from a file offset. */
function readFromOffset(path: string, offset: number): string {
  const fd = openSync(path, 'r')
  try {
    const chunks: Buffer[] = []
    const buffer = Buffer.alloc(65536)
    let position = offset
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, position)
      if (read <= 0) break
      chunks.push(Buffer.from(buffer.subarray(0, read)))
      position += read
    }
    return Buffer.concat(chunks).toString('utf8')
  } finally {
    closeSync(fd)
  }
}

/**
 * Wait until a file contains a needle after the given offset.
 * @param path - File path.
 * @param pos - Starting byte offset.
 * @param needle - Text to wait for.
 * @param timeout - Timeout in seconds.
 * @returns New text and new file size, or `[null, null]` on timeout.
 */
export async function waitLogNew(
  path: string,
  pos: number,
  needle: string,
  timeout: number,
): Promise<[string | null, number | null]> {
  const end = Date.now() / 1000 + timeout
  while (Date.now() / 1000 < end) {
    const text = readFromOffsetOptional(path, pos)
    if (text !== null && text.includes(needle)) {
      let size: number | null = null
      try {
        size = statSync(path).size
      } catch (_error) {
        size = null
      }
      return [text, size]
    }
    await sleepMs(250)
  }
  return [null, null]
}

/**
 * Read the file content after a byte offset.
 * @param path - File path.
 * @param pos - Byte offset.
 * @returns Decoded text, or an empty string on error.
 */
export function readTail(path: string, pos: number): string {
  try {
    return readFromOffset(path, pos)
  } catch (_error) {
    return ''
  }
}

/**
 * Append one command line to the simulator manual command file.
 * @param manualPath - Manual command file path.
 * @param text - Command text.
 * @param gapS - Optional pause after appending.
 */
export async function inject(manualPath: string, text: string, gapS = 0.0): Promise<void> {
  appendFileSync(manualPath, `${text}\n`, 'utf8')
  if (gapS) await sleepSeconds(gapS)
}

/** Count non-optional OK/SHIFTED/identity-missing elements. */
function counts(items: Array<Record<string, unknown>>): [number, number, number] {
  let ok = 0
  let shifted = 0
  let missing = 0
  for (const item of items) {
    if (item.optional) continue
    if (item.verdict === 'OK') ok += 1
    else if (item.verdict === 'SHIFTED') shifted += 1
    else if (
      item.verdict === 'MISSING' || item.verdict === 'IDENTITY_MISMATCH'
      || item.verdict === 'IDENTITY_DUP'
    ) {
      missing += 1
    }
  }
  return [ok, shifted, missing]
}

/** Python `int(round(value))` coordinate conversion. */
function intRound(value: unknown): number {
  return Math.trunc(pyRound(Number(value), 0))
}

/** Build a `GATE rect` command for a pixel box. */
function rectLine(rect: Record<string, unknown>, colorIndex: number, id: string, tail = ''): string {
  const x = intRound(rect.x)
  const y = intRound(rect.y)
  const w = Math.max(intRound(rect.w), 2)
  const h = Math.max(intRound(rect.h), 2)
  return `R ${x} ${y} ${w} ${h} ${colorIndex} ${id}${tail ? ` ${tail}` : ''}`
}

/**
 * Run one screen through windowed detection and GATE annotation.
 * @param proj - Project root.
 * @param cfg - Position-gate config.
 * @param engine - ui-autotune engine directory.
 * @param screen - Screen id.
 * @param idx - 1-based screen index.
 * @param total - Total screens.
 * @param hold - Hold duration in seconds.
 * @param tol - Position tolerance.
 * @param manualCmd - Manual command file path.
 * @param dumpDir - Visualization working directory.
 * @param logs - Log accumulator.
 * @returns Screen result record.
 */
export async function runOneScreen(
  proj: string,
  cfg: Record<string, unknown>,
  engine: string,
  screen: string,
  idx: number,
  total: number,
  hold: number,
  tol: number,
  manualCmd: string,
  dumpDir: string,
  logs: string[] = [],
): Promise<Record<string, unknown>> {
  const uiDetect = join(engine, 'ui_pos_detect.py')
  const uiDiff = join(engine, 'ui_pos_diff.py')
  const specsDir = resolvePath(
    proj,
    typeof cfg.specs_dir === 'string' ? cfg.specs_dir : 'project/posgate/specs',
  ) ?? join(proj, 'project/posgate/specs')
  const adapter = resolvePath(
    proj,
    typeof cfg.adapter === 'string' ? cfg.adapter : 'pc_sim/scripts/ui_autotune_adapter.sh',
  ) ?? join(proj, 'pc_sim/scripts/ui_autotune_adapter.sh')
  const specPath = join(specsDir, `${screen}.json`)
  if (!isFile(specPath)) {
    log(logs, `(${idx}/${total}) ${screen}: spec 缺失 ${specPath} → 跳过`)
    return { screen, result: 'config_error', ok: 0, shifted: 0, missing: 0 }
  }
  mkdirSync(dumpDir, { recursive: true })
  const simlogWin = join(dumpDir, `${screen}.log`)
  const dumpWin = join(dumpDir, `${screen}.dump.txt`)
  const doneWin = join(dumpDir, `${screen}.done`)
  const detWin = join(dumpDir, `${screen}.detected.json`)
  const devWin = join(dumpDir, `${screen}.deviations.json`)
  const gateWin = join(dumpDir, `${screen}.gate`)
  for (const stale of [doneWin, gateWin]) {
    if (isFile(stale)) {
      try {
        unlinkSync(stale)
      } catch (_error) {
        // Ignore cleanup failures for stale markers.
      }
    }
  }
  log(logs, `(${idx}/${total}) ${screen}: 启动窗口渲染…`)
  const adapterWsl = wslPath(adapter)
  const simlogWsl = wslPath(simlogWin)
  const doneWsl = wslPath(doneWin)
  const gateWsl = wslPath(gateWin)
  const inner = `cd ${shlexQuote(wslPath(proj))} && UI_SDL_DRIVER=x11 UI_DETSHOW=1 UI_DONE_FLAG=${shlexQuote(doneWsl)} `
    + `SIM_GATE_FILE=${shlexQuote(gateWsl)} bash -c ". ${shlexQuote(adapterWsl)} && autotune_show ${screen} ${shlexQuote(simlogWsl)}"`
  const proc = spawn('wsl', ['bash', '-lc', inner], { stdio: ['ignore', 'pipe', 'pipe'] })
  const ready = await new Promise<boolean>((resolvePromise) => {
    let buffer = ''
    let settled = false
    const finish = (value: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolvePromise(value)
    }
    const onData = (chunk: Buffer | string): void => {
      if (settled) return
      buffer += chunk.toString()
      if (buffer.includes('detshow: ready')) finish(true)
    }
    proc.stdout.on('data', onData)
    proc.stderr.on('data', onData)
    proc.once('exit', () => { finish(false) })
    proc.once('error', () => { finish(false) })
    const timer = setTimeout(() => { finish(false) }, 300_000)
  })
  if (!ready) {
    log(logs, `(${idx}/${total}) ${screen}: 页面未就绪/窗口启动失败 → 跳过`)
    try {
      proc.kill()
    } catch (_error) {
      // Process already gone.
    }
    await waitChild(proc, 5000)
    return {
      screen,
      result: 'failed',
      ok: 0,
      shifted: 0,
      missing: 0,
      reason: '窗口页面未就绪',
    }
  }
  log(logs, `(${idx}/${total}) ${screen}: 页面就位，注入 DUMP 检测…`)
  await sleepSeconds(4.0)
  let newText: string | null = null
  let base = isFile(simlogWin) ? statSync(simlogWin).size : 0
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    await inject(manualCmd, `GATE msg DUMP 注入(${attempt}/2)...`, 0.1)
    await inject(manualCmd, 'DUMP')
    const [text, nextBase] = await waitLogNew(simlogWin, base, '[DUMP]', 75)
    newText = text
    base = nextBase ?? base
    if (newText !== null) break
    base = isFile(simlogWin) ? statSync(simlogWin).size : 0
    await sleepSeconds(2.0)
  }
  if (newText === null) {
    log(logs, `(${idx}/${total}) ${screen}: [DUMP] 未回 → 跳过`)
    await inject(manualCmd, `GATE msg (${idx}/${total}) ${screen}: DUMP 超时`, 0.3)
    writeFileSync(doneWin, '', 'utf8')
    await waitChild(proc, 30_000)
    return {
      screen,
      result: 'failed',
      reason: '[DUMP] 超时',
      ok: 0,
      shifted: 0,
      missing: 0,
    }
  }
  let lines = pySplitLines(newText).filter(line => line.includes('[DUMP]'))
  let detectResult: ReturnType<typeof runPythonScriptSync> | null = null
  for (let capture = 1; capture <= 2; capture += 1) {
    if (lines.length > 0) {
      writeFileSync(dumpWin, `${lines.join('\n')}\n`, 'utf8')
      const result = runPythonScriptSync(uiDetect, ['--spec', specPath, '--dump', dumpWin, '--out', detWin])
      if (result.returncode === 0) {
        detectResult = result
        break
      }
      log(logs, `(${idx}/${total}) ${screen}: detect 失败（第${capture}采）${result.stderr.slice(-160)}`)
    }
    await inject(manualCmd, 'GATE msg 重新注入 DUMP...', 0.1)
    await sleepSeconds(2.0)
    base = isFile(simlogWin) ? statSync(simlogWin).size : 0
    await inject(manualCmd, 'DUMP')
    const [text] = await waitLogNew(simlogWin, base, '[DUMP]', 75)
    newText = text
    lines = newText === null
      ? []
      : pySplitLines(newText).filter(line => line.includes('[DUMP]'))
  }
  if (detectResult === null || detectResult.returncode !== 0) {
    log(logs, `(${idx}/${total}) ${screen}: detect 反复失败 → 跳过`)
    await inject(manualCmd, `GATE msg (${idx}/${total}) ${screen}: 检测失败`, 0.3)
    writeFileSync(doneWin, '', 'utf8')
    await waitChild(proc, 30_000)
    return {
      screen,
      result: 'failed',
      reason: 'detect 失败(重采后)',
      ok: 0,
      shifted: 0,
      missing: 0,
    }
  }
  let diffResult = runPythonScriptSync(uiDiff, [
    '--spec', specPath, '--detected', detWin, '--tol', String(tol), '--out', devWin,
  ])
  if (diffResult.returncode !== 0) {
    log(logs, `(${idx}/${total}) ${screen}: diff 失败 ${diffResult.stderr.slice(-300)}`)
    writeFileSync(doneWin, '', 'utf8')
    await waitChild(proc, 30_000)
    return { screen, result: 'failed', reason: 'diff 失败', ok: 0, shifted: 0, missing: 0 }
  }
  const devRaw: unknown = JSON.parse(readFileSync(devWin, 'utf8'))
  const dev = isRecord(devRaw) ? devRaw : {}
  let items = Array.isArray(dev.deviations) ? dev.deviations.filter(isRecord) : []
  let [nOk, nShift, nMiss] = counts(items)
  log(logs, `(${idx}/${total}) ${screen}: 检测 OK=${nOk} SHIFTED=${nShift} MISSING=${nMiss} （共 ${items.length}）→ 窗口标注中…`)
  let recapRounds = 0
  const best = {
    items,
    ok: nOk,
    shift: nShift,
    miss: nMiss,
    score: nMiss * 1000 + nShift,
  }
  let recapHit = nMiss >= 1 || nShift > 0
  while (recapHit && recapRounds < 3) {
    recapRounds += 1
    await inject(manualCmd, `GATE msg 补采${recapRounds}: 等对象就绪...`, 0.1)
    await sleepSeconds(3.0)
    base = isFile(simlogWin) ? statSync(simlogWin).size : 0
    await inject(manualCmd, 'DUMP')
    const [text] = await waitLogNew(simlogWin, base, '[DUMP]', 75)
    newText = text
    if (newText === null) break
    const lines2 = pySplitLines(newText).filter(line => line.includes('[DUMP]'))
    if (lines2.length === 0) break
    writeFileSync(dumpWin, `${lines2.join('\n')}\n`, 'utf8')
    detectResult = runPythonScriptSync(uiDetect, ['--spec', specPath, '--dump', dumpWin, '--out', detWin])
    if (detectResult.returncode !== 0) break
    diffResult = runPythonScriptSync(uiDiff, [
      '--spec', specPath, '--detected', detWin, '--tol', String(tol), '--out', devWin,
    ])
    if (diffResult.returncode !== 0) break
    const nextDevRaw: unknown = JSON.parse(readFileSync(devWin, 'utf8'))
    const nextDev = isRecord(nextDevRaw) ? nextDevRaw : {}
    items = Array.isArray(nextDev.deviations) ? nextDev.deviations.filter(isRecord) : []
    const nextCounts = counts(items)
    nOk = nextCounts[0]
    nShift = nextCounts[1]
    nMiss = nextCounts[2]
    log(logs, `(${idx}/${total}) ${screen}: 补采${recapRounds} OK=${nOk} SHIFTED=${nShift} MISSING=${nMiss}`)
    const score = nMiss * 1000 + nShift
    if (score < best.score) {
      best.items = items
      best.ok = nOk
      best.shift = nShift
      best.miss = nMiss
      best.score = score
    }
    recapHit = !(nMiss === 0 && nShift === 0)
  }
  items = best.items
  nOk = best.ok
  nShift = best.shift
  nMiss = best.miss

  const draw = items.filter(item => !item.optional)
  const nItems = Math.max(draw.length, 1)
  const gateLines = [`N ${nItems} ${screenCn(screen)} 屏${idx}/${total}`]
  let done = 0
  let ok = 0
  let sh = 0
  let mi = 0
  for (const item of draw) {
    const verdict = pyStr(item.verdict)
    const eidRaw = item.id === undefined ? '?' : item.id
    const eid = pyStr(eidRaw)
    const active = isRecord(item.actual) && Object.keys(item.actual).length > 0 ? item.actual : null
    const expected = isRecord(item.expected) ? item.expected : {}
    let tag: string
    if (verdict === 'OK') {
      if (active !== null) gateLines.push(rectLine(active, 0, eid))
      ok += 1
      tag = 'OK'
    } else if (verdict === 'SHIFTED') {
      if (active !== null) gateLines.push(rectLine(active, 1, eid))
      if (active !== null && Object.keys(expected).length > 0) {
        const ex = (Number(expected.x) || 0) + (Number(expected.w) || 0) / 2.0
        const ey = (Number(expected.y) || 0) + (Number(expected.h) || 0) / 2.0
        const ax = (Number(active.x) || 0) + (Number(active.w) || 0) / 2.0
        const ay = (Number(active.y) || 0) + (Number(active.h) || 0) / 2.0
        gateLines.push(`A ${Math.trunc(ex)} ${Math.trunc(ey)} ${Math.trunc(ax)} ${Math.trunc(ay)}`)
      }
      sh += 1
      tag = '偏移'
    } else if (verdict === 'MISSING') {
      if (expected.x !== undefined && expected.x !== null) {
        gateLines.push(
          `R ${pyInt(expected.x)} ${pyInt(expected.y)} `
            + `${pyInt(expected.w ?? 10)} ${pyInt(expected.h ?? 10)} 2 ${eid} MISS`,
        )
      }
      mi += 1
      tag = '缺失'
    } else {
      const box = active ?? (Object.keys(expected).length > 0 ? expected : null)
      if (box !== null) gateLines.push(rectLine(box, 3, eid, VERDICT_CN[verdict] ?? verdict))
      mi += 1
      tag = '身份'
    }
    done += 1
    log(logs, `(${idx}/${total}) ${screen}: 判定 ${done}/${nItems}  ${tag.padEnd(2)} ${eid.padEnd(24)} 累计 OK=${ok} 偏移=${sh} 缺失=${mi}`)
  }
  writeFileSync(gateWin, `${gateLines.join('\n')}\n`, 'utf8')
  const waitStart = Date.now() / 1000
  while (Date.now() / 1000 - waitStart < 240) {
    try {
      if (readFileSync(simlogWin, 'utf8').includes('[GATE] show done')) break
    } catch (_error) {
      // Log may not exist yet.
    }
    if (processExited(proc)) break
    await sleepMs(300)
  }
  await sleepSeconds(Math.min(hold, 1.5))
  await inject(manualCmd, 'GATE reset', 0.3)
  writeFileSync(doneWin, 'done\n', 'utf8')
  if (!(await waitChild(proc, 60_000))) {
    try {
      proc.kill()
    } catch (_error) {
      // Process already gone.
    }
    await waitChild(proc, 10_000)
  }
  const result = {
    screen,
    result: nShift === 0 && nMiss === 0 ? 'converged' : 'unconverged',
    ok: nOk,
    shifted: nShift,
    missing: nMiss,
    total: items.length,
  }
  log(logs, `(${idx}/${total}) ${screen}: 展示完成 → 结果 ${result.result} OK=${nOk} SHIFTED=${nShift} MISSING=${nMiss}`)
  return result
}

/** Model-facing description of the windowed detection visualizer. */
export const description = 'Run windowed UI position detection visualization: launch the sim '
  + 'per screen, detect/diff elements, and draw GATE annotations inside the window.'

/** Operation parameters mirroring the original `pc_gate_visualize.py` CLI flags. */
export const parameters = {
  projectRoot: {
    type: 'string',
    description: 'Project root; defaults to the nearest ancestor containing project/.',
  },
  screens: {
    type: 'array',
    items: { type: 'string' },
    description: 'Screen subset (default params pc_pos_gate.screens).',
  },
  hold: {
    type: 'number',
    description: 'Hold seconds after annotation (default 4).',
  },
  tol: {
    type: 'integer',
    description: 'Position tolerance in pixels (default params tol=8).',
  },
  json: {
    type: 'boolean',
    description: 'Emit JSON to stdout.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run windowed detection visualization through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const proj = args.projectRoot ? resolve(ctx.cwd, args.projectRoot) : findProjectRoot(ctx.cwd)
  const cfg = loadPosGateParams(proj)
  const engine = engineDir(ctx.cwd, proj)
  const cfgScreens = Array.isArray(cfg.screens) ? cfg.screens.map(item => pyStr(item)) : []
  const screens = args.screens && args.screens.length > 0 ? args.screens : cfgScreens
  const hold = args.hold ?? 4.0
  const tol = args.tol ?? pyInt(cfg.tol ?? 8, 8)
  const out: Record<string, unknown> = {
    group: 'U',
    mode: 'detect_visualize',
    screens: [],
    summary: null,
  }
  if (engine === null || screens.length === 0) {
    out.result = 'config_error'
    out.reason = 'engine 缺失或 pc_pos_gate.screens 为空'
    const output = args.json
      ? pyJsonDumps(out, { ensureAscii: false, indent: 2 })
      : `[pc_gate_visualize] ${pyStr(out.reason)}`
    return { exitCode: 2, output, data: out }
  }
  const manualCmd = join(proj, 'sim', 'manual_cmd.txt')
  const dumpDir = join(proj, 'sim', 'ui-visualize')
  mkdirSync(dumpDir, { recursive: true })
  const logs: string[] = []
  log(
    logs,
    `可视化驱动器：${screens.length} 屏 / hold=${pyFloatStr(hold)}s / tol=±${tol}px — `
      + '桌面将逐屏弹真实 sim 窗口并画检测框',
  )
  const results: Array<Record<string, unknown>> = []
  for (let index = 1; index <= screens.length; index += 1) {
    const screen = screens[index - 1] ?? ''
    const result = await runOneScreen(
      proj,
      cfg,
      engine,
      screen,
      index,
      screens.length,
      hold,
      tol,
      manualCmd,
      dumpDir,
      logs,
    )
    results.push(result)
  }
  const converged = results.filter(item => item.result === 'converged')
  const summary = {
    total: results.length,
    converged: converged.length,
    ok: results.reduce((sum, item) => sum + (typeof item.ok === 'number' ? item.ok : 0), 0),
    shifted: results.reduce((sum, item) => sum + (typeof item.shifted === 'number' ? item.shifted : 0), 0),
    missing: results.reduce((sum, item) => sum + (typeof item.missing === 'number' ? item.missing : 0), 0),
  }
  out.screens = results
  out.result = converged.length === results.length && results.length > 0 ? 'passed' : 'failed'
  out.summary = summary
  const stdoutLine = args.json
    ? pyJsonDumps(out, { ensureAscii: false, indent: 2 })
    : `[pc_gate_visualize] ${pyStr(out.result)} — `
      + `${summary.converged}/${summary.total} 屏全绿`
      + `（OK=${summary.ok} SHIFTED=${summary.shifted} MISSING=${summary.missing}）`
  return { exitCode: 0, output: [...logs, stdoutLine].join('\n'), data: out }
}
