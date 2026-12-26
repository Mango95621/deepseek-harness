/**
 * PRD workflow behavior constants resolver: merge framework defaults with
 * `project/config/yxspec.json` top-level fallbacks and the `prd` section, and
 * expose `show`, `get`, `resolve-anchor-template`, and `anchor-map` commands.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/flow-migration-assets/prd-config
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { isAbsolute, join, normalize, resolve, sep } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  errorMessage,
  isRecord,
  pyRepr,
  pyStr,
  pyTruthy,
  type JsonRecord,
} from '../prd-analysis/py-compat.ts'
import {
  envelope,
  prettyJson,
  pyJsonDefault,
  pyScalarText,
  readTextSafe,
} from './flow-common.ts'

/** Workspace-relative constitution file path. */
export const CONFIG_REL = join('project', 'config', 'yxspec.json')

/**
 * Workspace-relative directory holding the faithful prompt bodies scanned for
 * anchor-template literals. The original script resolved this relative to its
 * own package location; the converted host tool resolves it in the workspace
 * mounts layout.
 */
export const PROMPTS_REL = join('project', 'traceability', 'mounts', 'prompts')

const ANCHOR_LITERAL_RE = /([A-Za-z0-9_.\-]+-anchor-template\.ya?ml)/g
const ANCHOR_PATH_RE = /((?:[A-Za-z0-9_.\-]+\/)+[A-Za-z0-9_.\-]+-anchor-template\.ya?ml)/g

/** Framework defaults for PRD workflow behavior constants. */
export interface PrdDefaults {
  /** Business anchor template path; null means it must come from workspace config. */
  anchor_template: string | null
  /** Directory used when `anchor_template` is a bare filename. */
  anchor_template_dir: string
  /** Literal anchor-template text used by source prompts, if configured. */
  anchor_template_anchor: string | null
  /** Phase 1 sliding-window worker slots. */
  extract_workers: number
  /** Per-phase retry limit. */
  retry_limit_phase: number
  /** Spawn-failure exponential backoff settings. */
  spawn_backoff: {
    /** Base delay in seconds. */
    base_sec: number
    /** Exponential growth factor. */
    factor: number
    /** Maximum delay cap in seconds. */
    max_sec: number
    /** Maximum attempts before escalation. */
    max_attempts: number
    /** Jitter ratio applied to the computed delay. */
    jitter_ratio: number
  }
  /** Dispatch watchdog settings. */
  watchdog: {
    /** Stall threshold in seconds. */
    stall_sec: number
    /** Total dispatch limit including the first launch. */
    max_redispatch: number
  }
  /** Line-coverage gate thresholds. */
  coverage: {
    /** Minimum fraction of expected files with any coverage. */
    min_file_coverage: number
    /** Minimum per-file line coverage ratio. */
    min_line_coverage: number
  }
  /** Whether the sign-off gate is mandatory. */
  signoff_required: boolean
}

/** Framework defaults (third level of the override chain). */
export const DEFAULTS: PrdDefaults = {
  anchor_template: null,
  anchor_template_dir: join('project', 'config', 'anchor-templates'),
  anchor_template_anchor: null,
  extract_workers: 7,
  retry_limit_phase: 3,
  spawn_backoff: {
    base_sec: 15,
    factor: 2.0,
    max_sec: 300,
    max_attempts: 5,
    jitter_ratio: 0.2,
  },
  watchdog: {
    stall_sec: 900,
    max_redispatch: 2,
  },
  coverage: {
    min_file_coverage: 0.98,
    min_line_coverage: 0.95,
  },
  signoff_required: true,
}

const DEFAULTS_RECORD: JsonRecord = { ...DEFAULTS }

const TOP_LEVEL_FALLBACK: Readonly<Record<string, string>> = {
  anchor_template: 'anchor_template',
  anchor_template_dir: 'anchor_template_dir',
  anchor_template_anchor: 'anchor_template_anchor',
}

const DECODE_ERRORS = new Map<string, string>()
const DECODE_NOTICES: string[] = []

/**
 * Error carrying the original Python KeyError key for anchor configuration lookups.
 */
export class AnchorTemplateError extends Error {
  /** Key name raised by the original script. */
  readonly key: string

  /**
   * Create an anchor configuration error.
   * @param key - failing configuration key such as `ANCHOR_TEMPLATE_UNSET`.
   */
  constructor(key: string) {
    super(key)
    this.name = 'AnchorTemplateError'
    this.key = key
  }
}

