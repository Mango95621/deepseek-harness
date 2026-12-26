/**
 * Extract interface-display trigger sources from SW-SRS, run V36/V38/V39
 * closure checks, and write `ui-trigger-map-<spec>.json`. Converted from
 * `triggers-extract.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/ui-lvgl/triggers-extract
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { loadIndex, normalizeToken, resolveToken } from './signal-index.ts'
import type { SignalIndex } from './signal-index.ts'

const EXIT_OK = 0
const EXIT_INPUT = 1
const EXIT_VALIDATION = 2

const SRS_NAME = 'sw-srs-{spec}.md'
const TRIGGER_MAP_NAME = 'ui-trigger-map-{spec}.json'

/** Interface-display title keywords from upstream V36. */
const V36_TITLE_KW = /显示|表|灯|图标|进度条|面板|菜单|界面|提示|弹窗|状态栏|顶栏|底栏|指示灯|电量表|车速表|胎压|里程|倒计时/
/** Interface-display body keywords from upstream V36. */
const V36_BODY_KW = /界面坐标|显示条件|用户操作|界面跳转|图标可见性|界面状态切换/

/** Binding-class keyword rules in priority order. */
const CLASS_RULES: readonly (readonly [string, RegExp])[] = [
  ['value_refresh', /(显示|刷新|更新|变化)[^。；\n]*(数值|时间|时钟|车速|里程|电压|电量|SOC|挡位|档位|功率|温度|进度)/],
  ['state_light', /(点亮|熄灭|闪烁|常亮|图标|指示灯|报警灯|变亮|变暗)/],
  ['page_switch', /(进入|退出|切换|跳转|返回)[^。；\n]*(页面|界面|屏|菜单)/],
]

const NON_TRIGGER_VALUES: ReadonlySet<string> = new Set(['N/A', 'NA', 'NONE', '—', '-', ''])

type JsonRecord = Record<string, unknown>

/** One generated trigger-map entry. */
interface TriggerEntry extends JsonRecord {
  swr_id: string
  swr_brief: string
  trigger: string
  normalized_trigger: string
  binding_class: string
  class_candidates: string[]
  needs_split: boolean
  ui_presentation: string
  target_pages: string[]
  candidate_elements: unknown[]
  status: string
  unresolved_reason?: string
}

/** Model-facing description of the trigger-source extraction. */
export const description = 'Extract interface-display trigger sources from SW-SRS, validate V38 resolvability and '
  + 'V39 signal-binding closure, and write ui-trigger-map-<spec>.json.'

/** Operation parameters mirroring the original `triggers-extract.py` CLI flags. */
export const parameters = {
  specConfig: {
    type: 'string',
    required: true,
    description: 'Product config path (top-level spec_id source).',
  },
  srsDir: {
    type: 'string',
    required: true,
    description: 'Directory holding sw-srs-<spec>.md.',
  },
  signalBinding: {
    type: 'string',
    required: true,
    description: 'signal-binding.json path.',
  },
  protocolsDir: {
    type: 'string',
    required: true,
    description: 'Protocol index root (missing skips V38 validation).',
  },
  idMap: {
    type: 'string',
    required: true,
    description: 'id-map path recorded in sources fingerprints.',
  },
  uiDir: {
    type: 'string',
    required: true,
    description: 'Output directory for ui-trigger-map-<spec>.json.',
  },
  buses: {
    type: 'string',
    default: '',
    description: 'Comma-separated protocol buses; empty means all.',
  },
  out: {
    type: 'string',
    description: 'Output path override; defaults to <ui-dir>/ui-trigger-map-<spec>.json.',
  },
  root: {
    type: 'string',
    default: '.',
    description: 'Workspace root resolved against the caller working directory.',
  },
  specId: {
    type: 'string',
    description: 'Explicit spec id; overrides spec-config.',
  },
  json: {
    type: 'boolean',
    description: 'Print the summary payload as JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/* jscpd:ignore-start -- Python-compat scalar helpers intentionally mirror the other converted script modules. */
/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a value counts as truthy in the Python sense. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (isRecord(value)) return Object.keys(value).length > 0
  return true
}

/** Python-style stringification for interpolated values. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return pythonRepr(value)
}

/** Python-style repr for scalars and containers. */
function pythonRepr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') {
    const escaped = value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")
      .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')
    return `'${escaped}'`
  }
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (Array.isArray(value)) return `[${value.map(pythonRepr).join(', ')}]`
  if (isRecord(value)) {
    return `{${Object.entries(value).map(([key, item]) => `${pythonRepr(key)}: ${pythonRepr(item)}`).join(', ')}}`
  }
  return typeof value === 'symbol' ? value.toString() : ''
}
/* jscpd:ignore-end */

