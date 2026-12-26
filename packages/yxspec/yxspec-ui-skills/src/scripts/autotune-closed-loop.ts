/**
 * Run the ui-autotune closed loop: render/dump via a bash adapter, detect
 * positions, analyze deviations, apply gated fixes, and write report/summary.
 * @module @deepseek-ai/dsh-yxspec-ui-skills/src/scripts/autotune-closed-loop
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../types.ts'
import { run as runDetect } from './ui-pos-detect.ts'
import { run as runDiff } from './ui-pos-diff.ts'
import { run as runFix } from './ui-pos-fix.ts'

const EXIT_OK = 0
const EXIT_UNCONVERGED = 1
const EXIT_BLOCK = 2

const PROBE_SCRIPT = '. "$1" || exit 9\nfor f in autotune_snapshot autotune_dump autotune_build; do\n'
  + '  declare -F "$f" >/dev/null 2>&1 && echo "$f"\ndone'
const CALL_SCRIPT = '. "$1" || exit 9\nf="$2"; shift 2; "$f" "$@"'
const DETECT_CHOICES = ['auto', 'pixel', 'lvgl'] as const
const VERDICT_ORDER: Record<string, number> = {
  OK: 0,
  SHIFTED: 1,
  MISSING: 2,
  IDENTITY_MISMATCH: 3,
  IDENTITY_DUP: 4,
}
const VERDICT_TAG = ['OK', 'SHIFTED', 'MISSING', 'ID_MISMATCH', 'ID_DUP'] as const
const MAX_BUFFER = 1024 * 1024 * 256
const USAGE = 'usage: autotune-closed-loop.py [-h] --root ROOT --spec-file SPEC_FILE '
  + '--fixmap-file FIXMAP_FILE --out-dir OUT_DIR --runtime-dir RUNTIME_DIR --report REPORT '
  + '--summary SUMMARY [--screen SCREEN] --adapter ADAPTER --adapter-shell ADAPTER_SHELL '
  + '[--detect {auto,pixel,lvgl}] [--fix] [--apply] --iters ITERS --tol TOL '
  + '[--coding-guide CODING_GUIDE] [--json]'

type JsonRecord = Record<string, unknown>

/** Result of one adapter shell invocation. */
interface ShellResult {
  rc: number
  out: string
  err: string
}

/** Result of one git command. */
interface GitResult {
  rc: number
  out: string
}

/** Result of the adapter capability probe. */
interface ProbeResult {
  rc: number
  funcs: Set<string>
  err: string
}

/** Parsed patch edit list and skipped count. */
interface PatchSummary {
  edits: string[]
  skipped: number
}

/** Model-facing description of the closed-loop orchestrator. */
export const description = 'Run the ui-autotune closed loop: render or dump via an adapter, '
  + 'detect positions, analyze deviations, generate or apply gated fixes, and write the report and summary.'

/** Operation parameters mirroring the original `autotune-closed-loop.py` CLI flags. */
export const parameters = {
  root: {
    type: 'string',
    required: true,
    description: 'Project root used to resolve spec and fix-map paths.',
  },
  specFile: {
    type: 'string',
    required: true,
    description: 'Position spec JSON.',
  },
  fixmapFile: {
    type: 'string',
    required: true,
    description: 'Fix-map fallback path when the spec does not declare `fixmap`.',
  },
  outDir: {
    type: 'string',
    required: true,
    description: 'Directory for flow artifacts (report, summary).',
  },
  runtimeDir: {
    type: 'string',
    required: true,
    description: 'Directory for invocation traces (detected, deviations, patch, baseline).',
  },
  report: {
    type: 'string',
    required: true,
    description: 'Final Markdown report output path.',
  },
  summary: {
    type: 'string',
    required: true,
    description: 'Structured summary JSON output path.',
  },
  screen: {
    type: 'string',
    description: 'Target screen key; empty means a spec-channel invocation that self-skips.',
  },
  adapter: {
    type: 'string',
    required: true,
    description: 'Bash adapter script path.',
  },
  adapterShell: {
    type: 'string',
    required: true,
    description: 'Shell used to load the adapter (the original contract is bash).',
  },
  detect: {
    type: 'string',
    enum: DETECT_CHOICES,
    default: 'auto',
    description: 'Detection channel: auto, pixel, or lvgl; defaults to auto.',
  },
  fix: {
    type: 'boolean',
    description: 'Enable the fix stage; otherwise only report deviations.',
  },
  apply: {
    type: 'boolean',
    description: 'Gated mode that edits code and rebuilds; requires fix.',
  },
  iters: {
    type: 'integer',
    required: true,
    description: 'Maximum iteration count (must be at least 1).',
  },
  tol: {
    type: 'number',
    required: true,
    description: 'Anchor tolerance in pixels for SHIFTED.',
  },
  codingGuide: {
    type: 'string',
    description: 'Project coding-rules source required before --apply changes .c files.',
  },
  json: {
    type: 'boolean',
    description: 'Print the structured payload as JSON for ledger collection.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/* jscpd:ignore-start -- Python-compat scalar, format, and context helpers intentionally mirror the other converted script modules. */
/** Whether a value is a plain JSON object. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Whether a value counts as truthy in the Python sense. */
function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return false
  if (Array.isArray(value)) return value.length > 0
  if (isRecord(value)) return Object.keys(value).length > 0
  return true
}

/** Whether a path names an existing regular file. */
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    // Missing or unreadable paths count as absent, matching Path.is_file.
    return false
  }
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Error code carried by a Node system error, when present. */
function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code: unknown = Reflect.get(error, 'code')
  return typeof code === 'string' ? code : undefined
}

