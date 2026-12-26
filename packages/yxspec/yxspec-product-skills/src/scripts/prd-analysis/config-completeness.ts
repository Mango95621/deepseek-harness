/**
 * PRD pipeline config-completeness gate: compare keys read by code against the
 * effective config and baseline, check agent prompt paths, and verify baseline
 * defaults against config defaults.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/config-completeness
 */

import { existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  asArray,
  asRecord,
  errorMessage,
  isRecord,
  jsonDumps,
  pyRepr,
  pyStr,
  readUtf8,
  type JsonRecord,
} from './py-compat.ts'
import { loadYaml } from './yaml-io.ts'
import { DERIVED_KEYS } from './config-gen.ts'
import { PKG_ROOT } from './config.ts'

/** Model-facing description of the config-completeness gate. */
export const description = 'PRD config completeness gate: compare code-read keys against the effective config and baseline.'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  scripts: {
    type: 'string',
    description: 'Scripts directory to scan (defaults to this module directory).',
  },
  config: {
    type: 'string',
    description: 'Effective configuration file path.',
  },
  base: {
    type: 'string',
    description: 'Framework baseline YAML path.',
  },
  root: {
    type: 'string',
    description: 'Project root used to check agent prompt paths.',
  },
  json: {
    type: 'boolean',
    description: 'Emit JSON instead of the human-readable report.',
  },
  diff: {
    type: 'boolean',
    description: 'Only print the diff (default behaviour).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const SELF_NAMES = new Set(['config_completeness.py', 'config-completeness.ts'])

/** Configuration variable roots scanned for reads. */
export const CONFIG_ROOTS: ReadonlySet<string> = new Set(['cfg', 'config', '_cfg'])

/** Common data-field names excluded from top-level config keys. */
export const DATA_FIELD_NAMES: ReadonlySet<string> = new Set([
  'title', 'name', 'value', 'count', 'entries', 'params', 'mode', 'type',
  'id', 'status', 'file', 'section', 'sentence', 'reason', 'source', 'desc',
  'path', 'text', 'index', 'level', 'label', 'kind', 'action', 'result',
  'items', 'data', 'key', 'content', 'body', 'line', 'size', 'unit',
])

const AGENT_PATH_RE = /["'](@pkg\/prompts\/[\w.\-]+\.md)["']/g

const DERIVED_KEY_PATHS: ReadonlySet<string> = new Set([
  'spec_id',
  'anchor_overlay',
])

const OVERRIDE_ONLY_KEYS: ReadonlySet<string> = new Set([
  'extract.model',
  'extract.model_overrides',
])

/**
 * Derived key set: literal derived keys plus `config_gen.DERIVED_KEYS`.
 * @returns derived dotted key paths.
 */
export function derivedKeyPaths(): Set<string> {
  const out = new Set<string>(DERIVED_KEY_PATHS)
  for (const path of DERIVED_KEYS) out.add(path.map(String).join('.'))
  return out
}

/** Meta policy annotation regex. */
export const META_RE = /#\s*@meta\s+(?<kv>[^\n]*)$/

/** YAML key line regex. */
export const KEY_RE = /^(?<indent>\s*)(?<key>[A-Za-z_][\w\-]*)\s*:/

/** Policy name for required configuration keys. */
export const POLICY_REQUIRED = 'required'
/** Policy name for keys with fillable defaults. */
export const POLICY_FILL = 'fill'
/** Policy name for warning-only keys. */
export const POLICY_WARN = 'warn'
/** Policy name for policy-controlled keys. */
export const POLICY_POLICY = 'policy'
/** Policy name for derived keys. */
export const POLICY_DERIVED = 'derived'

/** Valid policy names. */
export const VALID_POLICIES: ReadonlySet<string> = new Set([
  POLICY_REQUIRED, POLICY_FILL, POLICY_WARN, POLICY_POLICY, POLICY_DERIVED,
])

function parseLiteral(text: string): { ok: boolean; value: unknown } {
  const t = text.trim()
  if (t === 'True' || t === 'true') return { ok: true, value: true }
  if (t === 'False' || t === 'false') return { ok: true, value: false }
  if (t === 'None' || t === 'null') return { ok: true, value: null }
  if (/^[+-]?\d+$/.test(t)) return { ok: true, value: Number.parseInt(t, 10) }
  if (/^[+-]?(?:\d+\.\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(t)) return { ok: true, value: Number.parseFloat(t) }
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return { ok: true, value: t.slice(1, -1) }
  }
  if (t === '[]') return { ok: true, value: [] }
  if (t === '{}') return { ok: true, value: {} }
  if ((t.startsWith('[') && t.endsWith(']')) || (t.startsWith('{') && t.endsWith('}'))) {
    try {
      const jsonish = t
        .replace(/([{,]\s*)([A-Za-z_][\w]*)\s*:/g, '$1"$2":')
        .replaceAll("'", '"')
      return { ok: true, value: JSON.parse(jsonish) }
    } catch (_error) {
      return { ok: false, value: t }
    }
  }
  return { ok: false, value: t }
}

interface PyScanResult {
  keys: Set<string>
  defaults: Record<string, unknown[]>
  consts: Record<string, unknown>
}

/** Heuristic scanner for legacy `.py` sources (AST-free approximation). */
function scanPythonSource(text: string): PyScanResult {
  const keys = new Set<string>()
  const defaults: Record<string, unknown[]> = {}
  const consts: Record<string, unknown> = {}
  const parentMap: Record<string, string> = {}
  const addKey = (path: string | null, fallback?: string): void => {
    if (!path) return
    keys.add(path)
    if (fallback !== undefined) (defaults[path] ??= []).push(fallback)
  }
  const resolveVar = (name: string): string | null => {
    if (CONFIG_ROOTS.has(name)) return ''
    return parentMap[name] ?? null
  }
  const chainKeys = (expr: string): string[] => {
    const out: string[] = []
    for (const m of expr.matchAll(/\.(?:get|setdefault|pop)\(\s*["']([^"']+)["']\s*(?:,\s*([^)]+))?\)/g)) {
      out.push(m[1] ?? '')
      void m[2]
    }
    return out
  }
  for (const line of text.split('\n')) {
    // Module-level constant assignments.
    const cm = /^([A-Z_][A-Z0-9_]*)\s*=\s*(.+)$/.exec(line)
    if (cm !== null) {
      const lit = parseLiteral(cm[2] ?? '')
      if (lit.ok) consts[cm[1] ?? ''] = lit.value
    }
    // Variable assignments tracking config parents.
    const am = /^(\s*)([A-Za-z_]\w*)\s*=\s*(.+)$/.exec(line)
    if (am !== null) {
      const rhs = am[3] ?? ''
      const recv = /^([A-Za-z_]\w*)\.(?:get|setdefault)\(\s*["']([^"']+)["']/.exec(rhs)
      if (recv !== null) {
        const base = resolveVar(recv[1] ?? '')
        if (base !== null) parentMap[am[2] ?? ''] = base ? `${base}.${recv[2]}` : (recv[2] ?? '')
      } else {
        const prop = /^([A-Za-z_]\w*)\.([A-Za-z_]\w*)\s*$/.exec(rhs)
        if (prop !== null) {
          const base = resolveVar(prop[1] ?? '')
          if (base !== null) parentMap[am[2] ?? ''] = base ? `${base}.${prop[2]}` : (prop[2] ?? '')
        }
      }
    }
    // Calls with literal keys, including inline chains.
    // oxlint-disable-next-line @stylistic/max-len
    const callRe = /([A-Za-z_]\w*)(?:\.(?:get|setdefault|pop)\(\s*["'][^"']+["']\s*(?:,\s*([^)]+))?\))?(?:\.(?:get|setdefault|pop)\(\s*["']([^"']+)["']\s*(?:,\s*([^)]+))?\))+/g
    for (const m of line.matchAll(callRe)) {
      const root = m[1] ?? ''
      const base = resolveVar(root)
      if (base === null) continue
      const chain = chainKeys(m[0])
      let path = base
      for (let i = 0; i < chain.length; i += 1) {
        path = path ? `${path}.${chain[i]}` : (chain[i] ?? '')
        addKey(path)
      }
      const tail = /\.(?:get|setdefault)\(\s*["']([^"']+)["']\s*,\s*(.+?)\)\s*$/.exec(m[0])
      if (tail !== null && path) {
        const lit = parseLiteral(tail[2] ?? '')
        if (lit.ok) {
          const key = base ? `${base}.${tail[1]}` : (tail[1] ?? '')
          ;(defaults[key] ??= []).push(lit.value)
        }
      }
    }
  }
  return { keys, defaults, consts }
}

/** Heuristic scanner for converted TypeScript sources. */
function scanTypeScriptSource(text: string): PyScanResult {
  const keys = new Set<string>()
  const defaults: Record<string, unknown[]> = {}
  const consts: Record<string, unknown> = {}
  const parentMap: Record<string, string> = {}
  const resolveVar = (name: string): string | null => {
    if (CONFIG_ROOTS.has(name)) return ''
    return parentMap[name] ?? null
  }
  for (const m of text.matchAll(/\bconst\s+([A-Z_][A-Z0-9_]*)\s*=\s*(["'])([^"']*)\2/g)) {
    consts[m[1] ?? ''] = m[3] ?? ''
  }
  for (const m of text.matchAll(/\bconst\s+([A-Za-z_]\w*)\s*=\s*(?:asRecord\()?([A-Za-z_]\w*)(?:\)|\.([A-Za-z_]\w*))?/g)) {
    const base = resolveVar(m[2] ?? '')
    if (base === null) continue
    if (m[3]) parentMap[m[1] ?? ''] = base ? `${base}.${m[3]}` : (m[3] ?? '')
    else parentMap[m[1] ?? ''] = base
  }
  for (const m of text.matchAll(/\b(?:cfg|config|_cfg)\.get\(\s*["']([^"']+)["']/g)) {
    keys.add(m[1] ?? '')
  }
  for (const m of text.matchAll(/\bsetDefault\(\s*([A-Za-z_]\w*)\s*,\s*["']([^"']+)["']\s*,\s*((?:["'][^"']*["']|[^),]+))/g)) {
    const base = resolveVar(m[1] ?? '')
    if (base === null) continue
    const key = base ? `${base}.${m[2]}` : (m[2] ?? '')
    keys.add(key)
    const raw = (m[3] ?? '').trim()
    const constMatch = /^([A-Z_][A-Z0-9_]*)$/.exec(raw)
    if (constMatch !== null && Object.hasOwn(consts, constMatch[1] ?? '')) {
      (defaults[key] ??= []).push(consts[constMatch[1] ?? ''])
    } else {
      const lit = parseLiteral(raw)
      if (lit.ok) (defaults[key] ??= []).push(lit.value)
    }
  }
  for (const [varName, path] of Object.entries(parentMap)) {
    if (!path) continue
    for (const m of text.matchAll(new RegExp(`\\b${varName}\\.([A-Za-z_]\\w*)`, 'g'))) {
      const prop = m[1] ?? ''
      if (['get', 'set', 'map', 'filter', 'length', 'slice', 'includes', 'then', 'catch', 'forEach', 'some', 'every', 'find', 'push', 'join', 'trim', 'toLowerCase', 'toUpperCase', 'replace', 'split'].includes(prop)) continue
      keys.add(`${path}.${prop}`)
    }
  }
  return { keys, defaults, consts }
}

/**
 * Scan a scripts directory for config keys read by code.
 * @param scriptsDir - directory containing `.py` or `.ts` scripts.
 * @param extraSkip - extra top-level field names to ignore.
 * @returns key set and origin file lists.
 */
export function collectCodeKeys(
  scriptsDir: string,
  extraSkip: readonly string[] | null = null,
): [Set<string>, Record<string, string[]>] {
  const skip = new Set<string>([...DATA_FIELD_NAMES, ...(extraSkip ?? [])])
  const keys = new Set<string>()
  const origins: Record<string, string[]> = {}
  if (!existsSync(scriptsDir) || !statSync(scriptsDir).isDirectory()) return [keys, origins]
  const names = readdirSync(scriptsDir).sort()
  for (const name of names) {
    if (SELF_NAMES.has(name)) continue
    if (!name.endsWith('.py') && !name.endsWith('.ts')) continue
    const full = join(scriptsDir, name)
    let stat
    try {
      stat = statSync(full)
    } catch (_error) {
      continue
    }
    if (!stat.isFile()) continue
    let raw: Set<string>
    try {
      const text = readUtf8(full, true)
      const scanned = name.endsWith('.py') ? scanPythonSource(text) : scanTypeScriptSource(text)
      raw = scanned.keys
    } catch (_error) {
      continue
    }
    for (const k of raw) {
      if (k.startsWith('_')) continue
      if (!k.includes('.') && skip.has(k)) continue
      if (k.length < 2) continue
      keys.add(k)
      ;(origins[k] ??= []).push(name)
    }
  }
  return [keys, origins]
}

/**
 * Extract fallback default values per config key from scripts.
 * @param scriptsDir - scripts directory.
 * @returns key → default value candidates.
 */
export function collectCodeDefaults(scriptsDir: string): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {}
  if (!existsSync(scriptsDir) || !statSync(scriptsDir).isDirectory()) return out
  for (const name of readdirSync(scriptsDir).sort()) {
    if (SELF_NAMES.has(name)) continue
    if (!name.endsWith('.py') && !name.endsWith('.ts')) continue
    const full = join(scriptsDir, name)
    try {
      if (!statSync(full).isFile()) continue
      const text = readUtf8(full, true)
      const scanned = name.endsWith('.py') ? scanPythonSource(text) : scanTypeScriptSource(text)
      for (const [k, vals] of Object.entries(scanned.defaults)) {
        if (k.startsWith('_')) continue
        ;(out[k] ??= []).push(...vals)
      }
    } catch (_error) {
      continue
    }
  }
  return out
}

/**
 * Parse `# @meta auto=<policy>` annotations from baseline text.
 * @param baseText - config.base.yaml text.
 * @returns dotted key path → policy.
 */
export function parseMetaPolicies(baseText: string): Record<string, string> {
  const out: Record<string, string> = {}
  const stack: Array<[number, string]> = []
  for (const line of baseText.split(/\r?\n/)) {
    const km = KEY_RE.exec(line)
    if (km === null) continue
    const indent = (km.groups?.indent ?? '').length
    const key = km.groups?.key ?? ''
    while (stack.length > 0 && (stack.at(-1)?.[0] ?? 0) >= indent) stack.pop()
    stack.push([indent, key])
    const path = stack.map(([, k]) => k).join('.')
    const mm = META_RE.exec(line)
    if (mm !== null) {
      let policy = ''
      for (const tok of (mm.groups?.kv ?? '').split(/\s+/)) {
        if (tok.startsWith('auto=')) policy = tok.split('=').slice(1).join('=').trim()
      }
      if (VALID_POLICIES.has(policy)) out[path] = policy
    }
  }
  return out
}

function hasKey(configKeys: ReadonlySet<string>, k: string): boolean {
  if (configKeys.has(k)) return true
  for (const x of configKeys) {
    if (x.startsWith(`${k}.`)) return true
  }
  for (const x of configKeys) {
    if (k.startsWith(`${x}.`)) return true
  }
  return false
}

const ABSENT = Symbol('absent')

function isBlank(val: unknown): boolean {
  if (val === null || val === undefined || val === ABSENT) return true
  if (typeof val === 'string') return val.trim().length === 0
  if (Array.isArray(val)) return val.length === 0
  if (isRecord(val)) return Object.keys(val).length === 0
  return false
}

/**
 * Build the completeness report comparing code reads to effective keys.
 * @param codeKeys - config keys read by code.
 * @param effectiveKeys - leaf keys declared in the effective config.
 * @param origins - key → source files.
 * @param policies - key → meta policy.
 * @param exempt - exempt keys (defaults to derived and override-only keys).
 * @param effectiveDoc - effective config document for blank required checks.
 * @param baseKeys - baseline leaf keys.
 * @returns report record.
 */
export function buildReport(
  codeKeys: ReadonlySet<string>,
  effectiveKeys: ReadonlySet<string>,
  origins: Record<string, string[]> = {},
  policies: Record<string, string> = {},
  exempt: ReadonlySet<string> | null = null,
  effectiveDoc: JsonRecord | null = null,
  baseKeys: ReadonlySet<string> = new Set(),
): JsonRecord {
  const exemptSet = exempt ?? new Set<string>([...derivedKeyPaths(), ...OVERRIDE_ONLY_KEYS])
  const missing: Record<string, { policy: string; sources: string[]; reason: string; in_base?: boolean }> = {}
  for (const k of [...codeKeys].sort()) {
    if (exemptSet.has(k)) continue
    if (hasKey(effectiveKeys, k)) continue
    missing[k] = {
      policy: policies[k] ?? '',
      sources: [...new Set(origins[k] ?? [])].sort(),
      reason: 'undeclared',
    }
  }
  if (effectiveDoc !== null && effectiveDoc !== undefined) {
    for (const [k, pol] of Object.entries(policies)) {
      if (pol !== POLICY_REQUIRED || Object.hasOwn(missing, k) || exemptSet.has(k)) continue
      if (isBlank(digPath(effectiveDoc, k))) {
        missing[k] = {
          policy: POLICY_REQUIRED,
          sources: [...new Set(origins[k] ?? [])].sort(),
          reason: 'empty_value',
        }
      }
    }
  }
  const byPolicy: Record<string, string[]> = {}
  for (const [k, info] of Object.entries(missing)) {
    const pol = info.policy || '(未标注)'
    ;(byPolicy[pol] ??= []).push(k)
  }
  for (const [k, info] of Object.entries(missing)) {
    info.in_base = Boolean(k in baseKeys)
      || [...baseKeys].some(x => x.startsWith(`${k}.`))
      || [...baseKeys].some(x => k.startsWith(`${x}.`))
  }
  const needsDecision = Object.entries(missing)
    .filter(([, i]) => i.policy === POLICY_REQUIRED).map(([k]) => k).sort()
  const autoFillable = Object.entries(missing)
    .filter(([, i]) => i.policy !== POLICY_REQUIRED && i.in_base).map(([k]) => k).sort()
  const undeclared = Object.entries(missing)
    .filter(([, i]) => !i.in_base).map(([k]) => k).sort()
  const sortedByPolicy: Record<string, string[]> = {}
  for (const [p, v] of Object.entries(byPolicy).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    sortedByPolicy[p] = [...v].sort()
  }
  return {
    declared_count: effectiveKeys.size,
    code_read_count: codeKeys.size,
    missing_count: Object.keys(missing).length,
    exempt_count: exemptSet.size,
    needs_decision: needsDecision,
    auto_fillable: autoFillable,
    undeclared,
    missing,
    by_policy: sortedByPolicy,
  }
}

function digPath(doc: unknown, dotted: string): unknown {
  let cur: unknown = doc
  for (const part of dotted.split('.')) {
    if (!isRecord(cur) || !Object.hasOwn(cur, part)) return ABSENT
    cur = cur[part]
  }
  return cur
}

function resolveConst(val: unknown, consts: Record<string, unknown>): unknown {
  if (typeof val === 'string' && val.startsWith('<const:') && val.endsWith('>')) {
    const name = val.slice('<const:'.length, -1)
    return Object.hasOwn(consts, name) ? consts[name] : val
  }
  return val
}

/**
 * Assert baseline defaults match code defaults for the same keys.
 * @param scriptsDir - scripts directory.
 * @param basePathValue - baseline YAML path.
 * @returns mismatches (empty when consistent).
 */
export function checkFrameworkDefaults(
  scriptsDir: string,
  basePathValue: string,
): JsonRecord[] {
  const baseText = readUtf8(basePathValue)
  const base = asRecord(loadYaml(baseText) || {})
  const pyPath = join(scriptsDir, 'config.py')
  const tsPath = join(scriptsDir, 'config.ts')
  const sourcePath = existsSync(pyPath) ? pyPath : (existsSync(tsPath) ? tsPath : null)
  if (sourcePath === null) {
    return [{ key: '<config.py>', base: '', code: '', kind: 'file_missing' }]
  }
  let scanned: PyScanResult
  if (sourcePath.endsWith('.py')) {
    scanned = scanPythonSource(readUtf8(sourcePath, true))
  } else {
    scanned = scanTypeScriptSource(readUtf8(sourcePath, true))
    // Also read constants from sibling baseline/config modules when available.
    for (const extra of ['config.ts', 'config-gen.ts']) {
      const p = join(scriptsDir, extra)
      if (existsSync(p) && p !== sourcePath) {
        const extraScan = scanTypeScriptSource(readUtf8(p, true))
        for (const [k, v] of Object.entries(extraScan.consts)) {
          if (!Object.hasOwn(scanned.consts, k)) scanned.consts[k] = v
        }
      }
    }
  }
  const consts = scanned.consts
  const defaults = scanned.defaults
  const exempt = new Set<string>([...derivedKeyPaths(), ...OVERRIDE_ONLY_KEYS])
  const bad: JsonRecord[] = []
  for (const key of Object.keys(defaults).sort()) {
    if (exempt.has(key) || [...exempt].some(e => key.startsWith(`${e}.`))) continue
    const vals = defaults[key] ?? []
    const baseVal = digPath(base, key)
    if (baseVal === ABSENT) {
      bad.push({
        key,
        base: '<未声明>',
        code: [...new Set(vals.map(v => pyRepr(v)))].sort().join(' / '),
        kind: 'missing_in_base',
      })
      continue
    }
    const resolvedAll = vals.map(v => resolveConst(v, consts))
    if (resolvedAll.some(r => jsonEqualValue(r, baseVal))) continue
    if (resolvedAll.some(r => isRecord(r) && Object.keys(r).length === 0) && isRecord(baseVal)) continue
    if (resolvedAll.some(r => typeof r === 'number' && typeof baseVal === 'number' && Number(r) === Number(baseVal))) continue
    bad.push({
      key,
      base: pyRepr(baseVal),
      code: [...new Set(resolvedAll.map(r => pyRepr(r)))].sort().join(' / '),
      kind: 'value_mismatch',
    })
  }
  return bad
}

function jsonEqualValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== typeof b) return false
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => jsonEqualValue(v, b[i]))
  }
  if (isRecord(a) && isRecord(b)) {
    const ak = Object.keys(a)
    const bk = Object.keys(b)
    return ak.length === bk.length && ak.every(k => Object.hasOwn(b, k) && jsonEqualValue(a[k], b[k]))
  }
  return false
}

