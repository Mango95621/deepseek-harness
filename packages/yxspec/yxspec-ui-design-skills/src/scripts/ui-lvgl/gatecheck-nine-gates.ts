/**
 * Nine-gate preflight for the UI-LVGL binding flow: SW-SRS review, id-map,
 * signal-binding, UI tree, upstream restore artifacts, registry status,
 * msg_ids.h parseability, and blocking UF/CLQ indexes. Converted from
 * `gatecheck-nine-gates.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-design-skills/src/scripts/ui-lvgl/gatecheck-nine-gates
 */

import { globSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import type { Dirent } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { load as loadMsgIds } from './msg-id-index.ts'

const EXIT_OK = 0
const EXIT_INPUT = 1
const EXIT_BLOCK = 2

const TRUTHY: ReadonlySet<string> = new Set(['true', 'yes', 'signed', 'ok', 'pass', 'approved'])
const UF_BLOCKING_STATUS: ReadonlySet<string> = new Set(['open', 'fixed', 'verify_failed'])
const UF_BLOCKING_SEVERITY: ReadonlySet<string> = new Set(['blocking', 'major'])
const CLQ_RESOLVED_STATUS: ReadonlySet<string> = new Set([
  'resolved', 'answered', 'closed', 'skipped', 'deferred', 'not_issue', 'default_accepted',
])

const SRS_NAME = 'sw-srs-{spec}.md'
const ID_MAP_NAME = 'id-map-{spec}.json'
const REGISTRY_NAME = 'sw-contract-registry-{spec}.json'

type JsonRecord = Record<string, unknown>

/** Model-facing description of the nine-gate preflight. */
export const description = 'Run the nine UI-LVGL preflight gates covering SW-SRS review sign-off, id-map, '
  + 'signal-binding schema, UI tree, upstream restore artifacts, contract registry, msg_ids.h, and blockers.'

/** Operation parameters mirroring the original `gatecheck-nine-gates.py` CLI flags. */
export const parameters = {
  specConfig: {
    type: 'string',
    required: true,
    description: 'Product config path (top-level spec_id source).',
  },
  srsDir: {
    type: 'string',
    required: true,
    description: 'Directory holding sw-srs and id-map files.',
  },
  reviewDir: {
    type: 'string',
    required: true,
    description: 'Root to search for the upstream review report.',
  },
  reviewGlob: {
    type: 'string',
    required: true,
    description: 'Review report glob, for example review-swe_analysis-*.md.',
  },
  reviewVerdictOk: {
    type: 'string',
    required: true,
    description: 'Comma-separated allowed review verdicts.',
  },
  signalBinding: {
    type: 'string',
    required: true,
    description: 'signal-binding.json path.',
  },
  signalBindingSchema: {
    type: 'string',
    required: true,
    description: 'Expected signal-binding schema value.',
  },
  registryDir: {
    type: 'string',
    required: true,
    description: 'Directory holding sw-contract-registry-<spec>.json.',
  },
  registryStatusOk: {
    type: 'string',
    required: true,
    description: 'Comma-separated allowed registry validation statuses.',
  },
  msgIds: {
    type: 'string',
    required: true,
    description: 'msg_ids.h path (primary binding anchor).',
  },
  pagesDir: {
    type: 'string',
    required: true,
    description: 'Upstream restore artifact root (pages/*).',
  },
  uiueDir: {
    type: 'string',
    required: true,
    description: 'parsed_ui_ue root (warning-only gate).',
  },
  feedbackIndex: {
    type: 'string',
    required: true,
    description: 'feedback-index.json path.',
  },
  clqIndex: {
    type: 'string',
    required: true,
    description: 'clq_index.json path.',
  },
  snapshot: {
    type: 'string',
    required: true,
    description: 'Gate snapshot output path.',
  },
  upstream: {
    type: 'string',
    required: true,
    description: 'Upstream restore capability name used in missing-artifact hints.',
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
    description: 'Print the gate payload as JSON.',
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
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    const escaped = value.replaceAll('\\', '\\\\').replaceAll(quote, `\\${quote}`)
      .replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')
    return `${quote}${escaped}${quote}`
  }
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (Array.isArray(value)) return `[${value.map(pythonRepr).join(', ')}]`
  if (isRecord(value)) {
    return `{${Object.entries(value).map(([key, item]) => `${pythonRepr(key)}: ${pythonRepr(item)}`).join(', ')}}`
  }
  return typeof value === 'symbol' ? value.toString() : ''
}

/** Python list repr for arbitrary values. */
function pyListRepr(values: readonly unknown[]): string {
  return `[${values.map(pythonRepr).join(', ')}]`
}

/** Return a field value, or the fallback when the key is absent. */
function fieldValue(record: JsonRecord, key: string, fallback: unknown = null): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/** Python `str(record.get(key, fallback))`. */
function fieldStr(record: JsonRecord, key: string, fallback: unknown = ''): string {
  return pyStr(fieldValue(record, key, fallback))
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

/** Whether a path names an existing directory. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths are not directories.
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

/** Read and parse JSON, returning null on missing or malformed input. */
function readJson(path: string): unknown {
  if (!isFile(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (_error) {
    return null
  }
}

/** Parse YAML frontmatter scalar keys plus any-depth sign-off detection. */
function frontmatter(path: string): JsonRecord {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (_error) {
    return {}
  }
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  if (match === null) return {}
  const fmText = match[1] ?? ''
  const out: JsonRecord = { _raw: fmText }
  for (const line of fmText.split(/\r\n|\r|\n/)) {
    const keyMatch = /^(\w[\w.-]*)\s*:\s*(.+?)\s*$/.exec(line)
    if (keyMatch !== null) {
      out[keyMatch[1] ?? ''] = (keyMatch[2] ?? '').trim().replace(/^["']+|["']+$/g, '')
    }
  }
  let signed = false
  for (const line of fmText.split(/\r\n|\r|\n/)) {
    const signoffMatch = /^\s*(signoff|tech_lead_signoff)\s*:\s*(.+?)\s*$/.exec(line)
    if (signoffMatch !== null) {
      const value = (signoffMatch[2] ?? '').trim().replace(/^["']+|["']+$/g, '').toLowerCase()
      if (TRUTHY.has(value)) {
        signed = true
        break
      }
    }
  }
  out._signoff_any = signed
  return out
}

/** Expand a review-report glob into sorted absolute paths. */
function globReview(reviewDir: string, pattern: string): string[] {
  try {
    const matches = isAbsolute(pattern)
      ? globSync(pattern)
      : globSync(pattern, { cwd: reviewDir })
    return matches
      .map(item => isAbsolute(item) ? item : resolve(reviewDir, item))
      .sort()
  } catch (_error) {
    // Missing directories or invalid patterns match nothing.
    return []
  }
}

/** Expand `pagesDir/<page>/<filename>` into sorted absolute paths. */
function globPageFiles(pagesDir: string, filename: string): string[] {
  try {
    const matches = globSync(`*/${filename}`, { cwd: pagesDir })
    return matches.map(item => isAbsolute(item) ? item : resolve(pagesDir, item)).sort()
  } catch (_error) {
    // Missing directories or invalid patterns match nothing.
    return []
  }
}

/** Check the upstream review report's verdict and human sign-off. */
function checkReview(
  reviewDir: string,
  reviewGlob: string,
  verdictOk: ReadonlySet<string>,
): readonly [boolean, string, JsonRecord] {
  const reports = globReview(reviewDir, reviewGlob)
  if (reports.length === 0) {
    return [
      false,
      `审查报告缺失：${reviewDir}/${reviewGlob}（先执行 /yxspec-review swe_analysis）`,
      {},
    ]
  }
  const latest = reports.at(-1) ?? ''
  const fm = frontmatter(latest)
  const verdictRaw = fm.verdict
  const verdict = typeof verdictRaw === 'string' ? verdictRaw.toLowerCase() : ''
  if (!verdictOk.has(verdict)) {
    return [
      false,
      `${basename(latest)} verdict='${verdict || '未知'}'（需 ${[...verdictOk].sort().join('/')}）`,
      { report: latest },
    ]
  }
  const name = basename(latest)
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const signoffFile = resolve(dirname(latest), `${stem}-signoff.md`)
  const signed = Boolean(fm._signoff_any) || isFile(signoffFile)
  if (!signed) {
    return [
      false,
      `${name} 缺人工签署（tech_lead.signoff 或 ${basename(signoffFile)}）`,
      { report: latest },
    ]
  }
  return [true, '', { report: latest, verdict }]
}

/** Check blocking UF and CLQ index entries; missing indexes degrade. */
function checkUfClq(feedbackIndex: string, clqIndex: string): readonly [boolean, string, JsonRecord] {
  const detail: JsonRecord = {}
  const ufIdx = readJson(feedbackIndex)
  if (ufIdx === null) {
    detail.uf = `degraded: ${basename(feedbackIndex)} 缺失（未能检查 UF 阻塞）`
  } else {
    const source = isRecord(ufIdx) ? ufIdx : {}
    const rawItems = pyTruthy(source.items)
      ? source.items
      : pyTruthy(source.feedback) ? source.feedback : []
    const items = Array.isArray(rawItems) ? rawItems : []
    const blocking = items.filter(item =>
      isRecord(item)
      && UF_BLOCKING_STATUS.has(fieldStr(item, 'status').toLowerCase())
      && UF_BLOCKING_SEVERITY.has(fieldStr(item, 'severity').toLowerCase()))
    detail.uf = `${blocking.length} 条 blocking UF`
    if (blocking.length > 0) {
      const ids = blocking.slice(0, 5).map((item) => {
        if (!isRecord(item)) return null
        const idValue = fieldValue(item, 'id', null)
        if (pyTruthy(idValue)) return idValue
        const ufValue = fieldValue(item, 'uf_id', null)
        return pyTruthy(ufValue) ? ufValue : null
      })
      return [false, `存在 ${blocking.length} 条 blocking UF 未闭环（sample: ${pyListRepr(ids)}）`, detail]
    }
  }

  const clqIdx = readJson(clqIndex)
  if (clqIdx === null) {
    detail.clq = `degraded: ${basename(clqIndex)} 缺失（未能检查 CLQ 阻塞）`
  } else {
    const rawItems = Array.isArray(clqIdx)
      ? clqIdx
      : (isRecord(clqIdx) && pyTruthy(clqIdx.items) ? clqIdx.items : [])
    const items = Array.isArray(rawItems) ? rawItems : []
    const blocking = items.filter(item =>
      isRecord(item)
      && fieldStr(item, 'severity').toLowerCase() === 'blocking'
      && !CLQ_RESOLVED_STATUS.has(fieldStr(item, 'status').toLowerCase()))
    detail.clq = `${blocking.length} 条 blocking CLQ 未决议`
    if (blocking.length > 0) {
      const ids = blocking.slice(0, 5).map((item) => {
        if (!isRecord(item)) return null
        const idValue = fieldValue(item, 'id', null)
        if (pyTruthy(idValue)) return idValue
        const clqValue = fieldValue(item, 'clq_id', null)
        return pyTruthy(clqValue) ? clqValue : null
      })
      return [false, `存在 ${blocking.length} 条 blocking CLQ 未决议（sample: ${pyListRepr(ids)}）`, detail]
    }
  }
  return [true, '', detail]
}

/** Count immediate children of every directory named `ui` below the UIUE root. */
function countUiTree(uiueDir: string): number {
  if (!isDirectory(uiueDir)) return 0
  let count = 0
  const walk = (dir: string, isRoot: boolean): void => {
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (_error) {
      // Unreadable directories contribute no entries.
      return
    }
    if (!isRoot && basename(dir) === 'ui') count += entries.length
    for (const entry of entries) {
      if (entry.isDirectory()) walk(join(dir, entry.name), false)
    }
  }
  walk(uiueDir, true)
  return count
}

/** Extract the lower-cased registry validation status. */
function registryStatus(registry: JsonRecord): string {
  const validation = registry.validation
  if (!isRecord(validation)) return ''
  const raw = validation.status
  return pyTruthy(raw) ? pyStr(raw).toLowerCase() : ''
}

/** Evaluate all nine gates and return pass state, blockers, and details. */
function gateBind(root: string, spec: string, args: Args): readonly [boolean, string[], JsonRecord] {
  const blocks: string[] = []
  const detail: JsonRecord = {}
  const verdictOk = new Set(
    args.reviewVerdictOk.split(',').map(item => item.trim().toLowerCase()).filter(item => item.length > 0),
  )

  const srs = resolve(root, args.srsDir, SRS_NAME.replace('{spec}', spec))
  if (!isFile(srs)) {
    blocks.push(`① SW-SRS 缺失：${srs}（先完成 SWE.1）`)
  } else {
    const [ok, why, reviewDetail] = checkReview(resolve(root, args.reviewDir), args.reviewGlob, verdictOk)
    detail.review = Object.keys(reviewDetail).length > 0 ? reviewDetail : why
    if (!ok) blocks.push(`① SWE.1 审查未通过：${why}`)
  }

  const idMap = resolve(root, args.srsDir, ID_MAP_NAME.replace('{spec}', spec))
  if (!isFile(idMap)) blocks.push(`② id-map 缺失：${idMap}`)

  const signalBindingPath = resolve(root, args.signalBinding)
  const signalBinding = readJson(signalBindingPath)
  if (signalBinding === null || !isRecord(signalBinding)) {
    blocks.push(`③ signal-binding.json 缺失/损坏：${signalBindingPath}（先跑 swe-analysis gen-signal-binding）`)
  } else if (fieldValue(signalBinding, 'schema', null) !== args.signalBindingSchema) {
    blocks.push(
      `③ signal-binding schema='${pyStr(fieldValue(signalBinding, 'schema', null))}'`
      + `（期望 ${args.signalBindingSchema}）`,
    )
  } else {
    detail.signal_count = fieldValue(signalBinding, 'signal_count', null)
  }

  const uiueDir = resolve(root, args.uiueDir)
  const uiCount = countUiTree(uiueDir)
  if (uiCount === 0) {
    detail.uiue = 'degraded: parsed_ui_ue/ ui 树为空 → 三源挂钩强制链关闭（V36 兜底口径）'
  } else {
    detail.uiue = `ui 树 ${uiCount} 项`
  }

  const pagesDir = resolve(root, args.pagesDir)
  const dynamicFiles = globPageFiles(pagesDir, 'dynamic-elements.json')
  if (dynamicFiles.length === 0) {
    blocks.push(
      `⑤ 无 dynamic-elements.json：${pagesDir}/*/dynamic-elements.json`
      + `（上游还原未完成或产物未落位——本命令不代跑，请先完成上游 ${args.upstream} 还原）`,
    )
  } else {
    detail.dynamic_pages = dynamicFiles.map(path => basename(dirname(path)))
  }

  const v1Files = globPageFiles(pagesDir, 'ui-ue-mapping-v1.md')
  const dynamicPages = new Set(dynamicFiles.map(path => basename(dirname(path))))
  const v1Pages = new Set(v1Files.map(path => basename(dirname(path))))
  const missingV1 = [...dynamicPages].filter(page => !v1Pages.has(page)).sort()
  if (missingV1.length > 0) {
    blocks.push(`⑥ 以下页缺 ui-ue-mapping-v1.md：${pyListRepr(missingV1)}`)
  } else if (v1Files.length > 0) {
    detail.mapping_v1_pages = [...v1Pages].sort()
  }
  const orphanV1 = [...v1Pages].filter(page => !dynamicPages.has(page)).sort()
  if (orphanV1.length > 0) {
    detail.restore_incomplete = 'degraded: 以下页有 v1 对照表但缺 dynamic-elements.json，'
      + `phase-2 动态登记证据路将不可用：${pyListRepr(orphanV1)}`
  }

  const registryPath = resolve(root, args.registryDir, REGISTRY_NAME.replace('{spec}', spec))
  const registry = readJson(registryPath)
  if (registry === null || !isRecord(registry)) {
    blocks.push(`⑦ registry 缺失/损坏：${registryPath}（先完成 SWE.3 yxspec-swe-arch-if）`)
  } else {
    const status = registryStatus(registry)
    detail.registry_status = status
    const okStatus = new Set(
      args.registryStatusOk.split(',').map(item => item.trim().toLowerCase()).filter(item => item.length > 0),
    )
    if (!okStatus.has(status)) {
      blocks.push(`⑦ registry validation.status='${status}'（需 ${pyListRepr([...okStatus].sort())}）`)
    }
    if (!pyTruthy(fieldValue(registry, 'interface_contract', {}))) {
      blocks.push('⑦ registry.interface_contract 为空（无 public API 可绑定）')
    }
  }

  const msgIdsPath = resolve(root, args.msgIds)
  if (!isFile(msgIdsPath)) {
    blocks.push(`⑧ 消息 ID 头缺失：${msgIdsPath}`
      + '（主绑定锚点，必需——确认 app_src 子模块已初始化）')
  } else {
    let count = 0
    try {
      count = Object.keys(loadMsgIds(msgIdsPath)).length
    } catch (_error) {
      count = 0
    }
    if (count === 0) {
      blocks.push(`⑧ 消息 ID 头无可解析枚举：${msgIdsPath}（格式异常？）`)
    } else {
      detail.msg_id_count = count
    }
  }

  const [blockersOk, blockersWhy, blockersDetail] = checkUfClq(
    resolve(root, args.feedbackIndex),
    resolve(root, args.clqIndex),
  )
  detail.blockers = blockersDetail
  if (!blockersOk) blocks.push(`⑨ ${blockersWhy}`)

  return [blocks.length === 0, blocks, detail]
}

/**
 * Evaluate the nine preflight gates and write the gate snapshot.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed output, and gate payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const root = resolve(ctx.cwd, args.root ?? '.')
  const asJson = Boolean(args.json)
  if (!isDirectory(root)) {
    return { exitCode: EXIT_INPUT, output: `[ui-lvgl/gate] BLOCK workspace 不存在：${root}` }
  }
  const specConfig = resolve(root, args.specConfig)
  const spec = args.specId || readSpecId(specConfig)
  if (!spec) {
    return {
      exitCode: EXIT_INPUT,
      output: `[ui-lvgl/gate] BLOCK spec_id 不可得：${specConfig} 缺 spec_id`
        + '（禁文件名 glob 反推——先建 project/config/yxspec.json）',
    }
  }

  try {
    const [ok, blocks, detail] = gateBind(root, spec, args)
    const payload: JsonRecord = {
      schema: 'yxspec.ui-lvgl-gate/v1',
      ok,
      gate: 'bind',
      spec_id: spec,
      workspace_root: root,
      checked_at: nowText(),
      blocking: blocks,
      detail,
    }
    const snapshotPath = resolve(root, args.snapshot)
    const lines: string[] = []
    try {
      mkdirSync(dirname(snapshotPath), { recursive: true })
      writeFileSync(snapshotPath, `${jsonText(payload)}\n`, 'utf8')
    } catch (error) {
      lines.push(`[ui-lvgl/gate] 快照写入失败：${errorMessage(error)}`)
    }
    if (asJson) lines.push(jsonText(payload))
    if (ok) {
      return { exitCode: EXIT_OK, output: lines.join('\n'), data: payload }
    }
    lines.push('[ui-lvgl/gate] BLOCK 阶段「bind」前置门禁失败：')
    for (const block of blocks) lines.push(`  - ${block}`)
    return { exitCode: EXIT_BLOCK, output: lines.join('\n'), data: payload }
  } catch (error) {
    return { exitCode: EXIT_INPUT, output: errorMessage(error) }
  }
}
