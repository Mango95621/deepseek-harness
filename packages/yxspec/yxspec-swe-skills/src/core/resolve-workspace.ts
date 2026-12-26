/**
 * Resolve a unique business workspace from an explicit root or ancestor markers.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/core/resolve-workspace
 */

import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Exit code for CLI usage errors. */
export const EXIT_USAGE = 2
/** Exit code when no workspace root can be found. */
export const EXIT_NOT_FOUND = 3
/** Exit code when ancestor search yields multiple roots. */
export const EXIT_AMBIGUOUS = 4
/** Exit code when markers are missing or a root fails validation. */
export const EXIT_INVALID = 5

/* jscpd:ignore-start -- Python-compatible JSON helpers. */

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

/** Recursively sort object keys like Python `json.dumps(sort_keys=True)`. */
function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => sortKeysDeep(item))
  if (typeof value === 'object' && value !== null) {
    const source = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(source).sort()) sorted[key] = sortKeysDeep(source[key])
    return sorted
  }
  return value
}

/** Serialize a value with Python `json.dumps` default separators. */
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

/** Serialize a value like Python `json.dumps`. */
function pyJsonDumpsSorted(value: unknown): string {
  return encodePyJson(sortKeysDeep(value), false)
}

/* jscpd:ignore-end */

/** Failure payload returned by workspace resolution. */
export interface WorkspaceFailure {
  /** Always false. */
  ok: false
  /** Structured error with a code, message, and optional details. */
  error: { code: string; message: string; [key: string]: unknown }
}

/** Success payload returned by workspace resolution. */
export interface WorkspaceSuccess {
  /** Always true. */
  ok: true
  /** Package location reported for diagnostics only. */
  package_root: string
  /** Resolved workspace root. */
  workspace_root: string
  /** Resolved `project/` directory, or null when absent. */
  project_dir: string | null
  /** Required markers echoed in input order. */
  required_markers: string[]
  /** How the root was chosen. */
  resolution: 'explicit' | 'ancestor-search'
}

/** Payload returned by {@link resolveWorkspace}. */
export type WorkspacePayload = WorkspaceSuccess | WorkspaceFailure

