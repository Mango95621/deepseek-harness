/**
 * Drive the corpus rebuild: apply the overwrite guard over answered
 * clarifications, run the corpus rebuild, and count what landed.
 * @module @deepseek-ai/dsh-yxspec-uiue-parse/src/scripts/corpus-ui-rebuild
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from './types.ts'
import { run as runRebuild } from './uiue-rebuild.ts'

const EXIT_OK = 0
const EXIT_INPUT = 2
const EXIT_GUARD = 4
const ANSWER_RE = /答\s*[:：]\s*\S/

/** Current local timestamp in `YYYY-MM-DD HH:mm:ss`. */
function now(): string {
  const d = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/**
 * Walk a directory recursively and return every matching file path.
 * @param root - directory to walk.
 * @param predicate - file matcher.
 * @returns matching file paths.
 */
function walk(root: string, predicate: (name: string) => boolean): string[] {
  const out: string[] = []
  const visit = (dir: string): void => {
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (entry.isFile() && predicate(entry.name)) out.push(full)
    }
  }
  visit(root)
  return out.sort()
}

/**
 * Find clarification documents that carry an answer or a configured marker.
 * @param clarifyDir - clarification directory.
 * @param markers - non-empty answer markers.
 * @returns workspace-relative paths of the documents that hold answers.
 */
function findAnswers(clarifyDir: string, markers: readonly string[]): string[] {
  if (!existsSync(clarifyDir) || !statSync(clarifyDir).isDirectory()) return []
  const hits: string[] = []
  for (const file of walk(clarifyDir, name => name.endsWith('.md'))) {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    if (ANSWER_RE.test(text) || markers.some(marker => marker.length > 0 && text.includes(marker))) {
      hits.push(relative(clarifyDir, file).split(sep).join('/'))
    }
  }
  return hits
}

/** Model-facing description of the corpus rebuild. */
export const description = 'Rebuild the UI/UE corpus tree and its UE and clarification skeletons from '
  + 'the export root, refusing to overwrite a tree whose clarifications already hold answers.'

/** Operation parameters mirroring the original `corpus-ui-rebuild.py` CLI flags. */
export const parameters = {
  export: {
    type: 'string',
    required: true,
    description: 'Path to the export root.',
  },
  anno: {
    type: 'string',
    required: true,
    description: 'Path to anno_map.json.',
  },
  names: {
    type: 'string',
    required: true,
    description: 'Path to full_frames.json.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'Destination parsed_ui_ue product root.',
  },
  clarifyDir: {
    type: 'string',
    description: 'Clarification directory probed by the overwrite guard; defaults to <out>/澄清.',
  },
  answerMarker: {
    type: 'array',
    items: { type: 'string' },
    description: 'Additional answer markers whose presence blocks the rebuild unless force is set.',
  },
  force: {
    type: 'boolean',
    description: 'Rebuild even when clarifications already hold answers (back them up first).',
  },
  json: {
    type: 'boolean',
    description: 'Return the JSON payload instead of the human-readable summary line.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the corpus rebuild driver.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, log lines, and the structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const lines: string[] = []
  for (const candidate of [args.export, args.anno, args.names]) {
    if (!existsSync(resolve(ctx.cwd, candidate))) {
      lines.push(`[corpus] 输入缺件: ${candidate}`)
      return { exitCode: EXIT_INPUT, output: lines.join('\n') }
    }
  }

  const out = resolve(ctx.cwd, args.out)
  const clarify = args.clarifyDir !== undefined && args.clarifyDir.length > 0
    ? resolve(ctx.cwd, args.clarifyDir)
    : join(out, '澄清')
  const markers = Array.isArray(args.answerMarker) ? args.answerMarker : []
  const answers = findAnswers(clarify, markers)
  if (answers.length > 0 && args.force !== true) {
    const payload = {
      ok: false,
      rc: EXIT_GUARD,
      answered_files: answers.slice(0, 20),
      counts: { answered: answers.length },
      hint: '澄清已有回填留痕：重跑本步会清空回填（源覆盖铁律）——先备份 澄清/ 与 ue/，'
        + '确需重建再显式 force: true',
    }
    lines.push(args.json === true ? JSON.stringify(payload, null, 1) : String(payload))
    lines.push(`[corpus] 拒绝重跑：${answers.length} 份澄清已回填（${answers.slice(0, 3).join('、')}…）`)
    return { exitCode: EXIT_GUARD, output: lines.join('\n'), data: payload }
  }

  const rebuild = await runRebuild({
    export: args.export,
    anno: args.anno,
    names: args.names,
    out: args.out,
  }, ctx)
  lines.push(...rebuild.output.split('\n').filter(line => line.length > 0))
  if (rebuild.exitCode !== 0) {
    lines.push(`[corpus] uiue_rebuild rc=${rebuild.exitCode}`)
    return { exitCode: EXIT_INPUT, output: lines.join('\n') }
  }

  const uiDir = join(out, 'ui')
  const ueDir = join(out, 'ue')
  const clarifyOut = join(out, '澄清')
  const screens = walk(uiDir, name => name === 'manifest.json')
  const ueDocs = walk(ueDir, name => name.endsWith('.md') && !name.startsWith('_'))
  const clFiles = walk(clarifyOut, name => name.endsWith('.md'))
  const common = existsSync(join(uiDir, '_common'))
  const payload = {
    ok: true,
    rc: EXIT_OK,
    counts: {
      screens: screens.length,
      ue_skeletons: ueDocs.length,
      clarify_skeletons: clFiles.length,
      ui_common_present: Number(common),
    },
    legacy_note: common
      ? 'ui/_common/ 若为 true = 源脚本保守去重分支触发；源 §3 产物规格已取消该机制'
        + '（源内漂移，见迁移报告 §5）'
      : '',
    checked_at: now(),
  }
  if (args.json === true) {
    lines.push(JSON.stringify(payload, null, 1))
  } else {
    lines.push(`[corpus] ui 屏 ${screens.length} / ue 骨架 ${ueDocs.length} / 澄清骨架 ${clFiles.length} / `
      + `_common=${String(common)}`)
  }
  return { exitCode: EXIT_OK, output: lines.join('\n'), data: payload }
}
