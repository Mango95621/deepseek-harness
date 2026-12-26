/**
 * Hard schema validation for `project/params.yaml`, preserving the V3-compatible
 * schema and the offline YAML subset parser.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/pc-verify/check-params-compat
 */

import { join } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  findProjectRoot as sharedFindProjectRoot,
  isFile,
  isRecord,
  pyEquals,
  pyJsonDumps,
  pyReadText,
  pyRepr,
  pySplitLines,
  pyStr,
  pyTruthy,
  resolveFrom,
  stripQuotes,
} from './pc-verify-shared.ts'

/** One schema validation failure. */
export class SchemaError {
  /** Path segments joined with dots or a full semantic path. */
  path: string
  /** Human-readable failure description. */
  message: string

  /**
   * Create a validation failure.
   * @param path - Failing field path.
   * @param message - Failure description.
   */
  constructor(path: string, message: string) {
    this.path = path
    this.message = message
  }

  /**
   * Render the failure as `path: message`.
   * @returns Formatted error text.
   */
  toString(): string {
    return `${this.path}: ${this.message}`
  }
}

/** Python type name used in schema error messages. */
function pyTypeName(value: unknown): string {
  if (value === null || value === undefined) return 'NoneType'
  if (typeof value === 'boolean') return 'bool'
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'float'
  if (typeof value === 'string') return 'str'
  if (Array.isArray(value)) return 'list'
  return 'dict'
}

/** Whether a node matches a JSON Schema primitive type name. */
function checkType(node: unknown, expected: string): boolean {
  if (expected === 'object') return isRecord(node)
  if (expected === 'array') return Array.isArray(node)
  if (expected === 'string') return typeof node === 'string'
  if (expected === 'integer') return typeof node === 'number' && Number.isInteger(node)
  if (expected === 'number') return typeof node === 'number'
  if (expected === 'boolean') return typeof node === 'boolean'
  if (expected === 'null') return node === null
  return true
}

/** Validate one node against the supported Draft-07 subset. */
function validateNode(
  node: unknown,
  schema: Record<string, unknown>,
  path: string,
  errors: SchemaError[],
): void {
  const expectedType = schema.type
  if (typeof expectedType === 'string' && expectedType.length > 0) {
    if (!checkType(node, expectedType)) {
      errors.push(new SchemaError(
        path || '<root>',
        `type ${pyRepr(expectedType)} expected, got ${pyTypeName(node)}=${pyRepr(node)}`,
      ))
      return
    }
  }

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some(candidate => pyEquals(node, candidate))) {
      errors.push(new SchemaError(
        path || '<root>',
        `value ${pyRepr(node)} not in enum ${pyRepr(schema.enum)}`,
      ))
    }
  }

  if (expectedType === 'string') {
    if (typeof schema.minLength === 'number' && typeof node === 'string' && node.length < schema.minLength) {
      errors.push(new SchemaError(
        path || '<root>',
        `string length ${node.length} < minLength ${schema.minLength}`,
      ))
    }
    if (typeof schema.pattern === 'string' && typeof node === 'string') {
      const expression = new RegExp(`^(?:${schema.pattern})$`)
      if (!expression.test(node)) {
        errors.push(new SchemaError(
          path || '<root>',
          `string ${pyRepr(node)} does not match pattern ${pyRepr(schema.pattern)}`,
        ))
      }
    }
  }

  if (expectedType === 'integer' || expectedType === 'number') {
    if (typeof schema.minimum === 'number' && typeof node === 'number' && node < schema.minimum) {
      errors.push(new SchemaError(path || '<root>', `value ${node} < minimum ${schema.minimum}`))
    }
    if (typeof schema.maximum === 'number' && typeof node === 'number' && node > schema.maximum) {
      errors.push(new SchemaError(path || '<root>', `value ${node} > maximum ${schema.maximum}`))
    }
  }

  if (expectedType === 'object' && isRecord(node)) {
    const required = Array.isArray(schema.required) ? schema.required : []
    for (const req of required) {
      if (typeof req !== 'string') continue
      if (!Object.prototype.hasOwnProperty.call(node, req)) {
        errors.push(new SchemaError(
          path ? `${path}.${req}` : req,
          `required key missing (required=${pyRepr(schema.required)})`,
        ))
      }
    }
    const properties = schema.properties
    if (isRecord(properties)) {
      for (const [key, subSchema] of Object.entries(properties)) {
        if (Object.prototype.hasOwnProperty.call(node, key) && isRecord(subSchema)) {
          validateNode(node[key], subSchema, path ? `${path}.${key}` : key, errors)
        }
      }
    }
  }

  if (expectedType === 'array' && Array.isArray(node)) {
    const itemsSchema = schema.items
    const minItems = typeof schema.minItems === 'number' ? schema.minItems : 0
    if (node.length < minItems) {
      errors.push(new SchemaError(path || '<root>', `array length ${node.length} < minItems ${minItems}`))
    }
    if (isRecord(itemsSchema)) {
      node.forEach((item, index) => {
        validateNode(item, itemsSchema, path ? `${path}[${index}]` : `[${index}]`, errors)
      })
    }
  }
}

