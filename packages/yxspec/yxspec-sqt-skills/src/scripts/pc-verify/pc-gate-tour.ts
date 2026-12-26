/**
 * Single-window continuous UI annotation tour driver (sample project tool).
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/pc-verify/pc-gate-tour
 */

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import {
  closeSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync,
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
import { screenCn, VERDICT_CN } from './pc-gate-visualize.ts'
import {
  isDir,
  isFile,
  isRecord,
  pyFloatStr,
  pyInt,
  pyJsonDumps,
  pyRepr,
  pyRound,
  pySplitLines,
  pyStr,
  runPythonScriptSync,
  sleepMs,
  sleepSeconds,
  spawnSyncCapture,
} from './pc-verify-shared.ts'

/** Page-state navigation chain used by the single-window tour. */
export const CHAIN: ReadonlyArray<{ screen: string; steps: ReadonlyArray<[string, string]> }> = [
  { screen: 'selfcheck', steps: [['_freeze', '冻结自检页']] },
  { screen: 'gear_p', steps: [['_release', '自检完成 → P 档完整版主页']] },
  { screen: 'gear_d', steps: [['PAGE:D', '档位切换 gear=4 → page=d_gear']] },
  {
    screen: 'charging',
    steps: [
      ['PAGE:P', '档位切换 gear=0 → page=pgear'],
      ['PAGE:C', 'PAGE:C 充电页覆盖层'],
    ],
  },
  {
    screen: 'password',
    steps: [
      ['PAGE:X', 'PAGE:X 覆盖层清场'],
      ['PAGE:W', 'PAGE:W 密码页覆盖层'],
    ],
  },
  {
    screen: 'power_off',
    steps: [
      ['PAGE:X', 'PAGE:X 覆盖层清场'],
      ['PAGE:O', 'PAGE:O 关机页覆盖层'],
    ],
  },
  {
    screen: 'cast',
    steps: [
      ['PAGE:X', 'PAGE:X 覆盖层清场'],
      ['PAGE:S', 'PAGE:S 投屏页覆盖层'],
    ],
  },
  {
    screen: 'island_music',
    steps: [
      ['PAGE:X', 'PAGE:X 覆盖层清场'],
      ['ISLAND:music', 'ISLAND:music 灵动岛·音乐'],
    ],
  },
  {
    screen: 'menu_music',
    steps: [
      ['ISLAND:hide', 'ISLAND:hide 灵动岛隐藏'],
      ['MENU:music', 'MENU:music → 音乐 面板'],
    ],
  },
  { screen: 'upgrade', steps: [['PAGE:U', 'PAGE:U 升级页覆盖层']] },
  { screen: 'motion_alert', steps: [['PAGE:T', 'PAGE:T 异动报警页覆盖层']] },
]

let injectionSequence = 0

/** Append one `[TOUR]` log line. */
function log(lines: string[], message: string): void {
  lines.push(`[TOUR] ${message}`)
}

/** Whether a child process has exited or been signaled. */
function processExited(proc: ChildProcess): boolean {
  return proc.exitCode !== null || proc.signalCode !== null
}

/** Read bytes from a file offset and decode UTF-8. */
function readFromOffset(path: string, offset: number): { text: string; bytes: number } {
  const fd = openSync(path, 'r')
  try {
    const chunks: Buffer[] = []
    const buffer = Buffer.alloc(65536)
    let position = offset
    let bytes = 0
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, position)
      if (read <= 0) break
      chunks.push(Buffer.from(buffer.subarray(0, read)))
      position += read
      bytes += read
    }
    return { text: Buffer.concat(chunks).toString('utf8'), bytes }
  } finally {
    closeSync(fd)
  }
}

/**
 * Wait until a log file gains a marker after an offset.
 * @param path - Log file path.
 * @param pos - Starting byte offset.
 * @param needle - Marker text.
 * @param timeout - Timeout in seconds.
 * @param proc - Optional simulator process that aborts the wait when exited.
 * @returns New text and next offset, or `[null, pos]` on timeout.
 */