/**
 * Verify that `@pkg/prompts/*.md` references in scripts resolve to real files.
 * @param scriptsDir - scripts directory.
 * @param root - project root for non-`@pkg` paths.
 * @returns missing path records.
 */
export function checkAgentPaths(scriptsDir: string, root: string): JsonRecord[] {
  const bad: JsonRecord[] = []
  const seen = new Set<string>()
  if (!existsSync(scriptsDir) || !statSync(scriptsDir).isDirectory()) return bad
  for (const name of readdirSync(scriptsDir).sort()) {
    if (SELF_NAMES.has(name)) continue
    if (!name.endsWith('.py') && !name.endsWith('.ts')) continue
    const full = join(scriptsDir, name)
    try {
      if (!statSync(full).isFile()) continue
      const text = readUtf8(full, true)
      AGENT_PATH_RE.lastIndex = 0
      for (const m of text.matchAll(AGENT_PATH_RE)) {
        const rel = m[1] ?? ''
        if (seen.has(rel)) continue
        seen.add(rel)
        const p = rel.startsWith('@pkg/') ? join(PKG_ROOT, rel.slice('@pkg/'.length)) : join(root, rel)
        if (!existsSync(p) || !statSync(p).isFile()) {
          bad.push({ path: rel, defined_in: name })
        }
      }
    } catch (_error) {
      continue
    }
  }
  return bad
}

