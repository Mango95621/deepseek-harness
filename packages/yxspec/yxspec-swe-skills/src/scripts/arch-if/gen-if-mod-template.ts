/**
 * Template-render IF-MOD markdown for delta=none modules from sw-if-plan.json.
 * Converted from `gen_if_mod_template.py`.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/arch-if/gen-if-mod-template
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** A JSON object record. */
type JsonRecord = Record<string, unknown>

/** Whether an unknown value is a JSON object record. */
function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Message text from an unknown thrown value. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Format the current local time as `YYYY-MM-DD HH:mm:ss`. */
function defaultNow(): string {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} `
    + `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
}

/** Parse a C function prototype into return type, name, and parameter list. */
function parseSignature(sig: string): [string | null, string, string[]] {
  const match = /^\s*(.+?)\s+(\w+)\s*\((.*)\)\s*$/.exec(sig.trim())
  if (!match) return [null, sig, []]
  const ret = match[1] ?? null
  const name = match[2] ?? ''
  const params = (match[3] ?? '').trim()
  if (params === '' || params === 'VOID' || params === 'void') return [ret, name, []]
  return [ret, name, params.split(',').map(item => item.trim())]
}

/** Derive the header path relative to the project source root. */
function headerPath(moduleName: string, sourceDir: string, existing: unknown[]): string {
  if (existing.length > 0) {
    const first = isRecord(existing[0]) ? existing[0] : {}
    const src = String(first.source || '').replace(/:\d+$/, '').replaceAll('\\', '/')
    for (const root of ['project/source/mpu/app/', 'project/source/mcu/app/', 'project/source/app_src/']) {
      if (src.startsWith(root) && src.endsWith('.h')) return src.slice(root.length)
      if (!src.startsWith('project/') && src.endsWith('.h') && sourceDir) {
        let sd = sourceDir.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
        for (const base of ['project/source/mpu/app/', 'project/source/mcu/app/', 'project/source/app_src/']) {
          if (sd.startsWith(base)) {
            sd = sd.slice(base.length)
            break
          }
        }
        return `${sd}/${src}`.replace(/^\/+|\/+$/g, '')
      }
    }
    const match = /(features|common|al|srv|app)\/.+\.h/.exec(src)
    if (match) return match[0]
  }
  const sdRaw = (sourceDir || '').replaceAll('\\', '/')
  const match = /(features|common|al|srv|app)\/.*/.exec(sdRaw)
  let base: string
  if (match) base = match[0]
  else if (sdRaw.includes('app_src/')) base = sdRaw.split('app_src/').pop() ?? ''
  else base = sdRaw
  return `${base}/${moduleName}_if.h`.replace(/^\/+|\/+$/g, '')
}

/** Rendering context shared across modules. */
interface RenderContext {
  tpl: string
  cmod: Record<string, JsonRecord>
  spec: string
  now: string
}