export async function waitMarker(
  path: string,
  pos: number,
  needle: string,
  timeout: number,
  proc?: ChildProcess,
): Promise<[string | null, number]> {
  const end = Date.now() / 1000 + timeout
  while (Date.now() / 1000 < end) {
    let data = ''
    let bytes = 0
    try {
      const read = readFromOffset(path, pos)
      data = read.text
      bytes = read.bytes
    } catch (_error) {
      data = ''
      bytes = 0
    }
    if (data.includes(needle)) {
      let nextPos: number
      try {
        nextPos = statSync(path).size
      } catch (_error) {
        nextPos = pos + bytes
      }
      return [data, nextPos]
    }
    if (proc !== undefined && processExited(proc)) return [null, pos]
    await sleepMs(250)
  }
  return [null, pos]
}

/**
 * Atomically enqueue one unique manual injection command file.
 * @param manualDir - Simulator `sim/` directory.
 * @param text - Command text.
 * @param gapS - Optional pause after placement.
 */
export async function inject(manualDir: string, text: string, gapS = 0.0): Promise<void> {
  injectionSequence += 1
  const body = text.endsWith('\n') ? text : `${text}\n`
  const base = `manual_inj_${String(injectionSequence).padStart(6, '0')}.txt`
  const tmp = join(manualDir, `${base}.tmp`)
  const target = join(manualDir, base)
  writeFileSync(tmp, body, 'utf8')
  let placed = false
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      renameSync(tmp, target)
      placed = true
      break
    } catch (_error) {
      await sleepSeconds(0.35)
    }
  }
  if (!placed) renameSync(tmp, target)
  if (gapS) await sleepSeconds(gapS)
}

