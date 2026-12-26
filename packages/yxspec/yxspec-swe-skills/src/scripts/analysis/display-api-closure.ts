/**
 * Display-layer API closure gate (V40 forward closure / V41 reverse coverage).
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/display-api-closure
 */

import { globSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import * as uiueDisplay from './uiue-display.ts'
import {
  asArray,
  asRecord,
  errorMessage,
  isRecord,
  joinDisplay,
  normalizePath,
  projectId,
  pyJsonCompact,
  pyStrValue,
  pyTruthy,
} from './partial-io.ts'
import type { JsonRecord } from './partial-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const IDENT_RE = /\b[a-z0-9_]+\b/g

/** Identifiers that look like display APIs but are not part of the display surface. */
const NOT_DISPLAY_API = new Set([
  'msg_set_int', 'msg_set_string', 'msg_get_subject', 'msg_send',
  'msg_create_int', 'msg_create_string', 'msg_process_all',
  'page_push', 'page_pop', 'page_go_home', 'page_register',
  'player_acquire', 'player_release', 'ani_bind_mode',
])

/** Model-facing description of the display API closure gate. */
export const description = 'Validate display-layer API closure against the UIUE display '
  + 'manifest: V40 every display-layer identifier in SW-SRS must be known, V41 every public '
  + 'API must be referenced or have an unused_reason.'

/** Operation parameters mirroring the original `display-api-closure.py` CLI flags. */
export const parameters = {
  root: {
    type: 'string',
    default: '.',
    description: 'Workspace root (default current directory).',
  },
  srs: {
    type: 'string',
    description: 'SW-SRS path (default derived from spec_id or sw-srs-*.md glob).',
  },
  out: {
    type: 'string',
    description: 'JSON output path (default stdout).',
  },
  report: {
    type: 'string',
    description: 'Optional markdown report output path.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch (_error) {
    return false
  }
}

function readManifest(root: string, cwd: string): [JsonRecord | null, string | null] {
  try {
    return [uiueDisplay.load(root, cwd), null]
  } catch (error) {
    if (error instanceof uiueDisplay.DisplayManifestMissing) return [null, 'missing']
    if (error instanceof uiueDisplay.DisplayManifestInvalid) return [null, `invalid: ${error.message}`]
    throw error
  }
}

function swrIdentifiers(srsAbs: string): Set<string> {
  const text = readFileSync(srsAbs, 'utf8')
  return new Set(text.match(IDENT_RE) ?? [])
}

function emit(out: JsonRecord, args: Args, cwd: string): string {
  const text = JSON.stringify(out, null, 2)
  if (args.out) {
    writeFileSync(resolve(cwd, args.out), text, 'utf8')
    return pyJsonCompact({
      ok: out.ok === undefined ? false : out.ok,
      status: out.status ?? null,
      out: pyStrValue(args.out),
    })
  }
  return text
}

function writeReport(path: string, out: JsonRecord, cwd: string): void {
  const lines: string[] = [
    '# 显示层接口闭环校验（V40/V41）',
    '',
    `- 状态：**${pyStrValue(out.status)}**`,
    `- SW-SRS：\`${pyStrValue(out.srs)}\``,
    `- 清单：\`${pyStrValue(out.manifest)}\``,
    `- 对外接口引用：${pyStrValue(out.api_public_referenced)}/${pyStrValue(out.api_public_total)}`,
    '',
  ]
  for (const rawFail of asArray(out.fails)) {
    const fail = asRecord(rawFail)
    lines.push(
      `## FAIL · ${pyStrValue(fail.check)} · ${pyStrValue(fail.kind)}（${pyStrValue(fail.count)}）`,
      '',
    )
    lines.push(...asArray(fail.items).map(item => `- \`${pyStrValue(item)}\``), '')
    lines.push(
      '处置：V40 `unknown_display_api` → 该接口显示层不存在，改引 `api_public` 中的'
      + '真实接口，或先在显示层补齐并同步 `project/config/uiue-display.json`'
      + '（属上游变更，走 `/yxspec-feedback` 或 CR）；V41 `public_api_unreferenced` → '
      + '补一条消费该接口的 SWR，或在清单 `display_layer.api_unused_reason` '
      + '登记不使用原因。',
      '',
    )
  }
  for (const rawWarn of asArray(out.warnings)) {
    const warning = asRecord(rawWarn)
    lines.push(
      `## WARN · ${pyStrValue(warning.check)} · ${pyStrValue(warning.kind)}（${pyStrValue(warning.count)}）`,
      '',
      pyStrValue(warning.note ?? ''),
      '',
    )
    lines.push(...asArray(warning.items).map(item => `- \`${pyStrValue(item)}\``), '')
  }
  const target = resolve(cwd, path)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, lines.join('\n'), 'utf8')
}

