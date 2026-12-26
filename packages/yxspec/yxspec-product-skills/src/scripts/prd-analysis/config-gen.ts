/**
 * Generate, validate, and render the derived `prd-pipeline-config.yaml` from
 * the framework baseline, project constitution, project overlay, and disk
 * deviations.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/prd-analysis/config-gen
 */

import { existsSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  asRecord,
  errorMessage,
  isRecord,
  normalizePath,
  pySplitLines,
  pyStr,
  readUtf8,
  type JsonRecord,
} from './py-compat.ts'
import { dumpYaml, loadYaml } from './yaml-io.ts'

/** Framework baseline filename sitting beside this module. */
export const BASE_FILENAME = 'config.base.yaml'

/** Project constitution path relative to the workspace root. */
export const YXSPEC_JSON = 'project/config/yxspec.json'

/** Derived pipeline config path relative to the workspace root. */
export const CONFIG_PATH = 'project/inputs/clarify/prd/prd-pipeline-config.yaml'

/** Anchor overlay naming pattern relative to the config directory. */
export const ANCHOR_OVERLAY_FMT = 'anchor-overlay-{project_id}.yaml'

const EXTRACTED_DIR_DEFAULT = 'project/inputs/extracted/prd'
const HISTORY_MARKER = 'anchor_index.json'

/** Begin marker for the embedded baseline snapshot comment. */
export const SNAPSHOT_BEGIN = '# ── BASELINE SNAPSHOT（gen-config 内部记录，请勿手工编辑）──'

/** End marker for the embedded baseline snapshot comment. */
export const SNAPSHOT_END = '# ── END BASELINE SNAPSHOT ──'

const DERIVED_FROM_YXSPEC: Array<[string[], string[]]> = []
const DERIVED_CONVENTION_KEYS: string[][] = [['anchor_overlay']]

/** All derived config key paths (never absorbed as project overrides). */
export const DERIVED_KEYS: string[][] = [
  ...DERIVED_FROM_YXSPEC.map(pair => pair[1]),
  ...DERIVED_CONVENTION_KEYS,
]

/** Snapshot field recording the derived-contract signature. */
export const DERIVED_CONTRACT_KEY = 'derived_contract'

/** Config key paths required in the effective configuration. */
export const REQUIRED_KEYS: string[][] = [
  ['product_type'],
  ['generate', 'render_mode'],
  ['extract', 'l1_deterministic'],
  ['extract', 'worker_params'],
  ['anchor_overlay'],
  ['anchor_gen', 'min_cluster'],
]

/** Exit code for a clean `gen-config --check`. */
export const RC_OK = 0
/** Exit code for configuration drift. */
export const RC_DRIFT = 1
/** Exit code for a blocking configuration error. */
export const RC_BLOCK = 2

/**
 * Compute the sorted derived-contract signature.
 * @returns dotted key paths.
 */
export function contractSignature(): string[] {
  return DERIVED_KEYS.map(path => path.join('.')).sort()
}

function deepClone<T>(value: T): T {
  return structuredClone(value)
}

function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== typeof b) return false
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => jsonEqual(v, b[i]))
  }
  if (isRecord(a) && isRecord(b)) {
    const ak = Object.keys(a)
    const bk = Object.keys(b)
    return ak.length === bk.length && ak.every(k => Object.hasOwn(b, k) && jsonEqual(a[k], b[k]))
  }
  return Number.isNaN(a) && Number.isNaN(b)
}

function readYamlFile(path: string): JsonRecord {
  const parsed = loadYaml(readUtf8(path))
  return parsed ? asRecord(parsed) : {}
}

/**
 * Recursively merge an overlay over a base mapping.
 * @param base - base value.
 * @param overlay - overlay value; non-mappings replace the base.
 * @returns merged copy.
 */
export function deepMerge(base: unknown, overlay: unknown): unknown {
  if (!isRecord(overlay)) return deepClone(overlay)
  const out: JsonRecord = isRecord(base) ? deepClone(base) : {}
  for (const [k, v] of Object.entries(overlay)) {
    const existing = out[k]
    if (isRecord(v) && isRecord(existing)) out[k] = deepMerge(existing, v)
    else out[k] = deepClone(v)
  }
  return out
}

/**
 * Flatten a nested mapping into dotted key paths.
 * @param obj - value to flatten.
 * @param prefix - path prefix.
 * @returns map of dotted path → leaf value.
 */
