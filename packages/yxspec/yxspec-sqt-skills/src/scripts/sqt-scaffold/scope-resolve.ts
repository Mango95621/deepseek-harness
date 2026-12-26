/**
 * Converted sqt-scaffold preflight resolver: Gate 0 spec_id lookup, Gate 1
 * auto_test toolchain probe, and scope.json output.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-scaffold/scope-resolve
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import {
  errorMessage,
  formatDateTime,
  isDir,
  isFile,
  pyJsonDumps,
  readText,
  resolveAgainst,
  type JsonRecord,
} from './helpers.ts'

const ASSET_CHOICES = ['inventory', 'capability-api', 'step-capability', 'field-mapping', 'all'] as const
const TOOLCHAIN_SCRIPTS = [
  'gen_code/render_step_capability.py',
  'gen_code/sync_api.py',
] as const

/** Model-facing description of the sqt-scaffold preflight resolver. */
export const description = 'Resolve sqt-scaffold preflight gates (config spec_id, auto_test toolchain, '
  + 'input sources) and write scope.json, returning the compact JSON scope summary.'

/** Operation parameters mirroring the original `scope-resolve.py` flags. */
export const parameters = {
  workspaceRoot: {
    type: 'string',
    default: '.',
    description: 'Workspace root (defaults to the calling cwd).',
  },
  asset: {
    type: 'string',
    default: 'all',
    enum: ASSET_CHOICES,
    description: 'Scope for this round.',
  },
  mapping: {
    type: 'string',
    default: '',
    description: 'Mapping pair id for field-mapping (empty scans approved pairs).',
  },
  rescan: {
    type: 'boolean',
    description: 'Force protocol pair discovery rescan.',
  },
  config: {
    type: 'string',
    required: true,
    description: 'spec_id config path (single source).',
  },
  rawDir: {
    type: 'string',
    required: true,
    description: 'Protocol SOR raw input directory.',
  },
  parsedDir: {
    type: 'string',
    required: true,
    description: 'Parsed document tree.',
  },
  protocolsDir: {
    type: 'string',
    required: true,
    description: 'Structured protocol metadata directory.',
  },
  tpDir: {
    type: 'string',
    required: true,
    description: 'Three asset output directory.',
  },
  autoTestRoot: {
    type: 'string',
    required: true,
    description: 'Cross-project test carrier root.',
  },
  extractedDir: {
    type: 'string',
    required: true,
    description: 'field-mapping draft intermediate directory.',
  },
  runtimeDir: {
    type: 'string',
    required: true,
    description: 'Runtime trace directory.',
  },
  knowledgeIndex: {
    type: 'string',
    required: true,
    description: 'Search index path.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'scope.json output path.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Emit one single-line Python-compatible JSON payload. */
function emit(payload: JsonRecord, exitCode: number): ScriptResult {
  return { exitCode, output: pyJsonDumps(payload), data: payload }
}

/** Emit a protocol failure record. */
function fail(
  code: string,
  message: string,
  exitCode: number,
  details: JsonRecord,
): ScriptResult {
  const error: JsonRecord = { code, message, ...details }
  return emit({ ok: false, error }, exitCode)
}

/** Read the top-level spec_id from YAML or JSON config text. */
function parseSpecId(configPath: string): [string | null, string] {
  if (!isFile(configPath)) return [null, 'missing']
  let text: string
  try {
    text = readText(configPath, true)
  } catch (error) {
    const errorCode = (error as NodeJS.ErrnoException).code
    const name = errorCode === 'EACCES' ? 'PermissionError'
      : errorCode === 'EISDIR' ? 'IsADirectoryError'
        : errorCode === 'ENOENT' ? 'FileNotFoundError'
          : 'OSError'
    return [null, `unreadable: ${name}`]
  }
  const match = /^[ \t]*"?spec_id"?\s*[:=]\s*["' ]*([^"'\r\n#,}]+)/m.exec(text)
  if (match === null) return [null, 'key-absent']
  const value = (match[1] ?? '').trim()
  return value ? [value, 'ok'] : [null, 'empty']
}

/** Probe the auto_test toolchain directories and required scripts. */
function probeToolchain(autoTestRoot: string, scripts: readonly string[]): JsonRecord {
  const rootExists = isDir(autoTestRoot)
  const missing = scripts.filter(rel => !isFile(resolve(autoTestRoot, rel)))
  return {
    auto_test_root: autoTestRoot,
    auto_test_root_exists: rootExists,
    required_scripts: [...scripts],
    missing_scripts: missing,
    ready: rootExists && missing.length === 0,
  }
}

/**
 * Resolve sqt-scaffold preflight scope.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, compact JSON output, and scope payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const ws = resolveAgainst(ctx.cwd, args.workspaceRoot ?? '.')
    const projectDir = resolve(ws, 'project')
    if (!isDir(projectDir)) {
      return fail(
        'WORKSPACE_ROOT_NOT_FOUND',
        '工作区根下无 project/ 目录——单仓基线，宿主 cwd 必须是仓根',
        2,
        { workspace_root: ws, expected: projectDir },
      )
    }
    const configPath = resolveAgainst(ws, args.config)
    const rawDir = resolveAgainst(ws, args.rawDir)
    const parsedDir = resolveAgainst(ws, args.parsedDir)
    const protocolsDir = resolveAgainst(ws, args.protocolsDir)
    const autoTestRoot = resolveAgainst(ws, args.autoTestRoot)
    const knowledgeIndex = resolveAgainst(ws, args.knowledgeIndex)

    const [specId, specState] = parseSpecId(configPath)
    const toolchain = probeToolchain(autoTestRoot, TOOLCHAIN_SCRIPTS)
    const warnings: JsonRecord[] = []
    if (specId === null) {
      return fail(
        'SPEC_ID_UNAVAILABLE',
        'spec_id 不可得（唯一来源 = 配置件的顶层 spec_id 键；禁止硬编码/文件名反推）',
        2,
        { config: configPath, reason: specState },
      )
    }
    if (toolchain['ready'] !== true) {
      warnings.push({
        code: 'AUTO_TEST_TOOLCHAIN_NOT_READY',
        message: 'auto_test 工具链未就位：capability-api 降级继续（sync_api 校验记 pending）'
          + '；step-capability 记 WARNING 继续（骨架生成不依赖工具链，机器半本就延后）',
        missing_scripts: toolchain['missing_scripts'],
        auto_test_root_exists: toolchain['auto_test_root_exists'],
      })
    }
    if (!isFile(knowledgeIndex)) {
      warnings.push({
        code: 'KNOWLEDGE_INDEX_MISSING',
        message: '检索索引缺失——SOR 定位回退直接检索',
        path: knowledgeIndex,
      })
    }
    for (const [label, path] of [
      ['raw_dir', rawDir],
      ['protocols_dir', protocolsDir],
      ['parsed_dir', parsedDir],
    ] as const) {
      if (!isDir(path)) {
        warnings.push({
          code: 'INPUT_SOURCE_ABSENT',
          message: `${label} 不存在`,
          path,
        })
      }
    }

    const scope: JsonRecord = {
      ok: true,
      generated_at: formatDateTime(),
      workspace_root: ws,
      spec_id: specId,
      spec_id_source: args.config,
      asset: args.asset ?? 'all',
      mapping: args.mapping ?? '',
      rescan: args.rescan === true,
      paths: {
        tp_dir: args.tpDir,
        raw_dir: args.rawDir,
        protocols_dir: args.protocolsDir,
        parsed_dir: args.parsedDir,
        auto_test_root: args.autoTestRoot,
        extracted_dir: args.extractedDir,
        runtime_dir: args.runtimeDir,
        knowledge_index: args.knowledgeIndex,
        config: args.config,
      },
      toolchain: toolchain,
      knowledge_index_present: isFile(knowledgeIndex),
      sor_sources: {
        raw_dir_present: isDir(rawDir),
        protocols_dir_present: isDir(protocolsDir),
        parsed_dir_present: isDir(parsedDir),
      },
      warnings,
      blockers: [],
      note: '本步只做前置件判定与作用域登记，不生成任何资产；inventory 作用域下能力手册生成步'
        + '由用户裁决是否继续（盘点报告即结论）。',
    }
    const outPath = resolveAgainst(ws, args.out)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, JSON.stringify(scope, null, 2) + '\n', 'utf8')
    scope['scope_file'] = outPath
    scope['warning_count'] = warnings.length
    scope['pending_count'] = Array.isArray(toolchain['missing_scripts'])
      ? toolchain['missing_scripts'].length
      : 0
    return emit(scope, 0)
  } catch (error) {
    return emit({ ok: false, error: { code: 'UNEXPECTED_ERROR', message: errorMessage(error) } }, 1)
  }
}
