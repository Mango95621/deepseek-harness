/**
 * Generate the `ASW_RTE.h` contract stub from rte_contract.json, preserving
 * generated versions, supporting a non-destructive finalize marker, and
 * backing up before `--force` overwrites.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/mbd-dev/gen-rte-stub
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { atomicWriteText } from '../../core/atomic-write.ts'
import { isFile, isRecord, pyJsonDumps, splitLines } from './cli-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Marker text identifying the generated stub header. */
export const STUB_MARK = 'GENERATED-STUB'
/** Marker text identifying a finalized generated header. */
export const FINALIZED_MARK = 'FINALIZED-GENERATED'
/** Contract header filename. */
export const HEADER_NAME = 'ASW_RTE.h'
/** Required rtwtypes include name. */
export const RTW_TYPES_INCLUDE = 'rtwtypes.h'

const STUB_LINE_RE = new RegExp(`^[ \\t]*/\\*\\s*${STUB_MARK}\\s*:`, 'm')
const FINAL_LINE_RE = new RegExp(`^[ \\t]*/\\*\\s*${FINALIZED_MARK}\\s*:`, 'm')

const CTYPE_MAP: Readonly<Record<string, string>> = {
  boolean: 'boolean_T',
  boolean_T: 'boolean_T',
  bool: 'boolean_T',
  uint8: 'uint8_T',
  uint8_T: 'uint8_T',
  uint8_t: 'uint8_T',
  uint16: 'uint16_T',
  uint16_T: 'uint16_T',
  uint16_t: 'uint16_T',
  uint32: 'uint32_T',
  uint32_T: 'uint32_T',
  uint32_t: 'uint32_T',
  uint64: 'uint64_T',
  uint64_T: 'uint64_T',
  uint64_t: 'uint64_T',
  int8: 'int8_T',
  int8_T: 'int8_T',
  int8_t: 'int8_T',
  int16: 'int16_T',
  int16_T: 'int16_T',
  int16_t: 'int16_T',
  int32: 'int32_T',
  int32_T: 'int32_T',
  int32_t: 'int32_T',
  int64: 'int64_T',
  int64_T: 'int64_T',
  int64_t: 'int64_T',
  real32: 'real32_T',
  real32_T: 'real32_T',
  float: 'real32_T',
  real: 'real_T',
  real_T: 'real_T',
  double: 'real_T',
}

/** One generated RTE signal. */
export interface RteStubSignal {
  /** Signal symbol name. */
  name: string
  /** ERT-style C type. */
  ctype: string
  /** Dimension descriptors. */
  dims: unknown
}

/** One generated RTE task. */
export interface RteStubTask {
  /** Task period in milliseconds. */
  period_ms: unknown
}

/** One generated RTE module entry. */
export interface RteStubModule {
  /** Module name. */
  module: string
  /** Module signals. */
  signals: RteStubSignal[]
  /** Module tasks. */
  tasks: RteStubTask[]
}

/**
 * Whether file text should be treated as a generated version that regular runs
 * must not overwrite.
 * @param text - existing header text.
 * @returns true for a generated version.
 */
export function isGeneratedVersion(text: string): boolean {
  if (FINAL_LINE_RE.test(text)) return true
  return text.includes('RTW_HEADER_') && !STUB_LINE_RE.test(text)
}

/** Build a C include-guard fragment. */
function guard(fname: string): string {
  return `${fname.replace(/\W/g, '_')}_`
}

/** Map a contract ctype to an ERT ctype. */
function ctype(raw: unknown): string {
  const text = String(raw)
  return CTYPE_MAP[text] ?? text
}

/** Render dimension suffixes. */
function dims(value: unknown): string {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return ''
  if (Array.isArray(value)) {
    if (value.length === 0) return ''
    return value.map(item => `[${String(item)}]`).join('')
  }
  return `[${String(value)}]`
}

/**
 * Parse rte_contract.json into a tolerant module list.
 * @param jsonText - contract JSON text.
 * @returns module entries.
 */
export function parseRteContract(jsonText: string): RteStubModule[] {
  const parsed: unknown = JSON.parse(jsonText)
  if (!isRecord(parsed)) throw new Error('rte_contract.json 缺 modules 列表')
  const mods = parsed.modules
  if (!Array.isArray(mods)) throw new Error('rte_contract.json 缺 modules 列表')
  const out: RteStubModule[] = []
  for (const rawModule of mods) {
    if (!isRecord(rawModule) || !rawModule.module) continue
    const signals: RteStubSignal[] = []
    for (const rawSignal of Array.isArray(rawModule.signals) ? rawModule.signals : []) {
      if (!isRecord(rawSignal) || !rawSignal.name) continue
      signals.push({
        name: String(rawSignal.name),
        ctype: ctype(rawSignal.ctype || 'boolean_T'),
        dims: rawSignal.dims || [],
      })
    }
    const tasks: RteStubTask[] = []
    for (const rawTask of Array.isArray(rawModule.tasks) ? rawModule.tasks : []) {
      if (!rawTask) continue
      tasks.push({ period_ms: isRecord(rawTask) ? rawTask.period_ms : rawTask })
    }
    out.push({ module: String(rawModule.module), signals, tasks })
  }
  return out
}