export function flatten(obj: unknown, prefix: readonly string[] = []): Map<string, unknown> {
  const out = new Map<string, unknown>()
  if (isRecord(obj)) {
    for (const [k, v] of Object.entries(obj)) {
      const child = flatten(v, [...prefix, String(k)])
      for (const [pk, pv] of child) out.set(pk, pv)
    }
    return out
  }
  out.set(prefix.join('.'), obj)
  return out
}

/**
 * Resolve the project root from the workspace cwd or a package ancestor.
 * @param cwd - workspace root.
 * @returns project root path.
 */
export function projectRoot(cwd = '.'): string {
  const base = resolve(cwd)
  if (existsSync(join(base, 'project')) && statSync(join(base, 'project')).isDirectory()) return base
  let current = dirname(fileURLToPath(import.meta.url))
  for (;;) {
    if (existsSync(join(current, 'project')) && statSync(join(current, 'project')).isDirectory()) return current
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return base
}

/**
 * Path of the framework baseline YAML beside this module.
 * @returns baseline path.
 */
export function basePath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), BASE_FILENAME)
}

/**
 * Whether the project already has PRD run history.
 * @param root - project root or null.
 * @param projectIdValue - project id for a specific verify report.
 * @param cwd - workspace root fallback.
 * @returns true when run artifacts exist.
 */
export function hasRunHistory(
  root: string | null = null,
  projectIdValue = '',
  cwd = '.',
): boolean {
  const r = root ? resolve(cwd, root) : projectRoot(cwd)
  const ext = join(r, EXTRACTED_DIR_DEFAULT)
  if (!existsSync(ext) || !statSync(ext).isDirectory()) return false
  if (existsSync(join(ext, HISTORY_MARKER))) return true
  if (projectIdValue && existsSync(join(ext, `verify-${projectIdValue}.json`))) return true
  return readdirSync(ext).some(name => name.startsWith('verify-') && name.endsWith('.json'))
}

/**
 * Load the framework baseline, returning an empty record when absent.
 * @param path - optional baseline path override.
 * @returns baseline mapping.
 */
export function loadBase(path: string | null = null): JsonRecord {
  const p = path ? resolve(path) : basePath()
  return existsSync(p) ? readYamlFile(p) : {}
}

/**
 * Load the project constitution from `project/config/yxspec.json`.
 * @param root - project root or null.
 * @param cwd - workspace root fallback.
 * @returns parsed constitution or an empty record.
 */
export function loadYxspec(root: string | null = null, cwd = '.'): JsonRecord {
  const r = root ? resolve(cwd, root) : projectRoot(cwd)
  const p = join(r, YXSPEC_JSON)
  if (!existsSync(p)) return {}
  try {
    const parsed: unknown = JSON.parse(readUtf8(p))
    return parsed ? asRecord(parsed) : {}
  } catch (_error) {
    return {}
  }
}

function dig(obj: unknown, path: readonly string[]): unknown {
  let cur = obj
  for (const part of path) {
    if (isRecord(cur) && Object.hasOwn(cur, part)) cur = cur[part]
    else return null
  }
  return cur
}

function setPath(doc: JsonRecord, path: readonly string[], value: unknown): void {
  let cur: JsonRecord = doc
  for (const part of path.slice(0, -1)) {
    const next = cur[part]
    if (isRecord(next)) {
      cur = next
    } else {
      const created: JsonRecord = {}
      cur[part] = created
      cur = created
    }
  }
  const last = path.at(-1)
  if (last !== undefined) cur[last] = value
}

/**
 * Derive config keys from the constitution and convention detection.
 * @param cfg - constitution record.
 * @param root - project root or null.
 * @param cwd - workspace root fallback.
 * @returns derived keys.
 */
export function deriveProfile(cfg: JsonRecord, root: string | null = null, cwd = '.'): JsonRecord {
  const r = root ? resolve(cwd, root) : projectRoot(cwd)
  const configDir = join(r, dirname(CONFIG_PATH))
  const out: JsonRecord = {}
  for (const [srcPath, dstPath] of DERIVED_FROM_YXSPEC) {
    const val = dig(cfg, srcPath)
    if (val !== null && val !== undefined && pyStr(val).trim() !== '') setPath(out, dstPath, val)
  }
  const projectIdValue = pyStr(cfg.spec_id || '').trim()
  let overlayRel = ''
  if (projectIdValue) {
    const candidate = join(configDir, ANCHOR_OVERLAY_FMT.replace('{project_id}', projectIdValue))
    if (existsSync(candidate)) {
      try {
        overlayRel = normalizePath(relative(projectRoot(cwd), candidate))
      } catch (_error) {
        overlayRel = normalizePath(candidate)
      }
    }
  }
  setPath(out, ['anchor_overlay'], overlayRel)
  return out
}