/**
 * Run the built-in stdlib schema validator over a parsed config.
 * @param cfg - Parameter.
 * @returns SchemaError[].
 */
export function validateWithStdlib(cfg: Record<string, unknown>): SchemaError[] {
  const errors: SchemaError[] = []
  validateNode(cfg, SCHEMA, '', errors)
  return errors
}

/** Built-in `params.yaml` schema (V3 compatible plus pc-verify extensions). */
export const SCHEMA: Record<string, unknown> = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'pc-verify params.yaml schema',
  type: 'object',
  required: ['project', 'pc_sim'],
  properties: {
    project: {
      type: 'object',
      required: ['name', 'root_anchor'],
      properties: {
        name: {
          type: 'string',
          minLength: 1,
          description: '项目名（产物前缀：<name>_sim / <name>_dash）',
        },
        root_anchor: {
          type: 'string',
          minLength: 1,
          description: '固件根相对路径，如 application/rt-thread/<project>',
        },
      },
    },
    pc_sim: {
      type: 'object',
      required: ['search_dirs', 'exe_name', 'target', 'build_dir', 'pid_path'],
      properties: {
        search_dirs: {
          type: 'array',
          minItems: 1,
          items: { type: 'string', minLength: 1 },
          description: 'CMake file(GLOB_RECURSE APP_SRC) 扫描目录列表',
        },
        exe_name: {
          type: 'string',
          minLength: 1,
          description: 'add_executable 第一参数；pc_run.py --exe 同步',
        },
        target: {
          type: 'object',
          required: ['win', 'linux'],
          properties: {
            win: { type: 'string', minLength: 1 },
            linux: { type: 'string', minLength: 1 },
          },
        },
        root_up_levels: { type: 'integer', minimum: 1, maximum: 16 },
        verify_scope: {
          type: 'object',
          required: ['dirs'],
          properties: {
            dirs: {
              type: 'array',
              minItems: 1,
              items: { type: 'string', minLength: 1 },
            },
            out_of_scope_dirs: {
              type: 'array',
              items: { type: 'string', minLength: 1 },
            },
          },
        },
        build_dir: {
          oneOf: [
            { type: 'string', minLength: 1 },
            {
              type: 'object',
              required: ['win', 'linux'],
              properties: {
                win: { type: 'string', minLength: 1 },
                linux: { type: 'string', minLength: 1 },
              },
            },
          ],
        },
        cmake_generator: { type: 'string' },
        pid_path: {
          type: 'object',
          required: ['win', 'linux'],
          properties: {
            win: {
              type: 'string',
              minLength: 1,
              description: 'Windows pid 文件路径（避免 /tmp 语义不一致）',
            },
            linux: { type: 'string', minLength: 1 },
          },
        },
        func_suites: {
          type: 'object',
          properties: {
            smoke: {
              type: 'object',
              required: ['enabled'],
              properties: {
                enabled: { type: 'boolean' },
                env: { type: 'object' },
                timeout_s: { type: 'integer', minimum: 1 },
              },
            },
            inject_assert: {
              type: 'object',
              required: ['enabled'],
              properties: {
                enabled: { type: 'boolean' },
                env: { type: 'object' },
                spec_file: { type: 'string' },
                timeout_s: { type: 'integer', minimum: 1 },
              },
            },
          },
        },
      },
    },
    pc_visual: {
      type: 'object',
      required: ['enabled'],
      properties: {
        enabled: { type: 'boolean' },
        baseline_strategy: { type: 'string', enum: ['frozen', 'auto-update'] },
        baseline_dir: { type: 'string' },
        snapshot_dir: { type: 'string' },
        ppm2png: {
          type: 'object',
          properties: {
            tool: { type: 'string' },
            fallback: { type: 'string' },
          },
        },
        spec: {
          type: 'object',
          properties: {
            files: {
              type: 'array',
              items: { type: 'string', minLength: 1 },
            },
          },
        },
        bbox_tolerance: {
          type: 'object',
          properties: {
            shift_px: { type: 'integer', minimum: 0 },
            color_max_delta: { type: 'integer', minimum: 0 },
            pixel_jitter_pct: { type: 'integer', minimum: 0, maximum: 100 },
          },
        },
        flash: {
          type: 'object',
          properties: {
            sample_count: { type: 'integer', minimum: 1 },
            sample_interval_ms: { type: 'integer', minimum: 1 },
          },
        },
        ocr: {
          type: 'object',
          properties: {
            engine: { type: 'string' },
            lang: { type: 'string' },
          },
        },
        themes: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
        },
      },
    },
    pc_pos_gate: {
      type: 'object',
      required: ['enabled'],
      properties: {
        enabled: { type: 'boolean' },
        window: { type: 'boolean' },
        screens: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
        },
        specs_dir: { type: 'string' },
        adapter: { type: 'string' },
        detect: { type: 'string', enum: ['lvgl', 'pixel'] },
        tol: { type: 'integer', minimum: 0 },
        iters: { type: 'integer', minimum: 1 },
        timeout_s: { type: 'integer', minimum: 1 },
        escalation: { type: 'object' },
      },
    },
    pc_platform: {
      type: 'object',
      properties: {
        make_fallback: { type: 'object' },
        encoding_fix: { type: 'object' },
        defender_lock_retry: { type: 'object' },
        residual_kill: { type: 'object' },
        ppm_to_png_fallback: { type: 'object' },
        git_metadata_backup: { type: 'object' },
        lvgl_glyph_repair: { type: 'object' },
        sim_input_data: { type: 'object' },
      },
    },
    pc_visual_pitfalls: {
      type: 'object',
      properties: {
        baseline_manifest: {
          type: 'object',
          required: ['path', 'sha_locked'],
          properties: {
            enabled: { type: 'boolean' },
            path: { type: 'string' },
            sha_locked: { type: 'boolean' },
            sidecar_path: {
              type: 'string',
              description: 'manifest 自身 sha 的伴随文件路径，本字段是真正的 sha-lock（避免 lock_sha 内嵌鸡生蛋）',
            },
            update_policy: { type: 'string' },
          },
        },
        bbox_anchor: { type: 'object' },
        font_fallback_check: { type: 'object' },
        flash_sampling: { type: 'object' },
        ocr_engine: { type: 'object' },
        themes_cartesian: { type: 'object' },
        ppm2png_encoder: { type: 'object' },
        capture_failure_detection: { type: 'object' },
        real_drift_reverse_check: { type: 'object' },
      },
    },
    sop: { type: 'object' },
    pc_env: {
      type: 'object',
      properties: {
        pull_specs: {
          type: 'array',
          items: {
            type: 'object',
            required: ['path', 'platform', 'kind'],
            properties: {
              path: { type: 'string', minLength: 1 },
              platform: { type: 'string', enum: ['win', 'linux', 'all'] },
              kind: { type: 'string', enum: ['pull', 'patch'] },
            },
          },
        },
      },
    },
  },
  additionalProperties: true,
}