/** Whether a path names an existing regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Format a local timestamp as `YYYY-MM-DD HH:MM:SS`. */
function nowText(): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const date = new Date()
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** Read and parse the product spec id. */
function readSpecId(specConfig: string): string {
  let text: string
  try {
    text = readFileSync(specConfig, 'utf8')
  } catch (_error) {
    return ''
  }
  const match = /"spec_id"\s*:\s*"([^"]+)"/.exec(text)
  return match?.[1]?.trim() ?? ''
}

/** Escape a literal for a regular expression. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Extract a `- **字段**：值` field from an SWR block. */
function field(block: string, name: string): string {
  const pattern = new RegExp(
    `\\*\\*${name}\\*\\*\\s*[:：]\\s*(.+?)(?=\\n- \\*\\*|(?![\\s\\S]))`,
    's',
  )
  const match = pattern.exec(block)
  return match?.[1]?.trim() ?? ''
}

/** Split SW-SRS text into `#### ` SWR blocks. */
function splitBlocks(text: string): string[] {
  return text.split(/(?=^#### )/m).filter(part => part.trimStart().startsWith('#### '))
}

/** Return the first stripped line of a text value. */
function firstLine(value: unknown): string {
  const text = typeof value === 'string' ? value : ''
  const trimmed = text.trim()
  const newline = trimmed.indexOf('\n')
  return (newline === -1 ? trimmed : trimmed.slice(0, newline)).trim()
}

/** Extract trigger tokens and whether the field is an N/A-family value. */
function extractTokens(block: string): readonly [string[], boolean] {
  const match = /^-\s*\*\*触发源\*\*\s*[:：]\s*(.+)$/m.exec(block)
  if (match === null) return [[], false]
  const value = (match[1] ?? '').trim()
  if (value.startsWith('N/A') || value.startsWith('n/a')) return [[], true]
  const tokens: string[] = []
  for (const raw of value.split(/[；;、,]\s*/)) {
    let token = raw.trim().replaceAll('`', '').trim()
    token = token.replace(/[。；;，、.!?]+$/, '').trim()
    if (NON_TRIGGER_VALUES.has(token.toUpperCase())) continue
    if (token) tokens.push(token)
  }
  return [tokens, false]
}

/** Classify a block into a primary binding class and every matching class. */
function classify(block: string): readonly [string, string[]] {
  const text = `${field(block, '处理规则')}\n${field(block, '功能描述')}`
  const hits = CLASS_RULES.filter(([, pattern]) => pattern.test(text)).map(([name]) => name)
  if (hits.length === 0) return ['unknown', []]
  return [hits[0] ?? 'unknown', hits]
}

/** Extract target page names from parsed_ui_ue ui links. */
function targetPages(block: string): string[] {
  const source = field(block, '需求来源')
  const pages: string[] = []
  for (const match of source.matchAll(/inputs\/parsed_ui_ue\/(?:[^)>]*[/])?ui\/([^)>/\s]+)/g)) {
    let name = (match[1] ?? '').trim()
    name = name.replace(/\.md$/, '')
    if (name && !pages.includes(name)) pages.push(name)
  }
  return pages
}

/** V36 interface-display decision including the pure-protocol exemption. */
function isInterfaceDisplay(title: string, body: string, sourceValue: string): boolean {
  if (!(V36_TITLE_KW.test(title) || V36_BODY_KW.test(body))) return false
  return sourceValue.includes('parsed_ui_ue')
}

/** Iterate signal tokens from a signal-binding document. */
function signalTokens(binding: unknown): string[] {
  if (!isRecord(binding)) return []
  const signals = binding.signals
  if (isRecord(signals)) return Object.keys(signals)
  if (Array.isArray(signals)) return signals.map(item => pyStr(item))
  return []
}