/** Code-point lexicographic comparison like Python string ordering. */
function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** Compare comparable period values. */
function comparePeriod(left: unknown, right: unknown): number {
  if (typeof left === 'number' && typeof right === 'number') return left - right
  return compareText(String(left), String(right))
}

/**
 * Render the ASW_RTE.h stub header for the module list.
 * @param modules - parsed module list.
 * @param specId - optional spec id comment.
 * @returns rendered header text.
 */
export function renderRteHeader(modules: readonly RteStubModule[], specId = ''): string {
  const lines: string[] = []
  lines.push(`#ifndef RTW_HEADER_${guard(HEADER_NAME)}`)
  lines.push(`#define RTW_HEADER_${guard(HEADER_NAME)}`)
  lines.push('')
  if (specId) lines.push(`/* spec_id: ${specId} */`)
  lines.push(`#include "${RTW_TYPES_INCLUDE}"`)
  lines.push('')
  lines.push(
    `/* ${STUB_MARK}: 契约冻结版（swe-coding-do-freeze 产出），`
    + '生成代码落地后以生成版替换，勿手改 */',
  )
  const sortedModules = [...modules].sort((a, b) => compareText(a.module, b.module))
  for (const module of sortedModules) {
    const signals = [...module.signals].sort((a, b) => compareText(a.name, b.name))
    for (const signal of signals) {
      lines.push(`extern ${signal.ctype} ${signal.name}${dims(signal.dims)};`)
    }
  }
  for (const module of sortedModules) {
    const tasks = [...module.tasks].sort((a, b) => comparePeriod(a.period_ms, b.period_ms))
    for (const task of tasks) {
      lines.push(`extern void Task_${module.module}_${String(task.period_ms)}ms(void);`)
    }
  }
  lines.push('')
  lines.push(`#endif /* RTW_HEADER_${guard(HEADER_NAME)} */`)
  return `${lines.join('\n')}\n`
}