/** Split an inline YAML flow value on top-level commas. */
function splitInline(text: string): string[] {
  const items: string[] = []
  let depth = 0
  let current = ''
  for (const character of text) {
    if (character === '[' || character === '{' || character === '(') {
      depth += 1
      current += character
    } else if (character === ']' || character === '}' || character === ')') {
      depth -= 1
      current += character
    } else if (character === ',' && depth === 0) {
      items.push(current.trim())
      current = ''
    } else {
      current += character
    }
  }
  if (current) items.push(current.trim())
  return items
}

/** Coerce a YAML scalar or inline collection into a JS value. */
function coerce(value: string): unknown {
  const trimmed = value.trim()
  const lower = trimmed.toLowerCase()
  if (lower === 'true' || lower === 'yes') return true
  if (lower === 'false' || lower === 'no') return false
  if (lower === 'null' || lower === '~' || lower === '') return null
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1)
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim()
    if (!inner) return []
    return splitInline(inner).map(item => coerce(item))
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const inner = trimmed.slice(1, -1).trim()
    if (!inner) return {}
    const out: Record<string, unknown> = {}
    for (const pair of splitInline(inner)) {
      if (!pair.includes(':')) continue
      const colon = pair.indexOf(':')
      const key = stripQuotes(pair.slice(0, colon))
      out[key] = coerce(pair.slice(colon + 1))
    }
    return out
  }
  if (/^-?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10)
  if (/^-?\d+\.\d+$/.test(trimmed)) return Number.parseFloat(trimmed)
  return trimmed
}