function deepMerge(base: JsonRecord, override: unknown): JsonRecord {
  const out: JsonRecord = { ...base }
  if (!isRecord(override)) return out
  for (const [key, value] of Object.entries(override)) {
    const existing = out[key]
    if (isRecord(value) && isRecord(existing)) out[key] = deepMerge(existing, value)
    else out[key] = value
  }
  return out
}

/**
 * Return recorded non-UTF-8 configuration errors keyed by config file path.
 * @returns a copy of the recorded decode errors.
 */
export function decodeErrors(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [path, message] of DECODE_ERRORS) out[path] = message
  return out
}

/**
 * Drain configuration diagnostics emitted since the previous call, so a tool
 * run can include the one-line stderr envelope in its combined output.
 * @returns pending diagnostic lines in write order.
 */
export function takeDecodeNotices(): string[] {
  return DECODE_NOTICES.splice(0, DECODE_NOTICES.length)
}

function reportDecodeError(path: string, message: string): void {
  if (DECODE_ERRORS.has(path)) return
  DECODE_ERRORS.set(path, message)
  DECODE_NOTICES.push(pyJsonDefault({
    passed: true,
    stats: { config_decode_error: message, config_path: path },
    issues: [message],
    auto_fixed: [],
  }))
}

/**
 * Read and parse a JSON file, degrading missing/malformed/non-UTF-8 files to an
 * empty object while recording non-UTF-8 errors for callers.
 * @param path - JSON file path.
 * @returns parsed JSON value, or `{}` on failure.
 */
export function readJson(path: string): unknown {
  let buffer: Buffer
  try {
    buffer = readFileSync(path)
  } catch (_error) {
    // Missing or unreadable configuration files degrade to an empty config.
    return {}
  }
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer)
  } catch (_error) {
    // Non-UTF-8 config is reported explicitly and degraded to an empty config.
    const message = `CONFIG_DECODE_ERROR: ${path} 不是 UTF-8 编码，已按空配置降级（prd 节覆盖全部失效）`
    reportDecodeError(path, message)
    return {}
  }
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Malformed JSON degrades to an empty configuration.
    return {}
  }
}

/**
 * Load the merged configuration: framework defaults, top-level workspace
 * fallback keys, then the `prd` section merged key by key.
 * @param workspaceRoot - workspace root; defaults to the current directory.
 * @returns merged configuration record.
 */
export function load(workspaceRoot?: string): JsonRecord {
  const root = workspaceRoot || '.'
  const raw = readJson(join(root, CONFIG_REL))
  let cfg: JsonRecord = { ...DEFAULTS_RECORD }
  const topFallback: JsonRecord = {}
  if (isRecord(raw)) {
    for (const [srcKey, dstKey] of Object.entries(TOP_LEVEL_FALLBACK)) {
      if (Object.hasOwn(raw, srcKey) && raw[srcKey] !== null && raw[srcKey] !== undefined) {
        topFallback[dstKey] = raw[srcKey]
      }
    }
  }
  cfg = deepMerge(cfg, topFallback)
  const prdSection = isRecord(raw) ? raw.prd : undefined
  if (isRecord(prdSection)) cfg = deepMerge(cfg, prdSection)
  return cfg
}

/**
 * Resolve one configuration key through the three-level chain: CLI override,
 * workspace configuration, then framework default.
 * @param key - configuration key name.
 * @param workspaceRoot - workspace root; defaults to the current directory.
 * @param override - optional CLI override value.
 * @returns resolved value.
 */
export function get(key: string, workspaceRoot?: string, override?: unknown): unknown {
  if (override !== undefined && override !== null) return override
  const cfg = load(workspaceRoot)
  if (Object.hasOwn(cfg, key)) return cfg[key]
  return Object.hasOwn(DEFAULTS_RECORD, key) ? DEFAULTS_RECORD[key] : undefined
}

/**
 * Resolve the business anchor-template path.
 * @param workspaceRoot - workspace root; defaults to the current directory.
 * @param override - optional CLI override value.
 * @returns absolute normalized path and the configured relative path.
 * @throws {@link AnchorTemplateError} with key `ANCHOR_TEMPLATE_UNSET` when unconfigured.
 */
export function resolveAnchorTemplate(workspaceRoot?: string, override?: unknown): [string, string] {
  const value = get('anchor_template', workspaceRoot, override)
  if (!pyTruthy(value)) throw new AnchorTemplateError('ANCHOR_TEMPLATE_UNSET')
  let text = typeof value === 'string' ? value : pyStr(value)
  const root = workspaceRoot || '.'
  if (!isAbsolute(text) && !text.includes(sep) && !text.includes('/')) {
    const baseRaw = get('anchor_template_dir', workspaceRoot)
    const base = pyTruthy(baseRaw)
      ? (typeof baseRaw === 'string' ? baseRaw : pyStr(baseRaw))
      : DEFAULTS.anchor_template_dir
    text = join(base, text)
  }
  const absPath = isAbsolute(text) ? text : join(root, text)
  return [normalize(absPath), text]
}