/** Render one delta=none IF-MOD markdown document. */
function renderMod(mod: JsonRecord, ctx: RenderContext): string {
  const mid = String(mod.module_id ?? '')
  const seq = mid.split('-')[1] ?? ''
  const name = String(mod.module_name ?? '')
  const cm = ctx.cmod[mid] ?? {}
  const layer = String(cm.layer ?? '')
  const duty = String(cm.duty ?? '')
  const eps = Array.isArray(mod.existing_public_apis) ? mod.existing_public_apis : []
  const sourceDir = String(cm.source_dir ?? '')
  const hp = headerPath(name, sourceDir, eps)
  let srcDir = String(cm.source_dir ?? '').trim()
  if (!srcDir && hp.includes('/')) srcDir = hp.slice(0, hp.lastIndexOf('/'))
  const swrs = Array.isArray(mod.primary_swrs) ? mod.primary_swrs : []

  let out = ctx.tpl
  out = out.replace('{{MOD_NAME}}', name)
  out = out.replace('{{SPEC_ID}}', ctx.spec.toUpperCase())
  out = out.replace('{{spec_id}}', ctx.spec)
  out = out.replace('{{MOD_SEQ}}', seq)
  out = out.replace('{{DATETIME:YYYY-MM-DD HH:mm:ss}}', ctx.now)

  out = out.replace('<!-- AI_FILL: APP / SRV / HAL / DRV / BSP -->', layer)
  out = out.replace(/<!-- AI_FILL: 头文件路径.*?-->/s, () => hp)
  if (srcDir) out = out.replace(/<!-- AI_FILL: 模块源码目录.*?-->/s, () => srcDir)
  out = out.replace(/<!-- AI_FILL: 模块功能概述 -->/s, () => duty)
  out = out.replace('<!-- AI_FILL: yxspec-swe-arch-if (Agent Worker 生成) / sw-if-template (模板化生成) -->',
    'sw-if-template')
  out = out.replace('<!-- AI_FILL: retain / evolve / new / none（delta=none 时填 none） -->', 'none')
  out = out.replace('<!-- AI_FILL: none / changed -->', 'none')

  let ifaceTbl: string
  if (eps.length > 0) {
    const rows: string[] = []
    const seen = new Set<string>()
    for (const rawEntry of eps) {
      const entry = isRecord(rawEntry) ? rawEntry : {}
      const ename = String(entry.name ?? '')
      if (!ename || seen.has(ename)) continue
      seen.add(ename)
      const swrRef = swrs.length > 0 ? swrs.slice(0, 2).map(item => String(item)).join(',') : 'baseline'
      rows.push(`| \`${ename}\` | ${name} 模块对外接口 | retain | ${swrRef} |`)
    }
    ifaceTbl = rows.join('\n')
  } else {
    ifaceTbl = `| _(无对外 public API；${swrs.length} 条 SWR 经消息总线/DSC/内部承载)_ | — | none | — |`
  }
  out = out.replace(
    /\|[ \t]*<!-- AI_FILL:[^>]*?-->[^\n]*\n\s*<!-- AI_FILL: 根据实际接口数量继续扩展 -->/s,
    () => `${ifaceTbl}\n`,
  )

  let ifaceDefs: string
  if (eps.length > 0) {
    const blocks: string[] = []
    for (const rawEntry of eps) {
      const entry = isRecord(rawEntry) ? rawEntry : {}
      const sig = String(entry.signature ?? '/* TODO: signature */')
      const ename = String(entry.name ?? '')
      const [, fname, params] = parseSignature(sig)
      const prows = params.length > 0
        ? params.map(p => `| ${p} | <!-- 见签名 --> | IN | — | ${p} |`).join('\n')
        : '| _(无参数)_ | — | — | — | — |'
      blocks.push(`### \`${fname || ename}\`: ${name} 模块接口

**函数原型：**

\`\`\`c
${sig}
\`\`\`

**参数说明：**

| 参数名 | 类型 | 方向 | 取值范围 | 说明 |
|--------|------|------|----------|------|
${prows}

**返回值：**

| 返回值 | 含义 |
|--------|------|
| 0 (RTN_OK) | 成功 |
| 负值 (RTN_ERR) | 失败 |

**调用约束：** 模板化生成（delta=none，沿用基线契约）；详见源码头文件 \`${hp}\`

**接口动作：** interface_action: retain

**追溯：** derived_from: baseline（${name} 既有 public API）

---
`)
    }
    ifaceDefs = blocks.join('\n')
  } else {
    ifaceDefs = `_${name} 模块无对外 public API（delta=none，全部 SWR 经消息总线/DSC/内部实现承载）_\n`
  }
  out = out.replace(
    /### <!-- AI_FILL: 函数名.*?<!-- AI_FILL: 继续按相同格式添加本模块更多接口 -->/s,
    () => ifaceDefs.replace(/\s+$/, ''),
  )
  out = out.replace(/<!-- AI_FILL:[^>]*-->/g, '（模板化：delta=none 沿用基线，无变更）')
  return out
}

