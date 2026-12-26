/**
 * Render the next step body for a YXSpec skill from its persisted cursor.
 * @module @deepseek-ai/dsh-yxspec-skill-runtime/src/protocol/inject
 */

import {
  appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  realpathSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { STEP_FLOWS } from './flows.ts'
import type { StepFlow } from './flows.ts'
import { isDirectory, isFile, stageDir } from './shared.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

interface OpenStep {
  seq: number
  node: string
  ts_ms: number
}

interface CursorMeta {
  run?: string
  run_start_ms?: number
  open?: OpenStep | null
}

/** Model-facing description of the skill step dispenser. */
export const description = 'Dispense the current or next step body of a YXSpec skill, '
  + 'maintaining its cursor and run telemetry under project/traceability/<stage>/.'

/** Operation parameters mirroring the generated `inject.py` CLI flags. */
export const parameters = {
  skill: {
    type: 'string',
    required: true,
    description: 'Skill name whose step flow to dispense (for example yxspec-swe-arch).',
  },
  stage: {
    type: 'string',
    description: 'Optional stage assertion; fails when it does not match the skill flow.',
  },
  stateFile: {
    type: 'string',
    description: 'Optional cursor file override; defaults to project/traceability/<stage>/cursor.',
  },
  reset: {
    type: 'boolean',
    description: 'Reset the cursor and start a fresh run. Mutually exclusive with next and goto.',
  },
  next: {
    type: 'boolean',
    description: 'Advance to the next step. Mutually exclusive with reset and goto.',
  },
  goto: {
    type: 'string',
    description: 'Jump to the named step. Mutually exclusive with reset and next.',
  },
  skillRoot: {
    type: 'string',
    description: 'Optional skill package root override; defaults to discovery from the workspace.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Local millisecond-precision ISO timestamp. */
function nowIsoMs(): string {
  const d = new Date()
  const pad = (n: number, width = 2): string => String(n).padStart(width, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    + `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    + `.${pad(d.getMilliseconds(), 3)}`
}

/** Run stamp matching Python's `%Y%m%d-%H%M%S`. */
function runStamp(date: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/**
 * Locate the skill package root for a skill name.
 * @param skill - skill name.
 * @param explicit - explicit root override, or undefined.
 * @param cwd - workspace working directory.
 * @returns the absolute skill directory, if found.
 */
function findSkillRoot(skill: string, explicit: string | undefined, cwd: string): string | undefined {
  const candidates: string[] = []
  if (explicit !== undefined && explicit.length > 0) candidates.push(resolve(cwd, explicit))
  let current = resolve(cwd)
  for (;;) {
    candidates.push(join(current, '.agents', 'skills', skill))
    candidates.push(join(current, '.claude', 'skills', skill))
    for (const group of ['yxspec', 'coding', 'common', 'ui-ue']) {
      candidates.push(join(current, 'yxspec-skills', group, skill))
    }
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  for (const candidate of candidates) {
    if (isDirectory(candidate) && isFile(join(candidate, 'SKILL.md'))) return candidate
  }
  return undefined
}

/**
 * Resolve the step body file inside the skill package.
 * @param root - skill package root.
 * @param flow - step flow.
 * @param node - step node name.
 * @param suffix - configured body suffix.
 * @returns the first existing body path, or undefined.
 */
function bodyPath(root: string, flow: StepFlow, node: string, suffix: string): string | undefined {
  const candidates = [
    join(root, 'steps', suffix),
    join(root, 'steps', `${node}.md`),
    join(root, 'steps', node, 'SKILL.md'),
    join(root, flow.cellDir, node, suffix),
  ]
  return candidates.find(candidate => isFile(candidate))
}

/** Ensure the skill asset directories are linked into the workspace mounts area. */
function ensureMountLinks(root: string, workspace: string): void {
  const mounts = join(workspace, 'project', 'traceability', 'mounts')
  for (const name of ['scripts', 'templates', 'assets', 'references', 'prompts', 'rules', 'host']) {
    const source = join(root, name)
    if (!isDirectory(source)) continue
    const target = join(mounts, name)
    try {
      const want = realpathSync(source)
      if (existsSync(target) || isLink(target)) {
        const targetIsLink = lstatSync(target).isSymbolicLink()
        if (!targetIsLink) {
          process.stderr.write(`[junction] ${target} 是真实文件/目录，跳过自动指向（请人工处理）\n`)
          continue
        }
        if (realpathSync(target) === want) continue
        try {
          unlinkSync(target)
        } catch (_error) {
          // Windows junctions are removed as empty directories when unlink fails.
          rmdirSync(target)
        }
      }
      mkdirSync(dirname(target), { recursive: true })
      symlinkSync(source, target, process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      process.stderr.write(`[junction] ${target} -> ${source} 指向失败（只警告不阻断）: ${String(error)}\n`)
    }
  }
}

/** Whether a path is a dangling symlink. */
function isLink(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (_error) {
    // Missing path is not a link.
    return false
  }
}

interface RunState {
  readonly root: string
  readonly flow: StepFlow
  readonly workspace: string
  readonly cursorPath: string
  readonly lines: string[]
}

/** Stage root directory for the skill's stage. */
function stageRoot(state: RunState): string {
  return stageDir(state.workspace, state.flow.stage)
}

/** Create a fresh run directory and return its id. */
function newRunDir(state: RunState): string {
  const root = join(stageRoot(state), 'runs')
  mkdirSync(root, { recursive: true })
  let rid = `RUN-${runStamp()}`
  let suffix = 2
  while (existsSync(join(root, rid))) {
    rid = `RUN-${runStamp()}-${suffix}`
    suffix += 1
  }
  mkdirSync(join(root, rid), { recursive: true })
  return rid
}

/** Current or new run id following the script's fresh-directory rule. */
function currentRunId(state: RunState, createNew = false): string {
  const root = join(stageRoot(state), 'runs')
  let latest: string | undefined
  if (isDirectory(root)) {
    const candidates = readdirSync(root).filter(name => name.startsWith('RUN-') && isDirectory(join(root, name))).sort()
    latest = candidates.at(-1)
  }
  if (latest !== undefined) {
    if (!createNew) return latest
    if (!existsSync(join(root, latest, 'trace.jsonl'))) return latest
  }
  return newRunDir(state)
}

/** Run directory for a given run id. */
function runDir(state: RunState, runId: string): string {
  const dir = join(stageRoot(state), 'runs', runId)
  mkdirSync(dir, { recursive: true })
  return dir
}

/** Append a telemetry record; failures only warn. */
function trace(state: RunState, record: Record<string, unknown>): void {
  try {
    const d = runDir(state, currentRunId(state))
    appendFileSync(join(d, 'trace.jsonl'), `${JSON.stringify({ ts: nowIsoMs(), ...record })}\n`, 'utf8')
  } catch (error) {
    process.stderr.write(`[trace] 写入失败（不影响发纸）: ${String(error)}\n`)
  }
}

/** Sibling metadata path for the cursor. */
function metaPath(state: RunState): string {
  const base = state.cursorPath.split(/[\\/]/).at(-1) ?? 'cursor'
  return join(dirname(state.cursorPath), `${base}.meta`)
}

/** Load cursor metadata, treating unreadable files as empty. */
function loadMeta(state: RunState): CursorMeta {
  try {
    const parsed: unknown = JSON.parse(readFileSync(metaPath(state), 'utf8'))
    return typeof parsed === 'object' && parsed !== null ? parsed as CursorMeta : {}
  } catch (_error) {
    // Missing or malformed metadata starts empty.
    return {}
  }
}

/** Persist cursor metadata; failures are non-fatal. */
function saveMeta(state: RunState, meta: CursorMeta): void {
  try {
    mkdirSync(dirname(metaPath(state)), { recursive: true })
    writeFileSync(metaPath(state), JSON.stringify(meta), 'utf8')
  } catch (_error) {
    // Metadata persistence is best-effort and never blocks step dispensing.
    void _error
  }
}

/** Read the cursor text, or undefined when absent/empty. */
function readCursor(state: RunState): string | undefined {
  try {
    const value = readFileSync(state.cursorPath, 'utf8').trim()
    return value.length > 0 ? value : undefined
  } catch (_error) {
    return undefined
  }
}

/** Write the cursor text, creating parent directories. */
function writeCursor(state: RunState, name: string): void {
  mkdirSync(dirname(state.cursorPath), { recursive: true })
  writeFileSync(state.cursorPath, name, 'utf8')
}

/** Render one step body to the output lines. */
function emit(state: RunState, root: string, index: number, name: string, suffix: string): number {
  const path = bodyPath(root, state.flow, name, suffix)
  if (path === undefined) {
    const hint = '包体缺正文（steps/），请重新打包'
    state.lines.push(`=== MISSING: ${name} 正文缺存（${hint}）: ${join(root, 'steps', suffix)} ===`)
    return 2
  }
  state.lines.push(`=== STEP ${index}: ${name} ===`)
  state.lines.push(readFileSync(path, 'utf8'))
  return 0
}

/** Drive the cursor state machine for one tool invocation. */
function runFlow(
  root: string,
  workspace: string,
  stateFile: string | undefined,
  reset: boolean,
  next: boolean,
  goto: string | undefined,
  flow: StepFlow,
): ScriptResult {
  const stage = stageDir(workspace, flow.stage)
  const cursorPath = stateFile !== undefined && stateFile.length > 0
    ? (stateFile.startsWith('/') || /^[A-Za-z]:[\\/]/.test(stateFile) ? stateFile : resolve(workspace, stateFile))
    : join(stage, 'cursor')
  const state: RunState = { root, flow, workspace, cursorPath, lines: [] }
  const names = new Map(flow.steps.map(([node], index) => [node, index]))
  const current = readCursor(state)
  const meta = loadMeta(state)

  const closeOpen = (): void => {
    const open = meta.open
    if (open !== undefined && open !== null) {
      trace(state, {
        event: 'step_close',
        run: meta.run ?? 'unknown',
        seq: open.seq,
        node: open.node,
        duration_ms: Date.now() - open.ts_ms,
      })
      meta.open = null
    }
  }
  const openStep = (index: number, name: string): void => {
    const path = bodyPath(root, flow, name, flow.steps[index]?.[1] ?? '')
    const skillPath = path === undefined ? '' : relative(root, path).split('\\').join('/')
    trace(state, { event: 'step_open', run: meta.run ?? 'unknown', seq: index, node: name, skill: skillPath })
    meta.open = { seq: index, node: name, ts_ms: Date.now() }
    saveMeta(state, meta)
  }

  let target: number
  if (reset) {
    const rid = currentRunId(state, true)
    meta.run = rid
    meta.run_start_ms = Date.now()
    meta.open = null
    trace(state, { event: 'run_start', run: rid, stage: flow.stage, steps: flow.steps.length })
    saveMeta(state, meta)
    target = 0
  } else if (goto !== undefined) {
    const found = names.get(goto)
    if (found === undefined) {
      state.lines.push('=== HALT ===', `  ✘ 跳转目标未在 flow 中: '${goto}'（${flow.stage}）`)
      return { exitCode: 1, output: state.lines.join('\n') }
    }
    closeOpen()
    target = found
  } else if (current === 'DONE') {
    state.lines.push('=== DONE ===', `flow 完成：${flow.stage} 全部 step 已发放（共 ${flow.steps.length}）。`)
    return { exitCode: 0, output: state.lines.join('\n') }
  } else {
    const curIdx = current !== undefined ? names.get(current) : undefined
    if (current !== undefined && curIdx === undefined) {
      state.lines.push('=== 重置 ===')
      target = 0
    } else if (next || curIdx === undefined) {
      target = curIdx !== undefined ? curIdx + 1 : 0
    } else {
      target = curIdx
    }
  }

  if (target >= flow.steps.length) {
    closeOpen()
    trace(state, {
      event: 'run_end',
      run: meta.run ?? 'unknown',
      total_ms: meta.run_start_ms !== undefined ? Date.now() - meta.run_start_ms : null,
      status: 'done',
    })
    saveMeta(state, meta)
    state.lines.push('=== DONE ===', `flow 完成：${flow.stage} 全部 step 已发放（共 ${flow.steps.length}）。`)
    writeCursor(state, 'DONE')
    return { exitCode: 0, output: state.lines.join('\n') }
  }
  const step = flow.steps[target]
  if (step === undefined) return { exitCode: 2, output: state.lines.join('\n') }
  const replay = !reset && current !== undefined && names.get(current) === target
  if (!replay) closeOpen()
  const rc = emit(state, root, target, step[0], step[1])
  if (rc === 0) {
    writeCursor(state, step[0])
    if (!replay) openStep(target, step[0])
  } else {
    trace(state, { event: 'emit_failed', run: meta.run ?? 'unknown', target: step[0] })
  }
  saveMeta(state, meta)
  return { exitCode: rc, output: state.lines.join('\n') }
}

/**
 * Run the skill step dispenser.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and the step body or diagnostic.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const flow = STEP_FLOWS[args.skill]
  if (flow === undefined) {
    return { exitCode: 1, output: `未找到 skill flow: ${args.skill}` }
  }
  if (args.stage !== undefined && args.stage.length > 0 && args.stage !== flow.stage) {
    return {
      exitCode: 1,
      output: `=== HALT ===\n  ✘ --stage '${args.stage}' 与本注入脚本固化的 '${flow.stage}' 不符（调错 stage 的 inject）`,
    }
  }
  const modes = [
    args.reset === true,
    args.next === true,
    args.goto !== undefined && args.goto.length > 0,
  ].filter(Boolean).length
  if (modes > 1) {
    return { exitCode: 1, output: '=== HALT ===\n  ✘ reset / next / goto 互斥，只能指定一个' }
  }
  const workspace = resolve(ctx.cwd)
  const root = findSkillRoot(args.skill, args.skillRoot, workspace)
  if (root === undefined) {
    return { exitCode: 1, output: `未找到 skill 目录: ${args.skill}` }
  }
  ensureMountLinks(root, workspace)
  return runFlow(root, workspace, args.stateFile, args.reset === true, args.next === true, args.goto, flow)
}
