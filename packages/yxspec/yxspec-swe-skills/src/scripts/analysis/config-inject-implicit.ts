/**
 * swe-analysis config-inject-implicit: inject product-level implicit requirements
 * into per-track config constraint_files and domain docs.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/analysis/config-inject-implicit
 */

import { writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { renderConfigYaml } from './config-gen.ts'
import {
  asArray,
  asRecord,
  errorMessage,
  existsAt,
  isRecord,
  jsonPretty,
  loadYamlSubset,
  normalizePath,
  posixPath,
  pyTruthy,
  type JsonRecord,
} from './swr-io.ts'

/** Model-facing description of the implicit-requirement injector. */
export const description = 'swe-analysis config-inject-implicit（产品级隐性需求注入轨 config）'

/** Operation parameters mirroring the original CLI flags. */
export const parameters = {
  config: {
    type: 'string',
    required: true,
    description: 'swe-swr-config.yaml 路径（轨 config）',
  },
  implicitRoot: {
    type: 'string',
    default: 'project/inputs/baselines',
    description: '隐性需求文档目录（默认 project/inputs/baselines）',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Inject implicit requirements into a track config when the implicit PRD exists.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code (0 done, 2 config missing/unreadable) and JSON output.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const cwd = ctx.cwd
  const cfgDisplay = normalizePath(args.config)
  if (!existsAt(cwd, args.config)) {
    const payload = { ok: false, error: `config_missing: ${cfgDisplay}` }
    return { exitCode: 2, output: jsonPretty(payload), data: payload }
  }
  let data: JsonRecord
  try {
    data = loadYamlSubset(args.config, cwd)
  } catch (error) {
    const payload = { ok: false, error: `config_load_failed: ${errorMessage(error)}` }
    return { exitCode: 2, output: jsonPretty(payload), data: payload }
  }

  const track = (pyTruthy(data.track) ? String(data.track) : '').trim()
  const implicitRoot = args.implicitRoot ?? 'project/inputs/baselines'
  const implicitDisplay = track
    ? normalizePath(join(implicitRoot, `${track}-implicit-prd.md`))
    : null
  const implicitRel = implicitDisplay ? posixPath(implicitDisplay) : null
  const out: {
    ok: boolean
    config: string
    track: string | null
    implicit_path: string | null
    implicit_present: boolean
    constraint_injected: number
    docs_injected: number
    domains_total: number
    skip_reason: string | null
  } = {
    ok: true,
    config: posixPath(cfgDisplay),
    track: track || null,
    implicit_path: implicitRel,
    implicit_present: false,
    constraint_injected: 0,
    docs_injected: 0,
    domains_total: asArray(data.domains).length,
    skip_reason: null,
  }
  const finish = (exitCode: number): ScriptResult => ({
    exitCode,
    output: jsonPretty(out),
    data: out,
  })
  if (!track) {
    out.skip_reason = 'no_track（母版 config 不挂隐性需求，隐性需求按轨注入）'
    return finish(0)
  }
  if (implicitDisplay === null || !existsAt(cwd, implicitDisplay)) {
    out.skip_reason = 'implicit_prd_missing（产品级隐性需求文档未产出，降级跳过零阻塞；'
      + '文档产出后重跑 gen-config 自动生效）'
    return finish(0)
  }
  out.implicit_present = true
  const rel = implicitRel ?? ''

  const rawConstraintFiles = data.constraint_files
  let cfList: unknown[]
  if (Array.isArray(rawConstraintFiles)) {
    cfList = rawConstraintFiles
  } else {
    cfList = []
    data.constraint_files = cfList
  }
  if (!cfList.includes(rel)) {
    cfList.push(rel)
    out.constraint_injected = 1
  }
  data.constraint_files = cfList

  const name = `implicit-prd/${track}`
  const purpose = '产品级隐性软件需求（正向 SW-SRS 与逆向 SRS 比对产出）：Worker 派生本域需求时'
    + '对照吸收与本域相关条目——隐性需求已覆盖的不得漏派（SWR 需求来源标注本文档），'
    + '与本域无关条目跳过'
  for (const domItem of asArray(data.domains)) {
    if (!isRecord(domItem)) continue
    const dom = asRecord(domItem)
    const rawDocs = dom.docs
    let docs: unknown[]
    if (Array.isArray(rawDocs)) {
      docs = rawDocs
    } else {
      docs = []
      dom.docs = docs
    }
    if (docs.some(d => isRecord(d) && d.parsed_path === rel)) continue
    docs.push({
      name,
      purpose,
      parsed_path: rel,
      raw_path: null,
      critical: false,
    })
    out.docs_injected += 1
  }

  if (out.constraint_injected > 0 || out.docs_injected > 0) {
    writeFileSync(resolve(cwd, args.config), renderConfigYaml(data), 'utf8')
  }
  return finish(0)
}
