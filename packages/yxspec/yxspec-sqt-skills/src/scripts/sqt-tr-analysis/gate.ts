/**
 * Quantitative coverage gate for SQT-TR analysis: D1 coverage, PRD criterion
 * coverage, IF completeness, NFR subsections, UE screen coverage, semantic rate,
 * and D2/D3 indicator lines.
 * Converted from `gate.py`.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-tr-analysis/gate
 */

import { globSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const D2_BVA_MIN = 0.10
const D2_INVALID_MIN = 0.10
const D3_TIMEOUT_MIN = 0.05
const D3_INVALID_MIN = 0.10
const D3_STATE_MIN = 0.10

/* jscpd:ignore-start -- Python-compatible path, glob, text, and formatting helpers. */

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

/** Whether a path is a file relative to the workspace root. */
function isFileAt(cwd: string, path: string): boolean {
  try {
    return statSync(resolve(cwd, path)).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/** Split text into lines like Python `str.splitlines()`. */
function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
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

/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Convert a JSON value to a Python-style integer. */
function intOf(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : 0
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (/^[+-]?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10)
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? Math.trunc(parsed) : 0
  }
  return 0
}

/** Python rounding to a number of decimal places. */
function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits
  return Math.round((value + Number.EPSILON) * factor) / factor
}

/** Format a number with a fixed number of decimal places. */
function formatFixed(value: number, digits: number): string {
  return value.toFixed(digits)
}

/** Format a ratio as a whole percentage like Python `:.0%`. */
function percent0(value: number): string {
  return `${Math.round(value * 100)}%`
}

/** Format a ratio as a two-decimal percentage like Python `:.2%`. */
function percent2(value: number): string {
  return `${formatFixed(value * 100, 2)}%`
}

/* jscpd:ignore-end */

/** Route TR files into category buckets for the requested category. */
function route(
  cwd: string,
  trDir: string,
  category: string,
  funcGlob: string,
  nfrGlob: string,
  ifGlob: string,
  ueGlob: string,
): Record<string, string[]> {
  const out: Record<string, string[]> = { FUNC: [], NFR: [], IF: [] }
  if (category === 'FUNC' || category === 'ALL') {
    out['FUNC'] = listGlob(cwd, joinPattern(trDir, basename(toPosix(funcGlob))))
  }
  if (category === 'NFR' || category === 'ALL') {
    out['NFR'] = listGlob(cwd, joinPattern(trDir, basename(toPosix(nfrGlob))))
  }
  if (category === 'IF' || category === 'ALL') {
    out['IF'] = listGlob(cwd, joinPattern(trDir, basename(toPosix(ifGlob))))
  }
  if ((category === 'UE' || category === 'ALL') && ueGlob !== '') {
    out['UE'] = listGlob(cwd, joinPattern(trDir, basename(toPosix(ueGlob))))
  }
  return out
}

/** Resolve one screen identifier from a UE index entry. */
function screenOf(entry: Record<string, unknown>): unknown {
  for (const key of ['screen', '屏', 'ue_id']) {
    const value = entry[key]
    if (pyTruthy(value)) return value
  }
  return null
}

/** Model-facing description of the TR coverage gate. */
export const description = 'Run the SQT-TR coverage gate: D1 quantify rate, PRD criterion coverage, '
  + 'IF completeness, NFR subsections, UE screen coverage, semantic rate, and D2/D3 indicators.'

/** Operation parameters mirroring the original `gate.py` CLI flags. */
export const parameters = {
  metrics: {
    type: 'string',
    required: true,
    description: 'tr-metrics trace JSON.',
  },
  gateStatus: {
    type: 'string',
    required: true,
    description: 'gate-check status JSON (PRD criterion count).',
  },
  category: {
    type: 'string',
    required: true,
    enum: ['FUNC', 'NFR', 'IF', 'UE', 'ALL'],
    description: 'Category to gate.',
  },
  trDir: {
    type: 'string',
    required: true,
    description: 'SQT-TR artifact directory.',
  },
  funcGlob: {
    type: 'string',
    required: true,
    description: 'FUNC TR file glob.',
  },
  nfrGlob: {
    type: 'string',
    required: true,
    description: 'NFR TR file glob.',
  },
  ifGlob: {
    type: 'string',
    required: true,
    description: 'IF TR file glob.',
  },
  ueGlob: {
    type: 'string',
    default: '',
    description: 'SQT-TR UE split glob (required when category includes UE).',
  },
  ueIndex: {
    type: 'string',
    default: '',
    description: 'tr_ue_index.json screen-coverage data source.',
  },
  coverageMin: {
    type: 'number',
    required: true,
    description: 'D1 quantify coverage lower bound.',
  },
  completenessMin: {
    type: 'number',
    required: true,
    description: 'IF cmd_id completeness threshold.',
  },
  semRateMin: {
    type: 'number',
    required: true,
    description: 'Five-element semantic completeness WARN threshold.',
  },
  nfrSubsectionsRequired: {
    type: 'integer',
    required: true,
    description: 'Required NFR eight-subsection count.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Gate trace JSON output path.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is already JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the TR coverage gate.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const cwd = ctx.cwd
  const issues: string[] = []
  const warnings: string[] = []
  const stats: Record<string, unknown> = { category: args.category }
  const ueGlob = args.ueGlob ?? ''
  const ueIndex = args.ueIndex ?? ''

  let metrics: Record<string, unknown> = {}
  if (isFileAt(cwd, args.metrics)) {
    try {
      const data: unknown = JSON.parse(readAt(cwd, args.metrics))
      if (isRecord(data) && isRecord(data['stats']) && isRecord(data['stats']['totals'])) {
        metrics = data['stats']['totals']
      }
    } catch (_error) {
      issues.push(`metrics 留痕不可解析: ${args.metrics}`)
    }
  } else {
    issues.push(`metrics 留痕缺失: ${args.metrics}（先执行 quality-diag 的量化计数）`)
  }

  const files = route(cwd, args.trDir, args.category, args.funcGlob, args.nfrGlob, args.ifGlob, ueGlob)
  const fileCounts: Record<string, number> = {}
  for (const [key, entries] of Object.entries(files)) fileCounts[key] = entries.length
  stats['files'] = fileCounts

  const testable = intOf(metrics['testable'])
  const quantified = intOf(metrics['quantified'])
  const exemptTagged = intOf(metrics['exempt_tagged'])
  const exemptInvalid = intOf(metrics['exempt_invalid'])
  const d1Denominator = testable - (exemptTagged - exemptInvalid)
  const rate = d1Denominator !== 0 ? quantified / d1Denominator : 0.0
  stats['quantify_rate'] = roundTo(rate, 4)
  stats['d1_denominator'] = d1Denominator
  stats['exempt_tagged'] = exemptTagged
  if (args.category === 'FUNC' || args.category === 'NFR' || args.category === 'ALL') {
    if (d1Denominator <= 0) {
      issues.push('量化覆盖率: 无有效 D1 分母可计（产物缺失/全 non-testable/豁免吞没全部分母）')
    } else {
      if (exemptInvalid !== 0) {
        issues.push(`豁免资格逃逸 ${exemptInvalid} 条：标签 non-quantized-by-design 与数值断言形态并存`
          + '——修正标签或补量化阈值后重跑（D1 阻塞）')
      }
      if (exemptTagged !== 0 && testable !== 0 && exemptTagged / testable > 0.30) {
        issues.push(`豁免占比 ${percent0(exemptTagged / testable)} >30%——语义豁免超监控阈值，`
          + '经 review 核查标签理由后方可放行（D1 阻塞）')
      }
      if (rate < args.coverageMin) {
        issues.push(`量化覆盖率 ${percent2(rate)} < ${percent0(args.coverageMin)}（D1，分母=testable−合规豁免）`
          + '——对应类别阶段状态强制 blocked')
      }
    }
  }

  let reqTotal = 0
  if (isFileAt(cwd, args.gateStatus)) {
    try {
      const data: unknown = JSON.parse(readAt(cwd, args.gateStatus))
      if (isRecord(data) && isRecord(data['stats'])) {
        reqTotal = intOf(Object.hasOwn(data['stats'], 'req_id_total') ? data['stats']['req_id_total'] : 0)
      }
    } catch (_error) {
      // Unparseable gate status leaves the PRD criterion baseline at zero.
      reqTotal = 0
    }
  }
  stats['req_id_total'] = reqTotal
  if (reqTotal !== 0
    && (args.category === 'FUNC' || args.category === 'NFR' || args.category === 'ALL')) {
    const covered = new Set<string>()
    for (const group of ['FUNC', 'NFR', 'IF']) {
      const entries = files[group] ?? []
      for (const path of entries) {
        for (const line of splitLines(readAt(cwd, path))) {
          if (!/^\s*\|\s*(TR-FUNC|TR-NFR|TR-IF)-[A-Z0-9]+(-[A-Z0-9]+)?-\d{3}\s*\|/.test(line)) {
            continue
          }
          for (const match of line.matchAll(/REQ-F-\d{6}/g)) covered.add(match[0])
        }
      }
    }
    stats['prd_ids_covered'] = covered.size
    if (covered.size < reqTotal) {
      issues.push(`PRD 验收准则覆盖缺口（G4）: 上游准则 ${reqTotal} 条，TR 追溯到 ${covered.size} 条`
        + '——列出未拆解准则并补齐后重跑')
    }
  }

  if (args.category === 'IF' || args.category === 'ALL') {
    const total = intOf(metrics['cmd_id_total'])
    const coveredIds = intOf(metrics['cmd_id_covered'])
    const completeness = total !== 0 ? coveredIds / total : 0.0
    stats['cmd_id_total'] = total
    stats['cmd_id_covered'] = coveredIds
    stats['completeness'] = roundTo(completeness, 4)
    if (total === 0) {
      warnings.push('IF 完备性基线为空（协议源缺失或 IF 类 blocked）——不判 FAIL，随警告携带')
    } else if (completeness < args.completenessMin) {
      issues.push(`IF cmd_id 完备性 ${percent2(completeness)} < 100%（基线 = 协议合法 cmd_id 总数，口径 §0.26）`
        + '——IF 类别阶段状态强制 blocked')
    }
    const ifFiles = files['IF'] ?? []
    if (ifFiles.length > 0) {
      for (const path of ifFiles) {
        const text = readAt(cwd, path)
        const emptyRefs: string[] = []
        for (const line of splitLines(text)) {
          const match = /^\s*\|\s*(TR-IF-[A-Z0-9]+-\d{3})\s*\|/.exec(line)
          if (!match) continue
          const cells = line.split('|')
          if (cells.length < 12) continue
          const ref = (cells[4] ?? '').trim()
          if (ref.length === 0 || ref.startsWith('<!--') || !ref.includes('](')) {
            emptyRefs.push(match[1] ?? '')
          }
        }
        if (emptyRefs.length > 0) {
          const suffix = emptyRefs.length > 5 ? '…' : ''
          issues.push(`${basename(path)}: 协议文档引用缺失/非链接 ${emptyRefs.length} 条`
            + `（${emptyRefs.slice(0, 5).join(', ')}${suffix}）——引用完整率须 100%`)
        }
      }
    }
  }

  if (args.category === 'NFR' || args.category === 'ALL') {
    const present = intOf(metrics['nfr_subsections_present'])
    stats['nfr_subsections_present'] = present
    if ((files['NFR'] ?? []).length > 0 && present < args.nfrSubsectionsRequired) {
      issues.push(`NFR 8 子类章节齐全度 ${present}/${args.nfrSubsectionsRequired}（§0.2 清单，OTHER 兜底保留）`
        + '——补齐缺失子类节后重跑')
    }
  }

  if (args.category === 'UE' || args.category === 'ALL') {
    let ueIdx: Record<string, unknown> = {}
    if (ueIndex !== '' && isFileAt(cwd, ueIndex)) {
      try {
        const data: unknown = JSON.parse(readAt(cwd, ueIndex))
        if (isRecord(data)) ueIdx = data
      } catch (_error) {
        issues.push(`UE 索引不可解析: ${ueIndex}`)
      }
    } else if (ueIndex !== '') {
      issues.push(`UE 索引缺失: ${ueIndex}（先执行 UE 分支机器生成）`)
    }
    if (Object.keys(ueIdx).length > 0) {
      const rawEntries = Array.isArray(ueIdx['entries']) ? ueIdx['entries'] : []
      const entries = rawEntries.filter(isRecord)
      const allScreens = new Set<unknown>()
      const readyScreens = new Set<unknown>()
      for (const entry of entries) {
        const screen = screenOf(entry)
        if (screen !== null) allScreens.add(screen)
        const status = pyTruthy(entry['status']) ? entry['status'] : entry['状态']
        if (status === 'ready') {
          const readyScreen = screenOf(entry)
          if (readyScreen !== null) readyScreens.add(readyScreen)
        }
      }
      stats['ue_screens_covered'] = readyScreens.size
      stats['ue_screens_total'] = allScreens.size
      if (allScreens.size > 0 && readyScreens.size < allScreens.size) {
        issues.push(`UE 屏覆盖 ${readyScreens.size}/${allScreens.size} < 100%（§0.28⑦，`
          + '源 = tr_ue_index.json）——blocked 屏销账后重跑生成器')
      } else if (allScreens.size === 0) {
        warnings.push('UE 索引 entries 为空——屏覆盖不可判，阈值判定降级 WARN')
      }
    }
  }

  let semRate = 0.0
  let semProbed = false
  for (const path of [...(files['FUNC'] ?? []), ...(files['NFR'] ?? []), ...(files['IF'] ?? [])]) {
    const match = /语义完整率[^\d]{0,40}(\d+(?:\.\d+)?)\s*%/.exec(readAt(cwd, path))
    if (!match) continue
    semProbed = true
    const value = Number.parseFloat(match[1] ?? '0') / 100.0
    semRate = semRate === 0.0 ? value : Math.min(semRate, value)
  }
  stats['sem_rate'] = roundTo(semRate, 4)
  if (!semProbed) {
    warnings.push('五要素语义完整率未在产物 §7 登记（D1 子项 / CHK-SQTR-021）——'
      + '请由 quality-diag 的 diag 语义半按自检 checklist 逐条识别后回填')
  } else if (semRate < args.semRateMin) {
    warnings.push(`五要素语义完整率 ${percent2(semRate)} < ${percent0(args.semRateMin)}（D1 子项 / CHK-SQTR-021，WARN 级）`
      + '——阶段状态最高 completed_with_warnings')
  }

  if (Object.keys(metrics).length > 0) {
    const testableCount = intOf(metrics['testable'])
    if (testableCount !== 0
      && (args.category === 'FUNC' || args.category === 'NFR' || args.category === 'ALL')) {
      const indicators: [string, string, number][] = [
        ['D2 BVA TR 占比', 'd2_bva', D2_BVA_MIN],
        ['D2 异常/无效值 TR 占比', 'd2_invalid', D2_INVALID_MIN],
        ['D3 超时/重试 TR 占比', 'd3_timeout', D3_TIMEOUT_MIN],
        ['D3 无效值输入 TR 占比', 'd3_invalid', D3_INVALID_MIN],
        ['D3 状态转换 TR 占比', 'd3_state', D3_STATE_MIN],
      ]
      const d2d3: Record<string, number> = {}
      stats['d2_d3_indicators'] = d2d3
      for (const [label, key, floor] of indicators) {
        const got = intOf(metrics[key])
        const ratio = roundTo(got / testableCount, 4)
        d2d3[key] = ratio
        if (ratio < floor) {
          warnings.push(`${label} ${percent2(ratio)} < ${percent0(floor)}（§0.19 质量诊断指标线，WARN 级不阻塞）`
            + '——补齐对应维度 TR 或由语义半标 N/A(结构性不适用) 并写理由')
        }
      }
    }
  }

  const rc = issues.length > 0 ? 1 : 0
  const result = {
    ok: rc === 0,
    rc,
    stats,
    issues,
    warnings,
    thresholds: {
      coverage_min: args.coverageMin,
      completeness_min: args.completenessMin,
      sem_rate_min: args.semRateMin,
      nfr_required: args.nfrSubsectionsRequired,
    },
    checked_at: nowStr(),
  }
  const outPath = resolve(cwd, args.out)
  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8')
  return { exitCode: rc, output: JSON.stringify(result, null, 2), data: result }
}