/** Format local timestamp as YYYYMMDD-HHMMSS. */
function timestampCompact(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/** Format local date as YYYY-MM-DD. */
function dateOnly(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** Back up an existing header before a force overwrite. */
function backupExisting(path: string, existing: string, content: string): [string, number] {
  const newLines = new Set(splitLines(content).map(line => line.trim()))
  let lost = 0
  for (const line of splitLines(existing)) {
    const stripped = line.trim()
    if (stripped && !newLines.has(stripped)) lost++
  }
  const stamp = timestampCompact(new Date())
  const backupPath = join(dirname(path), `${basename(path)}.bak.${stamp}`)
  writeFileSync(backupPath, existing, 'utf8')
  return [backupPath, lost]
}

/**
 * Insert a finalized marker line into an existing header without re-rendering
 * any other bytes.
 * @param outPath - header path.
 * @returns `[status, backup, lostLines]`.
 */
export function finalizeRteStub(outPath: string): [string, string | null, number] {
  if (!isFile(outPath)) {
    throw new Error(`待收尾的头文件不存在：${outPath}（本开关只声明终态，不生成内容）`)
  }
  const existing = readFileSync(outPath, 'utf8')
  if (FINAL_LINE_RE.test(existing)) return ['finalize_unchanged', null, 0]
  const marker = `/* ${FINALIZED_MARK}: ${dateOnly(new Date())} */`
  const lines = splitLines(existing)
  let index = 0
  for (const [i, line] of lines.slice(0, 12).entries()) {
    if (line.trim().startsWith('#include "')) index = i + 1
  }
  lines.splice(index, 0, marker)
  atomicWriteText(outPath, `${lines.join('\n')}\n`)
  return ['finalized', null, 0]
}

/**
 * Write the RTE stub idempotently while protecting generated versions.
 * @param outPath - header path.
 * @param content - rendered header text.
 * @param force - overwrite generated versions with a backup.
 * @param onWarn - warning sink for force-overwrite details.
 * @returns `[status, backup, lostLines]`.
 */
export function writeRteStub(
  outPath: string,
  content: string,
  force = false,
  onWarn?: (line: string) => void,
): [string, string | null, number] {
  if (isFile(outPath)) {
    const existing = readFileSync(outPath, 'utf8')
    if (existing === content) return ['unchanged', null, 0]
    if (isGeneratedVersion(existing) && !force) return ['skipped_generated', null, 0]
    if (force) {
      const [backupPath, lost] = backupExisting(outPath, existing, content)
      onWarn?.(
        `[gen_rte_stub] WARN: --force 覆盖 ${basename(outPath)} —— 原内容已备份到 ${backupPath}`
        + `（其中 ${lost} 行不在新内容里）；.bak 属未跟踪文件，勿提交`,
      )
      atomicWriteText(outPath, content)
      return ['written', backupPath, lost]
    }
  }
  atomicWriteText(outPath, content)
  return ['written', null, 0]
}

/** Model-facing description of the RTE stub generator. */
export const description = 'Generate the ASW_RTE.h compile-time contract stub from rte_contract.json, '
  + 'protecting generated headers and supporting an in-place finalize marker.'

/** Operation parameters mirroring the original `gen_rte_stub.py` CLI flags. */
export const parameters = {
  rteContract: {
    type: 'string',
    description: 'rte_contract.json path (required unless --finalize).',
  },
  outDir: {
    type: 'string',
    description: 'Output directory (default project/source/app_src/rte).',
  },
  specId: {
    type: 'string',
    description: 'spec_id written into the header comment.',
  },
  force: {
    type: 'boolean',
    description: 'Overwrite a generated version after backing up the existing header.',
  },
  finalize: {
    type: 'boolean',
    description: 'Insert a FINALIZED-GENERATED marker line in place without re-rendering.',
  },
  json: {
    type: 'boolean',
    description: 'Emit JSON output.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the RTE stub generator.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and result payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const outDir = args.outDir ?? 'project/source/app_src/rte'
  const displayPath = join(outDir, HEADER_NAME)
  const resolvedOut = resolve(ctx.cwd, displayPath)
  const lines: string[] = []
  if (args.force && args.finalize) {
    return { exitCode: 2, output: 'argument --force: not allowed with argument --finalize' }
  }
  if (args.finalize) {
    let status: string
    let backupPath: string | null
    let lost: number
    try {
      const [statusValue, backupValue, lostValue] = finalizeRteStub(resolvedOut)
      status = statusValue
      backupPath = backupValue
      lost = lostValue
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { exitCode: 2, output: `[gen_rte_stub] ERROR: 收尾失败：${message}` }
    }
    const backupDisplay = backupPath === null ? null : relative(ctx.cwd, backupPath)
    const result = { status, path: displayPath, backup: backupDisplay, lost_lines: lost }
    if (args.json) {
      return { exitCode: 0, output: pyJsonDumps(result, { indent: 2 }), data: result }
    }
    const suffix = status === 'finalize_unchanged'
      ? '（已含收尾标记，无改动）'
      : '（已插入收尾标记行，其余内容未动）'
    return { exitCode: 0, output: `[gen_rte_stub] ${status}: ${displayPath}${suffix}`, data: result }
  }
  if (!args.rteContract) {
    return { exitCode: 2, output: '[gen_rte_stub] ERROR: 生成模式必须给 --rte-contract（或改用 --finalize）' }
  }
  let modules: RteStubModule[]
  try {
    modules = parseRteContract(readFileSync(resolve(ctx.cwd, args.rteContract), 'utf8'))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 2, output: `[gen_rte_stub] ERROR: 读取/解析 rte_contract 失败：${message}` }
  }
  if (modules.length === 0) {
    return { exitCode: 2, output: '[gen_rte_stub] ERROR: rte_contract.json 无有效模块（modules 为空）' }
  }
  const content = renderRteHeader(modules, args.specId ?? '')
  let status: string
  let backupPath: string | null
  let lost: number
  try {
    const [statusValue, backupValue, lostValue] = writeRteStub(
      resolvedOut,
      content,
      args.force ?? false,
      line => lines.push(line),
    )
    status = statusValue
    backupPath = backupValue
    lost = lostValue
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 2, output: `[gen_rte_stub] ERROR: 写入失败：${message}` }
  }
  const backupDisplay = backupPath === null ? null : relative(ctx.cwd, backupPath)
  const result = {
    status,
    path: displayPath,
    backup: backupDisplay,
    lost_lines: lost,
    modules: modules.map(module => module.module),
    signals: modules.reduce((sum, module) => sum + module.signals.length, 0),
    tasks: modules.reduce((sum, module) => sum + module.tasks.length, 0),
  }
  if (args.json) {
    return { exitCode: 0, output: pyJsonDumps(result, { indent: 2 }), data: result }
  }
  const extra = backupDisplay ? ` | 备份 ${backupDisplay}（丢失 ${lost} 行）` : ''
  lines.push(
    `[gen_rte_stub] ${status}: ${displayPath}`
    + `（${result.modules.length} 模块 / ${result.signals} 信号 / ${result.tasks} 任务）${extra}`,
  )
  return { exitCode: 0, output: lines.join('\n'), data: result }
}