/**
 * Parse the line-oriented YAML subset used by `project/params.yaml`.
 * @param yamlPath - Path to the params file.
 * @returns The root object.
 */
export function parseYamlSimple(yamlPath: string): Record<string, unknown> {
  const text = pyReadText(yamlPath)
  const rawLines = pySplitLines(text)
    .filter(line => line.trim() !== '' && !line.trim().startsWith('#'))
  const root: Record<string, unknown> = {}
  interface StackEntry {
    indent: number
    container: Record<string, unknown> | unknown[]
    isList: boolean
  }
  let stack: StackEntry[] = [{ indent: -1, container: root, isList: false }]
  for (const rawLine of rawLines) {
    const hashIndex = rawLine.indexOf('#')
    const line = (hashIndex === -1 ? rawLine : rawLine.slice(0, hashIndex)).trimEnd()
    if (!line.trim()) continue
    const indent = line.length - line.trimStart().length
    const stripped = line.trim()
    while (stack.length > 0) {
      const top = stack[stack.length - 1]
      if (top === undefined || indent > top.indent) break
      stack.pop()
    }
    if (stack.length === 0) stack = [{ indent: -1, container: root, isList: false }]
    const parent = stack[stack.length - 1]
    if (parent === undefined) continue

    if (stripped.startsWith('- ')) {
      const itemBody = stripped.slice(2).trim()
      if (Array.isArray(parent.container)) {
        if (itemBody.startsWith('{') || itemBody.startsWith('[')) {
          parent.container.push(coerce(itemBody))
        } else if (
          itemBody.includes(':')
          && !itemBody.startsWith('"')
          && !itemBody.startsWith("'")
        ) {
          const colon = itemBody.indexOf(':')
          const key = stripQuotes(itemBody.slice(0, colon))
          const rawValue = itemBody.slice(colon + 1).trim()
          const newItem: Record<string, unknown> = { [key]: coerce(rawValue) }
          parent.container.push(newItem)
          stack.push({ indent, container: newItem, isList: false })
        } else {
          parent.container.push(coerce(itemBody))
        }
      }
      continue
    }

    if (stripped.includes(':')) {
      const colon = stripped.indexOf(':')
      const key = stripped.slice(0, colon).trim()
      const rawValue = stripped.slice(colon + 1).trim()
      if (!rawValue) {
        const position = rawLines.indexOf(rawLine)
        let nextNonblank: string | null = null
        for (const candidate of rawLines.slice(position + 1)) {
          if (candidate.trim() && !candidate.trim().startsWith('#')) {
            nextNonblank = candidate
            break
          }
        }
        const newContainer: Record<string, unknown> | unknown[] =
          nextNonblank !== null && nextNonblank.trimStart().startsWith('- ') ? [] : {}
        if (isRecord(parent.container)) parent.container[key] = newContainer
        stack.push({
          indent,
          container: newContainer,
          isList: Array.isArray(newContainer),
        })
      } else if (isRecord(parent.container)) {
        parent.container[key] = coerce(rawValue)
      }
    }
  }
  return root
}

/**
 * Locate the nearest ancestor containing `project/`.
 * @param cwd - Directory to search from.
 * @returns Project root path.
 */
export function findProjectRoot(cwd = '.'): string {
  return sharedFindProjectRoot(cwd, 6)
}

/** Model-facing description of the params checker. */
export const description = 'Validate project/params.yaml against the V3-compatible pc-verify '
  + 'schema plus conditional required fields; prints schema violations or key enable flags.'