function isDerivedPath(path: readonly string[]): boolean {
  return DERIVED_KEYS.some(dk => path.length >= dk.length
    && dk.every((part, index) => path[index] === part))
}

/**
 * Extract project-override leaves as deviations from a reference config.
 * @param disk - configuration loaded from disk.
 * @param generated - current base ⊕ derived config.
 * @param prevGenerated - previous generated snapshot, when available.
 * @returns override mapping.
 */
export function extractOverride(
  disk: JsonRecord,
  generated: JsonRecord,
  prevGenerated: JsonRecord | null = null,
): JsonRecord {
  const ref = prevGenerated ?? generated
  const diskFlat = flatten(disk)
  const refFlat = flatten(ref)
  const out: JsonRecord = {}
  for (const [path, val] of diskFlat) {
    const parts = path.split('.')
    if (isDerivedPath(parts)) continue
    if (!refFlat.has(path) || !jsonEqual(refFlat.get(path), val)) {
      setPath(out, parts, val)
    }
  }
  return out
}

/**
 * Parse the embedded baseline snapshot from config text.
 * @param text - config file text.
 * @returns snapshot record, or null when absent/unparseable.
 */
export function extractSnapshot(text: string): JsonRecord | null {
  if (!text.includes(SNAPSHOT_BEGIN) || !text.includes(SNAPSHOT_END)) return null
  const body = text.split(SNAPSHOT_BEGIN, 2)[1]?.split(SNAPSHOT_END, 2)[0] ?? ''
  const lines: string[] = []
  for (const line of pySplitLines(body)) {
    let s = line.trim()
    if (!s) continue
    if (s.startsWith('#')) {
      s = s.slice(1)
      if (s.startsWith(' ')) s = s.slice(1)
    }
    lines.push(s)
  }
  if (lines.length === 0) return null
  try {
    return asRecord(loadYaml(lines.join('\n')) || {})
  } catch (_error) {
    return null
  }
}

/**
 * Compose the effective configuration from baseline, derived keys, and overrides.
 * @param cfg - optional constitution record.
 * @param base - optional baseline record.
 * @param disk - optional disk config record.
 * @param root - project root or null.
 * @param configPath - config path override.
 * @param prevGenerated - previous generated snapshot.
 * @param cwd - workspace root fallback.
 * @returns effective doc, override map, and generated base.
 */
export function buildConfigDoc(
  cfg: JsonRecord | null = null,
  base: JsonRecord | null = null,
  disk: JsonRecord | null = null,
  root: string | null = null,
  configPath: string | null = null,
  prevGenerated: JsonRecord | null = null,
  cwd = '.',
): [JsonRecord, JsonRecord, JsonRecord] {
  const r = root ? resolve(cwd, root) : projectRoot(cwd)
  const cp = configPath ? resolve(cwd, configPath) : join(r, CONFIG_PATH)
  const baseCfg = base ?? loadBase()
  const cfgDoc = cfg ?? loadYxspec(r, cwd)

  let diskDoc = disk
  let prev = prevGenerated
  if (diskDoc === null || diskDoc === undefined) {
    if (existsSync(cp)) {
      const text = readUtf8(cp)
      diskDoc = asRecord(loadYaml(text) || {})
      if (prev === null || prev === undefined) prev = extractSnapshot(text)
    } else {
      diskDoc = {}
    }
  }
  if (prev !== null && prev !== undefined) {
    const sigVal = prev[DERIVED_CONTRACT_KEY]
    if (sigVal !== undefined && sigVal !== null && !jsonEqual(sigVal, contractSignature())) {
      prev = null
    }
  }
  const derived = deriveProfile(cfgDoc, r, cwd)
  const generated = asRecord(deepMerge(baseCfg, derived))
  const override = Object.keys(diskDoc).length > 0
    ? extractOverride(diskDoc, generated, prev)
    : {}
  const doc = asRecord(deepMerge(generated, override))
  return [doc, override, generated]
}

/**
 * Validate required keys in the effective configuration.
 * @param doc - effective config doc.
 * @returns missing key paths.
 */
export function checkRequired(doc: JsonRecord): string[] {
  const errors: string[] = []
  for (const path of REQUIRED_KEYS) {
    const val = dig(doc, path)
    if (val === null || val === undefined
      || (typeof val === 'string' && val.trim() === '' && path.join('.') !== 'anchor_overlay')) {
      errors.push(path.join('.'))
    }
  }
  return errors
}

