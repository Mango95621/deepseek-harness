/**
 * Change stage-infer: map diff-report files to source categories and derive
 * affected stages and cascade chains into impact.json.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/change/infer-cascade
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  errorMessage,
  failureResult,
  getDefault,
  isRecord,
  nowStamp,
  pyList,
  pyStr,
  pyTruthy,
  readText,
  toUnknownArray,
} from '../sys-arch/helpers.ts'
import type { JsonRecord } from '../sys-arch/helpers.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Classify one file against stage-map categories. */
function classify(
  baseline: string,
  name: string,
  categories: readonly JsonRecord[],
): { category: JsonRecord | null; why: string } {
  const baseNorm = baseline.replaceAll('\\', '/')
  for (const category of categories) {
    const keywords = category.path_keywords
    if (!Array.isArray(keywords)) continue
    for (const keyword of keywords) {
      if (pyTruthy(keyword) && baseNorm.includes(pyStr(keyword))) {
        return { category, why: `基线路径命中「${pyStr(keyword)}」` }
      }
    }
  }
  for (const category of categories) {
    const keywords = category.name_keywords
    if (!Array.isArray(keywords)) continue
    for (const keyword of keywords) {
      if (pyTruthy(keyword) && name.includes(pyStr(keyword))) {
        return { category, why: `文件名命中「${pyStr(keyword)}」` }
      }
    }
  }
  return { category: null, why: '' }
}

/** Resolve a cascade chain reference name or inline list. */
function resolveRef(stageMap: JsonRecord, value: unknown): unknown[] {
  if (Array.isArray(value)) return toUnknownArray(value)
  if (typeof value === 'string' && Object.hasOwn(stageMap, value)) {
    const target = stageMap[value]
    if (Array.isArray(target)) return toUnknownArray(target)
  }
  return []
}

/** Read JSON with a leading BOM stripped. */
function readJsonBom(path: string): unknown {
  return JSON.parse(readText(path).replace(/^\uFEFF/, ''))
}

/** Model-facing description of the stage-infer operation. */
export const description = 'Change stage-infer: classify diff-report files against stage-map categories '
  + 'and derive affected stages and cascade chains into impact.json.'

/** Operation parameters mirroring the original `infer-cascade.py` CLI flags. */
export const parameters = {
  diffReport: {
    type: 'string',
    required: true,
    description: 'diff-scan output diff-report.json path.',
  },
  rawRoot: {
    type: 'string',
    required: true,
    description: 'Raw baseline root directory (relative path base).',
  },
  stageMap: {
    type: 'string',
    required: true,
    description: 'stage-map.json rule file path.',
  },
  out: {
    type: 'string',
    required: true,
    description: 'impact.json output path.',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; stdout is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Derive the change impact map and write impact.json.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  try {
    const cwd = ctx.cwd
    const reportRaw = readJsonBom(resolve(cwd, args.diffReport))
    const stageMapRaw = readJsonBom(resolve(cwd, args.stageMap))
    const report: JsonRecord = isRecord(reportRaw) ? reportRaw : {}
    const stageMap: JsonRecord = isRecord(stageMapRaw) ? stageMapRaw : {}
    const categoriesRaw = stageMap.categories
    const categories: JsonRecord[] = toUnknownArray(categoriesRaw).filter(isRecord)
    const specsOwningRaw = stageMap.specs_owning_stages
    const specsOwning: unknown[] = toUnknownArray(specsOwningRaw)

    const files: JsonRecord[] = []
    const stages: unknown[] = []
    const section4Only: unknown[] = []
    const unmatched: string[] = []
    const reportFiles = toUnknownArray(report.files).filter(isRecord)
    for (const file of reportFiles) {
      const input = getDefault(file, 'input', '')
      const name = basename(pyStr(input))
      const baselineRaw = getDefault(file, 'raw_baseline', '')
      const baseline = pyTruthy(baselineRaw) ? pyStr(baselineRaw) : ''
      let baseRel = baseline
      if (baseline.length > 0 && baseline.startsWith(args.rawRoot)) {
        baseRel = baseline.slice(args.rawRoot.length).replace(/^[/\\]+/, '')
      }
      const { category, why } = classify(baseRel, name, categories)
      if (category === null) {
        unmatched.push(name)
        continue
      }
      const entry = getDefault(category, 'entry', null)
      const chain = pyTruthy(entry) ? resolveRef(stageMap, getDefault(category, 'cascade', null)) : []
      let reason: unknown = getDefault(category, 'cascade_reason', '')
      if (typeof reason === 'string' && Object.hasOwn(stageMap, reason)) {
        reason = pyStr(stageMap[reason])
      }
      const entryRow: JsonRecord = {
        input: getDefault(file, 'input', null),
        category: getDefault(category, 'id', null),
        category_label: getDefault(category, 'label', null),
        matched: why,
        entry: getDefault(category, 'entry', null),
        cascade: chain,
        cascade_reason: chain.length > 0 ? reason : '',
        note: getDefault(category, 'note', ''),
        specs_stub: pyTruthy(category.specs_stub),
      }
      files.push(entryRow)
      if (pyTruthy(entry) && pyTruthy(category.specs_stub)) {
        for (const stage of [entry, ...chain]) {
          if (specsOwning.includes(stage) && !stages.includes(stage)) stages.push(stage)
        }
      } else {
        section4Only.push(getDefault(file, 'input', null))
      }
    }

    const impact = {
      schema: 'yxspec.change-impact/v1',
      generated_at: nowStamp(),
      cr_dir: getDefault(report, 'cr_dir', ''),
      affected_stages: stages,
      files,
      section4_only: section4Only,
    }
    const outAbs = resolve(cwd, args.out)
    mkdirSync(dirname(outAbs) || '.', { recursive: true })
    writeFileSync(outAbs, `${JSON.stringify(impact, null, 2)}\n`, 'utf8')

    const issues: string[] = []
    if (unmatched.length > 0) {
      issues.push(`${unmatched.length} 个文件无法判源类别（需人工归类后重跑）: ${pyList(unmatched)}`)
    }
    if (stages.length === 0 && section4Only.length === 0) {
      issues.push('受影响阶段集为空且无 §4 登记项')
    }
    const payload = {
      ok: issues.length === 0,
      stats: {
        files: files.length,
        affected_stages: stages,
        section4_only: section4Only.length,
        impact: args.out,
      },
      issues,
    }
    return {
      exitCode: issues.length === 0 ? 0 : 1,
      output: JSON.stringify(payload, null, 2),
      data: payload,
    }
  } catch (error) {
    return failureResult({ ok: false, issues: [errorMessage(error)] })
  }
}
