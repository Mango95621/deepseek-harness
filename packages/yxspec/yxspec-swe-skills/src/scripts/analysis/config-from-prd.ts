/**
 * swe-analysis gen-config strategy: gate checks, config skeleton generation from
 * a PRD, prd_index.json emission, and the maintenance validate-config mode.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/config-from-prd
 */

import { mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import * as configGen from './config-gen.ts'
import { validateConfig } from './config-validate.ts'
import * as prdParser from './prd-parser.ts'
import {
  PRE_CLARIFY_PATH,
  asArray,
  asRecord,
  deriveSpecId,
  errorMessage,
  existsAt,
  isRecord,
  jsonPretty,
  normalizePath,
  pyListRepr,
  readTextAt,
  resolveDocPath,
  type JsonRecord,
} from './swr-io.ts'

/** Model-facing description of the config generator. */
export const description = 'swe-analysis gen-config（旧 gate+gen-config；维护模式 validate-config）'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  mode: {
    type: 'string',
    enum: ['gen-config', 'validate-config'],
    default: 'gen-config',
    description: '默认 gen-config（流程内）；validate-config = 深度校验既有 config（维护模式）',
  },
  prd: {
    type: 'string',
    description: 'PRD 文件路径（= 本步 io.inputs.prd；--mode gen-config 必填）',
  },
  out: {
    type: 'string',
    description: 'swe-swr-config.yaml 输出路径（= io.outputs.config；--mode gen-config 必填）',
  },
  prdIndexOut: {
    type: 'string',
    description: '顺产 prd_index.json 输出路径（= io.outputs.prd_index；--mode gen-config 必填）',
  },
  clarifyRoot: {
    type: 'string',
    description: 'CLQ 索引探测根（glob **/clq_index.json；不存在 = 无澄清记录，跳过；--mode gen-config 必填）',
  },
  parsedRoot: {
    type: 'string',
    description: '原始文档树根（= 策略 config.parsed_root，SI-18 basename 兜底；--mode gen-config 必填）',
  },
  config: {
    type: 'string',
    description: '既有 swe-swr-config.yaml 路径（= io.outputs.config；--mode validate-config 必填）',
  },
  prdIndex: {
    type: 'string',
    description: 'prd_index.json 路径（--mode validate-config --check-prd 用）',
  },
  checkPrd: {
    type: 'boolean',
    description: 'validate-config：额外做 PRD-ID 交叉核对（需 prd_index.json 在场）',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

const CLOSED_STATUSES = new Set(['answered', 'closed', 'resolved', 'dismissed'])

function pyStrVal(value: unknown, fallback: string): string {
  if (value === undefined) return fallback
  if (value === null) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return String(value)
}

function collectClqFiles(rootDisplay: string, cwd: string): string[] {
  const out: string[] = []
  const walk = (relPrefix: string): void => {
    const displayDir = relPrefix ? join(rootDisplay, relPrefix) : rootDisplay
    let entries
    try {
      entries = readdirSync(resolve(cwd, displayDir), { withFileTypes: true })
    } catch (_error) {
      // Unreadable directories contribute no CLQ indexes.
      return
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of entries) {
      const rel = relPrefix ? join(relPrefix, entry.name) : entry.name
      let isDirectory = entry.isDirectory()
      if (!isDirectory && entry.isSymbolicLink()) {
        try {
          isDirectory = statSync(resolve(cwd, join(rootDisplay, rel))).isDirectory()
        } catch (_error) {
          // Broken links are ignored.
        }
      }
      if (isDirectory) walk(rel)
      else if (entry.name === 'clq_index.json') out.push(normalizePath(join(rootDisplay, rel)))
    }
  }
  walk('')
  return out
}

/**
 * Check blocking CLQ items under the clarify root.
 * @param clarifyRoot - clarify root path.
 * @param cwd - workspace root.
 * @returns issues and CLQ statistics.
 */
export function checkBlockingClq(
  clarifyRoot: string,
  cwd: string,
): [string[], { clq_blocking_total: number; clq_blocking_open: number }] {
  const issues: string[] = []
  const stats = { clq_blocking_total: 0, clq_blocking_open: 0 }
  const files = collectClqFiles(normalizePath(clarifyRoot), cwd)
  if (files.length === 0) return [issues, stats]
  let data: JsonRecord
  try {
    const parsed: unknown = JSON.parse(readTextAt(cwd, files[0] ?? ''))
    if (!isRecord(parsed)) throw new TypeError('clq_index root is not an object')
    data = parsed
  } catch (error) {
    issues.push(`CLQ 索引解析异常（警告，不阻塞）: ${errorMessage(error)}`)
    return [issues, stats]
  }
  const items = asArray(data.items).map(asRecord)
  const blockingOpen = items.filter(item =>
    item.severity === 'blocking'
    && !CLOSED_STATUSES.has(typeof item.status === 'string' ? item.status : ''))
  stats.clq_blocking_total = items.filter(item => item.severity === 'blocking').length
  stats.clq_blocking_open = blockingOpen.length
  if (blockingOpen.length > 0) {
    issues.push(
      `存在 ${blockingOpen.length} 条 blocking CLQ 未关闭: `
      + blockingOpen.map(item => pyStrVal(item.clq_id, '?')).join(', '),
    )
  }
  return [issues, stats]
}

/**
 * Self-check a generated config for domains and resolvable document paths.
 * @param cfg - generated config.
 * @param cwd - workspace root.
 * @returns error messages.
 */
export function selfcheckConfig(cfg: JsonRecord, cwd: string): string[] {
  const errors: string[] = []
  const domains = asArray(cfg.domains)
  if (domains.length === 0) {
    errors.push('config has no domains（PRD 可能无 §3.2.x 功能域标题）')
  }
  const missing: string[] = []
  for (const domItem of domains) {
    const dom = asRecord(domItem)
    for (const docItem of asArray(dom.docs)) {
      const doc = asRecord(docItem)
      const parsed = typeof doc.parsed_path === 'string' && doc.parsed_path !== ''
        ? doc.parsed_path
        : ''
      if (!parsed) continue
      if (resolveDocPath(parsed, cwd) === null) {
        missing.push(`${pyStrVal(dom.id, 'None')}/${pyStrVal(doc.name, 'None')}: ${parsed}`)
      }
    }
  }
  if (missing.length > 0) {
    errors.push(`docs 路径不可解析 ${missing.length} 个: ${pyListRepr(missing.slice(0, 5))}`)
  }
  return errors
}

function runValidateConfig(args: Args, cwd: string): ScriptResult {
  const result: { ok: boolean; stats: Record<string, unknown>; issues: string[] } = {
    ok: false,
    stats: {},
    issues: [],
  }
  if (!args.config) {
    result.issues.push('--mode validate-config 需要 --config <既有 swe-swr-config.yaml>')
    return { exitCode: 1, output: jsonPretty(result), data: result }
  }
  try {
    const res = validateConfig(args.config, cwd, {
      checkPrd: args.checkPrd === true,
      prdIndexPath: args.prdIndex ?? null,
    })
    result.issues = [...res.errors]
    result.stats = {
      pass: res.pass,
      warnings: res.warnings,
      summary: res.summary,
      hardcoded_assumptions: res.hardcoded_assumptions,
    }
    result.ok = res.pass
    return { exitCode: result.ok ? 0 : 1, output: jsonPretty(result), data: result }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}

/**
 * Run the gen-config or validate-config operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed JSON, and the result payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  const mode = args.mode ?? 'gen-config'
  if (mode === 'validate-config') return runValidateConfig(args, cwd)

  const required: Array<[string, string | undefined]> = [
    ['prd', args.prd],
    ['out', args.out],
    ['prdIndexOut', args.prdIndexOut],
    ['clarifyRoot', args.clarifyRoot],
    ['parsedRoot', args.parsedRoot],
  ]
  const missingArgs = required.filter(([, value]) => !value).map(([key]) => key)
  if (missingArgs.length > 0) {
    const flagFor: Record<string, string> = {
      prd: '--prd',
      out: '--out',
      prdIndexOut: '--prd-index-out',
      clarifyRoot: '--clarify-root',
      parsedRoot: '--parsed-root',
    }
    const payload = {
      ok: false,
      stats: {},
      issues: [`--mode gen-config 缺少必填参数: ${missingArgs.map(key => flagFor[key] ?? `--${key}`).join(', ')}`],
    }
    return { exitCode: 1, output: jsonPretty(payload), data: payload }
  }

  const result: { ok: boolean; stats: Record<string, unknown>; issues: string[] } = {
    ok: false,
    stats: {},
    issues: [],
  }
  const finish = (exitCode: number): ScriptResult => ({
    exitCode,
    output: jsonPretty(result),
    data: result,
  })
  const prdArg = args.prd ?? ''
  const parsedRootArg = args.parsedRoot ?? ''
  const clarifyRootArg = args.clarifyRoot ?? ''
  if (!existsAt(cwd, prdArg)) {
    result.issues.push(
      `PRD 不存在: ${normalizePath(prdArg)}（由 project/config/yxspec.json 的 spec_id 推导或显式传入）`,
    )
    return finish(1)
  }
  const [clqIssues, clqStats] = checkBlockingClq(clarifyRootArg, cwd)
  result.issues.push(...clqIssues)
  Object.assign(result.stats, clqStats)
  result.stats.pre_clarify_present = existsAt(cwd, PRE_CLARIFY_PATH)

  try {
    const parsed = prdParser.parsePrd(prdArg, cwd)
    const [cfg] = configGen.generateConfig(prdArg, normalizePath(parsedRootArg), cwd)
    cfg.spec_id = deriveSpecId(cwd)

    const outDisplay = normalizePath(args.out ?? '')
    mkdirSync(resolve(cwd, dirname(outDisplay)), { recursive: true })
    writeFileSync(resolve(cwd, outDisplay), configGen.renderConfigYaml(cfg), 'utf8')
    const idxDisplay = normalizePath(args.prdIndexOut ?? '')
    mkdirSync(resolve(cwd, dirname(idxDisplay)), { recursive: true })
    prdParser.save(parsed, idxDisplay, cwd)

    result.issues.push(...selfcheckConfig(cfg, cwd))
    const domains = asArray(cfg.domains).map(asRecord)
    result.stats = {
      ...result.stats,
      config: outDisplay,
      prd_index: idxDisplay,
      domains: domains.length,
      total_prd_ids: domains.reduce((sum, dom) => sum + asArray(dom.prd_ids).length, 0),
      excluded_count: asArray(cfg._excluded).length,
      dropped_docs_count: asArray(cfg._dropped_docs).length,
      spec_id: cfg.spec_id,
    }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
  result.ok = result.issues.length === 0
  return finish(result.ok ? 0 : 1)
}
