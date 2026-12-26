/**
 * Plan-dispatch preparation: select pending planned modules into a concurrency
 * window, stamp worker timing rows, render worker prompts with longest-anchor
 * substitution, and record invocation hashes.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/coding-plan/dispatch-sliding-window
 */

import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, normalize, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { currentBatch } from '../../core/coding-batch.ts'
import { isFile, pyStr, pyTruthy, readIndex } from '../../core/plan-io.ts'
import type { YamlRecord } from '../../core/plan-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Required anchors every worker prompt template must contain. */
export const ANCHORS = [
  '{module_id}', '{module_name}', '{baseline_action}', '{epoch}',
  '{spawn_dir}', '{shared_worker_prompt}', '{shared_coding_rules}',
] as const

const SENTINEL_START = '\x00R:'
const SENTINEL_END = ':R\x00'

/** Normalize a path to forward slashes for display and hashing inputs. */
function posixPath(path: string): string {
  return normalize(path).replaceAll('\\', '/')
}

/** Format a string list like Python's list repr. */
function pyListRepr(items: readonly string[]): string {
  return `[${items.map(item => `'${item.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`).join(', ')}]`
}

/**
 * Mechanically substitute anchors, longest first, through opaque sentinels so
 * values containing other anchor literals never get substituted twice.
 * @param text - template text.
 * @param pairs - anchor to replacement value.
 * @returns rendered text and occurrence counts per found anchor.
 */
export function renderTemplate(
  text: string,
  pairs: Record<string, string>,
): { rendered: string; counts: Record<string, number> } {
  const order = Object.keys(pairs).sort((left, right) => right.length - left.length)
  let carried = text
  const counts: Record<string, number> = {}
  order.forEach((anchor, rank) => {
    const found = carried.split(anchor).length - 1
    if (found > 0) counts[anchor] = found
    carried = carried.split(anchor).join(`${SENTINEL_START}${rank}${SENTINEL_END}`)
  })
  order.forEach((anchor, rank) => {
    carried = carried.split(`${SENTINEL_START}${rank}${SENTINEL_END}`).join(pairs[anchor] ?? '')
  })
  return { rendered: carried, counts }
}

/** Convert a JSON scalar to Python `int()` semantics. */
function pyInt(value: unknown): number {
  if (typeof value === 'number') return Math.trunc(value)
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^[+-]?\d+$/.test(trimmed)) {
      throw new Error(`invalid literal for int() with base 10: ${JSON.stringify(value)}`)
    }
    return Number.parseInt(trimmed, 10)
  }
  throw new Error(`int() argument must be a string or a real number, not ${JSON.stringify(value)}`)
}

/** Read the latest recorded worker start timestamp for a module. */
function lastStartTs(timeoutsFile: string, moduleId: string): number {
  if (!isFile(timeoutsFile)) return 0
  let last = 0
  for (const line of readFileSync(timeoutsFile, 'utf8').split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/)) {
    if (line.trim() === '') continue
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch (_error) {
      // Malformed JSONL rows are skipped.
      continue
    }
    if (typeof row !== 'object' || row === null || Array.isArray(row)) continue
    const record = row as Record<string, unknown>
    if (pyStr(pyTruthy(record.module_id) ? record.module_id : '') !== moduleId) continue
    const raw = pyTruthy(record.start_ts) ? record.start_ts : 0
    last = pyInt(raw)
  }
  return last
}