/** Scan SW-SRS text and produce the trigger-map payload and problem list. */
function collect(
  specId: string,
  srsText: string,
  sigIdx: SignalIndex,
  binding: unknown,
  buses: string[],
): { payload: JsonRecord; problems: string[] } {
  const entries: TriggerEntry[] = []
  const unresolved: TriggerEntry[] = []
  const uiLocal: JsonRecord[] = []
  const problems: string[] = []

  const blocks = splitBlocks(srsText)
  const idPattern = new RegExp(`^####\\s+(${escapeRegExp(specId)}-SWR-[A-Z]+-\\d{4})`)

  for (const block of blocks) {
    const newline = block.indexOf('\n')
    const head = newline === -1 ? block : block.slice(0, newline)
    const match = idPattern.exec(head)
    if (match === null) continue
    const swrId = match[1] ?? ''
    const title = head.slice(`#### ${swrId}`.length).replace(/^[：: ]+/, '').trim()
    const splitAt = block.indexOf('\n#### ')
    const body = splitAt === -1 ? block : block.slice(0, splitAt)
    const sourceValue = field(body, '需求来源')
    const constraint = field(body, '约束条件')

    if (!isInterfaceDisplay(title, body, sourceValue)) continue

    const [tokens, isNa] = extractTokens(body)
    const presentation = firstLine(field(body, '功能描述')) || title
    const [kind, hits] = classify(body)

    if (constraint.includes('[UI-LOCAL')) {
      uiLocal.push({
        swr_id: swrId,
        swr_brief: title,
        ui_presentation: presentation,
        reason: firstLine(constraint),
        target_pages: targetPages(body),
      })
      continue
    }

    if (isNa || tokens.length === 0) {
      if (isNa) {
        problems.push(`${swrId}: 界面显示类 FUN 触发源填 N/A 但未标 [UI-LOCAL]，`
          + '需澄清（V38 口径：本地行为须在约束条件注明）')
      }
      continue
    }

    for (const token of tokens) {
      let ok = true
      let why = 'skipped: 协议索引为空'
      if (Object.keys(sigIdx).length > 0) {
        const resolved = resolveToken(token, sigIdx)
        ok = resolved[0]
        why = resolved[1]
      }
      const entry: TriggerEntry = {
        swr_id: swrId,
        swr_brief: title,
        trigger: token,
        normalized_trigger: normalizeToken(token),
        binding_class: kind,
        class_candidates: hits,
        needs_split: hits.length > 1,
        ui_presentation: presentation,
        target_pages: targetPages(body),
        candidate_elements: [],
        status: 'extracted',
      }
      if (!ok) {
        entry.status = 'unresolved'
        entry.unresolved_reason = why
        unresolved.push(entry)
        problems.push(`V38 ${swrId}: token '${token}' 无法解析 — ${why}`)
      } else {
        entries.push(entry)
      }
    }
  }

  const v39Uncovered: string[] = []
  const bindingTruthy = binding !== null && pyTruthy(binding)
  if (bindingTruthy) {
    const consumed = new Set(entries.map(entry => entry.normalized_trigger))
    const consumedMessages = new Set<string>()
    for (const entry of entries) {
      const parts = entry.trigger.split('/').filter(part => part.trim() !== '')
      if (parts.length >= 2) {
        consumedMessages.add(`${(parts[0] ?? '').toUpperCase()}/${parts[1] ?? ''}`)
      }
    }
    for (const token of signalTokens(binding)) {
      if (consumed.has(normalizeToken(token))) continue
      const parts = token.split('/')
      if (parts.length >= 2
        && consumedMessages.has(`${(parts[0] ?? '').toUpperCase()}/${parts[1] ?? ''}`)) {
        continue
      }
      v39Uncovered.push(token)
    }
    if (v39Uncovered.length > 0) {
      problems.push(`V39 有 ${v39Uncovered.length} 个接收信号未被任何 SWR 触发源消费`
        + `（sample: ${pythonRepr(v39Uncovered.slice(0, 3))}）`)
    }
  }

  if (bindingTruthy) {
    const tokens = signalTokens(binding)
    const known = new Set(tokens.map(token => normalizeToken(token)))
    const knownMessages = new Set<string>()
    for (const token of tokens) {
      const parts = token.split('/')
      if (parts.length >= 2) {
        knownMessages.add(`${(parts[0] ?? '').toUpperCase()}/${parts[1] ?? ''}`)
      }
    }
    for (const entry of [...entries]) {
      const norm = entry.normalized_trigger
      const parts = entry.trigger.split('/').filter(part => part.trim() !== '')
      const message = parts.length >= 2
        ? `${(parts[0] ?? '').toUpperCase()}/${parts[1] ?? ''}`
        : ''
      if (known.has(norm) || (message !== '' && knownMessages.has(message))) continue
      if (entry.status === 'extracted') {
        entry.status = 'unresolved'
        entry.unresolved_reason = 'token 可解析但不在 signal-binding 接收集（V39 正向）'
        unresolved.push(entry)
        const index = entries.indexOf(entry)
        if (index !== -1) entries.splice(index, 1)
        problems.push(`V39 ${entry.swr_id}: token '${entry.trigger}' 不在 signal-binding 接收集`)
      }
    }
  }

  const payload: JsonRecord = {
    schema: 'yxspec.ui-trigger-map/v1',
    spec_id: specId,
    generated_at: nowText(),
    scope_buses: buses,
    entries,
    unresolved,
    ui_local: uiLocal,
    summary: {
      entries: entries.length,
      unresolved: unresolved.length,
      ui_local: uiLocal.length,
      needs_split: entries.filter(entry => pyTruthy(entry.needs_split)).length,
      v39_uncovered: v39Uncovered.length,
    },
    v39_uncovered_signals: v39Uncovered,
    problems,
  }
  return { payload, problems }
}