/** Run detect and diff engine scripts, returning deviations or an error line. */
function runDetectDiff(
  engine: string,
  specPath: string,
  dumpFile: string,
  detFile: string,
  devFile: string,
  tol: number,
): [Record<string, unknown> | null, string | null] {
  const uiDetect = join(engine, 'ui_pos_detect.py')
  const uiDiff = join(engine, 'ui_pos_diff.py')
  let result = runPythonScriptSync(uiDetect, [
    '--spec', specPath, '--dump', dumpFile, '--out', detFile,
  ])
  if (result.returncode !== 0) return [null, `detect 失败: ${result.stderr.slice(-200)}`]
  result = runPythonScriptSync(uiDiff, [
    '--spec', specPath, '--detected', detFile, '--tol', String(tol), '--out', devFile,
  ])
  if (result.returncode !== 0) return [null, `diff 失败: ${result.stderr.slice(-200)}`]
  try {
    const parsed: unknown = JSON.parse(readFileSync(devFile, 'utf8'))
    if (!isRecord(parsed)) return [null, 'deviations.json 解析失败: 非对象']
    return [parsed, null]
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return [null, `deviations.json 解析失败: ${message}`]
  }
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

/** Python `int(round(value))` conversion. */
function intRound(value: unknown): number {
  return Math.trunc(pyRound(Number(value), 0))
}

/** Build a GATE rect line from an element box. */
function rectLine(rect: Record<string, unknown>, colorIndex: number, id: string, tail = ''): string {
  const x = intRound(rect.x)
  const y = intRound(rect.y)
  const w = Math.max(intRound(rect.w), 2)
  const h = Math.max(intRound(rect.h), 2)
  return `R ${x} ${y} ${w} ${h} ${colorIndex} ${id}${tail ? ` ${tail}` : ''}`
}

/** Extract `[DUMP]` lines excluding BEGIN/END markers. */
function dumpLines(text: string): string[] {
  return pySplitLines(text)
    .filter(line => line.startsWith('[DUMP]') && !line.includes('BEGIN') && !line.includes('END'))
}

/** Annotate the currently displayed screen and write its GATE result file. */
async function annotateScreen(
  proc: ChildProcess,
  _proj: string,
  engine: string,
  screen: string,
  specPath: string,
  tol: number,
  manualCmd: string,
  dumpDir: string,
  simlog: string,
  gateFile: string,
  hold: number,
  idx: number,
  total: number,
  pos: number,
  logs: string[],
): Promise<[Record<string, unknown>, number]> {
  const uiDump = join(dumpDir, `tour_${screen}.dump.txt`)
  const detFile = join(dumpDir, `tour_${screen}.detected.json`)
  const devFile = join(dumpDir, `tour_${screen}.deviations.json`)
  const gateWsl = wslPath(gateFile)
  if (isFile(gateFile)) {
    try {
      unlinkSync(gateFile)
    } catch (_error) {
      // Ignore stale gate-file cleanup failures.
    }
  }
  const fail = (reason: string): [Record<string, unknown>, number] => [
    { screen, result: 'failed', reason, ok: 0, shifted: 0, missing: 0 },
    pos,
  ]
  let dumpOk = false
  let dev: Record<string, unknown> | null = null
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    await inject(manualCmd, `GATE msg DUMP 注入(${attempt}/2)...`, 0.1)
    await inject(manualCmd, 'DUMP')
    const [text, nextPos] = await waitMarker(simlog, pos, '[DUMP] END', 90, proc)
    if (text === null) return fail('DUMP 超时')
    pos = nextPos
    const lines = dumpLines(text)
    if (lines.length === 0) {
      await sleepSeconds(1.5)
      continue
    }
    writeFileSync(uiDump, `${lines.join('\n')}\n`, 'utf8')
    const [parsed, error] = runDetectDiff(engine, specPath, uiDump, detFile, devFile, tol)
    if (parsed !== null) {
      dev = parsed
      dumpOk = true
      break
    }
    log(logs, `(${idx}/${total}) ${screen}: 第${attempt}采 detect 失败 ${error ?? ''}`)
    await sleepSeconds(1.5)
  }
  if (!dumpOk || dev === null) return fail('detect 失败(重采后)')
  let items = Array.isArray(dev.deviations) ? dev.deviations.filter(isRecord) : []
  let [ok, sh, mi] = counts(items)
  log(logs, `(${idx}/${total}) ${screen}: 检测 OK=${ok} SHIFTED=${sh} MISSING=${mi}（共 ${items.length}）`)
  let recapRounds = 0
  const best = { items, ok, sh, mi, score: mi * 1000 + sh }
  while ((mi >= 1 || sh > 0) && recapRounds < 3) {
    recapRounds += 1
    await inject(manualCmd, `GATE msg 补采${recapRounds}: 等对象就绪...`, 0.1)
    await sleepSeconds(2.5)
    await inject(manualCmd, 'DUMP')
    const [text, nextPos] = await waitMarker(simlog, pos, '[DUMP] END', 90, proc)
    if (text === null) break
    pos = nextPos
    const lines2 = dumpLines(text)
    if (lines2.length === 0) break
    writeFileSync(uiDump, `${lines2.join('\n')}\n`, 'utf8')
    const [parsed, error] = runDetectDiff(engine, specPath, uiDump, detFile, devFile, tol)
    if (parsed === null) {
      void error
      break
    }
    items = Array.isArray(parsed.deviations) ? parsed.deviations.filter(isRecord) : []
    const nextCounts = counts(items)
    ok = nextCounts[0]
    sh = nextCounts[1]
    mi = nextCounts[2]
    log(logs, `(${idx}/${total}) ${screen}: 补采${recapRounds} OK=${ok} SHIFTED=${sh} MISSING=${mi}`)
    const score = mi * 1000 + sh
    if (score < best.score) {
      best.items = items
      best.ok = ok
      best.sh = sh
      best.mi = mi
      best.score = score
    }
    if (mi === 0 && sh === 0) break
  }
  items = best.items
  ok = best.ok
  sh = best.sh
  mi = best.mi
  const draw = items.filter(item => !item.optional)
  const nItems = Math.max(draw.length, 1)
  const gateLines = [`N ${nItems} ${screenCn(screen)} 屏${idx}/${total}`]
  let done = 0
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
    log(
      logs,
      `(${idx}/${total}) ${screen}: 判定 ${done}/${nItems}  ${tag.padEnd(2)} ${eid.padEnd(24)} `
        + `累计 OK=${ok} 偏移=${sh} 缺失=${mi}`,
    )
  }
  writeFileSync(gateFile, `${gateLines.join('\n')}\n`, 'utf8')
  let ackOk = false
  for (let send = 1; send <= 3; send += 1) {
    await inject(manualCmd, `GATE show ${gateWsl}`)
    const [text, nextPos] = await waitMarker(simlog, pos, '[MANUAL] GATE show', 40, proc)
    if (text !== null) {
      pos = nextPos
      ackOk = true
      break
    }
    log(logs, `(${idx}/${total}) ${screen}: GATE show 未消费（第${send}次发送）→ 重发`)
  }
  if (!ackOk) return fail('GATE show 未消费(3 次重发)')
  const [doneText, nextPos] = await waitMarker(simlog, pos, '[GATE] show done', 240, proc)
  if (doneText === null) return fail('GATE show 未完成（标注超时）')
  pos = nextPos
  await sleepSeconds(Math.min(hold, 3.0))
  await inject(manualCmd, 'GATE clear', 0.2)
  const result: Record<string, unknown> = {
    screen,
    result: sh === 0 && mi === 0 ? 'converged' : 'unconverged',
    ok,
    shifted: sh,
    missing: mi,
    total: items.length,
  }
  log(logs, `(${idx}/${total}) ${screen}: 巡览完成 → ${pyStr(result.result)} OK=${ok} SHIFTED=${sh} MISSING=${mi}`)
  return [result, pos]
}