/**
 * Scan workspace prompt markdown files for anchor-template path and basename
 * literals, sorted longest first.
 * @param root - workspace root.
 * @returns path literals and bare filename literals.
 */
export function anchorLiteralsFromPrompts(root: string): [string[], string[]] {
  const promptsDir = resolve(root, PROMPTS_REL)
  let names: string[]
  try {
    names = readdirSync(promptsDir).sort()
  } catch (_error) {
    // A missing or unreadable prompts directory yields no scanned literals.
    return [[], []]
  }
  const paths = new Set<string>()
  const bases = new Set<string>()
  for (const name of names) {
    if (!name.endsWith('.md')) continue
    const text = readTextSafe(join(promptsDir, name))
    for (const match of text.matchAll(ANCHOR_PATH_RE)) {
      const literal = match[1]
      if (literal !== undefined && literal.length > 0) paths.add(literal)
    }
    for (const match of text.matchAll(ANCHOR_LITERAL_RE)) {
      const literal = match[1]
      if (literal !== undefined && literal.length > 0) bases.add(literal)
    }
  }
  const byLengthThenText = (left: string, right: string): number => {
    if (left.length !== right.length) return right.length - left.length
    return left < right ? -1 : left > right ? 1 : 0
  }
  return [[...paths].sort(byLengthThenText), [...bases].sort(byLengthThenText)]
}

/** Source of the anchor-template literals used for `--map` pairs. */
export type AnchorMapSource = 'config+prompts-scan' | 'prompts-scan'

/**
 * Produce anchor-template replacement pairs (longest literal first) and the
 * literal source.
 * @param workspaceRoot - workspace root; defaults to the current directory.
 * @returns replacement pairs and source marker.
 * @throws {@link AnchorTemplateError} when the template or its source literals are unset.
 */
export function anchorMaps(workspaceRoot?: string): [Array<[string, string]>, AnchorMapSource] {
  const root = workspaceRoot || '.'
  const configured = get('anchor_template_anchor', workspaceRoot)
  const [, relRaw] = resolveAnchorTemplate(workspaceRoot)
  const rel = relRaw.replaceAll('\\', '/')
  const slash = rel.lastIndexOf('/')
  const base = slash >= 0 ? rel.slice(slash + 1) : rel
  const directory = slash >= 0 ? rel.slice(0, slash) : ''
  const [paths, bases] = anchorLiteralsFromPrompts(root)
  let literals: string[]
  let source: AnchorMapSource
  if (pyTruthy(configured)) {
    const configuredText = typeof configured === 'string' ? configured : pyStr(configured)
    literals = [configuredText, ...paths, ...bases]
    source = 'config+prompts-scan'
  } else {
    literals = [...paths, ...bases]
    source = 'prompts-scan'
    if (literals.length === 0) throw new AnchorTemplateError('ANCHOR_TEMPLATE_ANCHOR_UNSET')
  }
  const sorted = [...literals].sort((left, right) => {
    if (left.length !== right.length) return right.length - left.length
    return left < right ? -1 : left > right ? 1 : 0
  })
  const pairs: Array<[string, string]> = []
  const seen = new Set<string>()
  for (const literal of sorted) {
    const candidates: Array<[string, string]> = []
    if (literal.includes('/')) {
      candidates.push([literal, rel])
    } else {
      if (directory) candidates.push([`${directory}/${literal}`, rel])
      candidates.push([literal, base])
    }
    for (const [lit, value] of candidates) {
      if (!seen.has(lit)) {
        seen.add(lit)
        pairs.push([lit, value])
      }
    }
  }
  return [pairs, source]
}

const CONFIG_COMMANDS = ['show', 'get', 'resolve-anchor-template', 'anchor-map'] as const

/** Model-facing description of the PRD configuration tool. */
export const description = 'Read the merged PRD flow configuration from project/config/yxspec.json: '
  + 'show it, get one key, resolve the configured anchor template path, or emit anchor --map pairs.'

