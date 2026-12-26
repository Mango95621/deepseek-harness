/**
 * Prepare SQT-TC worker dispatch units: render the faithful role prompt once,
 * write invocation and dispatch-plan traces, and report pending/skipped units.
 * Converted from `dispatch-batch-dispatch.py`.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-case-design/dispatch-batch-dispatch
 */

import { createHash } from 'node:crypto'
import { existsSync, globSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const NFR_SUBTYPES = ['PERF', 'ENV', 'COMPAT', 'SAFE', 'REL', 'USAB', 'REG', 'OTHER'] as const
const CATEGORY_DIR: Record<string, string> = { FUNC: 'func', NFR: 'nfr', IF: 'if' }
const TEMPLATE_OF: Record<string, string> = {
  FUNC: 'sqt-tc-func.md.tpl',
  NFR: 'sqt-tc-nfr.md.tpl',
  IF: 'sqt-tc-if.md.tpl',
}

/* jscpd:ignore-start -- Python-compatible path, glob, JSON, and hashing helpers. */

/** Convert paths to forward slashes. */
function toPosix(path: string): string {
  return path.replaceAll('\\', '/')
}

/** Join a base directory and a glob pattern using Python `os.path.join` semantics. */
function joinPattern(base: string, pattern: string): string {
  return isAbsolute(pattern) ? pattern : join(base, pattern)
}

/** List one glob pattern sorted and POSIX-normalized. */
function listGlob(cwd: string, pattern: string): string[] {
  return globSync(toPosix(pattern), { cwd }).map(toPosix).sort()
}

/** Read text with universal newline normalization. */
function readText(path: string): string {
  return readFileSync(path, 'utf8').replace(/\r\n?/g, '\n')
}

/** Read a path resolved against the workspace root. */
function readAt(cwd: string, path: string): string {
  return readText(resolve(cwd, path))
}

/** Whether a path exists relative to the workspace root. */
function existsAt(cwd: string, path: string): boolean {
  return existsSync(resolve(cwd, path))
}

/** Format the current local time as `YYYY-MM-DD HH:mm:ss`. */
function nowStr(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} `
    + `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
}

/** Python truthiness for parsed JSON values. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/** Format a value the way Python `str()` does for common JSON values. */
function pyStr(value: unknown): string {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'object') return JSON.stringify(value)
  if (typeof value === 'symbol') return value.toString()
  return 'None'
}

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Return an own property or a fallback when absent. */
function fieldOf(record: Record<string, unknown>, key: string, fallback: unknown): unknown {
  return Object.hasOwn(record, key) ? record[key] : fallback
}

/** SHA-256 hex digest of bytes. */
function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Write JSON with two-space indentation, creating parent directories. */
function writeJson(cwd: string, path: string, payload: unknown): void {
  const target = resolve(cwd, path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, JSON.stringify(payload, null, 2), 'utf8')
}

/* jscpd:ignore-end */

/** One prepared dispatch unit. */
interface Unit {
  unit: string
  cat_key: string
  top_category: string
  nfr_subtype: string
  protocol_type: string
  layers: string[]
  func_domains: Record<string, unknown>[]
  fd_mapping: Record<string, unknown>[]
  briefing_pack_path: string
  template_path: string
  output_path: string
  shard: number | null
  shard_total: number | null
  status?: string
  prompt_file?: string
  prompt_sha256?: string
  invocation?: string
  reason?: string
}

/** Options for building one dispatch unit. */
interface UnitOptions {
  fd_code?: string
  nfr_subtype?: string
  protocol?: string
  shard?: number | null
  shard_total?: number | null
  fd_mapping?: Record<string, unknown>[]
  func_domains?: Record<string, unknown>[]
}