/** Wait for a child process up to the timeout. */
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

/** Execute the single-window tour. */
async function runTour(
  proj: string,
  cfg: Record<string, unknown>,
  engine: string,
  screens: string[],
  hold: number,
  tol: number,
  manualCmdInput: string,
  dumpDir: string,
  simlog: string,
  releaseFlag: string,
  quitFlag: string,
  logs: string[],
): Promise<[number, Array<Record<string, unknown>>]> {
  const specsDir = resolvePath(
    proj,
    typeof cfg.specs_dir === 'string' ? cfg.specs_dir : 'project/posgate/specs',
  ) ?? join(proj, 'project/posgate/specs')
  const results: Array<Record<string, unknown>> = []
  const ordered = CHAIN.map(entry => entry.screen)
  const selected = new Set(screens)
  if (isFile(manualCmdInput)) {
    try {
      unlinkSync(manualCmdInput)
    } catch (_error) {
      // Ignore stale command file cleanup failures.
    }
  }
  writeFileSync(manualCmdInput, '', 'utf8')
  const manualCmd = join(proj, 'sim')
  const patterns = ['manual_inj_*.txt', 'manual_inj_*.tmp', 'manual_inject.txt', 'manual_inject.txt.tmp']
  if (isDir(manualCmd)) {
    let names: string[] = []
    try {
      names = readdirSync(manualCmd)
    } catch (_error) {
      names = []
    }
    for (const pattern of patterns) {
      const regex = new RegExp(`^${pattern.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)
      for (const name of names.filter(entry => regex.test(entry))) {
        try {
          unlinkSync(join(manualCmd, name))
        } catch (_error) {
          // Ignore cleanup failures for stale injection files.
        }
      }
    }
  }
  for (const path of [simlog, releaseFlag, quitFlag]) {
    if (isFile(path)) {
      try {
        unlinkSync(path)
      } catch (_error) {
        // Ignore stale marker cleanup failures.
      }
    }
  }
  for (const screen of ordered) {
    const gp = join(dumpDir, `tour_${screen}.gate`)
    if (isFile(gp)) {
      try {
        unlinkSync(gp)
      } catch (_error) {
        // Ignore stale gate file cleanup failures.
      }
    }
  }
  const simBin = join(proj, 'pc_sim', 'build_linux', 'pc_sim')
  if (!isFile(simBin)) {
    log(logs, `sim 缺失: ${simBin}`)
    return [2, results]
  }
  const inner = `cd ${wslPath(proj)} && UI_SDL_DRIVER=x11 SIM_GEAR=1 SIM_HOLD_SELFCHECK=1 `
    + `SIM_HOLD_RELEASE=${wslPath(releaseFlag)} SIM_TOUR_QUIT=${wslPath(quitFlag)} `
    + `exec stdbuf -oL -eL ${wslPath(simBin)} > ${wslPath(simlog)} 2>&1`
  log(logs, `启动连续巡览 sim（单窗口）：${pyRepr(ordered)}（标注 ${pyRepr([...selected].sort())}）…`)
  const proc = spawn('wsl', ['bash', '-lc', inner], { stdio: 'ignore' })
  const spawnError = await new Promise<Error | null>((resolvePromise) => {
    proc.once('spawn', () => { resolvePromise(null) })
    proc.once('error', (error) => { resolvePromise(error) })
  })
  if (spawnError !== null) {
    log(logs, `sim 启动失败: ${spawnError.message}`)
    return [2, results]
  }
  let pos = 0
  try {
    for (let chainIndex = 0; chainIndex < CHAIN.length; chainIndex += 1) {
      const entry = CHAIN[chainIndex]
      if (entry === undefined) continue
      const ci = chainIndex + 1
      const screen = entry.screen
      const sel = selected.has(screen)
      log(logs, `(${ci}/${CHAIN.length}) ${screen}: 推进页面状态…`)
      for (const [cmd, needle] of entry.steps) {
        if (cmd === '_freeze') {
          const [text, nextPos] = await waitMarker(simlog, pos, needle, 300, proc)
          if (text === null) {
            log(logs, `(${ci}/${CHAIN.length}) ${screen}: 冻结自检页超时/sim 退出 → 中止`)
            return [3, results]
          }
          pos = nextPos
          log(logs, `(${ci}/${CHAIN.length}) ${screen}: 自检页已冻结（仅开场一次）`)
          continue
        }
        if (cmd === '_release') {
          writeFileSync(releaseFlag, '', 'utf8')
          const [text, nextPos] = await waitMarker(simlog, pos, needle, 60, proc)
          if (text === null) {
            log(logs, `(${ci}/${CHAIN.length}) ${screen}: 放行超时/sim 退出 → 中止`)
            return [3, results]
          }
          pos = nextPos
          continue
        }
        await inject(manualCmd, cmd)
        const firstWait = await waitMarker(simlog, pos, needle, 90, proc)
        let text = firstWait[0]
        let nextPos = firstWait[1]
        if (text === null) {
          log(logs, `(${ci}/${CHAIN.length}) ${screen}: 导航 '${cmd}' 90s 未确认 → 重发一次`)
          await inject(manualCmd, cmd)
          const retryWait = await waitMarker(simlog, pos, needle, 90, proc)
          text = retryWait[0]
          nextPos = retryWait[1]
          if (text === null) {
            log(logs, `(${ci}/${CHAIN.length}) ${screen}: 导航 '${cmd}' 仍失败 → 中止`)
            return [3, results]
          }
        }
        pos = nextPos
      }
      await sleepSeconds(1.2)
      if (!sel) continue
      const specPath = join(specsDir, `${screen}.json`)
      if (!isFile(specPath)) {
        log(logs, `(${ci}/${CHAIN.length}) ${screen}: spec 缺失 ${specPath} → 跳过`)
        results.push({ screen, result: 'config_error', ok: 0, shifted: 0, missing: 0 })
        continue
      }
      const gateFile = join(dumpDir, `tour_${screen}.gate`)
      const firstAnnotate = await annotateScreen(
        proc,
        proj,
        engine,
        screen,
        specPath,
        tol,
        manualCmd,
        dumpDir,
        simlog,
        gateFile,
        hold,
        ci,
        CHAIN.length,
        pos,
        logs,
      )
      let screenResult = firstAnnotate[0]
      let nextPos = firstAnnotate[1]
      pos = nextPos
      results.push(screenResult)
      if (screenResult.result === 'failed') {
        log(logs, `(${ci}/${CHAIN.length}) ${screen}: 首次失败 → 单屏重试…`)
        await sleepSeconds(1.0)
        const retryAnnotate = await annotateScreen(
          proc,
          proj,
          engine,
          screen,
          specPath,
          tol,
          manualCmd,
          dumpDir,
          simlog,
          gateFile,
          hold,
          ci,
          CHAIN.length,
          pos,
          logs,
        )
        screenResult = retryAnnotate[0]
        nextPos = retryAnnotate[1]
        pos = nextPos
        if (screenResult.result !== 'failed') {
          results[results.length - 1] = screenResult
        } else {
          log(logs, `(${ci}/${CHAIN.length}) ${screen}: 重试仍失败（${pyStr(screenResult.reason)}）`)
        }
      }
    }
  } finally {
    try {
      await inject(manualCmd, 'GATE reset', 0.3)
    } catch (_error) {
      // Cleanup is best-effort.
    }
    try {
      writeFileSync(quitFlag, '', 'utf8')
    } catch (_error) {
      // Cleanup is best-effort.
    }
    const exited = await waitChild(proc, 30_000)
    if (!exited) {
      spawnSyncCapture('wsl', ['bash', '-lc', 'pkill -f pc_sim 2>/dev/null || true'])
      await waitChild(proc, 10_000)
    }
  }
  return [0, results]
}

/** Model-facing description of the single-window tour. */
export const description = 'Run the single-window continuous UI annotation tour: one sim '
  + 'boot with per-page navigation and GATE annotations.'

/** Operation parameters mirroring the original `pc_gate_tour.py` CLI flags. */
export const parameters = {
  projectRoot: {
    type: 'string',
    description: 'Project root; defaults to the nearest ancestor containing project/.',
  },
  screens: {
    type: 'array',
    items: { type: 'string' },
    description: 'Screens to annotate (state chain still runs in full).',
  },
  hold: {
    type: 'number',
    description: 'Hold seconds after each screen fills (default 3).',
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
 * Run the continuous tour through the skill tool contract.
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
  const tol = args.tol ?? pyInt(cfg.tol ?? 8, 8)
  const hold = args.hold ?? 3.0
  if (engine === null || screens.length === 0) {
    return {
      exitCode: 2,
      output: '[pc_gate_tour] config_error: engine 缺失或 pc_pos_gate.screens 为空',
    }
  }
  if (!screens.every(screen => cfgScreens.includes(screen))) {
    return {
      exitCode: 2,
      output: `[pc_gate_tour] config_error: --screens 含非 params 屏，须在 ${pyStr(cfg.screens)}`,
    }
  }
  const manualCmd = join(proj, 'sim', 'manual_cmd.txt')
  const dumpDir = join(proj, 'sim', 'ui-visualize')
  mkdirSync(dumpDir, { recursive: true })
  const simlog = join(dumpDir, 'tour.log')
  const releaseFlag = join(dumpDir, 'tour_release.flag')
  const quitFlag = join(dumpDir, 'tour_quit.flag')
  const logs: string[] = []
  log(
    logs,
    `连续巡览：单窗口 1 次开机（自检冻结标注）→ 逐屏切页标注 ${screens.length} 屏 `
      + `(hold=${pyFloatStr(hold)}s tol=±${tol}px)，完成自动关窗`,
  )
  const [, results] = await runTour(
    proj,
    cfg,
    engine,
    screens,
    hold,
    tol,
    manualCmd,
    dumpDir,
    simlog,
    releaseFlag,
    quitFlag,
    logs,
  )
  const converged = results.filter(item => item.result === 'converged')
  const summary = {
    total: results.length,
    converged: converged.length,
    ok: results.reduce((sum, item) => sum + (typeof item.ok === 'number' ? item.ok : 0), 0),
    shifted: results.reduce((sum, item) => sum + (typeof item.shifted === 'number' ? item.shifted : 0), 0),
    missing: results.reduce((sum, item) => sum + (typeof item.missing === 'number' ? item.missing : 0), 0),
  }
  const out: Record<string, unknown> = {
    group: 'U',
    mode: 'tour',
    screens: results,
    result: results.length > 0 && converged.length === results.length
      ? 'passed'
      : (results.length > 0 ? 'failed' : 'aborted'),
    summary,
  }
  const stdoutLine = args.json
    ? pyJsonDumps(out, { ensureAscii: false, indent: 2 })
    : `[pc_gate_tour] ${pyStr(out.result)} — `
      + `${summary.converged}/${summary.total} 屏全绿`
      + `（OK=${summary.ok} SHIFTED=${summary.shifted} MISSING=${summary.missing}）`
  return { exitCode: 0, output: [...logs, stdoutLine].join('\n'), data: out }
}
