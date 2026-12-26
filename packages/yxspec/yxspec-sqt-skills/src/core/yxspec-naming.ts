/**
 * YXSpec artifact naming rules: canonical lowercase slugs and paths with legacy
 * uppercase fallbacks for existing projects.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/core/yxspec-naming
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Config schema identifier written to `yxspec.json`. */
export const CONFIG_SCHEMA = 'yxspec-config/v1'
/** Naming rule version identifier written to `yxspec.json`. */
export const NAMING_VERSION = 'lowercase-paths/v1'
/** Neutral fallback spec ID used when `yxspec.json` is absent. */
export const DEFAULT_SPEC_ID = 'spec-pending'
/** Workspace-relative default config path. */
export const DEFAULT_CONFIG_REL = 'project/config/yxspec.json'

const MODULE_PATTERN = /\bMOD[-_]?(\d{2,4})\b/i

/* jscpd:ignore-start -- Python-compatible JSON and repr helpers. */

/**
 * Render a string as Python `repr` does.
 * @param value - string to quote.
 * @returns single-quoted Python string literal.
 */
function pyRepr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  let out = ''
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (character === '\\') out += '\\\\'
    else if (character === quote) out += `\\${quote}`
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, '0')}`
    else out += character
  }
  return `${quote}${out}${quote}`
}

/** Encode one JSON string literal with Python escaping rules. */
function pyJsonString(value: string, ensureAscii: boolean): string {
  let out = '"'
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (character === '"') out += '\\"'
    else if (character === '\\') out += '\\\\'
    else if (character === '\b') out += '\\b'
    else if (character === '\f') out += '\\f'
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else if (code < 0x20 || (ensureAscii && code >= 0x7f)) {
      out += `\\u${code.toString(16).padStart(4, '0')}`
    } else {
      out += character
    }
  }
  return `${out}"`
}