/**
 * Run drift and required-key checks against the on-disk config.
 * @param root - project root or null.
 * @param configPath - config path override.
 * @param acceptDefaults - allow rebuilding when run history exists.
 * @param cwd - workspace root fallback.
 * @returns exit code and check report.
 */
export function check(
  root: string | null = null,
  configPath: string | null = null,
  acceptDefaults = false,
  cwd = '.',
): [number, JsonRecord] {
  const r = root ? resolve(cwd, root) : projectRoot(cwd)
  const cp = configPath ? resolve(cwd, configPath) : join(r, CONFIG_PATH)
  const report: JsonRecord = {
    config_path: cp,
    base_path: basePath(),
    exists: existsSync(cp),
    override_keys: [],
    drift_keys: [],
    required_missing: [],
    errors: [],
  }
  if (!existsSync(basePath())) {
    ;(report.errors as string[]).push(`框架基线缺失：${basePath()}`)
    return [RC_BLOCK, report]
  }
  let disk: JsonRecord = {}
  let prevGenerated: JsonRecord | null = null
  if (existsSync(cp)) {
    try {
      const text = readUtf8(cp)
      disk = readYamlFile(cp)
      prevGenerated = extractSnapshot(text)
    } catch (error) {
      ;(report.errors as string[]).push(`配置解析失败：${errorMessage(error)}`)
      return [RC_BLOCK, report]
    }
  }
  let doc: JsonRecord
  let override: JsonRecord
  try {
    ;[doc, override] = buildConfigDoc(null, null, disk, r, cp, prevGenerated, cwd)
  } catch (error) {
    ;(report.errors as string[]).push(`生成失败：${errorMessage(error)}`)
    return [RC_BLOCK, report]
  }
  report.override_keys = [...flatten(override).keys()].sort()
  if (!existsSync(cp)) {
    const pid = pyStr(loadYxspec(r, cwd).spec_id || '')
    if (hasRunHistory(r, pid, cwd) && !acceptDefaults) {
      ;(report.errors as string[]).push(
        '配置文件缺失，但项目已有 PRD 运行历史 → 拒绝静默重建'
        + '（会丢失项目覆盖层：后端标定 / 证据白名单等）',
      )
      ;(report.errors as string[]).push(
        '恢复：从版本库或备份取回该文件；确需以框架默认重建，'
        + '请显式加 --accept-defaults（当前所有偏离基线的项目标定将丢失）',
      )
      report.required_missing = checkRequired(doc)
      return [RC_BLOCK, report]
    }
    report.drift_keys = ['<file-missing>']
    const missing = checkRequired(doc)
    report.required_missing = missing
    return [missing.length > 0 ? RC_BLOCK : RC_DRIFT, report]
  }
  const missing = checkRequired(doc)
  report.required_missing = missing
  const diskFlat = flatten(disk)
  const docFlat = flatten(doc)
  const keys = new Set<string>([...diskFlat.keys(), ...docFlat.keys()])
  report.drift_keys = [...keys]
    .filter(key => !jsonEqual(diskFlat.get(key), docFlat.get(key)))
    .sort()
  if (missing.length > 0) return [RC_BLOCK, report]
  return [(report.drift_keys as string[]).length > 0 ? RC_DRIFT : RC_OK, report]
}

const HEADER_TEMPLATE = `# ============================================================================
# prd-pipeline-config.yaml — PRD Analysis Pipeline 配置
# ============================================================================
#
# ⚠️ 本文件由 \`pipeline.py gen-config\` **自动生成**，非人工维护文档。
#
#   生成输入：① 框架基线 {base}
#             ② 全流程宪法 project/config/yxspec.json（spec_id / naming_version /
#                product_scope 描述性字段；**不含** PRD 专有配置）
#             ③ 约定探测 anchor-overlay-{project_id}.yaml
#             ④ 本文件现存值中「偏离框架基线」的部分（项目覆盖层，见下）
#
#   改什么：全流程身份（spec_id / naming_version） → project/config/yxspec.json
#           框架默认值 → {base}
#           本项目特有调参（**含 PRD 专有的 product_type / form_factor**） → 直接改本文件
#             （下次生成会被吸收为覆盖层并原样保留）
#           ⚠ UF-20260921-002：product_type / form_factor 原从 yxspec.json 派生，
#             因属 PRD 流程专用（消费者仅 anchor_index.py）已迁入本文件。
#
#   校验/重生：python3 {pipe} gen-config --check [--json]
#              python3 {pipe} gen-config --write
# ============================================================================

# 生成时间：{ts}
# 项目覆盖键（偏离框架基线，自动识别；手改本文件的任意键都会出现在这里）：
{override_lines}
`