/** Operation parameters mirroring the original `check_params_compat.py` CLI flags. */
export const parameters = {
  projectRoot: {
    type: 'string',
    description: 'Project root; defaults to the nearest ancestor containing project/.',
  },
  params: {
    type: 'string',
    description: 'Explicit params.yaml path; defaults to <root>/project/params.yaml.',
  },
  showSchema: {
    type: 'boolean',
    description: 'Print the built-in schema JSON and exit.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Validate `params.yaml` through the skill tool contract.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, diagnostics, and structured payload when available.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  if (args.showSchema) {
    const payload = pyJsonDumps(SCHEMA, { ensureAscii: false, indent: 2 })
    return { exitCode: 0, output: payload, data: SCHEMA }
  }
  const proj = args.projectRoot ? resolveFrom(ctx.cwd, args.projectRoot) : findProjectRoot(ctx.cwd)
  const yamlPath = args.params
    ? resolveFrom(ctx.cwd, args.params)
    : join(proj, 'project', 'params.yaml')
  const lines: string[] = []
  if (!isFile(yamlPath)) {
    return {
      exitCode: 2,
      output: `[check_params_compat] ✗ params.yaml 不存在: ${yamlPath}`,
    }
  }
  let cfg: Record<string, unknown>
  try {
    cfg = parseYamlSimple(yamlPath)
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    return {
      exitCode: 2,
      output: `[check_params_compat] ✗ YAML 解析失败: ${message}`,
    }
  }

  lines.push('[check_params_compat] ℹ jsonschema 未装，使用纯 stdlib 校验器（pip install jsonschema 启用完整 Draft-07）')
  const errors = validateWithStdlib(cfg)

  const pcSimRaw = cfg.pc_sim
  const verifyScope = isRecord(pcSimRaw) && isRecord(pcSimRaw.verify_scope)
    ? pcSimRaw.verify_scope
    : {}
  if (!pyTruthy(verifyScope.dirs)) {
    errors.push(new SchemaError(
      'pc_sim/verify_scope/dirs',
      '必填缺失（pc_build_check/pc_smoke_run 已移除历史回退，缺此键 G0 起即 config_error）',
    ))
  }
  const posRaw = cfg.pc_pos_gate
  const pos = isRecord(posRaw) ? posRaw : {}
  if (pyTruthy(pos.enabled) && !pyTruthy(pos.screens)) {
    errors.push(new SchemaError(
      'pc_pos_gate/screens',
      'enabled=true 时必填（pc_pos_gate --show/主路径已移除历史屏清单回退）',
    ))
  }

  if (errors.length > 0) {
    lines.push(`[check_params_compat] ✗ ${errors.length} 项 schema 违规:`)
    for (const error of errors) lines.push(`  - ${error.path}: ${error.message}`)
    if (!isRecord(cfg.pc_sim)) {
      lines.push('  💡 V3 swe-coding-verify-pc-v2 必须读 pc_sim 节；缺则整条 PC 验证链断')
    }
    const pcSimForHint = isRecord(cfg.pc_sim) ? cfg.pc_sim : {}
    if (pcSimForHint.func_suites === undefined || pcSimForHint.func_suites === null) {
      lines.push('  💡 新增 G2/G3 子流程不会自动启用（func_suites 缺 → 默认 false）')
    }
    const visualForHint = isRecord(cfg.pc_visual) ? cfg.pc_visual : {}
    if (visualForHint.enabled === undefined || visualForHint.enabled === null) {
      lines.push('  💡 新增 V 子流程不会自动启用（pc_visual.enabled 缺 → 默认 false）')
    }
    return { exitCode: 1, output: lines.join('\n'), data: { errors } }
  }

  const pcSim = isRecord(cfg.pc_sim) ? cfg.pc_sim : {}
  const pv = isRecord(cfg.pc_visual) ? cfg.pc_visual : {}
  const pvp = isRecord(cfg.pc_visual_pitfalls) ? cfg.pc_visual_pitfalls : {}
  const project = isRecord(cfg.project) ? cfg.project : {}
  const funcSuites = isRecord(pcSim.func_suites) ? pcSim.func_suites : {}
  const smoke = isRecord(funcSuites.smoke) ? funcSuites.smoke : {}
  const injectAssert = isRecord(funcSuites.inject_assert) ? funcSuites.inject_assert : {}
  const baselineManifest = isRecord(pvp.baseline_manifest) ? pvp.baseline_manifest : {}
  lines.push(`[check_params_compat] ✓ ${yamlPath} schema 合法`)
  lines.push(`  project.name = ${pyRepr(project.name)}`)
  lines.push(`  pc_sim.exe_name = ${pyRepr(pcSim.exe_name)}`)
  lines.push(`  G2 smoke enabled = ${pyStr(smoke.enabled)}`)
  lines.push(`  G3 assert enabled = ${pyStr(injectAssert.enabled)}`)
  lines.push(`  V visual enabled = ${pyStr(pv.enabled)}`)
  lines.push(`  V baseline sha_locked = ${pyStr(baselineManifest.sha_locked)}`)
  lines.push(`  V baseline lock_sha present = ${pyStr(Boolean(baselineManifest.lock_sha))}`)
  return { exitCode: 0, output: lines.join('\n'), data: cfg }
}
