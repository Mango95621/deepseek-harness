/**
 * Detect stale UI-LVGL artifacts by comparing SHA-256 fingerprints recorded in
 * the trigger map and v2 mapping tables against current upstream inputs.
 * Converted from `freshness-stale-report.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/ui-lvgl/freshness-stale-report
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const EXIT_OK = 0
const EXIT_INPUT = 1
const EXIT_STALE = 2

const SRS_NAME = 'sw-srs-{spec}.md'
const ID_MAP_NAME = 'id-map-{spec}.json'
const REGISTRY_NAME = 'sw-contract-registry-{spec}.json'
const TRIGGER_MAP_NAME = 'ui-trigger-map-{spec}.json'

type JsonRecord = Record<string, unknown>

/** Model-facing description of the freshness check. */
export const description = 'Compare recorded SHA-256 fingerprints in the trigger map and v2 mapping tables '
  + 'against current upstream inputs, write a freshness snapshot, and report stale artifacts.'

/** Operation parameters mirroring the original `freshness-stale-report.py` CLI flags. */
export const parameters = {
  specConfig: {
    type: 'string',
    required: true,
    description: 'Product config path (top-level spec_id source).',
  },
  srsDir: {
    type: 'string',
    required: true,
    description: 'SW-SRS directory holding sw-srs and id-map files.',
  },
  signalBinding: {
    type: 'string',
    required: true,
    description: 'signal-binding.json path.',
  },
  registryDir: {
    type: 'string',
    required: true,
    description: 'Directory holding sw-contract-registry-<spec>.json.',
  },
  msgIds: {
    type: 'string',
    required: true,
    description: 'msg_ids.h path.',
  },
  uiDir: {
    type: 'string',
    required: true,
    description: 'Directory holding ui-trigger-map and v2 mapping tables.',
  },
  snapshot: {
    type: 'string',
    required: true,
    description: 'Freshness snapshot output path.',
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
    description: 'Print the payload as JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Python-style stringification for interpolated values. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return typeof value === 'symbol' ? value.toString() : ''
}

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

/** Format JSON for stdout and files. */
function jsonText(value: unknown): string {
  return JSON.stringify(value, null, 2)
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

/** Hash file bytes with SHA-256 truncated to 16 hex characters, or empty when absent. */
function sha256(path: string): string {
  if (!isFile(path)) return ''
  return createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 16)
}

/** Parse upstream fingerprint lines from a v2 mapping table header. */
function parseV2Fingerprints(path: string): Record<string, string> {
  const out: Record<string, string> = {}
  if (!isFile(path)) return out
  const text = readFileSync(path, 'utf8')
  const fingerprintRe = new RegExp(
    'sw-srs\\s*`([0-9a-f]+)`\\s*/\\s*signal-binding\\s*`([0-9a-f]+)`\\s*/\\s*'
    + 'registry\\s*`([0-9a-f]+)`(?:\\s*/\\s*msg_ids\\s*`([0-9a-f]+)`)?',
  )
  const match = fingerprintRe.exec(text)
  if (match !== null) {
    out.sw_srs = match[1] ?? ''
    out.signal_binding = match[2] ?? ''
    out.registry = match[3] ?? ''
    if (match[4]) out.msg_ids = match[4]
  }
  return out
}

/** Write the freshness snapshot, returning an error line on failure. */
function writeSnapshot(path: string, payload: JsonRecord): string | null {
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${jsonText(payload)}\n`, 'utf8')
    return null
  } catch (error) {
    return `[ui-lvgl/freshness] 快照写入失败：${errorMessage(error)}`
  }
}

/**
 * Check artifact freshness and write the freshness snapshot.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed output, and freshness payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const root = resolve(ctx.cwd, args.root ?? '.')
  const asJson = Boolean(args.json)
  const specConfig = resolve(root, args.specConfig)
  const spec = args.specId || readSpecId(specConfig)
  if (!spec) {
    return {
      exitCode: EXIT_INPUT,
      output: `[ui-lvgl/freshness] spec_id 不可得：${specConfig}`,
    }
  }

  try {
    const uiDir = resolve(root, args.uiDir)
    const tmPath = resolve(uiDir, TRIGGER_MAP_NAME.replace('{spec}', spec))
    const snapshotPath = resolve(root, args.snapshot)

    if (!isFile(tmPath)) {
      const payload: JsonRecord = {
        schema: 'yxspec.ui-lvgl-freshness/v1',
        ok: true,
        first_run: true,
        checked_at: nowText(),
        spec_id: spec,
        hint: `trigger-map 不存在：${tmPath}（尚未执行过本命令——首跑，放行）`,
      }
      const lines: string[] = []
      const failure = writeSnapshot(snapshotPath, payload)
      if (failure !== null) lines.push(failure)
      if (asJson) lines.push(jsonText(payload))
      return { exitCode: EXIT_INPUT, output: lines.join('\n'), data: payload }
    }

    const parsedTm: unknown = JSON.parse(readFileSync(tmPath, 'utf8'))
    if (!isRecord(parsedTm)) throw new Error('trigger-map root is not a JSON object')
    const recRaw = parsedTm.sources
    const rec = isRecord(recRaw) ? recRaw : {}

    const current: Record<string, string> = {
      sw_srs: sha256(resolve(root, args.srsDir, SRS_NAME.replace('{spec}', spec))),
      signal_binding: sha256(resolve(root, args.signalBinding)),
      id_map: sha256(resolve(root, args.srsDir, ID_MAP_NAME.replace('{spec}', spec))),
      registry: sha256(resolve(root, args.registryDir, REGISTRY_NAME.replace('{spec}', spec))),
      msg_ids: sha256(resolve(root, args.msgIds)),
    }

    const stale: JsonRecord[] = []
    for (const [key, cur] of Object.entries(current)) {
      if (key === 'registry' || key === 'msg_ids') continue
      const oldRaw = Object.hasOwn(rec, `${key}_sha256`) ? rec[`${key}_sha256`] : ''
      const old = typeof oldRaw === 'string' ? oldRaw.slice(0, 16) : ''
      if (!old) continue
      if (cur && old !== cur) {
        stale.push({
          artifact: tmPath,
          kind: 'trigger-map',
          upstream: key,
          recorded: old,
          current: cur,
          action: '重跑 extract-triggers（triggers/extract）→ match-controls → bind-registry',
        })
      }
    }

    let v2Names: string[] = []
    try {
      v2Names = readdirSync(uiDir)
        .filter(name => name.startsWith('ui-ue-mapping-') && name.endsWith('.md'))
        .sort()
    } catch (_error) {
      // Missing or unreadable UI directories contain no v2 tables.
      v2Names = []
    }
    for (const name of v2Names) {
      if (name.endsWith('-v1.md')) continue
      const v2Path = resolve(uiDir, name)
      const fingerprints = parseV2Fingerprints(v2Path)
      for (const [key, cur] of Object.entries(current)) {
        const old = Object.hasOwn(fingerprints, key) ? fingerprints[key] ?? '' : ''
        if (old && cur && old !== cur) {
          const action = key === 'registry' || key === 'msg_ids'
            ? '重跑 bind-registry（binding/registry-anchor）'
            : '重跑 extract-triggers → match-controls → bind-registry'
          stale.push({
            artifact: v2Path,
            kind: 'ui-ue-mapping-v2',
            upstream: key,
            recorded: old,
            current: cur,
            action,
          })
        }
      }
    }

    const recorded: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(rec)) {
      if (key.endsWith('_sha256')) recorded[key] = value
    }

    const payload: JsonRecord = {
      schema: 'yxspec.ui-lvgl-freshness/v1',
      ok: stale.length === 0,
      exit: stale.length > 0 ? EXIT_STALE : EXIT_OK,
      first_run: false,
      checked_at: nowText(),
      spec_id: spec,
      recorded,
      current,
      stale_count: stale.length,
      stale,
      hint: stale.length > 0
        ? '上游已变更 → 按各条 action 重跑；重跑后指纹自动刷新（本步不拦）'
        : '全部新鲜',
    }
    const lines: string[] = []
    const failure = writeSnapshot(snapshotPath, payload)
    if (failure !== null) lines.push(failure)
    if (asJson) lines.push(jsonText(payload))
    if (stale.length > 0 && !asJson) {
      lines.push('[ui-lvgl/freshness] 存在过期产物：')
      for (const item of stale) {
        lines.push(
          `  - ${basename(pyStr(item.artifact))}: 上游 ${pyStr(item.upstream)} `
          + `${pyStr(item.recorded)}→${pyStr(item.current)}；${pyStr(item.action)}`,
        )
      }
    }
    return {
      exitCode: stale.length > 0 ? EXIT_STALE : EXIT_OK,
      output: lines.join('\n'),
      data: payload,
    }
  } catch (error) {
    return { exitCode: EXIT_INPUT, output: errorMessage(error) }
  }
}