/**
 * Render the human-readable completeness report.
 * @param report - report from {@link buildReport}.
 * @param agentMissing - missing agent path records.
 * @param frameworkMismatch - baseline-default mismatches.
 * @returns report text lines.
 */
export function formatReport(
  report: JsonRecord,
  agentMissing: JsonRecord[] | null = null,
  frameworkMismatch: JsonRecord[] | null = null,
): string {
  const L: string[] = []
  const need = asArray(report.needs_decision).map(pyStr)
  const auto = asArray(report.auto_fillable).map(pyStr)
  const undecl = asArray(report.undeclared).map(pyStr)
  L.push('='.repeat(72))
  L.push('PRD 配置完备性门禁（UF-20260921-001）')
  L.push('='.repeat(72))
  L.push(`  生效配置声明键 : ${pyStr(report.declared_count)}`)
  L.push(`  代码读取键     : ${pyStr(report.code_read_count)}`)
  L.push('')
  L.push(`  ┌─ 需人决策（外部事实，禁止自动填）: ${need.length}`)
  L.push(`  ├─ 自动可补（基线已声明，--write 即补齐）: ${auto.length}`)
  L.push(`  └─ 真未声明（基线漏声明，属缺陷）: ${undecl.length}`)
  const missing = asRecord(report.missing)
  if (need.length > 0) {
    L.push('')
    L.push('  ── ★ 需人决策（Step 0.5 一次性呈现，勿逐项追问）')
    for (const k of need) {
      const info = asRecord(missing[k])
      const src = asArray(info.sources).slice(0, 3).map(pyStr).join(',') || '—'
      L.push(`     [${pyStr(info.reason ?? '?')}] ${k.padEnd(32)} <- ${src}`)
    }
  }
  if (undecl.length > 0) {
    L.push('')
    L.push('  ── 真未声明（基线漏声明 → 补 config.base.yaml）')
    for (const k of undecl) {
      const src = asArray(asRecord(missing[k]).sources).slice(0, 3).map(pyStr).join(',') || '—'
      L.push(`     ${k.padEnd(44)} <- ${src}`)
    }
  }
  if (auto.length > 0) {
    L.push('')
    L.push('  ── 自动可补（无需人决；跑 gen-config --write 即落盘）')
    for (const k of auto.slice(0, 12)) L.push(`     ${k}`)
    if (auto.length > 12) L.push(`     ... 其余 ${auto.length - 12} 项（--json 查看全量）`)
    if (report.declared_count === 0) {
      L.push('')
      L.push('  ⚠ 生效配置整份缺失：请先 `gen-config --write` 生成，')
      L.push('    再重跑本门禁 —— 届时只剩「需人决策」项。')
    }
  }
  if (agentMissing && agentMissing.length > 0) {
    L.push('')
    L.push(`  ── agent 路径悬空（${agentMissing.length}）`)
    for (const a of agentMissing) {
      L.push(`     ${pyStr(a.path)}  <- ${pyStr(a.defined_in)}`)
    }
  }
  if (frameworkMismatch && frameworkMismatch.length > 0) {
    L.push('')
    L.push(`  ── framework_defaults_check 不一致（${frameworkMismatch.length}）`)
    L.push('     （config.base.yaml ↔ config.py setdefault 漂移）')
    for (const b of frameworkMismatch) {
      L.push(`     [${pyStr(b.kind)}] ${pyStr(b.key)}`)
      L.push(`        base=${pyStr(b.base)}`)
      L.push(`        code=${pyStr(b.code)}`)
    }
  }
  return L.join('\n')
}