/** Serialize one value with Python `json.dumps` default separators. */
function encodePyJson(value: unknown, ensureAscii: boolean): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'string') return pyJsonString(value, ensureAscii)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN'
    if (value === Infinity) return 'Infinity'
    if (value === -Infinity) return '-Infinity'
    return String(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => encodePyJson(item, ensureAscii)).join(', ')}]`
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => `${pyJsonString(key, ensureAscii)}: ${encodePyJson(item, ensureAscii)}`)
    return `{${entries.join(', ')}}`
  }
  return 'null'
}

/**
 * Serialize a value with Python `json.dumps(..., ensure_ascii=False)`.
 * @param value - JSON-serializable value.
 * @returns compact JSON text with Python's `", "` / `": "` separators.
 */
function pyJsonDumps(value: unknown): string {
  return encodePyJson(value, false)
}

/** Python truthiness for configuration values. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/* jscpd:ignore-end */

/** Configuration document read from `project/config/yxspec.json`. */
export interface YxspecConfig {
  /** Config schema identifier. */
  schema: string
  /** Spec identifier used for artifact names. */
  spec_id: string
  /** Naming rule version. */
  naming_version: string
  /** Additional project-provided config fields. */
  [key: string]: unknown
}

/** Options for artifact path construction. */
export interface ArtifactOptions {
  /** Module ID for per-module artifacts. */
  module?: string
  /** Explicit spec ID overriding config lookup. */
  spec?: string
  /** Repository root used to resolve config lookups; required when `spec` is absent. */
  repo_root?: string
}

/** Result of resolving a canonical or legacy artifact path. */
export interface ResolveResult {
  /** Resolved path relative to the repository root. */
  path: string
  /** Whether the path exists on disk. */
  exists: boolean
  /** Whether a legacy uppercase candidate matched. */
  legacy_path_used: boolean
  /** Canonical lowercase candidate path. */
  canonical: string
}

/** Raised when an artifact kind is not in the naming table. */
class ArtifactKeyError extends Error {
  /**
   * Create a missing-kind error.
   * @param message - error detail.
   */
  constructor(message: string) {
    super(message)
    this.name = 'KeyError'
  }
}

/** Whether a path exists as a directory. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (_error) {
    // Missing or inaccessible paths are not directories.
    return false
  }
}

/** Whether a path exists as a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or inaccessible paths are not files.
    return false
  }
}

/**
 * Find the workspace root by walking up from a start path until a directory
 * contains `project/` or `.gitmodules`.
 * @param start - starting path resolved against the caller's workspace root.
 * @returns the workspace root, or the resolved start path when none matches.
 */
export function findRepoRoot(start: string): string {
  const current = resolve(start)
  const fallback = current
  let candidate = current
  for (;;) {
    if (isDirectory(join(candidate, 'project')) || isFile(join(candidate, '.gitmodules'))) {
      return candidate
    }
    const parent = dirname(candidate)
    if (parent === candidate) return fallback
    candidate = parent
  }
}

/**
 * Compute the config path for a workspace root.
 * @param repoRoot - workspace root or start path.
 * @returns absolute path to `project/config/yxspec.json`.
 */
export function configPath(repoRoot: string): string {
  return join(findRepoRoot(repoRoot), DEFAULT_CONFIG_REL)
}

/**
 * Build the default configuration document.
 * @returns default config with neutral spec ID.
 */
export function defaultConfig(): YxspecConfig {
  return {
    schema: CONFIG_SCHEMA,
    spec_id: DEFAULT_SPEC_ID,
    naming_version: NAMING_VERSION,
  }
}

/**
 * Load configuration, returning defaults when the file is absent.
 * @param repoRoot - workspace root or start path.
 * @returns merged configuration.
 */
export function loadConfig(repoRoot: string): YxspecConfig {
  const path = configPath(repoRoot)
  if (!existsSync(path)) return defaultConfig()
  const data: unknown = JSON.parse(readFileSync(path, 'utf8'))
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return defaultConfig()
  const base = defaultConfig()
  for (const [key, value] of Object.entries(data)) {
    if (pyTruthy(value)) base[key] = value
  }
  return base
}

/**
 * Ensure `yxspec.json` exists, creating it with defaults when missing.
 * @param repoRoot - workspace root or start path.
 * @param specId - optional spec ID to slugify into a new config.
 * @returns tuple of config path and whether the file was created.
 */
export function ensureConfig(repoRoot: string, specId?: string): [string, boolean] {
  const path = configPath(repoRoot)
  if (existsSync(path)) return [path, false]
  const config = defaultConfig()
  if (specId !== undefined && specId !== '') {
    config.spec_id = slug(specId)
  }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
  return [path, true]
}

/**
 * Read the configured spec ID, falling back to {@link DEFAULT_SPEC_ID}.
 * @param repoRoot - workspace root or start path.
 * @returns spec ID string.
 */
export function getSpecId(repoRoot: string): string {
  const value = loadConfig(repoRoot).spec_id
  return value !== '' ? value : DEFAULT_SPEC_ID
}

/**
 * Convert any string to a canonical lowercase hyphen slug.
 * @param text - input text.
 * @returns lowercased, hyphen-separated slug without edge hyphens.
 */
export function slug(text: string): string {
  let value = text.trim().toLowerCase()
  value = value.replace(/[\s_]+/g, '-')
  value = value.replace(/-{2,}/g, '-')
  return value.replace(/^-+|-+$/g, '')
}

/**
 * Convert a module ID to its filename fragment (`MOD-004` -> `mod-004`).
 * @param moduleId - module identifier.
 * @returns module slug or generic slug fallback.
 */
export function moduleSlug(moduleId: string): string {
  const match = MODULE_PATTERN.exec(moduleId)
  if (match) return `mod-${match[1] ?? ''}`
  return slug(moduleId)
}

/**
 * Lowercase and slugify each path segment while preserving separators and `.`/`..`.
 * @param path - relative or absolute path.
 * @returns normalized slash-separated lowercase path.
 */
export function lowerPath(path: string): string {
  const parts = path.replaceAll('\\', '/').split('/')
  return parts
    .map(segment => (segment === '' || segment === '.' || segment === '..' ? segment : slug(segment)))
    .join('/')
}

/** Resolve the effective spec ID for artifact naming. */
function resolveSpecId(specId: string | undefined, repoRoot: string | undefined): string {
  if (specId !== undefined && specId !== '') return slug(specId)
  if (repoRoot === undefined) throw new Error('repo_root is required when spec is absent')
  return getSpecId(repoRoot)
}

/**
 * Build the canonical lowercase artifact path for a kind.
 * @param kind - artifact kind key.
 * @param options - module, spec, and repository root options.
 * @returns workspace-relative canonical path.
 */
export function artifactPath(kind: string, options: ArtifactOptions = {}): string {
  const spec = resolveSpecId(options.spec, options.repo_root)
  const mod = options.module !== undefined && options.module !== ''
    ? moduleSlug(options.module)
    : null
  const table: Record<string, string | null> = {
    prd: `project/specs/prd/prd-${spec}.md`,
    'sys-req': `project/specs/sys/sys-req-${spec}.md`,
    'sys-arch': `project/specs/sys/sys-arch-${spec}.md`,
    'sw-srs': `project/specs/sw-srs/sw-srs-${spec}.md`,
    'sw-srs-idmap': `project/specs/sw-srs/id-map-sw-srs-${spec}.json`,
    'sw-srs-verify': `project/specs/sw-srs/verify-sw-srs-${spec}.md`,
    'sw-srs-tbd': `project/specs/sw-srs/tbd-sw-srs-${spec}.md`,
    'sw-arch': `project/specs/sw-arch/sw-arch-${spec}.md`,
    'sw-contract-registry': `project/specs/sw-arch/sw-contract-registry-${spec}.yaml`,
    'sw-if-index': `project/specs/sw-arch/sw-if/sw-if-${spec}-index.md`,
    'sw-if-mod': mod === null ? null : `project/specs/sw-arch/sw-if/sw-if-${spec}-if-${mod}.md`,
    'sw-ddd-arch-constraints': `project/specs/sw-ddd/sw-ddd-${spec}-arch-constraints.md`,
    'sw-mdg-mod': mod === null ? null : `project/specs/sw-mdg/sw-mdg-${spec}-${mod}-simple.md`,
    'sw-mdg-index': `project/specs/sw-mdg/sw-mdg-${spec}-index-simple.md`,
    'coding-plan-index': 'project/tasks/coding-plan/coding-plan-index.md',
    'coding-plan-mod': mod === null ? null : `project/tasks/coding-plan/coding-plan-${mod}.md`,
    'coding-plan-common': 'project/tasks/coding-plan/coding-plan-common.md',
    'repo-interfaces': mod === null ? null : `project/tasks/coding-plan/repo-interfaces-${mod}.json`,
    'clq-index': 'project/inputs/clarify/clq-index.md',
  }
  if (!Object.hasOwn(table, kind)) throw new ArtifactKeyError(`unknown artifact kind: ${kind}`)
  const value = table[kind]
  if (value === null || value === undefined) throw new Error(`kind ${pyRepr(kind)} requires --module`)
  return value
}

/**
 * Build legacy uppercase candidate paths for an artifact kind.
 * @param kind - artifact kind key.
 * @param options - module, spec, and repository root options.
 * @returns unique legacy candidates in search order.
 */
export function legacyCandidates(kind: string, options: ArtifactOptions = {}): string[] {
  const specNew = resolveSpecId(options.spec, options.repo_root)
  const specOlds = specNew === '2026-001' ? [specNew] : [specNew, '2026-001']
  const mods: string[] = []
  if (options.module !== undefined && options.module !== '') {
    const match = MODULE_PATTERN.exec(options.module)
    if (match) {
      const number = match[1] ?? ''
      mods.push(`MOD${number}`, `MOD-${number}`)
    }
  }
  const out: string[] = []
  const add = (path: string): void => {
    if (path.length > 0 && !out.includes(path)) out.push(path)
  }
  for (const spec of specOlds) {
    if (kind === 'prd') add(`project/specs/PRD/PRD-${spec}.md`)
    else if (kind === 'sys-req') add(`project/specs/SYS/SYS-REQ-${spec}.md`)
    else if (kind === 'sys-arch') add(`project/specs/SYS/SYS-ARCH-${spec}.md`)
    else if (kind === 'sw-srs') add(`project/specs/SW-SRS/SW-SRS-${spec}.md`)
    else if (kind === 'sw-srs-idmap') add(`project/specs/SW-SRS/id_map-SW-SRS-${spec}.json`)
    else if (kind === 'sw-srs-verify') add(`project/specs/SW-SRS/verify-SW-SRS-${spec}.md`)
    else if (kind === 'sw-srs-tbd') add(`project/specs/SW-SRS/tbd-SW-SRS-${spec}.md`)
    else if (kind === 'sw-arch') add(`project/specs/SW-ARCH/SW-ARCH-${spec}.md`)
    else if (kind === 'sw-contract-registry') add(`project/specs/SW-ARCH/SW-CONTRACT-REGISTRY-${spec}.yaml`)
    else if (kind === 'sw-if-index') {
      add(`project/specs/SW-ARCH/SW-IF/SW-IF-${spec}-INDEX.md`)
      add(`project/specs/SW-IF/SW-IF-${spec}-INDEX.md`)
    } else if (kind === 'sw-if-mod') {
      for (const mod of mods) {
        add(`project/specs/SW-ARCH/SW-IF/SW-IF-${spec}-IF-${mod}.md`)
        add(`project/specs/SW-IF/SW-IF-${spec}-IF-${mod}.md`)
      }
    } else if (kind === 'sw-ddd-arch-constraints') {
      add(`project/specs/SW-DDD/SW-DDD-${spec}-ARCH-CONSTRAINTS.md`)
      add(`project/specs/SW-MDG/SW-DDD-${spec}-ARCH-CONSTRAINTS.md`)
    } else if (kind === 'sw-mdg-mod') {
      for (const mod of mods) add(`project/specs/SW-MDG/SW-MDG-${spec}-${mod}-simple.md`)
    } else if (kind === 'sw-mdg-index') {
      add(`project/specs/SW-MDG/SW-MDG-${spec}-INDEX-simple.md`)
    }
  }
  if (kind === 'coding-plan-index') add('project/tasks/coding-plan/coding-plan-INDEX.md')
  else if (kind === 'coding-plan-mod') {
    for (const mod of mods) add(`project/tasks/coding-plan/coding-plan-${mod}.md`)
  } else if (kind === 'coding-plan-common') add('project/tasks/coding-plan/coding-plan-COMMON.md')
  else if (kind === 'repo-interfaces') {
    for (const mod of mods) add(`project/tasks/coding-plan/repo-interfaces-${mod}.json`)
  } else if (kind === 'clq-index') add('project/inputs/clarify/CLQ-INDEX.md')
  return out
}

/**
 * Resolve an artifact path, preferring the canonical lowercase candidate and
 * falling back to legacy uppercase candidates.
 * @param kind - artifact kind key.
 * @param options - module, spec, and repository root options.
 * @returns path resolution result.
 */
export function resolveExisting(kind: string, options: ArtifactOptions = {}): ResolveResult {
  if (options.repo_root === undefined) throw new Error('resolveExisting requires repo_root')
  const root = findRepoRoot(options.repo_root)
  const canonical = artifactPath(kind, {
    ...(options.module === undefined ? {} : { module: options.module }),
    ...(options.spec === undefined ? {} : { spec: options.spec }),
    repo_root: root,
  })
  if (existsSync(join(root, canonical))) {
    return { path: canonical, exists: true, legacy_path_used: false, canonical }
  }
  for (const candidate of legacyCandidates(kind, {
    ...(options.module === undefined ? {} : { module: options.module }),
    ...(options.spec === undefined ? {} : { spec: options.spec }),
    repo_root: root,
  })) {
    if (existsSync(join(root, candidate))) {
      return { path: candidate, exists: true, legacy_path_used: true, canonical }
    }
  }
  return { path: canonical, exists: false, legacy_path_used: false, canonical }
}

/** Model-facing description of the naming tool. */
export const description = 'Resolve YXSpec canonical lowercase artifact paths and legacy uppercase '
  + 'fallbacks, with commands for spec-id, ensure-config, slug, module-slug, artifact, and resolve.'

/** Operation parameters mirroring the original `yxspec_naming.py` CLI subcommands. */
export const parameters = {
  command: {
    type: 'string',
    required: true,
    enum: ['spec-id', 'ensure-config', 'slug', 'module-slug', 'artifact', 'resolve'],
    description: 'Subcommand to execute.',
  },
  text: {
    type: 'string',
    description: 'Text to slugify for the `slug` subcommand.',
  },
  module: {
    type: 'string',
    description: 'Module ID for `module-slug`, or `--module` for artifact/resolve.',
  },
  kind: {
    type: 'string',
    description: 'Artifact kind for `artifact` or `resolve`.',
  },
  specId: {
    type: 'string',
    description: 'Spec ID passed to `ensure-config` (`--spec-id`).',
  },
  spec: {
    type: 'string',
    description: 'Explicit spec ID for artifact/resolve (`--spec`).',
  },
  root: {
    type: 'string',
    description: 'Repository root or start path (`--root`).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Emit one JSON object with Python-compatible spacing. */
function emit(object: Record<string, unknown>): ScriptResult {
  return { exitCode: 0, output: pyJsonDumps(object), data: object }
}

/** Build a missing-argument usage failure. */
function missingArgument(name: string): ScriptResult {
  const message = `yxspec_naming.py: error: the following arguments are required: ${name}`
  return { exitCode: 2, output: message, data: { error: message } }
}

/**
 * Dispatch the yxspec naming subcommands.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const rootStart = args.root !== undefined && args.root !== ''
    ? resolve(ctx.cwd, args.root)
    : ctx.cwd
  try {
    if (args.command === 'spec-id') {
      return emit({ spec_id: getSpecId(ctx.cwd) })
    }
    if (args.command === 'ensure-config') {
      const [path, created] = ensureConfig(rootStart, args.specId)
      return emit({ path, created, spec_id: getSpecId(rootStart) })
    }
    if (args.command === 'slug') {
      if (args.text === undefined) return missingArgument('text')
      return emit({ slug: slug(args.text) })
    }
    if (args.command === 'module-slug') {
      if (args.module === undefined) return missingArgument('module')
      return emit({ module_slug: moduleSlug(args.module) })
    }
    if (args.command === 'artifact') {
      if (args.kind === undefined) return missingArgument('kind')
      const options: ArtifactOptions = {
        ...(args.module === undefined ? {} : { module: args.module }),
        ...(args.spec === undefined ? {} : { spec: args.spec }),
        repo_root: rootStart,
      }
      return emit({ path: artifactPath(args.kind, options) })
    }
    if (args.kind === undefined) return missingArgument('kind')
    const options: ArtifactOptions = {
      ...(args.module === undefined ? {} : { module: args.module }),
      ...(args.spec === undefined ? {} : { spec: args.spec }),
      repo_root: rootStart,
    }
    const result = resolveExisting(args.kind, options)
    return {
      exitCode: result.exists ? 0 : 2,
      output: pyJsonDumps(result),
      data: result,
    }
  } catch (error) {
    const message = error instanceof ArtifactKeyError
      ? pyRepr(error.message)
      : error instanceof Error
        ? error.message
        : String(error)
    return {
      exitCode: 1,
      output: pyJsonDumps({ error: message }),
      data: { error: message },
    }
  }
}
