/**
 * Coordinator-side Gate 0-6 checks for SQT-TC case design: config, TP/TR inputs,
 * SYS-ARCH, review verdicts, and IF reference sources.
 * Converted from `gate.py`.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-case-design/gate
 */

import { existsSync, globSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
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

/** Expand multiple glob patterns into sorted unique POSIX paths. */
function globHits(cwd: string, patterns: readonly string[]): string[] {
  const hits = new Set<string>()
  for (const pattern of patterns) {
    for (const path of globSync(toPosix(pattern), { cwd })) hits.add(toPosix(path))
  }
  return [...hits].sort()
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

/** File size in bytes, or zero when unreadable. */
function fileSizeAt(cwd: string, path: string): number {
  try {
    return statSync(resolve(cwd, path)).size
  } catch (_error) {
    // Unreadable references count as empty.
    return 0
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

/** Extract the latest review verdict and whether it passed. */
function reviewVerdict(
  cwd: string,
  reviewFiles: readonly string[],
  passedWords: readonly string[],
): [boolean, string, string] {
  if (reviewFiles.length === 0) return [false, 'missing', '']
  const latest = reviewFiles[reviewFiles.length - 1] ?? ''
  const text = readAt(cwd, latest)
  const machine = /^\s*(?:final_verdict|verdict)\s*[:：=]\s*([A-Za-z_-]+)/m.exec(text)
  const match = machine
    ?? /^\|\s*\**(?:AI\s*)?审查结论\**\s*\|\s*\**([A-Za-z]+)\**/m.exec(text)
  if (!match) return [false, 'unknown', basename(latest)]
  const verdict = (match[1] ?? '').trim().toLowerCase()
  const ok = passedWords.some(word => word === verdict || verdict.includes(word))
  return [ok, verdict, basename(latest)]
}

/** Detect whether TR files mention interface keywords. */
function ifDemand(cwd: string, trFiles: readonly string[], keywords: readonly string[]): [boolean, string[]] {
  const text = trFiles.length > 0 ? trFiles.map(path => readAt(cwd, path)).join('\n') : ''
  const hit = keywords.filter(keyword => keyword.length > 0 && text.includes(keyword))
  return [hit.length > 0, hit]
}

/** Model-facing description of the case-design Gate 0-6 check. */
export const description = 'Run SQT-TC Gate 0-6 checks: spec_id, SQT-TP, SQT-TR, SYS-ARCH, review '
  + 'verdicts, and IF protocol reference sources.'

/** Operation parameters mirroring the original `gate.py` CLI flags. */
export const parameters = {
  specConfig: {
    type: 'string',
    required: true,
    description: 'project/config/yxspec.json (sole spec_id source).',
  },
  tpDir: {
    type: 'string',
    required: true,
    description: 'SQT-TP artifact directory (Gate 1).',
  },
  trDir: {
    type: 'string',
    required: true,
    description: 'SQT-TR split-file directory (Gate 2 and Gate 6 source).',
  },
  sysDir: {
    type: 'string',
    required: true,
    description: 'SYS-ARCH directory (Gate 3 recommended input).',
  },
  parsedDir: {
    type: 'string',
    required: true,
    description: 'Parsed raw protocol document directory (Gate 6 priority 2).',
  },
  tpGlob: {
    type: 'string',
    required: true,
    description: 'SQT-TP main-file glob (Gate 1).',
  },
  trGlob: {
    type: 'string',
    required: true,
    description: 'SQT-TR split-file glob (Gate 2).',
  },
  sysArchGlob: {
    type: 'string',
    required: true,
    description: 'SYS-ARCH filename pattern (Gate 3).',
  },
  reviewTpGlob: {
    type: 'string',
    required: true,
    description: 'review-sqt_strategy report glob (Gate 4).',
  },
  reviewTrGlob: {
    type: 'string',
    required: true,
    description: 'review-sqt_tr report glob (Gate 5).',
  },
  reviewVerdictPass: {
    type: 'string',
    required: true,
    description: 'Comma-separated passing verdict words.',
  },
  ifKeywords: {
    type: 'string',
    required: true,
    description: 'Comma-separated IF demand keywords.',
  },
  referencesGlob: {
    type: 'string',
    required: true,
    description: 'Protocol references glob (Gate 6 priority 1).',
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
 * Run the coordinator Gate 0-6 checks.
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

  const [specId, specWarning] = resolveSpecId(cwd, args.specConfig, args.naming)
  if (specId !== null) {
    stats['spec_id'] = specId
    if (specWarning !== null) warnings.push(specWarning)
  } else {
    issues.push(`Gate 0: ${specWarning === null ? 'None' : specWarning}`)
  }

  const tpFiles = globHits(cwd, splitCsv(args.tpGlob))
    .filter(path => isDirAt(cwd, args.tpDir) || existsAt(cwd, path))
  stats['tp_files'] = tpFiles
  if (tpFiles.length === 0) {
    issues.push('Gate 1: 测试策略方案未完成，请先执行 yxspec-sqt-strategy')
  } else {
    stats['tp_count'] = tpFiles.length
  }

  const trFiles = globHits(cwd, splitCsv(args.trGlob)).filter(path => existsAt(cwd, path))
  stats['tr_files'] = trFiles
  if (trFiles.length === 0) {
    issues.push('Gate 2: 测试需求未完成，请先执行 yxspec-sqt-tr-analysis')
  } else {
    stats['tr_count'] = trFiles.length
  }

  const sysArch = isDirAt(cwd, args.sysDir)
    ? globHits(cwd, [joinPattern(args.sysDir, args.sysArchGlob)])
    : []
  stats['sys_arch_files'] = sysArch
  if (sysArch.length === 0) {
    warnings.push('Gate 3: [WARNING: 无 SYS-ARCH，测试上下文（组件交互/接口协议细节/时序约束/'
      + '性能阈值/故障注入点）基于 SQT-TR 推导]')
  } else {
    stats['sys_arch'] = sysArch[0] ?? ''
  }

  const verdictPass = splitCsv(args.reviewVerdictPass).map(item => item.toLowerCase())
  const reviewTpFiles = globHits(cwd, splitCsv(args.reviewTpGlob))
  const [ok4, verdict4, report4] = reviewVerdict(cwd, reviewTpFiles, verdictPass)
  stats['review_tp_verdict'] = verdict4
  stats['review_tp_report'] = report4
  if (!ok4) {
    issues.push(`Gate 4: 测试策略方案审查未通过（verdict=${verdict4}，报告=${report4 || '缺失'}），`
      + '请先执行 review sqt_strategy')
  }

  const reviewTrFiles = globHits(cwd, splitCsv(args.reviewTrGlob))
  const [ok5, verdict5, report5] = reviewVerdict(cwd, reviewTrFiles, verdictPass)
  stats['review_tr_verdict'] = verdict5
  stats['review_tr_report'] = report5
  if (!ok5) {
    issues.push(`Gate 5: 测试需求审查未通过（verdict=${verdict5}，报告=${report5 || '缺失'}），`
      + '请先执行 review sqt_tr')
  }

  let hasIfDemand = false
  let keywordHits: string[] = []
  if (trFiles.length > 0) {
    const demand = ifDemand(cwd, trFiles, splitCsv(args.ifKeywords))
    hasIfDemand = demand[0]
    keywordHits = demand[1]
  }
  stats['if_demand'] = hasIfDemand
  stats['if_keyword_hits'] = keywordHits
  const references = args.referencesGlob !== ''
    ? globHits(cwd, [args.referencesGlob]).filter(path => fileSizeAt(cwd, path) > 0)
    : []
  const parsedHits = isDirAt(cwd, args.parsedDir)
    ? listGlob(cwd, joinPattern(args.parsedDir, '**/*')).filter(path => isFileAt(cwd, path))
    : []
  stats['references_files'] = references.slice(0, 20)
  stats['references_count'] = references.length
  stats['parsed_doc_count'] = parsedHits.length
  const ifSource = references.length > 0
    ? 'references'
    : parsedHits.length > 0 ? 'parsed' : 'missing'
  stats['if_source'] = ifSource
  if (hasIfDemand) {
    if (references.length > 0) {
      stats['if_source_level'] = 1
    } else if (parsedHits.length > 0) {
      stats['if_source_level'] = 2
      warnings.push('Gate 6: [WARNING: skill references 缺失，降级 raw doc]')
    } else {
      stats['if_source_level'] = 0
      stats['if_blocked'] = true
      warnings.push('Gate 6: IF 类 blocked——IF 接口测试缺少协议 references 输入源，'
        + 'SQT-TP §7.4.1 未提供有效 *-parser/references/*.md'
        + `（SQT-TR 命中接口语义: ${keywordHits.join(', ')}）。`
        + '方案 1（推荐）：提供协议解析能力 references 目录；方案 2：提供原始协议文档'
        + '并执行 SOR 文档解析（降级备用源）；方案 3：重新执行 sqt-strategy 更新输入源清单。'
        + '本阻塞仅作用于 IF 类，FUNC/NFR 可继续')
    }
  } else {
    stats['if_blocked'] = false
  }

  const rc = issues.length > 0 ? 1 : warnings.length > 0 ? 2 : 0
  const result = {
    ok: rc !== 1,
    rc,
    stats,
    issues,
    warnings,
    gates: {
      '0_spec_id': specId !== null,
      '1_tp': tpFiles.length > 0,
      '2_tr': trFiles.length > 0,
      '3_sys_arch': sysArch.length > 0,
      '4_review_tp': ok4,
      '5_review_tr': ok5,
      '6_if_source': ifSource,
    },
    mode: 'gate',
    checked_at: nowStr(),
  }
  const outPath = resolve(cwd, args.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8')
  return {
    exitCode: result.ok ? 0 : 1,
    output: JSON.stringify(result, null, 2),
    data: result,
  }
}