function leavesFromObj(obj: unknown): Set<string> {
  const out = new Set<string>()
  const rec = (o: unknown, prefix: string[]): void => {
    if (isRecord(o)) {
      for (const [k, v] of Object.entries(o)) {
        if (isRecord(v) && Object.keys(v).length > 0) rec(v, [...prefix, pyStr(k)])
        else out.add([...prefix, pyStr(k)].join('.'))
      }
    }
  }
  rec(obj || {}, [])
  return out
}

/**
 * Load the effective config document; missing files yield an empty record.
 * @param configPath - effective config path.
 * @returns config document.
 */
export function loadEffectiveDoc(configPath: string): JsonRecord {
  if (!existsSync(configPath) || !statSync(configPath).isFile()) return {}
  const parsed = loadYaml(readUtf8(configPath))
  return parsed ? asRecord(parsed) : {}
}

/**
 * Load the leaf key set of a config file.
 * @param configPath - config path.
 * @returns leaf dotted keys.
 */
export function collectEffectiveKeys(configPath: string): Set<string> {
  return leavesFromObj(loadEffectiveDoc(configPath))
}

function loadLeaves(path: string): Set<string> {
  return leavesFromObj(asRecord(loadYaml(readUtf8(path)) || {}))
}

/**
 * Run the config-completeness CLI gate.
 * @param args - validated arguments.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed report, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const scriptsDir = args.scripts ? resolve(ctx.cwd, args.scripts) : MODULE_DIR
    const basePathValue = args.base ? resolve(ctx.cwd, args.base) : join(MODULE_DIR, 'config.base.yaml')
    const configPath = resolve(ctx.cwd, args.config || 'project/inputs/clarify/prd/prd-pipeline-config.yaml')
    const root = resolve(ctx.cwd, args.root || '.')
    const policies = existsSync(basePathValue) ? parseMetaPolicies(readUtf8(basePathValue)) : {}
    const [codeKeys, origins] = collectCodeKeys(scriptsDir)
    const effDoc = loadEffectiveDoc(configPath)
    const effKeys = leavesFromObj(effDoc)
    const baseKeys = existsSync(basePathValue) ? loadLeaves(basePathValue) : new Set<string>()
    const report = buildReport(codeKeys, effKeys, origins, policies, null, effDoc, baseKeys)
    const agentBad = checkAgentPaths(scriptsDir, root)
    const fwBad = existsSync(basePathValue) ? checkFrameworkDefaults(scriptsDir, basePathValue) : []
    report.agent_paths_missing = agentBad
    report.framework_defaults_mismatch = fwBad
    const requiredMissing = asArray(asRecord(report.by_policy).required).map(pyStr)
    const lines: string[] = []
    if (args.json === true) {
      lines.push(jsonDumps(report, 2))
    } else {
      lines.push(formatReport(report, agentBad, fwBad))
      if (requiredMissing.length > 0) {
        lines.push('')
        lines.push(`  [BLOCK] auto=required 缺失：${pyListRepr(requiredMissing)}`)
      }
    }
    const exitCode = requiredMissing.length > 0
      ? 2
      : (Number(report.missing_count ?? 0) > 0 || agentBad.length > 0 || fwBad.length > 0 ? 1 : 0)
    return { exitCode, output: `${lines.join('\n')}\n`, data: report }
  } catch (error) {
    return { exitCode: 1, output: `${errorMessage(error)}\n` }
  }
}

function pyListRepr(values: readonly string[]): string {
  return `[${values.map(v => `'${v.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`).join(', ')}]`
}

/** Alias of {@link derivedKeyPaths} using the original script name. */
export const derived_key_paths = derivedKeyPaths

/** Alias of {@link collectCodeKeys} using the original script name. */
export const collect_code_keys = collectCodeKeys

/** Alias of {@link collectCodeDefaults} using the original script name. */
export const collect_code_defaults = collectCodeDefaults

/** Alias of {@link parseMetaPolicies} using the original script name. */
export const parse_meta_policies = parseMetaPolicies

/** Alias of {@link buildReport} using the original script name. */
export const build_report = buildReport

/** Alias of {@link checkFrameworkDefaults} using the original script name. */
export const check_framework_defaults = checkFrameworkDefaults

/** Alias of {@link checkAgentPaths} using the original script name. */
export const check_agent_paths = checkAgentPaths

/** Alias of {@link formatReport} using the original script name. */
export const format_report = formatReport

/** Alias of {@link loadEffectiveDoc} using the original script name. */
export const load_effective_doc = loadEffectiveDoc

/** Alias of {@link collectEffectiveKeys} using the original script name. */
export const collect_effective_keys = collectEffectiveKeys

/** Exposed leaf extraction for focused tests. */
export const leavesOfObject = leavesFromObj