/** Options for {@link resolveWorkspace}. */
export interface ResolveWorkspaceOptions {
  /** Working directory used to resolve relative paths. */
  cwd?: string
  /** Package root reported for diagnostics; defaults to this package root. */
  packageRoot?: string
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

/** Expand a leading tilde like Python `Path.expanduser`. */
function expandUser(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

/** Resolve a path to the filesystem identity used for comparisons and output. */
function realPath(path: string, cwd: string): string {
  return resolve(cwd, expandUser(path))
}

/** Validate one relative marker path, matching the Python ValueError cases. */
function parseMarker(raw: string): string {
  if (isAbsolute(raw) || raw.split(/[\\/]+/).includes('..')) {
    throw new Error("markers must be relative paths without '..'")
  }
  const marker = normalize(raw)
  if (raw === '' || marker === '.' || marker === '') {
    throw new Error('a marker must name a file or directory')
  }
  return marker
}

/** Yield a path's resolved directory and every ancestor. */
function* ancestors(start: string, cwd: string): Generator<string> {
  let current = realPath(start, cwd)
  if (existsSync(current) && isFile(current)) current = dirname(current)
  for (;;) {
    yield current
    const parent = dirname(current)
    if (parent === current) return
    current = parent
  }
}

/** Whether a root contains every required marker. */
function matchesMarkers(root: string, markers: readonly string[]): boolean {
  return markers.every(marker => existsSync(join(root, marker)))
}

/**
 * Resolve a unique business workspace from an explicit root or ancestor markers.
 * @param workspaceRoot - explicit workspace root, or null/undefined to search ancestors.
 * @param start - directory or file where ancestor search begins.
 * @param markerValues - relative marker paths that every candidate root must contain.
 * @param options - working directory and diagnostic package root overrides.
 * @returns tuple of process-style exit code and structured payload.
 */
export function resolveWorkspace(
  workspaceRoot: string | null | undefined,
  start: string,
  markerValues: readonly string[],
  options: ResolveWorkspaceOptions = {},
): [number, WorkspacePayload] {
  const cwd = options.cwd ?? process.cwd()
  const moduleDir = dirname(fileURLToPath(import.meta.url))
  const packageRoot = realPath(options.packageRoot ?? dirname(dirname(moduleDir)), cwd)

  let markers: string[]
  try {
    markers = markerValues.map(parseMarker)
  } catch (error) {
    return [
      EXIT_INVALID,
      {
        ok: false,
        error: {
          code: 'WORKSPACE_MARKER_INVALID',
          message: error instanceof Error ? error.message : String(error),
        },
      },
    ]
  }

  if (markers.length === 0) {
    return [
      EXIT_INVALID,
      {
        ok: false,
        error: {
          code: 'WORKSPACE_MARKER_REQUIRED',
          message: 'provide at least one flow-specific --require marker',
        },
      },
    ]
  }

  let root: string
  let source: 'explicit' | 'ancestor-search'
  if (workspaceRoot !== null && workspaceRoot !== undefined && workspaceRoot.length > 0) {
    root = realPath(workspaceRoot, cwd)
    if (!isDirectory(root)) {
      return [
        EXIT_NOT_FOUND,
        {
          ok: false,
          error: {
            code: 'WORKSPACE_ROOT_NOT_FOUND',
            message: 'explicit workspace root is not a directory',
            workspace_root: root,
          },
        },
      ]
    }
    if (!matchesMarkers(root, markers)) {
      const missing = markers.filter(marker => !existsSync(join(root, marker)))
      return [
        EXIT_INVALID,
        {
          ok: false,
          error: {
            code: 'WORKSPACE_MARKER_MISSING',
            message: 'explicit workspace root does not satisfy markers',
            workspace_root: root,
            missing_markers: missing,
          },
        },
      ]
    }
    source = 'explicit'
  } else {
    const startPath = realPath(start, cwd)
    if (!existsSync(startPath)) {
      return [
        EXIT_NOT_FOUND,
        {
          ok: false,
          error: {
            code: 'WORKSPACE_START_NOT_FOUND',
            message: 'resolver start path does not exist',
            start: startPath,
          },
        },
      ]
    }
    const candidates = [...ancestors(startPath, cwd)].filter(candidate => matchesMarkers(candidate, markers))
    if (candidates.length === 0) {
      return [
        EXIT_NOT_FOUND,
        {
          ok: false,
          error: {
            code: 'WORKSPACE_ROOT_NOT_FOUND',
            message: 'no ancestor satisfies all flow-specific markers',
            start: startPath,
            required_markers: markers,
          },
        },
      ]
    }
    if (candidates.length !== 1) {
      return [
        EXIT_AMBIGUOUS,
        {
          ok: false,
          error: {
            code: 'WORKSPACE_ROOT_AMBIGUOUS',
            message: 'multiple ancestors satisfy all flow-specific markers',
            start: startPath,
            candidates,
          },
        },
      ]
    }
    root = candidates[0] ?? ''
    source = 'ancestor-search'
  }

  const projectDir = join(root, 'project')
  return [
    0,
    {
      ok: true,
      package_root: packageRoot,
      workspace_root: root,
      project_dir: isDirectory(projectDir) ? projectDir : null,
      required_markers: markers,
      resolution: source,
    },
  ]
}

/** Model-facing description of the workspace resolver. */
export const description = 'Resolve a unique business workspace from an explicit root or ancestor '
  + 'markers, reporting the resolved root, package location, and project directory as JSON.'

/** Operation parameters mirroring the original `resolve_workspace.py` CLI flags. */
export const parameters = {
  workspaceRoot: {
    type: 'string',
    description: 'Explicit workspace root; validated but never searched from package layout.',
  },
  start: {
    type: 'string',
    description: 'Directory/file from which ancestor search starts (default: workspace root).',
  },
  require: {
    type: 'array',
    items: { type: 'string' },
    required: true,
    description: 'Flow-specific file or directory marker; repeat for all required markers.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Resolve a workspace and emit its JSON diagnostic payload.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, sorted-key JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const start = args.start === undefined ? ctx.cwd : args.start
  const [exitCode, payload] = resolveWorkspace(
    args.workspaceRoot,
    start,
    args.require,
    { cwd: ctx.cwd },
  )
  return { exitCode, output: pyJsonDumpsSorted(payload), data: payload }
}
