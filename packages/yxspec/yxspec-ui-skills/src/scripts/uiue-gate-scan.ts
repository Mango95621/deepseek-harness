/**
 * Whole-library UIUE gate scan: runs the per-screen gate across every page and
 * writes a consolidated check table (`体检表.md` / `体检表.json`).
 * Converted from `uiue_gate_scan.py`.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/uiue-gate-scan
 */

import { spawnSync } from 'node:child_process'
import { existsSync, globSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  formatTimestamp,
  isDir,
  isRecord,
  pyFixed,
  pyText,
  pyTruthy,
  writeTextFile,
} from './uiue-verify.ts'
import type { JsonRecord } from './uiue-verify.ts'
import * as uiueGate from './uiue-gate.ts'
import type { ScriptContext, ScriptResult } from '../types.ts'

/** Default per-screen timeout in seconds. */
const DEFAULT_TIMEOUT = 600

/** One scanned page record. */
interface ScanRecord extends JsonRecord {
  dom: string
  screen: string
  page: string
  exit?: number
  stderr?: string
  verdict?: unknown
  checks?: JsonRecord[]
  mean_all?: unknown
  mean_struct?: unknown
  health?: unknown
  missing?: unknown
  sv?: unknown
  selfcert?: unknown
  redundancy?: unknown
  waiver?: unknown
  fail?: string[]
  warn?: string[]
}

/** Whether a path exists as a regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths are not files.
    return false
  }
}

/** Compare two strings by code point order. */
function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** Local ISO timestamp with seconds precision (`YYYY-MM-DDTHH:MM:SS`). */
function localIsoSeconds(date: Date): string {
  return formatTimestamp(date).replace(' ', 'T')
}

/** Run one page gate, capturing its verdict and metrics into a scan record. */
async function scanOne(
  page: string,
  uiRoot: string,
  outRoot: string,
  dom: string,
  screen: string,
  args: Args,
  ctx: ScriptContext,
): Promise<ScanRecord> {
  const outDir = join(outRoot, dom, screen)
  mkdirSync(outDir, { recursive: true })
  const jsonPath = join(outDir, 'gate.json')
  const gateArgs: uiueGate.Args = {
    pageDir: page,
    uiRoot,
    out: outDir,
    json: jsonPath,
    quiet: true,
  }
  if (args.skipGeometry) gateArgs.skipGeometry = true
  const timeout = args.timeout ?? DEFAULT_TIMEOUT
  const rec: ScanRecord = { dom, screen, page }
  try {
    if (timeout > 0 && Number.isFinite(timeout)) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const runPromise = uiueGate.run(gateArgs, ctx).then(result => ({ kind: 'done' as const, result }))
      const timeoutPromise = new Promise<{ kind: 'timeout' }>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout({ kind: 'timeout' }), timeout * 1000)
      })
      const outcome = await Promise.race([runPromise, timeoutPromise])
      if (timer !== undefined) clearTimeout(timer)
      if (outcome.kind === 'timeout') {
        rec.exit = 124
        rec.stderr = `超时（>${timeout}s）`
      } else {
        rec.exit = outcome.result.exitCode
      }
    } else {
      const result = await uiueGate.run(gateArgs, ctx)
      rec.exit = result.exitCode
    }
  } catch (error) {
    rec.exit = 1
    rec.stderr = error instanceof Error ? error.message : String(error)
  }
  if (existsSync(jsonPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(jsonPath, 'utf8'))
      if (!isRecord(parsed)) throw new Error('gate.json 根节点不是对象')
      const gate = parsed
      rec.verdict = Object.hasOwn(gate, 'verdict') ? gate.verdict : null
      rec.checks = Array.isArray(gate.checks) ? gate.checks.filter(isRecord) : []
      const metrics = isRecord(gate.metrics) ? gate.metrics : {}
      const stats = isRecord(metrics.stats) ? metrics.stats : {}
      rec.mean_all = Object.hasOwn(metrics, 'mean_all') ? metrics.mean_all : null
      rec.mean_struct = Object.hasOwn(stats, 'mean_struct') ? stats.mean_struct : null
      rec.health = Array.isArray(metrics.health_issues) ? metrics.health_issues.length : 0
      rec.missing = Array.isArray(metrics.missing) ? metrics.missing.length : 0
      const stateVisibility = isRecord(metrics.state_visibility) ? metrics.state_visibility : {}
      rec.sv = Object.hasOwn(stateVisibility, 'status') ? stateVisibility.status : null
      const selfcert = isRecord(metrics.selfcert) ? metrics.selfcert : {}
      rec.selfcert = Array.isArray(selfcert.full_screen) ? selfcert.full_screen.length : 0
      rec.redundancy = Object.hasOwn(metrics, 'redundancy_pairs') ? metrics.redundancy_pairs : null
      const lines = isRecord(gate.lines) ? gate.lines : {}
      rec.waiver = Object.hasOwn(lines, 'waiver') ? lines.waiver : null
      rec.fail = rec.checks.filter(check => check.result === 'FAIL').map(check => pyText(check.name))
      rec.warn = rec.checks.filter(check => check.result === 'WARN').map(check => pyText(check.name))
    } catch (error) {
      if (!Object.hasOwn(rec, 'verdict')) rec.verdict = 'ERROR'
      rec.stderr = `gate.json 解析失败：${error instanceof Error ? error.message : String(error)}`
    }
  } else {
    if (!Object.hasOwn(rec, 'verdict')) rec.verdict = 'ERROR'
  }
  return rec
}