/** Model-facing description of the delta=none IF-MOD template generator. */
export const description = 'Render IF-MOD markdown for contract evolve/new modules whose sw-if-plan '
  + 'public_api_delta is none, using the IF-MOD template.'

/** Operation parameters mirroring the original `gen_if_mod_template.py` CLI flags. */
export const parameters = {
  plan: {
    type: 'string',
    required: true,
    description: 'Path to sw-if-plan.json.',
  },
  contract: {
    type: 'string',
    required: true,
    description: 'Path to sw-arch-if-contract.json.',
  },
  mapping: {
    type: 'string',
    required: true,
    description: 'Path to mod-swr-mapping.json.',
  },
  template: {
    type: 'string',
    required: true,
    description: 'Path to sw-if-mod.md.tpl.',
  },
  spec: {
    type: 'string',
    required: true,
    description: 'Spec ID.',
  },
  outDir: {
    type: 'string',
    required: true,
    description: 'Output directory for generated IF-MOD files.',
  },
  now: {
    type: 'string',
    description: 'Fixed timestamp for template rendering.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Generate delta=none IF-MOD files.
 * @param args - validated parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code and generated file diagnostics.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  try {
    const planRaw: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, args.plan), 'utf8'))
    const contractRaw: unknown = JSON.parse(readFileSync(resolve(ctx.cwd, args.contract), 'utf8'))
    JSON.parse(readFileSync(resolve(ctx.cwd, args.mapping), 'utf8'))
    const plan = isRecord(planRaw) ? planRaw : {}
    const contract = isRecord(contractRaw) ? contractRaw : {}
    const tpl = readFileSync(resolve(ctx.cwd, args.template), 'utf8')

    const rawMods = plan.modules ?? plan.plan_modules ?? []
    const mods: JsonRecord[] = Array.isArray(rawMods)
      ? rawMods.filter(isRecord)
      : (isRecord(rawMods) ? Object.values(rawMods).filter(isRecord) : [])
    const contractModules = Array.isArray(contract.modules) ? contract.modules.filter(isRecord) : []
    const cmod: Record<string, JsonRecord> = {}
    for (const module of contractModules) {
      if (typeof module.module_id === 'string') cmod[module.module_id] = module
    }
    const outDir = resolve(ctx.cwd, args.outDir)
    mkdirSync(outDir, { recursive: true })
    const now = args.now || defaultNow()
    const context: RenderContext = { tpl, cmod, spec: args.spec, now }
    const contractEn = new Set<string>()
    for (const module of contractModules) {
      if (module.module_action === 'evolve' || module.module_action === 'new') {
        if (typeof module.module_id === 'string') contractEn.add(module.module_id)
      }
    }
    const lines: string[] = []
    let gen = 0
    let skip = 0
    for (const mod of mods) {
      const mid = String(mod.module_id ?? '')
      const delta = mod.public_api_delta === undefined ? 'none' : mod.public_api_delta
      if (!contractEn.has(mid) || delta !== 'none') {
        skip += 1
        continue
      }
      const seq = mid.split('-')[1] ?? ''
      const content = renderMod(mod, context)
      const outRel = `${args.outDir}/sw-if-${args.spec}-if-mod-${seq}.md`
      writeFileSync(resolve(ctx.cwd, outRel), content, 'utf8')
      const eps = Array.isArray(mod.existing_public_apis) ? mod.existing_public_apis : []
      lines.push(`  ✓ ${mid} ${String(mod.module_name ?? '')} → ${outRel.split('/').pop() ?? outRel} (${eps.length} APIs)`)
      gen += 1
    }
    lines.push(`gen_if_mod_template: 生成 ${gen} 个 delta=none IF-MOD（跳过 ${skip} 个 changed/非evolve）`)
    return { exitCode: 0, output: lines.join('\n'), data: { generated: gen, skipped: skip } }
  } catch (error) {
    return { exitCode: 1, output: errorMessage(error) }
  }
}