/** Append one compact JSON line, creating the parent directory when needed. */
function jsonlAppend(path: string, row: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${JSON.stringify(row)}\n`, 'utf8')
}

/** Model-facing description of the plan-dispatch preparation step. */
export const description = 'Prepare a sliding window of pending planned modules: render plan-worker '
  + 'prompts with LD-018 anchor substitution, stamp worker timing rows, and record invocation hashes.'

/** Operation parameters mirroring the original `dispatch-sliding-window.py` CLI flags. */
export const parameters = {
  codingBatch: {
    type: 'string',
    required: true,
    description: 'coding_batch.py copy path (accepted for CLI parity; the shared module is used).',
  },
  tasksRoot: {
    type: 'string',
    required: true,
    description: 'Batch root (project/tasks).',
  },
  planIo: {
    type: 'string',
    required: true,
    description: 'plan_io.py copy path (accepted for CLI parity; the shared module is used).',
  },
  promptTemplate: {
    type: 'string',
    required: true,
    description: 'Worker role prompt template (spawn-prompt.md).',
  },
  planWorkerPrompt: {
    type: 'string',
    required: true,
    description: 'Value substituted for {shared_worker_prompt}.',
  },
  codingGuide: {
    type: 'string',
    required: true,
    description: 'Value substituted for {shared_coding_rules}.',
  },
  dispatchRoot: {
    type: 'string',
    required: true,
    description: 'Directory receiving rendered prompt files.',
  },
  invocationsRoot: {
    type: 'string',
    required: true,
    description: 'Directory receiving invocation records and timing rows.',
  },
  concurrency: {
    type: 'integer',
    required: true,
    description: 'Sliding-window slot count.',
  },
  inlineThresholdKb: {
    type: 'integer',
    required: true,
    description: 'Maximum rendered prompt size in KiB to allow the inline channel.',
  },
  moduleId: {
    type: 'array',
    items: { type: 'string' },
    description: 'Only prepare the listed module ids; may be repeated.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Prepare the dispatch window, prompts, and invocation records.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const result: Record<string, unknown> = {
    ok: false,
    batch: '',
    bdir: '',
    spawn_dir: '',
    pending_total: 0,
    window: 0,
    channel: 'spawn-file',
    prompts: [],
    issues: [],
  }
  const issues = result.issues as string[]
  const prompts = result.prompts as Array<Record<string, unknown>>
  const emit = (exitCode: number): ScriptResult => ({
    exitCode,
    output: JSON.stringify(result, null, 2),
    data: result,
  })

  const tasksRoot = args.tasksRoot.replace(/\/+$/, '')
  let batch: string
  try {
    batch = currentBatch(ctx.cwd)
  } catch (error) {
    issues.push(`批次反查失败：${error instanceof Error ? error.message : String(error)}（先完成 contract-slice 生成批次 INDEX）`)
    return emit(2)
  }
  if (!batch) {
    issues.push('无当前批次（coding_batch current-batch 为空）——先完成 contract-slice')
    return emit(2)
  }

  const bdir = `${tasksRoot}/coding-${batch}`
  const bdirAbs = resolve(ctx.cwd, bdir)
  const indexAbs = join(bdirAbs, 'coding-plan-index.md')
  const spawnAbs = join(bdirAbs, 'plan', '.spawn')
  const spawnDisplay = posixPath(`${bdir}/plan/.spawn`)
  result.batch = batch
  result.bdir = bdir
  result.spawn_dir = spawnDisplay
  if (!isFile(indexAbs)) {
    issues.push(`INDEX 缺失：${posixPath(`${bdir}/coding-plan-index.md`)}——本步前置（contract-slice 产物）不齐`)
    return emit(2)
  }

  let modules: YamlRecord[]
  try {
    const indexData = readIndex(indexAbs)
    const rawModules = indexData.modules
    modules = Array.isArray(rawModules)
      ? rawModules.filter((item): item is YamlRecord => typeof item === 'object' && item !== null && !Array.isArray(item))
      : []
  } catch (error) {
    issues.push(`INDEX 读取失败：${error instanceof Error ? error.message : String(error)}`)
    return emit(1)
  }

  const requested = new Set((args.moduleId ?? []).map(id => id.toUpperCase()))
  const pending: YamlRecord[] = []
  for (const row of modules) {
    const mid = pyStr(pyTruthy(row.module_id) ? row.module_id : '')
    if (!mid || (requested.size > 0 && !requested.has(mid.toUpperCase()))) continue
    if (pyStr(pyTruthy(row.status) ? row.status : '') !== 'planned') continue
    const planFile = pyStr(pyTruthy(row.plan_file) ? row.plan_file : '')
    if (planFile && isFile(resolve(ctx.cwd, planFile))) continue
    if (isFile(join(spawnAbs, `${mid}.decision.json`))) continue
    pending.push(row)
  }
  pending.sort((left, right) => {
    const leftRank = pyStr(pyTruthy(left.baseline_action_arch) ? left.baseline_action_arch : '') === 'new' ? 0 : 1
    const rightRank = pyStr(pyTruthy(right.baseline_action_arch) ? right.baseline_action_arch : '') === 'new' ? 0 : 1
    if (leftRank !== rightRank) return leftRank - rightRank
    const a = pyStr(pyTruthy(left.module_id) ? left.module_id : '')
    const b = pyStr(pyTruthy(right.module_id) ? right.module_id : '')
    return a < b ? -1 : a > b ? 1 : 0
  })
  result.pending_total = pending.length
  const window = requested.size > 0 ? pending : pending.slice(0, Math.max(1, args.concurrency))
  result.window = window.length
  result.concurrency = args.concurrency

  const templateAbs = resolve(ctx.cwd, args.promptTemplate)
  if (!isFile(templateAbs)) {
    issues.push(`role prompt 模板缺失：${posixPath(args.promptTemplate)}`)
    return emit(1)
  }
  const templateText = readFileSync(templateAbs, 'utf8')
  const templateDisplay = posixPath(args.promptTemplate)

  const dispatchRootAbs = resolve(ctx.cwd, args.dispatchRoot)
  const invocationsRootAbs = resolve(ctx.cwd, args.invocationsRoot)
  const dispatchRootDisplay = args.dispatchRoot
  const timeoutsFile = join(invocationsRootAbs, 'worker_timeouts.jsonl')
  const runtimeFile = join(invocationsRootAbs, 'worker_runtime.jsonl')

  try {
    for (const row of window) {
      const mid = pyStr(pyTruthy(row.module_id) ? row.module_id : '')
      const paramsFile = join(spawnAbs, `${mid}.params.json`)
      let params: YamlRecord = {}
      if (isFile(paramsFile)) {
        try {
          const parsed: unknown = JSON.parse(readFileSync(paramsFile, 'utf8'))
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            params = parsed as YamlRecord
          }
        } catch (_error) {
          // Unparseable params degrade to an empty mapping, matching the original.
          params = {}
        }
      }
      const moduleNameRaw = pyTruthy(params.module_name)
        ? params.module_name
        : (pyTruthy(row.module_name) ? row.module_name : mid)
      const moduleName = pyStr(moduleNameRaw)
      const baselineRaw = pyTruthy(params.baseline_action)
        ? params.baseline_action
        : (pyTruthy(row.baseline_action_arch) ? row.baseline_action_arch : '')
      const baselineAction = pyStr(baselineRaw)

      let epoch = lastStartTs(timeoutsFile, mid)
      if (epoch === 0) {
        epoch = Math.floor(Date.now() / 1000)
        jsonlAppend(timeoutsFile, { module_id: mid, start_ts: epoch })
        jsonlAppend(runtimeFile, {
          module_id: mid,
          worker_kind: 'plan',
          start_ts: epoch,
          status: 'spawning',
        })
      }

      const implicitSrsRaw = pyTruthy(params.implicit_swr_srs_file) ? params.implicit_swr_srs_file : ''
      const pairs: Record<string, string> = {
        '{module_id}': mid,
        '{module_name}': moduleName,
        '{baseline_action}': baselineAction,
        '{epoch}': String(epoch),
        '{spawn_dir}': spawnDisplay,
        '{shared_worker_prompt}': args.planWorkerPrompt,
        '{shared_coding_rules}': args.codingGuide,
        '{implicit_swr_srs}': pyStr(implicitSrsRaw),
      }
      const { rendered, counts } = renderTemplate(templateText, pairs)
      const missing = ANCHORS.filter(anchor => (counts[anchor] ?? 0) === 0)
      if (missing.length > 0) {
        issues.push(`${mid} 必需锚点缺失：${pyListRepr(missing)}（模板不含该锚点，拒绝带残留派发）`)
        return emit(3)
      }

      const promptFileAbs = join(dispatchRootAbs, `plan-worker-${mid}.md`)
      mkdirSync(dirname(promptFileAbs), { recursive: true })
      writeFileSync(promptFileAbs, rendered, 'utf8')
      const blob = Buffer.from(rendered, 'utf8')
      const promptSha256 = createHash('sha256').update(blob).digest('hex')
      const promptFileRel = posixPath(join(dispatchRootDisplay, `plan-worker-${mid}.md`))

      let attempt = 1
      const invFile = join(invocationsRootAbs, `${mid}.invocation.json`)
      if (isFile(invFile)) {
        try {
          const parsed: unknown = JSON.parse(readFileSync(invFile, 'utf8'))
          if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            const record = parsed as Record<string, unknown>
            const rawAttempt = pyTruthy(record.attempt) ? record.attempt : 0
            attempt = pyInt(rawAttempt) + 1
          }
        } catch (_error) {
          // Malformed invocation records restart at attempt 1.
          attempt = 1
        }
      }
      mkdirSync(dirname(invFile), { recursive: true })
      writeFileSync(invFile, JSON.stringify({
        module_id: mid,
        worker_kind: 'plan',
        status: 'pending',
        attempt,
        prompt_template: templateDisplay,
        prompt_file: promptFileRel,
        prompt_sha256: promptSha256,
        prompt_bytes: blob.length,
        epoch,
        run_parameters: {
          module_id: mid,
          module_name: moduleName,
          baseline_action: baselineAction,
          spawn_dir: spawnDisplay,
        },
        output_contract: 'decision.json + YAML 摘要（状态词/计数/产物路径）',
        rendered_at: Math.floor(Date.now() / 1000),
      }, null, 2), 'utf8')

      prompts.push({
        module_id: mid,
        module_name: moduleName,
        baseline_action: baselineAction,
        epoch,
        prompt_file: promptFileRel,
        prompt_sha256: promptSha256,
        prompt_bytes: blob.length,
      })
    }
  } catch (error) {
    issues.push(`dispatch 失败：${error instanceof Error ? error.message : String(error)}`)
    return emit(1)
  }

  const inlineOk = prompts.length > 0
    && prompts.length <= 1
    && prompts.every((prompt) => {
      const bytes = prompt.prompt_bytes
      return typeof bytes === 'number' && bytes <= args.inlineThresholdKb * 1024
    })
  result.channel = inlineOk ? 'inline' : 'spawn-file'
  result.ok = true
  if (prompts.length === 0) {
    issues.push('本窗口无待派模块（pending 空或已全部收口）——若 INDEX 仍留 pending，检查 plan_file 指针')
  }
  return emit(0)
}