/** Whether a required argument is absent. */
function isMissing(value: unknown): boolean {
  return value === undefined || value === null
}

/** Current local timestamp formatted as `YYYY-MM-DD HH:mm:ss`. */
function now(): string {
  const date = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** Split text into lines like Python's `splitlines()`. */
function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const lines = normalized.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** Python-style repr for a string. */
function pyStringRepr(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
  let out = quote
  for (const character of value) {
    if (character === '\\') out += '\\\\'
    else if (character === quote) out += `\\${quote}`
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else out += character
  }
  return `${out}${quote}`
}

/** Python-style repr for JSON values. */
function pyRepr(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(', ')}]`
  if (isRecord(value)) {
    return `{${Object.entries(value).map(([key, item]) => `${pyStringRepr(key)}: ${pyRepr(item)}`).join(', ')}}`
  }
  if (typeof value === 'string') return pyStringRepr(value)
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  if (typeof value === 'symbol') return value.toString()
  if (typeof value === 'function') return '<function>'
  return ''
}

/** Python-style `str` for interpolated values. */
function pyStr(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return pyRepr(value)
}

/** Python-style repr for a string list. */
function pyListRepr(values: string[]): string {
  return `[${values.map(pyStringRepr).join(', ')}]`
}

/** Python-style `str(float)` so integer-valued floats keep a `.0` suffix. */
function pyFloatStr(value: number): string {
  if (!Number.isFinite(value)) return String(value)
  if (Object.is(value, -0)) return '-0.0'
  if (Number.isInteger(value)) return `${value}.0`
  return String(value)
}

/** Format a number like C/Python `%g` with six significant digits. */
function formatG(value: number): string {
  if (Number.isNaN(value)) return 'nan'
  if (value === Number.POSITIVE_INFINITY) return 'inf'
  if (value === Number.NEGATIVE_INFINITY) return '-inf'
  if (value === 0) return Object.is(value, -0) ? '-0' : '0'
  const exponent = Math.floor(Math.log10(Math.abs(value)))
  if (exponent < -4 || exponent >= 6) {
    const raw = value.toExponential(5)
    const [mantissaRaw = '', expRaw = ''] = raw.split('e')
    const mantissa = mantissaRaw.includes('.')
      ? mantissaRaw.replace(/0+$/, '').replace(/\.$/, '')
      : mantissaRaw
    const negative = expRaw.startsWith('-')
    const digitsRaw = negative ? expRaw.slice(1) : expRaw.replace(/^\+/, '')
    const digits = digitsRaw.replace(/^0+/, '').padStart(2, '0')
    return `${mantissa}e${negative ? '-' : '+'}${digits}`
  }
  const decimals = Math.max(0, 5 - exponent)
  let text = value.toFixed(decimals)
  if (text.includes('.')) text = text.replace(/0+$/, '').replace(/\.$/, '')
  return text
}

/** Format a number with an explicit sign like `%+g`. */
function formatSignedG(value: number): string {
  const text = formatG(value)
  if (text.startsWith('-') || text.startsWith('+')) return text
  return `+${text}`
}

/** Pad a string to a minimum width using Python `%Ns` codepoint counting. */
function padWidth(value: string, width: number): string {
  const length = Array.from(value).length
  return length >= width ? value : value + ' '.repeat(width - length)
}

/** Read a numeric field, or a fallback when absent or non-numeric. */
function numberField(record: JsonRecord, key: string, fallback: number): number {
  if (!Object.hasOwn(record, key)) return fallback
  const value = record[key]
  return typeof value === 'number' ? value : fallback
}

/** Convert a JSON summary count with Python `int(value or 0)` semantics. */
function intValue(value: unknown): number {
  if (value === null || value === undefined || value === false || value === 0 || value === '') return 0
  if (typeof value === 'number') return Math.trunc(value)
  if (typeof value === 'boolean') return 1
  if (typeof value === 'string') {
    const parsed = Number.parseInt(value.trim(), 10)
    return Number.isNaN(parsed) ? 0 : parsed
  }
  return 0
}

/** Pass through the caller's abort signal without introducing undefined optional fields. */
function childContext(parent: ScriptContext): ScriptContext {
  const child: ScriptContext = { cwd: parent.cwd }
  if (parent.signal !== undefined) child.signal = parent.signal
  return child
}

/** Emit a payload only in JSON mode, matching the original `_emit` helper. */
function emit(payload: JsonRecord, asJson: boolean, lines: string[]): void {
  if (asJson) lines.push(JSON.stringify(payload, null, 2))
}
/* jscpd:ignore-end */

/** Run a shell script with the adapter argv contract `<shell> -c <script> ui-autotune ...`. */
function shellRun(shell: string, script: string, argv: string[], cwd: string): ShellResult {
  const proc = spawnSync(shell, ['-c', script, 'ui-autotune', ...argv], {
    cwd,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
  })
  if (proc.error) {
    if (errorCode(proc.error) === 'ENOENT') {
      return {
        rc: EXIT_BLOCK,
        out: '',
        err: `适配器加载器不可用: ${shell}（--adapter-shell；`
          + '适配器是 bash 函数库，Windows 下需 git-bash / wsl 且其 bash 在 PATH）',
      }
    }
    throw proc.error
  }
  return { rc: proc.status ?? 1, out: proc.stdout, err: proc.stderr }
}

/** Probe which adapter functions are defined after sourcing the script. */
function adapterFuncs(shell: string, adapter: string, cwd: string): ProbeResult {
  const result = shellRun(shell, PROBE_SCRIPT, [adapter], cwd)
  if (result.rc !== 0) return { rc: result.rc, funcs: new Set(), err: result.err || result.out }
  const funcs = new Set(splitLines(result.out).map(line => line.trim()).filter(line => line.length > 0))
  return { rc: 0, funcs, err: '' }
}

/** Call one adapter function and return its exit code and trimmed output. */
function adapterCall(
  shell: string,
  adapter: string,
  cwd: string,
  func: string,
  ...cargs: string[]
): { rc: number; out: string } {
  const result = shellRun(shell, CALL_SCRIPT, [adapter, func, ...cargs], cwd)
  return { rc: result.rc, out: (result.err || result.out).trim() }
}

/** Run git with the project root and trimmed combined output. */
function gitRun(root: string, cwd: string, ...gargs: string[]): GitResult {
  const proc = spawnSync('git', ['-C', root, ...gargs], {
    cwd,
    encoding: 'utf8',
    maxBuffer: MAX_BUFFER,
  })
  if (proc.error) {
    if (errorCode(proc.error) === 'ENOENT') return { rc: 127, out: 'git 不可用' }
    throw proc.error
  }
  return { rc: proc.status ?? 1, out: (proc.stdout || proc.stderr || '').trim() }
}

/** Format the per-element verdict list for one deviation payload. */
function perElementLines(dev: JsonRecord): string[] {
  const raw = pyTruthy(dev.deviations) ? dev.deviations : []
  const deviations = Array.isArray(raw) ? raw.filter(isRecord) : []
  const orderOf = (item: JsonRecord): number => {
    const verdict = item.verdict
    if (typeof verdict === 'string' && Object.hasOwn(VERDICT_ORDER, verdict)) {
      return VERDICT_ORDER[verdict] ?? 9
    }
    return 9
  }
  const sorted = [...deviations].sort((left, right) => orderOf(left) - orderOf(right))
  const lines: string[] = []
  for (const item of sorted) {
    const verdict = Object.hasOwn(item, 'verdict') ? item.verdict : '?'
    const knownOrder = typeof verdict === 'string' && Object.hasOwn(VERDICT_ORDER, verdict)
      ? VERDICT_ORDER[verdict]
      : undefined
    const tag: unknown = knownOrder !== undefined ? VERDICT_TAG[knownOrder] : verdict
    const vid = typeof verdict === 'string' ? verdict : pyStr(verdict)
    const point = (anchor: unknown): string => {
      if (!pyTruthy(anchor) || !isRecord(anchor)) return '—'
      return `(${formatG(numberField(anchor, 'x', 0))},${formatG(numberField(anchor, 'y', 0))})`
    }
    const exp = point(item.expected_anchor)
    const act = point(item.actual_anchor)
    const reasonRaw = item.reason
    const reason = pyTruthy(reasonRaw) ? pyStr(reasonRaw).trim() : ''
    const idText = pyStr(item.id)
    if (vid === 'SHIFTED') {
      const dx = numberField(item, 'dx', 0)
      const dy = numberField(item, 'dy', 0)
      lines.push(`      · ${padWidth(idText, 24)} ${padWidth(pyStr(tag), 10)} `
        + `exp${exp} act${act}  Δ=(${formatSignedG(dx)},${formatSignedG(dy)})`)
    } else if (vid === 'OK') {
      lines.push(`      · ${padWidth(idText, 24)} ${padWidth(pyStr(tag), 10)} ${act}`)
    } else {
      const shown = pyTruthy(item.found) ? act : exp
      const reasonText = reason.length > 0
        ? `  ${Array.from(reason).slice(0, 80).join('')}`
        : ''
      lines.push(`      · ${padWidth(idText, 24)} ${padWidth(pyStr(tag), 10)} ${shown}${reasonText}`)
    }
  }
  return lines
}

/** Parse registered edits and skipped count from one fix patch file. */
function parsePatchEdits(patchPath: string): PatchSummary {
  if (!isFile(patchPath)) return { edits: [], skipped: 0 }
  const edits: string[] = []
  let skipped = 0
  let inSkip = false
  for (const line of splitLines(readFileSync(patchPath, 'utf8'))) {
    if (line.startsWith('## 跳过')) {
      inSkip = true
      continue
    }
    if (inSkip && line.startsWith('- ')) {
      skipped += 1
      continue
    }
    const match = /^##\s+(\S+)\s+\((.+)\)\s+dx=/.exec(line)
    if (match) edits.push(match[2] ?? '')
  }
  return { edits, skipped }
}

/** Compute posix paths of own artifact directories relative to the project root. */
function ownRels(root: string, dirs: string[], cwd: string): Set<string> {
  const out = new Set<string>()
  const rootAbs = resolve(cwd, root)
  for (const dir of dirs) {
    const dirAbs = resolve(cwd, dir)
    const rel = relative(rootAbs, dirAbs).replaceAll('\\', '/')
    if (rel.startsWith('..') || isAbsolute(rel)) continue
    out.add(rel === '' ? '.' : rel)
  }
  return out
}

/** Whether a changed path lies under an own artifact directory. */
function under(p: string, rel: string): boolean {
  const pp = p.replaceAll('\\', '/').replace(/^[./]+/, '')
  return pp === rel || pp.startsWith(`${rel}/`)
}

/**
 * Run the ui-autotune closed loop.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation for the run.
 * @returns exit code, printed lines, and the final structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const missing: string[] = []
  if (isMissing(args.root)) missing.push('--root')
  if (isMissing(args.specFile)) missing.push('--spec-file')
  if (isMissing(args.fixmapFile)) missing.push('--fixmap-file')
  if (isMissing(args.outDir)) missing.push('--out-dir')
  if (isMissing(args.runtimeDir)) missing.push('--runtime-dir')
  if (isMissing(args.report)) missing.push('--report')
  if (isMissing(args.summary)) missing.push('--summary')
  if (isMissing(args.adapter)) missing.push('--adapter')
  if (isMissing(args.adapterShell)) missing.push('--adapter-shell')
  if (isMissing(args.iters)) missing.push('--iters')
  if (isMissing(args.tol)) missing.push('--tol')
  if (missing.length > 0) {
    return {
      exitCode: EXIT_BLOCK,
      output: `${USAGE}\nautotune-closed-loop.py: error: the following arguments are required: ${missing.join(', ')}`,
    }
  }

  const lines: string[] = []
  try {
    const detectInput = args.detect ?? 'auto'
    if (!DETECT_CHOICES.includes(detectInput)) {
      return {
        exitCode: EXIT_BLOCK,
        output: `${USAGE}\nautotune-closed-loop.py: error: argument --detect: `
          + `invalid choice: '${detectInput}' (choose from 'auto', 'pixel', 'lvgl')`,
      }
    }
    const rootArg = args.root
    const specFile = args.specFile
    const fixmapFile = args.fixmapFile
    const outDirArg = args.outDir
    const runtimeDirArg = args.runtimeDir
    const reportArg = args.report
    const summaryArg = args.summary
    const screen = args.screen ?? ''
    const adapterShell = args.adapterShell
    const fixMode = Boolean(args.fix)
    const applyMode = Boolean(args.apply)
    const iters = args.iters
    const tol = args.tol
    const codingGuide = args.codingGuide ?? ''
    const asJson = Boolean(args.json)
    const child = childContext(ctx)

    const outDirAbs = resolve(ctx.cwd, outDirArg)
    const runtimeDirAbs = resolve(ctx.cwd, runtimeDirArg)
    mkdirSync(outDirAbs, { recursive: true })
    mkdirSync(runtimeDirAbs, { recursive: true })
    const reportAbs = resolve(ctx.cwd, reportArg)
    const specAbs = resolve(ctx.cwd, specFile)
    const summaryAbs = resolve(ctx.cwd, summaryArg)
    const runtimeDisplay = (name: string): string => join(runtimeDirArg, name)

    let prepReg: JsonRecord = {}
    let channel = ''
    const regPath = resolve(runtimeDirAbs, 'spec-prep.json')
    if (isFile(regPath)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(regPath, 'utf8'))
        if (isRecord(parsed)) {
          prepReg = parsed
          const rawChannel = parsed.channel
          channel = pyTruthy(rawChannel) ? pyStr(rawChannel) : ''
        }
      } catch (_error) {
        // Unreadable or malformed registration falls back to self-contained mode detection.
        prepReg = {}
        channel = ''
      }
    }
    if (screen) channel = 'loop'
    else if (channel === '' || channel === 'loop') channel = 'spec-only'

    const writeSummary = (status: string, result: JsonRecord, extra: JsonRecord): void => {
      const payload: JsonRecord = {
        stage: 'ui-autotune',
        step: 'autotune-loop',
        mode: channel,
        status,
        screen,
        detect: detectInput,
        fix: fixMode,
        apply: applyMode,
        iters,
        tol,
        report: reportArg,
        spec: specFile,
        result,
      }
      Object.assign(payload, extra)
      writeFileSync(summaryAbs, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    }

    if (!screen) {
      const productsRaw = Object.hasOwn(prepReg, 'products') ? prepReg.products : undefined
      const productsText = pyTruthy(productsRaw) ? pyRepr(productsRaw) : '{}'
      const body = '# ui-autotune 报告 — 本轮未执行闭环\n\n'
        + `- 时间: ${now()}\n- 本轮 mode: \`${channel}\`（规格/位置通道调用，无 \`<screen>\`）\n`
        + `- 位置规格: \`${specFile}\`\n- 规格通道产物登记: \`${productsText}\`\n\n`
        + '## 结论\n\n本轮为规格通道调用，闭环（渲染 → 检测 → 偏差 → 修复）不适用；'
        + `本步自跳，规格产物见 \`${outDirArg}\`。\n`
      writeFileSync(reportAbs, body, 'utf8')
      writeSummary('skipped', { ok: true, skipped: true, reason: '本轮非闭环调用' },
        { message: '规格通道调用：闭环自跳' })
      const payload = { ok: true, mode: channel, status: 'skipped', report: reportArg }
      emit(payload, asJson, lines)
      lines.push(`[autotune] 本轮 mode=${channel}：闭环自跳（无 <screen>）`)
      return { exitCode: EXIT_OK, output: lines.join('\n'), data: payload }
    }

    const block = (msg: string): ScriptResult => {
      lines.push(`[autotune] ${msg}`)
      writeFileSync(reportAbs, `# ui-autotune 报告 — screen=${screen}\n\n- 时间: ${now()}\n`
        + `- 状态: **停步（前提不满足）**\n- 原因: ${msg}\n`, 'utf8')
      writeSummary('blocked', { ok: false }, { error: msg })
      const payload = { ok: false, mode: channel, status: 'blocked', error: msg }
      emit(payload, asJson, lines)
      return { exitCode: EXIT_BLOCK, output: lines.join('\n'), data: payload }
    }

    if (!isFile(specAbs)) return block(`spec 不存在: ${specFile}（源 loop.sh：--spec 必填）`)
    if (iters < 1) return block(`--iters=${iters} 非法（旧 0=不迭代的魔法值已剥除：请给 ≥1 的上限）`)
    if (applyMode && !fixMode) {
      lines.push('[autotune] 提示: --apply 需与 --fix 同用（源 loop.sh 同语义：未开 --fix 时 '
        + '只出偏差报告，--apply 不生效）')
    }
    if (applyMode && !isFile(resolve(ctx.cwd, codingGuide))) {
      return block(`--apply 改 .c 前必读工程编码规则源缺失: ${codingGuide || '（未声明）'}`
        + '（宿主技能库按名加载，缺失即 BLOCK 上报，禁止凭记忆改码）')
    }
    const adapterArg = args.adapter
    const adapter = adapterArg || join(rootArg, 'scripts', 'ui_autotune_adapter.sh')
    if (!isFile(resolve(ctx.cwd, adapter))) {
      return block(`适配器不存在: ${adapter}（源：--adapter 或 <root>/scripts/ui_autotune_adapter.sh；`
        + '契约见 references/autotune-engine.md「适配器契约」——实现 autotune_snapshot'
        + '（+ 可选 autotune_dump / autotune_build））')
    }
    const probe = adapterFuncs(adapterShell, adapter, ctx.cwd)
    if (probe.rc !== 0) {
      return block(`适配器加载失败（${adapterShell}，rc=${probe.rc}）: ${probe.err}`)
    }
    const funcs = probe.funcs
    if (!(funcs.has('autotune_snapshot') || funcs.has('autotune_dump'))) {
      return block(`适配器未实现 autotune_snapshot/autotune_dump: ${adapter}（源：不静默降级，直接报错退出）`)
    }
    let detect = detectInput
    if (detect === 'auto') detect = funcs.has('autotune_dump') ? 'lvgl' : 'pixel'
    if (detect === 'lvgl' && !funcs.has('autotune_dump')) {
      return block(`--detect lvgl 需适配器实现 autotune_dump: ${adapter}`)
    }
    if (applyMode && !funcs.has('autotune_build')) {
      lines.push('[autotune] 警告: --apply 已开但适配器未实现 autotune_build——'
        + '改码后无法重编译重验证（源：该通道降级/跳过，如实记入报告）')
    }

    let baseline = ''
    if (applyMode) {
      const gitResult = gitRun(rootArg, ctx.cwd, 'diff', '--stat')
      baseline = gitResult.rc === 0
        ? gitResult.out
        : gitResult.out.toLowerCase().includes('not a git repository')
          ? '（不在 git 仓）'
          : `（无基线：${gitResult.out ? (splitLines(gitResult.out)[0] ?? '').slice(0, 120) : 'git 不可用'}）`
      writeFileSync(resolve(runtimeDirAbs, 'git-baseline.txt'),
        `# ui-autotune 改动前基线（git diff --stat）${now()}\n${baseline}\n`, 'utf8')
    }

    let parsedSpec: unknown
    try {
      parsedSpec = JSON.parse(readFileSync(specAbs, 'utf8'))
    } catch (error) {
      return block(`spec 不可读: ${specFile}（${errorMessage(error)}）`)
    }
    if (!isRecord(parsedSpec)) throw new Error('spec 必须是 JSON 对象')
    let fixmap = ''
    let fixmapSource = ''
    if (pyTruthy(parsedSpec.fixmap)) {
      if (typeof parsedSpec.fixmap !== 'string') throw new Error('spec.fixmap 必须是字符串')
      const fm = parsedSpec.fixmap
      fixmap = isAbsolute(fm) ? fm : join(rootArg, fm)
      fixmapSource = 'spec.fixmap'
    } else {
      fixmap = fixmapFile
      fixmapSource = 'config.fixmap_file（spec 未声明 fixmap）'
    }

    lines.push(`=== ui-autotune 闭环：screen=${screen} detect=${detect} fix=${fixMode ? 1 : 0} `
      + `apply=${applyMode ? 1 : 0} iters=${iters} tol=${pyFloatStr(tol)}`)
    lines.push(`    spec=${specFile} root=${rootArg} fixmap=${fixmap}（来源: ${fixmapSource}） adapter=${adapter}`)

    const iterLines: string[] = []
    let perElement: string[] = []
    let shifted = 0
    let missingCount = 0
    let mismatch = 0
    let dup = 0
    let lastDevMd: string | null = null
    let patchEditList: string[] = []
    let patchSkipped = 0
    let patchPath: string | null = null
    let fixApplied = false
    let lastIter = 0

    for (let it = 1; it <= iters; it += 1) {
      lastIter = it
      lines.push('')
      lines.push(`──── 迭代 ${it}/${iters} ────`)
      const detJsonDisplay = runtimeDisplay(`detected_${it}.json`)
      const devJsonDisplay = runtimeDisplay(`deviations_${it}.json`)
      const devMdDisplay = runtimeDisplay(`deviations_${it}.md`)
      let detectOut = ''
      let detectRc = 0
      if (detect === 'lvgl') {
        const dumpDisplay = runtimeDisplay(`dump_${it}.log`)
        const dump = adapterCall(adapterShell, adapter, ctx.cwd, 'autotune_dump', screen, dumpDisplay)
        if (dump.rc !== 0) return block(`autotune_dump 失败（rc=${dump.rc}）: ${dump.out}`)
        const result = await runDetect({ spec: specFile, dump: dumpDisplay, out: detJsonDisplay }, child)
        detectOut = result.output
        detectRc = result.exitCode
      } else {
        const shotDisplay = runtimeDisplay(`shot_${it}.ppm`)
        const shot = adapterCall(adapterShell, adapter, ctx.cwd, 'autotune_snapshot', screen, shotDisplay)
        if (shot.rc !== 0) return block(`autotune_snapshot 失败（rc=${shot.rc}）: ${shot.out}`)
        const result = await runDetect({ shot: shotDisplay, spec: specFile, out: detJsonDisplay }, child)
        detectOut = result.output
        detectRc = result.exitCode
      }
      if (detectRc !== 0) return block(`检测失败（rc=${detectRc}）: ${detectOut.trim()}`)

      const diffResult = await runDiff({
        spec: specFile,
        detected: detJsonDisplay,
        tol,
        out: devJsonDisplay,
        md: devMdDisplay,
      }, child)
      if (diffResult.exitCode !== 0) {
        return block(`偏差分析失败（rc=${diffResult.exitCode}）: ${diffResult.output.trim()}`)
      }
      const devParsed: unknown = JSON.parse(readFileSync(join(runtimeDirAbs, `deviations_${it}.json`), 'utf8'))
      if (!isRecord(devParsed)) throw new Error('deviations 必须是 JSON 对象')
      const dev = devParsed
      const summaryRaw = pyTruthy(dev.summary) ? dev.summary : {}
      const summary = isRecord(summaryRaw) ? summaryRaw : {}
      shifted = intValue(summary.shifted_count)
      mismatch = intValue(summary.mismatch_count)
      dup = intValue(summary.dup_count)
      const deviationsRaw = pyTruthy(dev.deviations) ? dev.deviations : []
      const deviations = Array.isArray(deviationsRaw) ? deviationsRaw.filter(isRecord) : []
      missingCount = deviations.filter(item => item.verdict === 'MISSING' && !pyTruthy(item.optional)).length
      lines.push(`    偏差: SHIFTED=${shifted} MISSING=${missingCount} MISMATCH=${mismatch} `
        + `DUP=${dup}（详见 ${devMdDisplay}）`)
      iterLines.push(`### 迭代 ${it}：SHIFTED=${shifted} MISSING=${missingCount} MISMATCH=${mismatch} DUP=${dup}`)
      perElement = perElementLines(dev)
      for (const itemLine of perElement) lines.push(itemLine)
      lastDevMd = devMdDisplay

      if (shifted === 0) {
        if (mismatch === 0 && dup === 0 && missingCount === 0) {
          lines.push('    ✓ 已收敛（无 SHIFTED / MISSING / 身份问题）')
        } else {
          lines.push(`    → 无 SHIFTED，但 MISMATCH=${mismatch} DUP=${dup} MISSING=${missingCount}`
            + '（非坐标问题，停迭代待人工核）')
        }
        break
      }
      if (!fixMode) {
        lines.push('    （未开 --fix，仅报告）')
        break
      }

      patchPath = runtimeDisplay(`patch_${it}.md`)
      const fixBase = {
        spec: specFile,
        deviations: devJsonDisplay,
        fixmap,
        root: rootArg,
        out: patchPath,
      }
      if (applyMode) {
        const fixResult = await runFix({ ...fixBase, apply: true }, child)
        if (fixResult.exitCode !== 0) {
          return block(`修复失败（rc=${fixResult.exitCode}）: ${fixResult.output.trim()}`)
        }
        const parsed = parsePatchEdits(resolve(ctx.cwd, patchPath))
        patchEditList = parsed.edits
        patchSkipped = parsed.skipped
        if (patchEditList.length > 0) {
          const nfiles = new Set(patchEditList).size
          lines.push(`    → 已应用修复（${patchEditList.length} 处编辑 / ${nfiles} 个文件），重编译…`)
          fixApplied = true
          if (funcs.has('autotune_build')) {
            const build = adapterCall(adapterShell, adapter, ctx.cwd, 'autotune_build')
            if (build.rc !== 0) return block(`autotune_build 失败（rc=${build.rc}）: ${build.out}`)
          }
        } else {
          lines.push('    → 无实际修复编辑（可能 fix-map 缺失），停迭代')
          break
        }
      } else {
        const fixResult = await runFix(fixBase, child)
        if (fixResult.exitCode !== 0) {
          return block(`修复分析失败（rc=${fixResult.exitCode}）: ${fixResult.output.trim()}`)
        }
        const parsed = parsePatchEdits(resolve(ctx.cwd, patchPath))
        patchEditList = parsed.edits
        patchSkipped = parsed.skipped
        lines.push(`    → 补丁已出（dry-run，未改码）：${patchPath}`)
        break
      }
    }

    if (fixApplied && funcs.has('autotune_build')) {
      lines.push('')
      lines.push('→ 修复循环结束，终编译新固件…')
      const build = adapterCall(adapterShell, adapter, ctx.cwd, 'autotune_build')
      if (build.rc !== 0) return block(`终编译 autotune_build 失败（rc=${build.rc}）: ${build.out}`)
    }

    let auditLines: string[] = []
    let stray: string[] = []
    if (fixApplied) {
      const gitResult = gitRun(rootArg, ctx.cwd, 'diff', '--name-only')
      const registered = new Set(patchEditList)
      if (gitResult.rc === 0) {
        const changedList = splitLines(gitResult.out).map(line => line.trim()).filter(line => line.length > 0)
        const own = ownRels(rootArg, [outDirArg, runtimeDirArg], ctx.cwd)
        stray = changedList.filter((p) => {
          let registeredMatch = false
          for (const rel of registered) {
            if (rel.replaceAll('\\', '/').endsWith(p) || p.endsWith(basename(rel))) {
              registeredMatch = true
              break
            }
          }
          if (registeredMatch) return false
          for (const ownRel of own) {
            if (under(p, ownRel)) return false
          }
          return true
        })
        const sortedRegistered = [...registered].sort()
        auditLines = [
          `- 改动前基线（git diff --stat）见 \`${runtimeDisplay('git-baseline.txt')}\``,
          `- 补丁登记编辑文件: ${sortedRegistered.length > 0 ? pyListRepr(sortedRegistered) : '（无）'}`,
          `- \`git diff --name-only\`: ${pyListRepr(changedList)}`,
          stray.length === 0
            ? '- 夹带检查: **无夹带**（改动全在补丁登记文件内）'
            : `- 夹带检查: ⚠ 发现 ${stray.length} 个非登记文件改动 ${pyListRepr(stray)}——按 stop-and-report 上报`,
        ]
      } else {
        const first = gitResult.out ? (splitLines(gitResult.out)[0] ?? '') : ''
        const note = gitResult.out.toLowerCase().includes('not a git repository')
          ? '（不在 git 仓）'
          : `（${first.slice(0, 120)}）`
        auditLines = [`- 改动审计不可用：git rc=${gitResult.rc}${note}——按源纪律如实标注，不假装已审计`]
      }
    } else if (applyMode) {
      auditLines = ['- 本轮 `--apply` 未产生实际编辑（补丁无 `dx=` 编辑项），无改动可审计']
    } else {
      auditLines = ['- 本轮未开 `--apply`（dry-run / 仅报告），未改任何文件'
        + (patchPath ? `；补丁: \`${patchPath}\`` : '')]
    }
    if (stray.length > 0) {
      lines.push(`[autotune] ⚠ 夹带检查：git diff 含 ${stray.length} 个非补丁登记文件改动 `
        + `${pyListRepr(stray)}——按 stop-and-report 上报（不得自报完成）`)
    }

    const converged = shifted === 0 && missingCount === 0 && mismatch === 0 && dup === 0
    const conclusion = converged
      ? '**全部元素就位且身份核证通过，UI 位置符合规格 ✓**'
      : `**SHIFTED=${shifted} MISSING=${missingCount} MISMATCH=${mismatch} DUP=${dup} — 未完全收敛**\n\n`
        + '（SHIFTED 可由 fix-map 自动修（`--fix` / `--apply`）；MISSING 需接线；'
        + 'MISMATCH/DUP 为身份/资源问题，坐标修不了，需人工核。未收敛归因：'
        + 'fix-map 缺失 / 宏非数字 / align 模式非唯一匹配 / 根因非坐标（translate 等）——'
        + '先核对 fix-map 候选与实际坐标宏的对应关系）'

    const report: string[] = [
      `# ui-autotune 报告 — screen=${screen}`,
      '',
      `- 时间: ${now()}`,
      `- 检测通道: ${detect}（源 --detect=${detectInput}）；容差: ±${pyFloatStr(tol)}px；迭代: ${lastIter}/${iters}`,
      `- 模式: fix=${fixMode ? 1 : 0} apply=${applyMode ? 1 : 0}`,
      `- spec: \`${specFile}\`；适配器: \`${adapter}\``,
      `- fix-map: \`${fixmap}\`（来源: ${fixmapSource}）`,
      `- 留痕: \`${runtimeDirArg}\`（detected_* / deviations_* / patch_* / 基线）`,
      '',
      '## 迭代记录',
      '',
      ...(iterLines.length > 0 ? iterLines : ['（无迭代记录）']),
      '',
      '## 逐元素判定（末次迭代）',
      '',
      ...(perElement.length > 0 ? perElement : ['（无）']),
      '',
      '## 末次偏差',
      '',
    ]
    if (lastDevMd !== null && isFile(resolve(ctx.cwd, lastDevMd))) {
      report.push(readFileSync(resolve(ctx.cwd, lastDevMd), 'utf8'))
    } else {
      report.push('（无）')
    }
    report.push('', '## 改动与审计', '', ...auditLines)
    if (patchSkipped !== 0) {
      report.push(`- 补丁跳过项: ${patchSkipped} 条（fix-map 缺失 / 宏非数字 / align 非唯一匹配——见补丁 \`## 跳过\` 段）`)
    }
    report.push('', '## 结论', '', conclusion, '')
    writeFileSync(reportAbs, report.join('\n'), 'utf8')
    lines.push('')
    lines.push(`报告: ${reportArg}`)

    const applied = fixApplied ? [...new Set(patchEditList)].sort() : []
    writeSummary(
      converged ? 'done' : 'unconverged',
      { ok: converged, shifted, missing: missingCount, mismatch, dup },
      {
        detect_resolved: detect,
        converged,
        applied,
        pending_fix_skipped: patchSkipped,
        stray_changes: stray,
        fixmap,
        fixmap_source: fixmapSource,
        patch: patchPath ?? '',
        deviations_md: lastDevMd ?? '',
      },
    )
    const payload = {
      ok: converged,
      mode: channel,
      status: converged ? 'done' : 'unconverged',
      detect,
      iters: lastIter,
      counts: { shifted, missing: missingCount, mismatch, dup },
      applied,
      stray,
      report: reportArg,
    }
    emit(payload, asJson, lines)
    return {
      exitCode: converged ? EXIT_OK : EXIT_UNCONVERGED,
      output: lines.join('\n'),
      data: payload,
    }
  } catch (error) {
    lines.push(errorMessage(error))
    return { exitCode: 1, output: lines.join('\n') }
  }
}