/** Operation parameters mirroring the original `prd_config.py` CLI flags. */
export const parameters = {
  command: {
    type: 'string',
    enum: [...CONFIG_COMMANDS],
    required: true,
    description: 'prd_config subcommand to run.',
  },
  key: {
    type: 'string',
    description: 'Configuration key to read (get).',
  },
  override: {
    type: 'string',
    description: 'CLI override value that bypasses workspace configuration (get).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

function finish(exitCode: number, lines: readonly string[], data?: unknown): ScriptResult {
  const all = [...takeDecodeNotices(), ...lines]
  const output = all.length > 0 ? `${all.join('\n')}\n` : ''
  return data === undefined ? { exitCode, output } : { exitCode, output, data }
}

/**
 * Run one prd_config subcommand.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed output, and optional structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const root = resolve(ctx.cwd)
  try {
    const command = (args as { command?: string }).command
    if (!command) {
      return finish(1, ['用法: prd_config.py <show|get|resolve-anchor-template> [args]'])
    }
    switch (command) {
      case 'show': {
        const cfg = load(root)
        return finish(0, [prettyJson(cfg)], cfg)
      }
      case 'get': {
        if (args.key === undefined) {
          return finish(1, ['用法: prd_config.py get <key> [--workspace-root DIR] [--override VALUE]'])
        }
        const key = args.key
        if (!Object.hasOwn(DEFAULTS_RECORD, key)) {
          const env = envelope(false, { key }, [`CONFIG_KEY_UNKNOWN: ${key}（合法键见 prd_config.DEFAULTS）`])
          return finish(1, [prettyJson(env)], env)
        }
        const value = get(key, root, args.override)
        if (isRecord(value) || Array.isArray(value)) {
          return finish(0, [prettyJson(value)], value)
        }
        return finish(0, [pyScalarText(value)], value)
      }
      case 'resolve-anchor-template': {
        try {
          const [absPath, relPath] = resolveAnchorTemplate(root)
          const exists = existsSync(absPath)
          const env = envelope(
            exists,
            { anchor_template_abs: absPath, anchor_template_rel: relPath, exists },
            exists ? [] : [`ANCHOR_TEMPLATE_MISSING: ${absPath}`],
          )
          return finish(exists ? 0 : 1, [prettyJson(env)], env)
        } catch (error) {
          if (!(error instanceof AnchorTemplateError)) throw error
          const message = `ANCHOR_TEMPLATE_UNSET: 业务锚点模板未配置。请在 ${CONFIG_REL} 的 prd.anchor_template`
            + '（或顶层 anchor_template）指向 project/config/ 下的模板文件'
          const env = envelope(false, {}, [message])
          return finish(1, [prettyJson(env)], env)
        }
      }
      case 'anchor-map': {
        try {
          const [pairs, source] = anchorMaps(root)
          const lines: string[] = []
          if (source === 'prompts-scan') {
            lines.push(pyJsonDefault({
              passed: true,
              stats: {
                anchor_map_source: source,
                anchor_map_literals: pairs.map(([literal]) => literal),
              },
              issues: [
                'ANCHOR_TEMPLATE_ANCHOR_SCANNED: 未配置 prd.anchor_template_anchor，'
                + '源字面取自包内 prompts/ 正文；如需固定取值请显式配置该键',
              ],
              auto_fixed: [],
            }))
          }
          for (const [literal, value] of pairs) lines.push(`${literal}=${value}`)
          return finish(0, lines)
        } catch (error) {
          if (!(error instanceof AnchorTemplateError)) throw error
          const message = error.key === 'ANCHOR_TEMPLATE_ANCHOR_UNSET'
            ? 'ANCHOR_TEMPLATE_ANCHOR_UNSET: 既未配置 prd.anchor_template_anchor，'
              + '也无法从包内 prompts/ 抽到锚点模板源字面；拒绝生成可能失效的 --map 对'
            : `ANCHOR_TEMPLATE_UNSET: 业务锚点模板未配置。请在 ${CONFIG_REL} 的 prd.anchor_template`
              + '（或顶层 anchor_template）指向 project/config/ 下的模板文件'
          const env = envelope(false, {}, [message])
          return finish(1, [prettyJson(env)], env)
        }
      }
      default: {
        const supported = pyRepr([...CONFIG_COMMANDS])
        return finish(1, [`未知命令: ${command}，支持: ${supported}`])
      }
    }
  } catch (error) {
    return finish(1, [errorMessage(error)])
  }
}

/** Alias of {@link decodeErrors} using the original script name. */
export const decode_errors = decodeErrors

/** Alias of {@link resolveAnchorTemplate} using the original script name. */
export const resolve_anchor_template = resolveAnchorTemplate

/** Alias of {@link anchorMaps} using the original script name. */
export const anchor_maps = anchorMaps