/** Read `spec_id` from JSON or flat-YAML project config. */
function readSpecId(cwd: string, specConfig: string): string {
  if (specConfig === '' || !existsAt(cwd, specConfig)) return ''
  const raw = readAt(cwd, specConfig)
  try {
    const data: unknown = JSON.parse(raw)
    if (isRecord(data)) {
      const sid = data['spec_id']
      if (pyTruthy(sid)) return pyStr(sid)
    }
  } catch (_error) {
    // Non-JSON configs fall through to the flat-line parser.
    void _error
  }
  const match = /^\s*spec_id\s*:\s*["']?([\w.\-]+)["']?\s*$/m.exec(raw)
  if (match) return match[1] ?? ''
  return ''
}

/** Build one unit with paths decided by the orchestrator. */
function makeUnit(
  top: string,
  catKey: string,
  specId: string,
  briefDir: string,
  tcDir: string,
  templates: string,
  options: UnitOptions = {},
): Unit {
  const base = `sqt-tc-${catKey}-${specId}`
  const shard = options.shard ?? null
  const outName = shard !== null ? `${base}-p${shard}.md` : `${base}.md`
  return {
    unit: shard !== null ? `${catKey}-p${shard}` : catKey,
    cat_key: catKey,
    top_category: top,
    nfr_subtype: options.nfr_subtype ?? '',
    protocol_type: options.protocol ?? '',
    layers: ['single'],
    func_domains: options.func_domains ?? [],
    fd_mapping: options.fd_mapping ?? [],
    briefing_pack_path: toPosix(join(briefDir, `sqt-tc-brief-${catKey}.md`)),
    template_path: toPosix(join(templates, TEMPLATE_OF[top] ?? '')),
    output_path: toPosix(join(tcDir, CATEGORY_DIR[top] ?? '', outName)),
    shard,
    shard_total: options.shard_total ?? null,
  }
}

/** Build dispatch units from the inventory and existing brief files. */
function unitsFromInventory(
  cwd: string,
  inv: Record<string, unknown>,
  briefDir: string,
  tcDir: string,
  templates: string,
  specId: string,
  scope: string,
  domain: string,
  subtype: string,
  protocol: string,
  fdFallback: string,
  splits: ReadonlyMap<string, number>,
): Unit[] {
  const stats = isRecord(inv['stats']) ? inv['stats'] : {}
  const units: Unit[] = []

  if (scope === 'all' || scope === 'func') {
    const entries = Array.isArray(stats['func_domains']) ? stats['func_domains'] : []
    for (const entry of entries) {
      if (!isRecord(entry)) continue
      const rawFd = fieldOf(entry, 'fd_code', '')
      const fd = pyTruthy(rawFd) ? pyStr(rawFd).trim() : ''
      if (fd.length === 0 || (domain !== '' && fd !== domain)) continue
      const name = fieldOf(entry, 'name', '')
      units.push(makeUnit('FUNC', `func-${fd}`, specId, briefDir, tcDir, templates, {
        fd_code: fd,
        fd_mapping: [{ name, fd_code: fd }],
        func_domains: [{
          name,
          tr_anchor: fieldOf(entry, 'tr_anchor', ''),
          tr_id_range: fieldOf(entry, 'tr_id_range', ''),
          fd_code: fd,
        }],
      }))
    }
  }

  if (scope === 'all' || scope === 'nfr') {
    const subtotal = isRecord(stats['nfr_subtotal']) ? stats['nfr_subtotal'] : {}
    for (const sub of NFR_SUBTYPES) {
      if (subtype !== '' && sub !== subtype) continue
      if (!pyTruthy(subtotal[sub])) continue
      units.push(makeUnit('NFR', `nfr-${sub.toLowerCase()}`, specId, briefDir, tcDir, templates, {
        nfr_subtype: sub,
        fd_mapping: [{ name: '跨域通用', fd_code: fdFallback }],
      }))
    }
  }

  if ((scope === 'all' || scope === 'if') && !pyTruthy(stats['if_blocked'])) {
    for (const path of listGlob(cwd, joinPattern(briefDir, 'sqt-tc-brief-if-*.md'))) {
      const base = basename(path)
      const proto = base.slice('sqt-tc-brief-if-'.length, base.length - '.md'.length)
      if (proto.length === 0 || (protocol !== '' && proto !== protocol)) continue
      const rawSplit = splits.get(`if-${proto}`)
      const n = rawSplit !== undefined && rawSplit !== 0 ? rawSplit : 1
      for (let index = 1; index <= n; index += 1) {
        units.push(makeUnit('IF', `if-${proto}`, specId, briefDir, tcDir, templates, {
          protocol: proto,
          shard: n > 1 ? index : null,
          shard_total: n > 1 ? n : null,
          fd_mapping: [{ name: proto.toUpperCase(), fd_code: proto.toUpperCase() }],
        }))
      }
    }
  }
  return units
}

/** Whether an existing invocation trace is already done. */
function invocationDone(cwd: string, path: string): boolean {
  if (!existsAt(cwd, path)) return false
  try {
    const data: unknown = JSON.parse(readAt(cwd, path))
    if (!isRecord(data)) return false
    const status = pyStr(fieldOf(data, 'status', '')).toLowerCase()
    return status === 'done' || status === 'ok' || status === 'pass'
  } catch (_error) {
    // Malformed invocation traces are treated as not done.
    return false
  }
}

/** Parse `cat_key=n` split pairs from a comma-separated string. */
function parseSplits(raw: string): Map<string, number> {
  const splits = new Map<string, number>()
  for (const rawItem of raw.split(',')) {
    const item = rawItem.trim()
    if (item.length === 0 || !item.includes('=')) continue
    const index = item.indexOf('=')
    const key = item.slice(0, index).trim()
    const value = item.slice(index + 1).trim()
    if (!/^[+-]?\d+$/.test(value)) continue
    splits.set(key, Number.parseInt(value, 10))
  }
  return splits
}

/** Model-facing description of the dispatch preparation step. */
export const description = 'Prepare SQT-TC worker dispatch units: render the faithful role prompt, '
  + 'write invocation traces and dispatch-plan.json, and report pending/skipped units.'

/** Operation parameters mirroring the original `dispatch-batch-dispatch.py` CLI flags. */
export const parameters = {
  inventory: {
    type: 'string',
    required: true,
    description: 'Inventory summary context-inventory.json.',
  },
  briefDir: {
    type: 'string',
    required: true,
    description: 'Briefing Pack directory (existing briefs define units).',
  },
  tcDir: {
    type: 'string',
    required: true,
    description: 'SQT-TC artifact root.',
  },
  templates: {
    type: 'string',
    required: true,
    description: 'Category template directory.',
  },
  specConfig: {
    type: 'string',
    required: true,
    description: 'Project constitution (sole spec_id source).',
  },
  rolePrompt: {
    type: 'string',
    required: true,
    description: 'Faithful worker role prompt file.',
  },
  dispatchRoot: {
    type: 'string',
    required: true,
    description: 'Rendered prompt artifact root.',
  },
  invocationsRoot: {
    type: 'string',
    required: true,
    description: 'Invocation trace root.',
  },
  fdShortFallback: {
    type: 'string',
    default: 'SYS',
    description: 'Cross-domain fallback FD code for NFR units.',
  },
  scope: {
    type: 'string',
    default: 'all',
    enum: ['all', 'func', 'nfr', 'if'],
    description: 'Round scope.',
  },
  domain: {
    type: 'string',
    default: '',
    description: 'Single FUNC domain short code.',
  },
  subtype: {
    type: 'string',
    default: '',
    description: 'Single NFR subtype.',
  },
  protocol: {
    type: 'string',
    default: '',
    description: 'Single IF protocol short code.',
  },
  split: {
    type: 'string',
    default: '',
    description: 'Comma-separated cat_key=n shard counts.',
  },
  inlineThresholdKb: {
    type: 'integer',
    default: 4,
    description: 'Inline exception threshold in KB.',
  },
  windowMax: {
    type: 'integer',
    default: 7,
    description: 'Sliding-window concurrency cap.',
  },
  rulesInline: {
    type: 'string',
    default: 'worker-doc-base,ref-bigfile-io',
    description: 'Comma-separated inlined slice ids recorded as trace fields.',
  },
  force: {
    type: 'boolean',
    description: 'Ignore existing outputs and force re-dispatch.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Dispatch plan trace JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is already JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run dispatch preparation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  const issues: string[] = []
  const stats: Record<string, unknown> = {}
  const scope = args.scope ?? 'all'
  const domain = args.domain ?? ''
  const subtype = args.subtype ?? ''
  const protocol = args.protocol ?? ''
  const fdFallback = args.fdShortFallback ?? 'SYS'
  const inlineThresholdKb = args.inlineThresholdKb ?? 4
  const windowMax = args.windowMax ?? 7
  const rulesInline = args.rulesInline ?? 'worker-doc-base,ref-bigfile-io'
  const force = args.force === true
  const slices = rulesInline.split(',').map(item => item.trim()).filter(item => item.length > 0)

  let inv: Record<string, unknown> = {}
  if (!existsAt(cwd, args.inventory)) {
    issues.push(`盘点摘要缺失: ${args.inventory}（先跑 load-context 步）`)
  } else {
    try {
      const data: unknown = JSON.parse(readAt(cwd, args.inventory))
      if (isRecord(data)) inv = data
    } catch (_error) {
      issues.push(`盘点摘要不可解析: ${args.inventory}`)
    }
  }
  if (!existsAt(cwd, args.rolePrompt)) {
    issues.push(`worker role 正文缺失: ${args.rolePrompt}（assets/prompts/case-worker.md，禁止凭记忆派发）`)
  }

  const specId = readSpecId(cwd, args.specConfig)
  if (specId === '') {
    issues.push(`spec_id 不可得（${args.specConfig} 缺 spec_id 字段）——派发 payload 必须显式注入`)
  }

  const roleBytes = existsAt(cwd, args.rolePrompt)
    ? readFileSync(resolve(cwd, args.rolePrompt))
    : Buffer.alloc(0)
  const promptSha = sha256(roleBytes)
  stats['role_prompt_bytes'] = roleBytes.length
  stats['prompt_sha256'] = promptSha

  let units = issues.length === 0
    ? unitsFromInventory(
      cwd,
      inv,
      args.briefDir,
      args.tcDir,
      args.templates,
      specId,
      scope,
      domain,
      subtype,
      protocol,
      fdFallback,
      parseSplits(args.split ?? ''),
    )
    : []

  const missingBriefs = units
    .map(unit => unit.briefing_pack_path)
    .filter(path => !existsAt(cwd, path))
  if (missingBriefs.length > 0) {
    issues.push('Briefing Pack 缺失（先跑 brief-pack 步）: '
      + [...new Set(missingBriefs)].sort().join(', '))
    units = []
  }

  const dispatchRoot = args.dispatchRoot.replace(/[/\\]+$/g, '')
  const invocationsRoot = args.invocationsRoot.replace(/[/\\]+$/g, '')
  mkdirSync(resolve(cwd, dispatchRoot), { recursive: true })
  mkdirSync(resolve(cwd, invocationsRoot), { recursive: true })

  const planUnits: Unit[] = []
  for (const unit of units) {
    const outPath = unit.output_path
    const invPath = toPosix(join(invocationsRoot, `${unit.unit}.json`))
    const promptFile = toPosix(join(dispatchRoot, `sqt-case-worker-${unit.unit}.md`))
    const done = invocationDone(cwd, invPath)
    const exists = existsAt(cwd, outPath) && !force
    if (exists || done) {
      unit.status = 'skipped-done'
      unit.prompt_file = promptFile
      unit.prompt_sha256 = promptSha
      unit.invocation = invPath
      unit.reason = exists ? '产物已存在' : '留痕已 done（幂等）'
      planUnits.push(unit)
      continue
    }
    if (!(existsAt(cwd, promptFile) && sha256(readFileSync(resolve(cwd, promptFile))) === promptSha)) {
      const promptTarget = resolve(cwd, promptFile)
      mkdirSync(dirname(promptTarget), { recursive: true })
      writeFileSync(promptTarget, roleBytes)
    }
    unit.status = 'pending'
    unit.prompt_file = promptFile
    unit.prompt_sha256 = promptSha
    unit.invocation = invPath
    planUnits.push(unit)
    writeJson(cwd, invPath, {
      unit: unit.unit,
      cat_key: unit.cat_key,
      worker_role: 'sqt-case-worker',
      top_category: unit.top_category,
      nfr_subtype: unit.nfr_subtype,
      protocol_type: unit.protocol_type,
      shard: unit.shard,
      prompt_path: toPosix(args.rolePrompt),
      prompt_file: promptFile,
      prompt_sha256: promptSha,
      rules_inline: slices.map(slice => ({
        slice_id: slice,
        sha256: promptSha,
        inlined_in: promptFile,
      })),
      briefing_pack_path: unit.briefing_pack_path,
      template_path: unit.template_path,
      output_path: unit.output_path,
      spec_id: specId,
      dispatched_at: nowStr(),
      status: 'pending',
    })
  }

  const pending = planUnits.filter(unit => unit.status === 'pending')
  const skipped = planUnits.filter(unit => unit.status === 'skipped-done')
  const inlineAllowed = units.length > 0
    && roleBytes.length <= inlineThresholdKb * 1024
    && pending.length <= 1
  const invStats = isRecord(inv['stats']) ? inv['stats'] : {}
  stats['units'] = planUnits.length
  stats['pending'] = pending.length
  stats['skipped_done'] = skipped.length
  stats['scope'] = scope
  stats['domain'] = domain
  stats['subtype'] = subtype
  stats['protocol'] = protocol
  stats['window_max'] = windowMax
  stats['channel'] = inlineAllowed ? 'inline' : 'spawn-file'
  stats['inline_allowed'] = inlineAllowed
  stats['if_blocked'] = pyTruthy(invStats['if_blocked'])
  stats['spec_id'] = specId
  stats['dispatch_root'] = dispatchRoot
  stats['invocations_root'] = invocationsRoot

  const rc = issues.length > 0 ? 1 : pending.length === 0 && skipped.length === 0 ? 2 : 0
  const result = {
    ok: rc !== 1,
    rc,
    stats,
    units: planUnits,
    issues,
    plan_note: '主 agent 只据本计划成批派发（同一条 assistant 消息内 N 个 invoke），'
      + '禁止为派发 Read prompt_file 全文（盲派发）',
    mode: 'dispatch-prepare',
    checked_at: nowStr(),
  }
  writeJson(cwd, args.out, result)
  return { exitCode: rc !== 1 ? 0 : 1, output: JSON.stringify(result, null, 2), data: result }
}