/** Find the repository root containing a path (`.git` directory or file). */
function repoRoot(path: string): string | null {
  let current = resolve(path)
  for (;;) {
    if (existsSync(join(current, '.git'))) return current
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
}

/** Map staged git changes to `(domain, screen)` pairs that exist under the UI root. */
function stagedScreens(uiRoot: string): Set<string> | null {
  const root = repoRoot(uiRoot)
  if (root === null) return null
  const result = spawnSync('git', ['-C', root, 'diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  })
  if (result.status !== 0) return new Set()
  const stdout = typeof result.stdout === 'string' ? result.stdout : ''
  const uiAbs = resolve(uiRoot)
  const ueRoot = join(dirname(uiAbs), 'ue')
  const want = new Set<string>()
  for (const rel of stdout.split('\0').filter(item => item.length > 0)) {
    const absolute = resolve(root, rel)
    const bases: Array<[string, boolean]> = [[uiAbs, false], [ueRoot, true]]
    for (const [base, isUe] of bases) {
      const relPath = relative(base, absolute)
      if (relPath.startsWith('..') || isAbsolute(relPath)) continue
      const parts = relPath.split(sep)
      if (parts.length < 2) continue
      const dom = parts[0] ?? ''
      const lastPart = parts[parts.length - 1] ?? ''
      const stem = isUe ? lastPart.slice(0, lastPart.length - extname(lastPart).length) : (parts[1] ?? '')
      if (existsSync(join(uiAbs, dom, stem, 'manifest.json'))) {
        want.add(`${dom}\u0000${stem}`)
      }
    }
  }
  return want
}

/** Model-facing description of the whole-library gate scan. */
export const description = 'Run the UIUE per-screen gate across a UI tree (optionally only git-staged screens), '
  + 'writing 体检表.md / 体检表.json and per-screen gate reports into an independent output directory.'

/** Operation parameters mirroring the original `uiue_gate_scan.py` CLI flags. */
export const parameters = {
  uiRoot: {
    type: 'string',
    required: true,
    description: 'UI tree root containing <domain>/<screen>/manifest.json.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Scan artifact root directory (must be independent from per-screen _verify).',
  },
  jobs: {
    type: 'integer',
    description: 'Parallel worker count (default 4).',
  },
  skipGeometry: {
    type: 'boolean',
    description: 'Skip per-element geometry checks.',
  },
  only: {
    type: 'string',
    description: 'Comma-separated domains to scan.',
  },
  exclude: {
    type: 'string',
    description: 'Comma-separated domains to exclude.',
  },
  staged: {
    type: 'boolean',
    description: 'Gate only screens touched by git-staged changes.',
  },
  timeout: {
    type: 'integer',
    description: 'Per-screen timeout in seconds (default 600).',
  },
  quiet: {
    type: 'boolean',
    description: 'Suppress progress lines.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the whole-library gate scan.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code (1 when any screen fails or errors), progress output, and summary paths.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const uiRoot = resolve(ctx.cwd, args.uiRoot)
  if (!isDir(uiRoot)) {
    return { exitCode: 1, output: `[ERR] ui 根目录不存在：${uiRoot}` }
  }
  const outRoot = resolve(ctx.cwd, args.out)
  mkdirSync(outRoot, { recursive: true })
  const jobs = args.jobs ?? 4
  const only = new Set((args.only ?? '').split(',').filter(item => item !== ''))
  const excl = new Set((args.exclude ?? '').split(',').filter(item => item !== ''))
  let manifestPaths: string[] = []
  try {
    manifestPaths = globSync('*/*/manifest.json', { cwd: uiRoot })
      .map(rel => join(uiRoot, rel))
      .filter(path => isFile(path))
      .sort(compareStrings)
  } catch (_error) {
    // Patterns that cannot be scanned match no pages.
    manifestPaths = []
  }
  let pages: Array<{ page: string; dom: string; screen: string }> = []
  for (const manifestPath of manifestPaths) {
    const page = dirname(manifestPath)
    const dom = basename(dirname(page))
    const screen = basename(page)
    if (only.size > 0 && !only.has(dom)) continue
    if (excl.has(dom)) continue
    pages.push({ page, dom, screen })
  }
  let stagedNote = ''
  if (args.staged) {
    const want = stagedScreens(uiRoot)
    if (want === null) {
      return { exitCode: 1, output: '[ERR] --staged 需要 git 仓（在 ui 根目录或其子目录内运行）' }
    }
    const before = pages.length
    pages = pages.filter(item => want.has(`${item.dom}\u0000${item.screen}`))
    stagedNote = `　·　--staged 命中 ${want.size} 屏（库内 ${before} → 本次 ${pages.length}）`
    if (pages.length === 0) {
      return {
        exitCode: 0,
        output: '[staged] 本次提交未涉及 UIUE 屏（git diff --cached 无 ui/ 或 ue/ 变更）—— 门控无事可做',
      }
    }
  }
  const outputLines: string[] = [
    `库根 ${uiRoot}\n屏数 ${pages.length}　并行 ${jobs}　跳过几何 ${pyText(Boolean(args.skipGeometry))}${stagedNote}`,
  ]
  const records: Array<ScanRecord | undefined> = new Array(pages.length)
  let nextIndex = 0
  const workerCount = Math.max(1, Math.min(jobs, pages.length))
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = nextIndex
      nextIndex += 1
      if (index >= pages.length) return
      const item = pages[index]
      if (item === undefined) continue
      records[index] = await scanOne(item.page, uiRoot, outRoot, item.dom, item.screen, args, ctx)
    }
  }
  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  const completed = records.filter((record): record is ScanRecord => record !== undefined)
  if (!args.quiet) {
    for (let index = 0; index < completed.length; index += 1) {
      const record = completed[index]
      if (record === undefined) continue
      const verdict = record.verdict ?? 'ERROR'
      const mark = verdict === 'PASS' ? '✅' : (verdict === 'FAIL' ? '❌' : '‼ ')
      const failText = record.fail && record.fail.length > 0 ? `  ← ${record.fail.join('；')}` : ''
      outputLines.push(`[${String(index + 1).padStart(3)}/${completed.length}] ${mark} ${record.dom}/${record.screen}${failText}`)
    }
  }
  completed.sort((left, right) => compareStrings(left.dom, right.dom) || compareStrings(left.screen, right.screen))
  const fails = completed.filter(record => record.verdict === 'FAIL')
  const errs = completed.filter(record => record.verdict !== 'PASS' && record.verdict !== 'FAIL')
  const warns = completed.filter(record => Array.isArray(record.warn) && record.warn.length > 0)
  const lines: string[] = [
    '# UIUE 全库门控体检表',
    '',
    `- 库根：\`${uiRoot}\``,
    `- 生成：${formatTimestamp(new Date())}　·　门控：\`uiue_gate.py\`（§8.25）　·　几何校验：${args.skipGeometry ? '跳过' : '已跑'}`,
    `- **共 ${completed.length} 屏　✅ 通过 ${completed.length - fails.length - errs.length}　`
      + `❌ 失败 ${fails.length}　‼ 异常 ${errs.length}**`,
    '',
  ]
  if (warns.length > 0) {
    lines.push(`> ⚠ ${warns.length} 屏带提示项（不判负，需人判）：`
      + warns.slice(0, 12).map(record => `${record.dom}/${record.screen}`).join('、')
      + (warns.length > 12 ? '…' : ''), '')
  }
  lines.push(
    '## 一、逐屏结果',
    '',
    '| 域 | 屏 | 门控 | 结构区 | 全图 | 健康 | 缺失 | 白名单 | 自证 | 冗余对 | 失败项 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  )
  const f2 = (value: unknown): string => {
    if (value === null || value === undefined) return '—'
    return pyFixed(Number(value), 3)
  }
  const fieldText = (record: ScanRecord, key: string): string =>
    (Object.hasOwn(record, key) ? pyText(record[key]) : '—')
  for (const record of completed) {
    const verdict = record.verdict ?? 'ERROR'
    const mark = verdict === 'PASS' ? '✅' : (verdict === 'FAIL' ? '❌' : `‼ ${pyText(verdict)}`)
    lines.push(`| ${record.dom} | ${record.screen} | ${mark} | ${f2(record.mean_struct)} | `
      + `${f2(record.mean_all)} | ${fieldText(record, 'health')} | ${fieldText(record, 'missing')} | `
      + `${pyTruthy(record.sv) ? pyText(record.sv) : '—'} | ${fieldText(record, 'selfcert')} | `
      + `${fieldText(record, 'redundancy')} | ${(record.fail ?? []).join('；') || '—'} |`)
  }
  lines.push('')
  if (fails.length > 0) {
    lines.push('## 二、失败明细（硬门）', '')
    for (const record of fails) {
      lines.push(`### ${record.dom}/${record.screen}`)
      for (const check of record.checks ?? []) {
        if (check.result === 'FAIL') lines.push(`- **${pyText(check.name)}** — ${pyText(check.detail)}`)
      }
      lines.push('')
    }
  }
  if (errs.length > 0) {
    lines.push('## 三、异常屏（脚本未产出结论）', '')
    for (const record of errs) {
      const value = Object.hasOwn(record, 'stderr') && pyTruthy(record.stderr)
        ? record.stderr
        : (Object.hasOwn(record, 'exit') ? record.exit : null)
      lines.push(`- ${record.dom}/${record.screen}：${pyText(value)}`)
    }
    lines.push('')
  }
  const mdPath = join(outRoot, '体检表.md')
  writeTextFile(mdPath, lines.join('\n'))
  const jsonPath = join(outRoot, '体检表.json')
  writeFileSync(jsonPath, JSON.stringify({
    ui_root: uiRoot,
    generated: localIsoSeconds(new Date()),
    skip_geometry: Boolean(args.skipGeometry),
    records: completed,
  }, null, 1), 'utf8')
  outputLines.push('', `${fails.length > 0 || errs.length > 0 ? '❌ 存在失败屏' : '✅ 全库硬门通过'}`
    + `　失败 ${fails.length}　异常 ${errs.length}　共 ${completed.length}`)
  outputLines.push(`体检表 → ${mdPath}`)
  return {
    exitCode: fails.length > 0 || errs.length > 0 ? 1 : 0,
    output: outputLines.join('\n'),
    data: { records: completed, md: mdPath, json: jsonPath },
  }
}