/**
 * Run the display-layer API closure check.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON or summary output, and the result payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  try {
    const root = args.root ?? '.'
    const out: JsonRecord = { ok: true, checked: false }
    const [manifest, err] = readManifest(root, cwd)
    if (err === 'missing') {
      out.status = 'skipped'
      out.reason = `${uiueDisplay.REL_PATH} 不存在 —— 未接入显示层，本校验 SKIP（不阻断）`
      return { exitCode: 0, output: emit(out, args, cwd), data: out }
    }
    if (manifest === null) {
      out.ok = false
      out.status = 'error'
      out.error = err
      return { exitCode: 2, output: emit(out, args, cwd), data: out }
    }

    let srsDisplay: string | null = null
    if (args.srs) {
      srsDisplay = normalizePath(args.srs)
    } else {
      let pid = ''
      try {
        pid = projectId(cwd)
      } catch (_error) {
        // Derivation failure falls back to the sw-srs-*.md glob.
        pid = ''
      }
      if (pid) {
        const candidate = normalizePath(joinDisplay(
          root,
          'project/specs/sw-srs',
          `sw-srs-${pid.toLowerCase()}.md`,
        ))
        if (isFile(resolve(cwd, candidate))) srsDisplay = candidate
      }
      if (srsDisplay === null) {
        const pattern = joinDisplay(root, 'project/specs/sw-srs', 'sw-srs-*.md')
        const candidates = globSync(pattern, { cwd }).map(path => normalizePath(path)).sort()
        if (candidates.length === 1) srsDisplay = candidates[0] ?? null
      }
      if (srsDisplay === null) {
        out.ok = false
        out.status = 'error'
        out.error = 'SW-SRS 主文档无法定位（project/product/product.yaml '
          + 'spec_id 推导与 sw-srs-*.md glob 均未命中），'
          + '且未显式传 --srs'
        return { exitCode: 2, output: emit(out, args, cwd), data: out }
      }
    }
    const srsAbs = resolve(cwd, srsDisplay)
    if (!isFile(srsAbs)) {
      out.ok = false
      out.status = 'error'
      out.error = `SW-SRS 不存在：${srsDisplay}`
      return { exitCode: 2, output: emit(out, args, cwd), data: out }
    }

    const dl = asRecord(manifest.display_layer)
    const publicApis = asArray(dl.api_public).map(item => pyStrValue(item))
    const internalApis = asArray(dl.api_internal).map(item => pyStrValue(item))
    const known = new Set([...publicApis, ...internalApis])
    const unusedReason: Record<string, string> = {}
    const rawUnused = dl.api_unused_reason
    if (isRecord(rawUnused)) {
      for (const [key, value] of Object.entries(rawUnused)) unusedReason[key] = pyStrValue(value)
    }

    const used = swrIdentifiers(srsAbs)
    const unknown = [...used]
      .filter(ident => !known.has(ident) && !NOT_DISPLAY_API.has(ident))
      .sort()
    const uncovered = publicApis
      .filter(api => !used.has(api) && !Object.hasOwn(unusedReason, api))
      .sort()
    const internalInSrs = internalApis.filter(api => used.has(api)).sort()

    const fails: JsonRecord[] = []
    if (unknown.length > 0) {
      fails.push({
        check: 'V40',
        kind: 'unknown_display_api',
        count: unknown.length,
        items: unknown,
      })
    }
    if (uncovered.length > 0) {
      fails.push({
        check: 'V41',
        kind: 'public_api_unreferenced',
        count: uncovered.length,
        items: uncovered,
      })
    }
    const warnings: JsonRecord[] = []
    if (internalInSrs.length > 0) {
      warnings.push({
        check: 'V40',
        kind: 'internal_api_referenced_in_srs',
        count: internalInSrs.length,
        items: internalInSrs,
        note: 'SW-SRS 引用了显示层内部接口（导航/控件查找/字体/叠层按键拦截等）。'
          + '内部接口不进 SWE.3 registry，需求侧一般不该直引——请确认是否为'
          + '需求写成了实现细节，或该接口应升格为 api_public。',
      })
    }

    out.checked = true
    out.status = fails.length === 0 ? 'pass' : 'fail'
    out.ok = fails.length === 0
    out.srs = srsDisplay
    out.manifest = pyTruthy(manifest._path) ? manifest._path : uiueDisplay.REL_PATH
    out.api_public_total = publicApis.length
    out.api_public_referenced = publicApis.filter(api => used.has(api)).length
    out.api_internal_total = internalApis.length
    out.fails = fails
    out.warnings = warnings
    const output = emit(out, args, cwd)
    if (args.report) writeReport(args.report, out, cwd)
    return { exitCode: fails.length === 0 ? 0 : 1, output, data: out }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