/**
 * Render the final configuration file text with header and baseline snapshot.
 * @param doc - effective configuration.
 * @param meta - render metadata (override keys, snapshot, base/pipe paths, ts).
 * @returns full file text.
 */
export function renderYaml(doc: JsonRecord, meta: JsonRecord): string {
  const overrideKeys = Array.isArray(meta.override_keys) ? meta.override_keys.map(pyStr) : []
  const overrideLines = overrideKeys.length > 0
    ? overrideKeys.map(k => `#   - ${k}`).join('\n')
    : '#   （无）'
  const header = HEADER_TEMPLATE
    .replaceAll('{base}', pyStr(meta.base_rel ?? BASE_FILENAME))
    .replaceAll('{pipe}', pyStr(meta.pipe_rel ?? 'pipeline.py'))
    .replaceAll('{ts}', pyStr(meta.ts ?? ''))
    .replaceAll('{override_lines}', overrideLines)
  const snapshotDoc = isRecord(meta.snapshot) ? meta.snapshot : {}
  const snapBody = dumpYaml(snapshotDoc, { sortKeys: false })
  const snapBlock = pySplitLines(snapBody).map(ln => `# ${ln}`.trimEnd()).join('\n')
  const snapshot = `${SNAPSHOT_BEGIN}\n${snapBlock}\n${SNAPSHOT_END}\n`
  const body = dumpYaml(doc, { sortKeys: false })
  return `${header}\n${snapshot}\n${body}`
}

/**
 * Generate the complete config file text.
 * @param root - project root or null.
 * @param configPath - config path override.
 * @param ts - generation timestamp label.
 * @param acceptDefaults - allow rebuilding when run history exists.
 * @param cwd - workspace root fallback.
 * @returns exit code, generated text, and report.
 */
export function generateText(
  root: string | null = null,
  configPath: string | null = null,
  ts = '',
  acceptDefaults = false,
  cwd = '.',
): [number, string, JsonRecord] {
  const [rc, report] = check(root, configPath, acceptDefaults, cwd)
  if (rc === RC_BLOCK && Array.isArray(report.errors) && report.errors.length > 0) {
    return [rc, '', report]
  }
  const r = root ? resolve(cwd, root) : projectRoot(cwd)
  const cp = configPath ? resolve(cwd, configPath) : join(r, CONFIG_PATH)
  const [doc, override, generated] = buildConfigDoc(null, null, null, r, cp, null, cwd)
  report.override_keys = [...flatten(override).keys()].sort()
  const snapshot: JsonRecord = { ...generated }
  snapshot[DERIVED_CONTRACT_KEY] = contractSignature()
  report.snapshot = snapshot
  const base = basePath()
  const rel = relative(r, base)
  if (rel && !rel.startsWith('..') && !rel.includes(`..${sep}`) && !isAbsolute(rel)) {
    report.base_rel = normalizePath(rel)
  } else {
    report.base_rel = basename(base)
  }
  report.ts = ts
  return [RC_OK, renderYaml(doc, report), report]
}

/** Alias of {@link contractSignature} using the original script name. */
export const contract_signature = contractSignature

/** Alias of {@link deepMerge} using the original script name. */
export const deep_merge = deepMerge

/** Alias of {@link projectRoot} using the original script name. */
export const project_root = projectRoot

/** Alias of {@link basePath} using the original script name. */
export const base_path = basePath

/** Alias of {@link hasRunHistory} using the original script name. */
export const has_run_history = hasRunHistory

/** Alias of {@link loadBase} using the original script name. */
export const load_base = loadBase

/** Alias of {@link loadYxspec} using the original script name. */
export const load_yxspec = loadYxspec

/** Alias of {@link deriveProfile} using the original script name. */
export const derive_profile = deriveProfile

/** Alias of {@link extractOverride} using the original script name. */
export const extract_override = extractOverride

/** Alias of {@link extractSnapshot} using the original script name. */
export const extract_snapshot = extractSnapshot

/** Alias of {@link buildConfigDoc} using the original script name. */
export const build_config_doc = buildConfigDoc

/** Alias of {@link checkRequired} using the original script name. */
export const check_required = checkRequired

/** Alias of {@link renderYaml} using the original script name. */
export const render_yaml = renderYaml

/** Alias of {@link generateText} using the original script name. */
export const generate_text = generateText
