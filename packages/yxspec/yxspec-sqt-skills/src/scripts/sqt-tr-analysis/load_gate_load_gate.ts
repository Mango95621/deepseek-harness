/**
 * Gate 0-3 checks and input inventory for SQT-TR analysis (PRD, protocol
 * sources, and optional SQT-TP framework mode).
 * Converted from `load_gate_load_gate.py`.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-tr-analysis/load-gate
 */

import { existsSync, globSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { ensureConfig, getSpecId } from '../../core/yxspec-naming.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/* jscpd:ignore-start -- Python-compatible path, glob, and text helpers. */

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

/** Whether a path is a directory relative to the workspace root. */
function isDirAt(cwd: string, path: string): boolean {
  try {
    return statSync(resolve(cwd, path)).isDirectory()
  } catch (_error) {
    // Missing or unreadable paths are not directories.
    return false
  }
}

/** Whether a path is a file relative to the workspace root. */
function isFileAt(cwd: string, path: string): boolean {
  try {
    return statSync(resolve(cwd, path)).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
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

/** Split a comma-separated CLI argument into trimmed non-empty items. */
function splitCsv(raw: string): string[] {
  return raw.split(',').map(item => item.trim()).filter(item => item.length > 0)
}

/* jscpd:ignore-end */

/** List files matched by multiple patterns under one directory. */
function firstHit(cwd: string, directory: string, globs: readonly string[]): string[] {
  const hits = new Set<string>()
  for (const pattern of globs) {
    for (const path of globSync(toPosix(joinPattern(directory, pattern)), { cwd })) {
      hits.add(toPosix(path))
    }
  }
  return [...hits].sort()
}

/** Resolve spec_id from config, falling back to ensure-config. */
function resolveSpecId(cwd: string, specConfig: string, naming: string): [string | null, string | null] {
  if (existsAt(cwd, specConfig)) {
    try {
      const data: unknown = JSON.parse(readAt(cwd, specConfig))
      if (isRecord(data)) {
        const sid = data['spec_id']
        if (pyTruthy(sid)) return [pyStr(sid), null]
      }
    } catch (_error) {
      // Malformed config falls through to the ensure-config fallback.
      void _error
    }
  }
  if (naming !== '' && existsAt(cwd, naming)) {
    try {
      ensureConfig(cwd)
      const sid = getSpecId(cwd)
      if (sid) {
        return [sid, `spec_id 配置缺失，已 ensure-config 兜底创建（值=${sid}，仍以磁盘现值为准）`]
      }
    } catch (_error) {
      // Fallback failure is reported through the missing-spec_id diagnostic.
      void _error
    }
  }
  return [null, 'spec_id 不可得（配置缺失且 ensure-config 未成功）']
}

/** Detect whether PRD files mention interface keywords. */
function ifDemand(cwd: string, prdFiles: readonly string[], keywords: readonly string[]): [boolean, string[]] {
  const text = prdFiles.length > 0 ? prdFiles.map(path => readAt(cwd, path)).join('\n') : ''
  const hit = keywords.filter(keyword => keyword.length > 0 && text.includes(keyword))
  return [hit.length > 0, hit]
}

/** List parsed protocol files under a directory. */
function parsedDocs(cwd: string, parsedDir: string): string[] {
  if (!isDirAt(cwd, parsedDir)) return []
  return listGlob(cwd, joinPattern(parsedDir, '**/*')).filter(path => isFileAt(cwd, path))
}

/** Count regular-expression matches in text. */
function countMatches(text: string, pattern: string, flags: string): number {
  const effective = flags.includes('g') ? flags : `${flags}g`
  return [...text.matchAll(new RegExp(pattern, effective))].length
}

/** Model-facing description of the gate-load operation. */
export const description = 'Run SQT-TR gate-load Gate 0-3 checks or scan input inventory '
  + '(PRD, protocol sources, parsed docs, and SQT-TP framework mode).'

/** Operation parameters mirroring the original `load_gate_load_gate.py` CLI flags. */
export const parameters = {
  mode: {
    type: 'string',
    required: true,
    enum: ['gate', 'scan'],
    description: 'Operation mode.',
  },
  specConfig: {
    type: 'string',
    required: true,
    description: 'project/config/yxspec.json (sole spec_id source).',
  },
  prdDir: {
    type: 'string',
    required: true,
    description: 'PRD main-file directory (Gate 1).',
  },
  parsedDir: {
    type: 'string',
    required: true,
    description: 'Parsed raw protocol document directory (Gate 2 priority 2).',
  },
  protocolsGlob: {
    type: 'string',
    required: true,
    description: 'Protocol metadata glob (Gate 2 priority 1 supplement).',
  },
  parserSkillsGlob: {
    type: 'string',
    required: true,
    description: 'Parser skill references glob (Gate 2 priority 1).',
  },
  tpGlob: {
    type: 'string',
    required: true,
    description: 'SQT-TP main-file glob (Gate 3 soft dependency).',
  },
  prdGlobs: {
    type: 'string',
    required: true,
    description: 'Comma-separated PRD filename patterns.',
  },
  ifKeywords: {
    type: 'string',
    required: true,
    description: 'Comma-separated IF demand keywords.',
  },
  naming: {
    type: 'string',
    required: true,
    description: 'Vendored yxspec_naming.py path used for ensure-config fallback.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Gate status JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is already JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the gate-load gate or scan mode.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  const issues: string[] = []
  const warnings: string[] = []
  const stats: Record<string, unknown> = {}
  const prdGlobs = splitCsv(args.prdGlobs)
  const ifKeywords = splitCsv(args.ifKeywords)

  const [specId, specWarning] = resolveSpecId(cwd, args.specConfig, args.naming)
  if (specId !== null) {
    stats['spec_id'] = specId
    if (specWarning !== null) warnings.push(specWarning)
  } else if (args.mode === 'gate') {
    issues.push(`Gate 0: ${specWarning === null ? 'None' : specWarning}`)
  } else {
    issues.push('spec_id 不可得')
  }

  if (args.mode === 'gate') {
    const prdFiles = isDirAt(cwd, args.prdDir) ? firstHit(cwd, args.prdDir, prdGlobs) : []
    stats['prd_files'] = prdFiles
    if (prdFiles.length === 0) {
      issues.push('Gate 1: PRD 文档缺失，测试需求分析阶段阻塞，请先完成需求阶段产出 PRD')
    } else {
      stats['prd_count'] = prdFiles.length
    }

    let hasIfDemand = false
    let keywordHits: string[] = []
    if (prdFiles.length > 0) {
      const demand = ifDemand(cwd, prdFiles, ifKeywords)
      hasIfDemand = demand[0]
      keywordHits = demand[1]
    }
    stats['if_demand'] = hasIfDemand
    stats['if_keyword_hits'] = keywordHits
    const protocols = args.protocolsGlob !== '' ? listGlob(cwd, args.protocolsGlob) : []
    const parserRefs = args.parserSkillsGlob !== '' ? listGlob(cwd, args.parserSkillsGlob) : []
    const parsedHits = parsedDocs(cwd, args.parsedDir)
    stats['protocol_meta_files'] = protocols
    stats['parser_reference_files'] = parserRefs
    stats['parsed_doc_count'] = parsedHits.length
    const ifSource = parserRefs.length > 0 ? 'parser'
      : protocols.length > 0 ? 'protocols'
        : parsedHits.length > 0 ? 'parsed' : 'missing'
    stats['if_source'] = ifSource
    if (hasIfDemand) {
      if (parserRefs.length > 0 || protocols.length > 0) {
        stats['if_source_level'] = 1
      } else if (parsedHits.length > 0) {
        stats['if_source_level'] = 2
        warnings.push('Gate 2: [WARNING: 协议解析 skill references 缺失，降级 parsed 解析结果为输入源；'
          + 'IF 文档 §3.3 状态列须填 已加载(parsed 降级) 并在 §1 登记警告]')
      } else {
        stats['if_source_level'] = 0
        stats['if_blocked'] = true
        warnings.push('Gate 2: IF 类 blocked——IF 接口测试缺少协议文档输入源'
          + `（PRD 命中接口语义: ${keywordHits.join(', ')}）。请：方案1（推荐）接入项目协议解析能力`
          + '（命名 *-parser，内含 references/*.md）；方案2 提供原始协议文档至 project/inputs/raw/ '
          + '并执行 SOR 文档解析转换。本阻塞仅作用于 IF 类，FUNC/NFR 可独立生成')
      }
    } else {
      stats['if_blocked'] = false
    }

    const tpFiles = args.tpGlob !== '' ? listGlob(cwd, args.tpGlob) : []
    stats['sqt_tp_files'] = tpFiles
    if (tpFiles.length > 0) {
      stats['tp_mode'] = 'framework'
    } else {
      stats['tp_mode'] = 'independent'
      warnings.push('Gate 3: [WARNING: 未找到 SQT-TP，测试层级/域划分/FD 短码由本命令独立生成，'
        + '待 SQT-TP 补齐后经 review 的 TP 对齐检查项回溯校验]')
    }

    const rc = issues.length > 0 ? 1 : warnings.length > 0 ? 2 : 0
    const result = {
      ok: rc !== 1,
      rc,
      stats,
      issues,
      warnings,
      mode: 'gate',
      checked_at: nowStr(),
    }
    const outPath = resolve(cwd, args.out)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8')
    return { exitCode: result.ok ? 0 : 1, output: JSON.stringify(result, null, 2), data: result }
  }

  const prdFiles = isDirAt(cwd, args.prdDir) ? firstHit(cwd, args.prdDir, prdGlobs) : []
  stats['prd_files'] = prdFiles
  if (prdFiles.length === 0) issues.push('输入盘点: PRD 缺失，无法盘点')

  const reqIds: string[] = []
  let acLines = 0
  let descLines = 0
  let srcLines = 0
  for (const path of prdFiles) {
    const text = readAt(cwd, path)
    for (const match of text.matchAll(/REQ-F-\d{6}/g)) reqIds.push(match[0])
    acLines += countMatches(text, '验收准则|验收标准|Acceptance', 'g')
    descLines += countMatches(text, '描述', 'g')
    srcLines += countMatches(text, '来源|source', 'gi')
  }
  const uniqueReqIds = [...new Set(reqIds)].sort()
  stats['req_id_total'] = uniqueReqIds.length
  stats['req_ids_sample'] = uniqueReqIds.slice(0, 10)
  stats['acceptance_marks'] = acLines
  stats['description_marks'] = descLines
  stats['source_marks'] = srcLines

  const protocols = args.protocolsGlob !== '' ? listGlob(cwd, args.protocolsGlob) : []
  const parserRefs = args.parserSkillsGlob !== '' ? listGlob(cwd, args.parserSkillsGlob) : []
  const parsedHits = parsedDocs(cwd, args.parsedDir)
  stats['protocol_meta_files'] = protocols
  stats['parser_reference_files'] = parserRefs
  stats['parsed_docs_sample'] = parsedHits.slice(0, 10).map(toPosix)
  const ifSource = parserRefs.length > 0 ? 'parser'
    : protocols.length > 0 ? 'protocols'
      : parsedHits.length > 0 ? 'parsed' : 'missing'
  stats['if_source'] = ifSource
  stats['cmd_id_baseline_note'] = 'IF 覆盖完备性基线 = 协议文档定义的合法 cmd_id 总数（而非 PRD 接口需求条数）；'
    + '计数口径权威 = sqt-strategy stage references/rules/sqt-constants.md §0.26'
    + '（只计已定义指令行；预留/管理帧/非 cmd_id 通道不计）；'
    + '精细计数与来源节号在 tri-classify IF 分支 §3.4 落表时登记'

  const tpFiles = args.tpGlob !== '' ? listGlob(cwd, args.tpGlob) : []
  stats['sqt_tp_files'] = tpFiles
  stats['tp_mode'] = tpFiles.length > 0 ? 'framework' : 'independent'

  if (prdFiles.length > 0) {
    const demand = ifDemand(cwd, prdFiles, ifKeywords)
    stats['if_demand'] = demand[0]
    stats['if_keyword_hits'] = demand[1]
  }

  const rc = issues.length > 0 ? 1 : 0
  const result = {
    ok: rc === 0,
    rc,
    stats,
    issues,
    warnings,
    mode: 'scan',
    checked_at: nowStr(),
  }
  const outPath = resolve(cwd, args.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8')
  return { exitCode: result.ok ? 0 : 1, output: JSON.stringify(result, null, 2), data: result }
}