/** Hash file bytes with SHA-256, or return an empty string when absent. */
function sha256(path: string): string {
  if (!isFile(path)) return ''
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** Format a JSON payload for stdout. */
function jsonText(payload: unknown): string {
  return JSON.stringify(payload, null, 2)
}

/** Build an early input-error result. */
function inputError(payload: JsonRecord, asJson: boolean): ScriptResult {
  return {
    exitCode: EXIT_INPUT,
    output: asJson ? jsonText(payload) : '',
    data: payload,
  }
}

/**
 * Extract trigger sources from SW-SRS and write the trigger map.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed output, and the summary payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const root = resolve(ctx.cwd, args.root ?? '.')
  const asJson = Boolean(args.json)
  const specConfig = resolve(root, args.specConfig)
  const spec = args.specId || readSpecId(specConfig)
  if (!spec) {
    return inputError({
      ok: false,
      error: {
        code: 'SPEC_ID_UNAVAILABLE',
        message: `spec_id 不可得：${specConfig}（先建 project/config/yxspec.json）`,
      },
    }, asJson)
  }

  const buses = (args.buses ?? '')
    .split(',')
    .map(bus => bus.trim().toUpperCase())
    .filter(bus => bus.length > 0)

  const srsPath = resolve(root, args.srsDir, SRS_NAME.replace('{spec}', spec))
  if (!isFile(srsPath)) {
    return inputError({
      ok: false,
      error: {
        code: 'SW_SRS_NOT_FOUND',
        message: `SW-SRS 不存在：${srsPath}（先完成 SWE.1 软件需求分析）`,
      },
    }, asJson)
  }

  try {
    const bindingPath = resolve(root, args.signalBinding)
    let binding: unknown = null
    if (isFile(bindingPath)) {
      try {
        binding = JSON.parse(readFileSync(bindingPath, 'utf8'))
      } catch (error) {
        return inputError({
          ok: false,
          error: {
            code: 'SIGNAL_BINDING_INVALID',
            message: `signal-binding.json 解析失败：${errorMessage(error)}`,
          },
        }, asJson)
      }
    }

    const idMapPath = resolve(root, args.idMap)
    const protocolsDir = resolve(root, args.protocolsDir)
    const sigIdx = loadIndex(protocolsDir, ctx.cwd)
    const srsText = readFileSync(srsPath, 'utf8')
    const { payload, problems } = collect(spec, srsText, sigIdx, binding, buses)

    payload.sources = {
      sw_srs: srsPath,
      sw_srs_sha256: sha256(srsPath),
      signal_binding: isFile(bindingPath) ? bindingPath : '',
      signal_binding_sha256: sha256(bindingPath),
      id_map: idMapPath,
      id_map_sha256: sha256(idMapPath),
      protocols_dir: protocolsDir,
    }
    const headKeys = ['schema', 'spec_id', 'generated_at', 'scope_buses', 'sources']
    const ordered: JsonRecord = {}
    for (const key of headKeys) ordered[key] = payload[key]
    for (const [key, value] of Object.entries(payload)) {
      if (!headKeys.includes(key)) ordered[key] = value
    }

    const outPath = args.out
      ? (isAbsolute(args.out) ? args.out : resolve(ctx.cwd, args.out))
      : resolve(root, args.uiDir, TRIGGER_MAP_NAME.replace('{spec}', spec))
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, `${jsonText(ordered)}\n`, 'utf8')

    const failed = problems.length > 0
    const summaryPayload: JsonRecord = {
      ok: !failed,
      out: outPath,
      exit: failed ? EXIT_VALIDATION : EXIT_OK,
      summary: ordered.summary,
      problems: problems.slice(0, 10),
      protocols_indexed: Object.keys(sigIdx).length > 0,
      binding_present: binding !== null,
    }
    return {
      exitCode: failed ? EXIT_VALIDATION : EXIT_OK,
      output: asJson ? jsonText(summaryPayload) : '',
      data: summaryPayload,
    }
  } catch (error) {
    return { exitCode: EXIT_INPUT, output: errorMessage(error) }
  }
}
