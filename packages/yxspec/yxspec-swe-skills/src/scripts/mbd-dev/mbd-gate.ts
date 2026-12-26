/**
 * MBD internal sub-flow gate CLI: validates pre/post products per stage
 * (plan/model/codegen/layout) with fail-closed checks.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/mbd-dev/mbd-gate
 */

import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  asArray,
  cliEmit,
  ensureUtf8Stdio,
  globPaths,
  isDir,
  isFile,
  isRecord,
  printJson,
  pyRepr,
  pyStr,
  splitLines,
} from './cli-io.ts'
import type { JsonRecord } from './cli-io.ts'
import {
  ArchError,
  loadArchModules,
  validateArchAssets,
} from './mbd-arch.ts'
import {
  checkMbdGenerated,
  checkRteContract,
  loadCodegenManifest,
  mbdModulesFromArch,
} from './mbd-contract.ts'
import { iterIfSignalRows } from './gen-rte-contract.ts'
import {
  adjudicateModule,
  collectGeneratedSymbols,
  loadContract as loadPortContract,
} from './check-port-bridge.ts'
import { expectedUnits, loadBuildUnits } from './check-build-coverage.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

const PROJECT_ROOT = 'project'

/** Arguments consumed by {@link checkGate} and its checks. */
export interface GateCheckArgs {
  /** `.arch_modules.json` path. */
  archModules: string
  /** Modeling task-book directory. */
  planDir: string
  /** Generated code root. */
  genRoot: string
  /** rte_contract.json path. */
  rteContract: string
  /** ASW_RTE.h path. */
  rteFile: string
  /** SW-IF directory. */
  swIfDir: string
  /** Skill-load evidence path. */
  skillLoad: string
  /** Scope expressibility rules path. */
  scopeRules: string
  /** Skip the pre-model skill evidence gate. */
  skipSkillCheck: boolean
  /** Repository root (absolute). */
  repoRoot: string
  /** Application source root (default project/source/app_src). */
  appSrcRoot?: string
}

/** Parse a Python float-compatible number, returning null when invalid. */
function pyFloat(value: unknown): number | null {
  if (typeof value === 'number') return value
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string' && value.trim().length > 0) {
    const numeric = Number(value)
    return Number.isNaN(numeric) && value.trim().toLowerCase() !== 'nan' ? null : numeric
  }
  return null
}

/** Read a JSON file, returning null on failure. */
function readJsonOrNull(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (_error) {
    return null
  }
}

/** Fail-closed MBD module list loading. */
function loadMbdModules(archModulesPath: string): JsonRecord[] {
  loadArchModules(archModulesPath)
  try {
    return mbdModulesFromArch(archModulesPath)
  } catch (error) {
    if (error instanceof ArchError) throw new ArchError(error.message)
    throw error
  }
}

/**
 * Check RTE contract coverage: fallback marker, v2 schema, per-module signals,
 * and SW-IF extraction baseline.
 * @param args - gate arguments.
 * @param cwd - workspace root.
 * @returns `[ok, reason]`.
 */
export function checkRteCoverage(args: GateCheckArgs, cwd: string): [boolean, string] {
  const rtcPath = args.rteContract || ''
  if (!rtcPath || !isFile(resolve(cwd, rtcPath))) {
    return [false, `rte_contract.json 缺失: ${rtcPath}`]
  }
  let rtc: unknown
  try {
    rtc = JSON.parse(readFileSync(resolve(cwd, rtcPath), 'utf8'))
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return [false, `rte_contract.json 损坏: ${rtcPath}（${detail}）`]
  }
  if (isRecord(rtc) && rtc.contract_src === 'fallback') {
    return [false, 'rte_contract 由 --allow-fallback 生成（contract_src=fallback，真实性降级）——阻断']
  }
  const contract = isRecord(rtc) ? rtc : {}
  const schema = typeof contract.schema === 'string' ? contract.schema : ''
  if (schema.startsWith('yxspec.rte-contract/v')) {
    let major = 1
    const rest = schema.slice(schema.lastIndexOf('/v') + 2)
    const head = rest.split('.')[0] ?? ''
    const parsed = Number.parseInt(head, 10)
    if (!Number.isNaN(parsed)) major = parsed
    if (major < 2) {
      return [
        false,
        `rte_contract schema=${schema} 为 v1 旧契约（无 scope 行为分工段）`
        + '——阻断：重跑 mbd-dev-plan 阶段1 生成 v2 契约',
      ]
    }
  }
  let mbd: JsonRecord[]
  try {
    mbd = loadMbdModules(resolve(cwd, args.archModules))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return [false, message]
  }
  const byMid = new Map<unknown, JsonRecord>()
  for (const item of asArray(contract.modules)) {
    if (isRecord(item)) byMid.set(item.module_id, item)
  }
  for (const m of mbd) {
    const mid = m.module_id
    const mn = m.module_name
    const cm = byMid.get(mid)
    if (cm === undefined) {
      return [false, `模块 ${String(mid)}（${String(mn)}）无 rte_contract 模块项`]
    }
    const signals = asArray(cm.signals)
    if (signals.length === 0) {
      return [
        false,
        `模块 ${String(mid)}（${String(mn)}）contract signals==0`
        + '（fail-closed：MBD 模块 RTE 契约不得为空）',
      ]
    }
    const rows = iterIfSignalRows(args.swIfDir || '', String(mid), String(mn), cwd)
    if (rows.length === 0) {
      return [
        false,
        `模块 ${String(mid)}（${String(mn)}）sw-if 提取基线为空（提取 0 → 阻断；`
        + '检查 sw-if 文档或 signal-map 声明）',
      ]
    }
  }
  return [true, '']
}

/** One parsed scope-expressibility rule group. */
interface ScopeRuleGroup {
  elements?: string[]
}

/** Load the scope expressibility rules YAML subset. */
function loadScopeRules(path: string): JsonRecord | null {
  if (!path || !isFile(path)) return null
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (_error) {
    return null
  }
  const out: Record<string, ScopeRuleGroup> = {}
  let cur: string | null = null
  for (const line of splitLines(text)) {
    const s = line.trim()
    if (!s || s.startsWith('#')) continue
    const excluded = ['schema:', 'note:', '-'].some(prefix => s.startsWith(prefix))
    if (!excluded && s.endsWith(':')) {
      cur = s.slice(0, -1).trim()
      out[cur] = {}
      continue
    }
    if (cur !== null && s.startsWith('elements:')) {
      let value = s.slice(s.indexOf(':') + 1).trim()
      value = value.replace(/^\[+/, '').replace(/\]+$/, '')
      out[cur] = {
        elements: value.split(',').map(item => item.trim()).filter(item => item.length > 0),
      }
    }
  }
  return Object.keys(out).length > 0 ? out : null
}

/**
 * Check scope expressibility rules against the v2 contract.
 * @param args - gate arguments.
 * @param cwd - workspace root.
 * @param onWarn - warning sink.
 * @returns `[ok, reason]`.
 */
export function checkScopeExpressibility(
  args: GateCheckArgs,
  cwd: string,
  onWarn?: (message: string) => void,
): [boolean, string] {
  const rtcPath = args.rteContract || ''
  if (!rtcPath || !isFile(resolve(cwd, rtcPath))) {
    return [false, `rte_contract.json 缺失: ${rtcPath}`]
  }
  let rtc: unknown
  try {
    rtc = JSON.parse(readFileSync(resolve(cwd, rtcPath), 'utf8'))
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return [false, `rte_contract.json 损坏: ${rtcPath}（${detail}）`]
  }
  const rules = loadScopeRules(resolve(cwd, args.scopeRules || ''))
  if (rules === null) {
    onWarn?.(
      '[mbd_gate] WARN: scope 规则包缺失/损坏——可表达性规则跳过'
      + '（fail-open；契约本体校验由 gen_rte_contract v2 承担）',
    )
    return [true, '']
  }
  const blocks: string[] = []
  const warns: string[] = []
  const contract = isRecord(rtc) ? rtc : {}
  for (const rawModule of asArray(contract.modules)) {
    if (!isRecord(rawModule)) continue
    const m = rawModule
    const mn = typeof m.module === 'string' && m.module.length > 0 ? m.module : '?'
    const sigByName = new Map<unknown, JsonRecord>()
    for (const item of asArray(m.signals)) {
      if (isRecord(item)) sigByName.set(item.name, item)
    }
    let period: unknown = null
    for (const task of asArray(m.tasks)) {
      if (isRecord(task) && task.period_ms) {
        period = task.period_ms
        break
      }
    }
    for (const [i, rawItem] of asArray(m.scope).entries()) {
      if (!isRecord(rawItem)) continue
      const it = rawItem
      const elem = String(it.model_element || '')
      const label = `${mn}#${i}（${pyStr(it.swr)}:${pyStr(it.item)}）`
      const rule1 = rules.timer_requires_period
      if (isRecord(rule1) && asArray(rule1.elements).includes(elem) && !period) {
        blocks.push(`${label} model_element=${elem} 但 tasks 无 period_ms`)
      }
      const rule2 = rules.require_value_domain
      if (isRecord(rule2) && asArray(rule2.elements).includes(elem)) {
        const ref = typeof it.signal === 'string' ? it.signal : ''
        if (!ref) continue
        const sig = sigByName.get(ref)
        const vd = sig?.value_domain
        if (vd === null || vd === undefined) {
          warns.push(`${label} 点名信号 ${ref} 未声明 value_domain（建议补 rte-signal-map）`)
        } else if (it.cardinality !== null && it.cardinality !== undefined) {
          const vdRecord = isRecord(vd) ? vd : {}
          const maxValue = pyFloat(vdRecord.max ?? 0)
          const cardinality = pyFloat(it.cardinality)
          if (maxValue === null || cardinality === null) {
            blocks.push(`${label} cardinality/value_domain 非数值，不可校验`)
          } else if (maxValue < cardinality) {
            blocks.push(
              `${label} cardinality=${pyStr(it.cardinality)} 超出信号 `
              + `${ref} value_domain.max=${pyStr(vdRecord.max)}`,
            )
          }
        }
      }
    }
  }
  for (const w of warns) onWarn?.(`[mbd_gate] WARN(scope): ${w}`)
  if (blocks.length > 0) {
    return [false, `scope 可表达性未过: ${blocks.slice(0, 3).join('; ')}`]
  }
  return [true, '']
}

/** Stage product descriptions (documentation parity). */
export const STAGE_PRODUCTS: Readonly<Record<string, string>> = {
  plan: '{plan_dir}/',
  model: '{gen_root}/<module>/',
  codegen: '{gen_root}/',
  layout: '{gen_root}/<module>/<model>_layout_optimizer/',
}

/** Skill names required before modeling. */
export const REQUIRED_MODEL_SKILLS: readonly string[] = [
  'mbd-modeling-skill',
  'mbd-naming-skill',
  'mbd-arch-skill',
  'mbd-check-rules',
]

/** Validate slices assets for a profile. */
function slicesErrors(args: GateCheckArgs, profile: string, cwd: string): string[] {
  const arch = readJsonOrNull(resolve(cwd, args.archModules))
  if (!isRecord(arch)) return [`.arch_modules.json 不可读: ${args.archModules}`]
  const res = validateArchAssets(arch, args.repoRoot, profile)
  return res.errors
}

/** Check the skill-load evidence file. */
function checkSkillLoad(path: string): [boolean, string] {
  if (!isFile(path)) {
    return [
      false,
      `缺 skill 加载证据 ${path}（先执行 mbd-dev-model 步骤 2.0 加载 4 个建模规范 skill 并写证据）`,
    ]
  }
  let d: unknown
  try {
    d = JSON.parse(readFileSync(path, 'utf8'))
  } catch (_error) {
    return [false, `证据文件损坏（非 JSON）：${path}`]
  }
  if (!isRecord(d)) return [false, `证据文件损坏（非 JSON）：${path}`]
  const skills = Array.isArray(d.skills) ? d.skills : []
  const missing = REQUIRED_MODEL_SKILLS.filter(skill => !skills.includes(skill))
  if (missing.length > 0) return [false, `证据 skills 缺失: ${pyRepr(missing)}`]
  return [true, '']
}

/**
 * Evaluate the MBD sub-flow gate.
 * @param gate - gate name (`plan`, `model`, `codegen`, `layout`).
 * @param phase - `pre` or `post`.
 * @param args - gate arguments.
 * @param cwd - workspace root.
 * @param onWarn - warning sink.
 * @returns `[ok, reason]`.
 */
export function checkGate(
  gate: string,
  phase: string,
  args: GateCheckArgs,
  cwd: string,
  onWarn?: (message: string) => void,
): [boolean, string] {
  const mbd = loadMbdModules(resolve(cwd, args.archModules))
  if (mbd.length === 0) return [true, '无 MBD 模块（纯 C 轨），no-op']

  if (phase === 'post' && (gate === 'model' || gate === 'codegen')) {
    const profile = gate === 'model' ? 'model-post' : 'codegen-post'
    const sliceErrs = slicesErrors(args, profile, cwd)
    if (sliceErrs.length > 0) {
      const head = sliceErrs.slice(0, 3).join('; ')
      const more = sliceErrs.length > 3 ? `（共 ${sliceErrs.length} 项）` : ''
      return [false, `slices 资产校验未过[${profile}]: ${head}${more}`]
    }
  }

  if (gate === 'plan') {
    const planDir = resolve(cwd, args.planDir)
    if (phase === 'pre') return [true, '']
    if (!isDir(planDir)) {
      return [false, `建模任务书目录缺失：${args.planDir}（post-plan 须已生成任务书）`]
    }
    for (const m of mbd) {
      const suffix = String(m.module_id).split('-')[1] ?? ''
      const pattern = join(args.planDir, `MOD-${suffix}-*.md`)
      if (globPaths(cwd, pattern).length === 0) {
        return [false, `缺 mbd 模块建模任务书: ${String(m.module_id)}`]
      }
    }
    if (args.rteContract && isFile(resolve(cwd, args.rteContract))) {
      const [okExp, reasonExp] = checkScopeExpressibility(args, cwd, onWarn)
      if (!okExp) return [false, `post-plan scope 门未过: ${reasonExp}`]
    }
    return [true, '']
  }

  if (gate === 'model') {
    const planDir = resolve(cwd, args.planDir)
    if (phase === 'pre') {
      if (!isDir(planDir) || globPaths(cwd, join(args.planDir, 'MOD-*-*.md')).length === 0) {
        return [false, `pre-model 缺建模任务书：${args.planDir}`]
      }
      if (!args.rteContract || !isFile(resolve(cwd, args.rteContract))) {
        return [false, `pre-model 缺 rte_contract.json：${args.rteContract}`]
      }
      const [covOk, covReason] = checkRteCoverage(args, cwd)
      if (!covOk) return [false, `pre-model RTE 契约覆盖度未过: ${covReason}`]
      const [expOk, expReason] = checkScopeExpressibility(args, cwd, onWarn)
      if (!expOk) return [false, `pre-model scope 门未过: ${expReason}`]
      if (!args.skipSkillCheck) {
        const [okS, reasonS] = checkSkillLoad(resolve(cwd, args.skillLoad))
        if (!okS) return [false, `pre-model 未过 skill 加载证据门: ${reasonS}`]
      }
      return [true, '']
    }
    const [ok, genMissing] = checkMbdGenerated(
      resolve(cwd, args.archModules),
      resolve(cwd, args.genRoot),
    )
    if (!ok) {
      return [false, `MBD 模型产物缺失: ${pyRepr(genMissing.slice(0, 5).map(item => item.item))}`]
    }
    return [true, '']
  }

  if (gate === 'codegen') {
    const genRoot = resolve(cwd, args.genRoot)
    if (!isDir(genRoot)) return [false, `生成代码根目录缺失：${args.genRoot}`]
    if (phase === 'pre') {
      const [preOk, preReason] = checkGate('model', 'post', args, cwd, onWarn)
      if (!preOk) return [false, `pre-codegen 依赖模型产物未就绪: ${preReason}`]
      const [covOk, covReason] = checkRteCoverage(args, cwd)
      if (!covOk) return [false, `pre-codegen RTE 契约覆盖度未过: ${covReason}`]
      return [true, '']
    }
    const archPath = resolve(cwd, args.archModules)
    const [ok, genMissing] = checkMbdGenerated(archPath, genRoot)
    if (!ok) {
      return [false, `codegen 模型产物缺失: ${pyRepr(genMissing.slice(0, 5).map(item => item.item))}`]
    }
    if (!args.rteContract || !isFile(resolve(cwd, args.rteContract))) {
      return [false, `post-codegen 缺 rte_contract.json：${args.rteContract}`]
    }
    const [covOk, covReason] = checkRteCoverage(args, cwd)
    if (!covOk) return [false, `post-codegen RTE 契约覆盖度未过: ${covReason}`]
    const [expOk, expReason] = checkScopeExpressibility(args, cwd, onWarn)
    if (!expOk) return [false, `post-codegen scope 门未过: ${expReason}`]

    try {
      const rtcPb = loadPortContract(resolve(cwd, args.rteContract))
      const pbFails: string[] = []
      for (const rawModPb of asArray(rtcPb.modules)) {
        if (!isRecord(rawModPb)) continue
        const modPb = rawModPb
        const mnPb = typeof modPb.module === 'string' ? modPb.module : ''
        let modelPb: string | null = null
        const manifestPb = resolve(genRoot, mnPb, 'mbd_codegen_manifest.json')
        if (isFile(manifestPb)) {
          try {
            const parsed: unknown = JSON.parse(readFileSync(manifestPb, 'utf8'))
            if (isRecord(parsed) && typeof parsed.model === 'string') {
              modelPb = parsed.model.endsWith('.slx')
                ? parsed.model.slice(0, -4)
                : parsed.model
            }
          } catch (_error) {
            modelPb = null
          }
        }
        if (!modelPb) {
          pbFails.push(`${mnPb}: 缺 manifest`)
          continue
        }
        const symPb = collectGeneratedSymbols(genRoot, mnPb, modelPb)
        const resPb = adjudicateModule(modPb, genRoot, symPb)
        for (const row of asArray(resPb.fail)) {
          if (!isRecord(row)) continue
          pbFails.push(`${pyStr(row.signal)}(${pyStr(row.verdict)})`)
        }
      }
      if (pbFails.length > 0) {
        return [
          false,
          'post-codegen 符号桥接门未过（storage_class 契约 vs 生成代码形态，'
          + `历史事故 P0 防线）: ${pbFails.slice(0, 4).join('; ')}`,
        ]
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return [false, `post-codegen 符号桥接门: ${message}`]
    }

    try {
      const appSrcRoot = args.appSrcRoot ?? 'project/source/app_src'
      const ewpDirRel = join(appSrcRoot, 'build')
      const ewpPaths = isDir(resolve(cwd, ewpDirRel))
        ? globPaths(cwd, join(ewpDirRel, '*.ewp')).sort()
        : []
      if (ewpPaths.length === 0) {
        return [false, 'post-codegen 构建图覆盖门: 未找到 ewp（禁止静默通过）']
      }
      const unitsBc = loadBuildUnits(ewpPaths.map(item => resolve(cwd, item)))
      if (unitsBc.size === 0) {
        return [false, 'post-codegen 构建图覆盖门: ewp 解析 0 编译单元']
      }
      const missBc: string[] = []
      for (const modBc of mbd) {
        const expMod: JsonRecord = { ...modBc }
        if (!('module' in expMod)) expMod.module = modBc.module_name || ''
        for (const entry of expectedUnits(expMod, 'mbd_wrapper', cwd)) {
          const separator = entry.indexOf(':')
          const kind = separator < 0 ? entry : entry.slice(0, separator)
          const path = separator < 0 ? '' : entry.slice(separator + 1)
          const segments = path.replace(/\\/g, '/').toLowerCase().split('/')
            .filter(seg => seg.length > 0 && seg !== '..' && seg !== '.')
          const t2 = segments.length >= 2 ? segments.slice(-2).join('/') : path.toLowerCase()
          const t1 = segments.length > 0 ? segments[segments.length - 1] ?? path.toLowerCase() : path.toLowerCase()
          let hit = false
          for (const unit of unitsBc) {
            if (unit.endsWith(t2) || unit.endsWith(t1)) {
              hit = true
              break
            }
          }
          if (!hit) {
            missBc.push(`${String(modBc.module_id)}:${kind}:${path}`)
          }
        }
      }
      if (missBc.length > 0) {
        return [
          false,
          'post-codegen 构建图覆盖门未过（P1 防线，编译清单缺员）: '
          + missBc.slice(0, 4).join('; '),
        ]
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return [false, `post-codegen 构建图覆盖门: ${message}`]
    }

    if (!args.rteFile || !isFile(resolve(cwd, args.rteFile))) {
      return [false, `post-codegen 缺 ASW_RTE.h：${args.rteFile}`]
    }
    const [rteOk, missing] = checkRteContract(
      resolve(cwd, args.rteContract),
      resolve(cwd, args.rteFile),
    )
    if (!rteOk) {
      return [false, `RTE 契约不一致: ${pyRepr(missing.slice(0, 5).map(item => item.item))}`]
    }

    const rteDir = dirname(resolve(cwd, args.rteFile))
    const mbdWrapperRoot = resolve(rteDir, '..', 'mbd_wrapper')
    const wmissing: string[] = []
    for (const m of mbd) {
      const mn = String(m.module_name)
      const gdir = resolve(genRoot, mn)
      const manifest = loadCodegenManifest(gdir)
      const wrapperC = manifest !== null && typeof manifest.wrapper_c === 'string'
        ? manifest.wrapper_c
        : null
      let wpath: string | null = null
      if (wrapperC) {
        for (const candidate of [
          resolve(mbdWrapperRoot, wrapperC),
          resolve(gdir, wrapperC),
          resolve(cwd, wrapperC),
        ]) {
          try {
            if (isFile(candidate)) {
              wpath = candidate
              break
            }
          } catch (_error) {
            continue
          }
        }
      }
      if (!wpath) {
        wmissing.push(
          `${String(m.module_id)}:wrapper 缺失/未在 manifest 声明（${pyStr(wrapperC)}）`,
        )
      }
      const adapter = join(rteDir, `${mn}_rte_adapter.c`)
      if (!isFile(adapter)) {
        wmissing.push(`${String(m.module_id)}:adapter 缺失 ${mn}_rte_adapter.c`)
      }
      if (!isFile(join(rteDir, 'ASW_RTE.c'))) {
        wmissing.push(`${String(m.module_id)}:ASW_RTE.c 缺失`)
      }
    }
    if (wmissing.length > 0) {
      return [false, `codegen 集成产物缺失: ${pyRepr(wmissing)}`]
    }
    return [true, '']
  }

  if (gate === 'layout') {
    const [preOk, preReason] = checkGate('codegen', 'post', args, cwd, onWarn)
    if (!preOk) return [false, `pre-layout 依赖 codegen 产物未就绪: ${preReason}`]
    const genRoot = resolve(cwd, args.genRoot)
    const missing: string[] = []
    for (const m of mbd) {
      const mn = String(m.module_name)
      const gdir = resolve(genRoot, mn)
      const manifest = loadCodegenManifest(gdir)
      const model = manifest !== null && typeof manifest.model === 'string' ? manifest.model : ''
      const modelStem = model.endsWith('.slx') ? model.slice(0, -4) : (model || mn)
      const wsName = `${modelStem}_layout_optimizer`
      const ws = join(gdir, wsName)
      if (!isDir(ws)) {
        missing.push(
          `${String(m.module_id)}:${mn} 工作台未建（${wsName}/，先跑 init_workspace 或落 SKIPPED/FAILED 登记）`,
        )
        continue
      }
      if (isFile(join(ws, 'SKIPPED')) || isFile(join(ws, 'FAILED'))) continue
      if (phase === 'pre') {
        if (!isFile(join(ws, 'temp', `${modelStem}_baseline.slx`))) {
          missing.push(
            `${String(m.module_id)}:${mn} 工作台缺 baseline 快照（temp/${modelStem}_baseline.slx）`,
          )
        }
        continue
      }
      if (!isFile(join(ws, `${modelStem}_layout.slx`))) {
        missing.push(`${String(m.module_id)}:${mn} 缺 ${modelStem}_layout.slx（post-layout 产物）`)
      }
      if (!isFile(join(ws, 'temp', 'exec_log.md'))) {
        missing.push(
          `${String(m.module_id)}:${mn} 缺 temp/exec_log.md 留痕（断点续跑与审计唯一依据）`,
        )
      }
    }
    if (missing.length > 0) {
      const label = phase === 'pre' ? 'pre-layout 工作台未就绪' : 'post-layout 布局产物缺失'
      return [false, `${label}: ${pyRepr(missing.slice(0, 4))}`]
    }
    return [true, '']
  }
  return [false, `未知 gate/phase: ${gate}/${phase}`]
}

/** Model-facing description of the MBD sub-flow gate. */
export const description = 'Gate MBD sub-flow stages (plan/model/codegen/layout) before or after each stage '
  + 'with fail-closed checks for RTE contracts, scope expressibility, and assets.'

/** Operation parameters mirroring the original `mbd_gate.py` CLI flags. */
export const parameters = {
  gate: {
    type: 'string',
    required: true,
    enum: ['plan', 'model', 'codegen', 'layout'],
    description: 'Gate stage name.',
  },
  phase: {
    type: 'string',
    enum: ['pre', 'post'],
    description: 'pre checks stage entry; post checks stage products (default post).',
  },
  archModules: {
    type: 'string',
    required: true,
    description: '.arch_modules.json path.',
  },
  planDir: {
    type: 'string',
    description: 'Modeling task-book directory (default project/tasks/mbd-dev/plan).',
  },
  genRoot: {
    type: 'string',
    description: 'Generated code root (default project/source/app_src/mbd_gen).',
  },
  rteContract: {
    type: 'string',
    description: 'rte_contract.json path (default project/tasks/mbd-dev/.spawn/rte_contract.json).',
  },
  rteFile: {
    type: 'string',
    description: 'ASW_RTE.h path (default project/source/app_src/rte/ASW_RTE.h).',
  },
  swIfDir: {
    type: 'string',
    description: 'SW-IF directory (default project/specs/sw-arch/sw-if).',
  },
  skillLoad: {
    type: 'string',
    description: 'Skill load evidence file (default project/tasks/mbd-dev/.spawn/skill-load.json).',
  },
  scopeRules: {
    type: 'string',
    description: 'Scope expressibility rules YAML (default project/config/mbd-scope-rules.yaml).',
  },
  skipSkillCheck: {
    type: 'boolean',
    description: 'Skip the pre-model skill load evidence gate.',
  },
  repoRoot: {
    type: 'string',
    description: 'Repository root for asset existence resolution (default .).',
  },
  json: {
    type: 'boolean',
    description: 'Emit JSON output.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the MBD sub-flow gate CLI.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and gate result.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  ensureUtf8Stdio()
  const repoRoot = resolve(ctx.cwd, args.repoRoot ?? '.')
  const gate = args.gate
  const phase = args.phase ?? 'post'
  const checkArgs: GateCheckArgs = {
    archModules: args.archModules,
    planDir: args.planDir ?? `${PROJECT_ROOT}/tasks/mbd-dev/plan`,
    genRoot: args.genRoot ?? `${PROJECT_ROOT}/source/app_src/mbd_gen`,
    rteContract: args.rteContract ?? `${PROJECT_ROOT}/tasks/mbd-dev/.spawn/rte_contract.json`,
    rteFile: args.rteFile ?? `${PROJECT_ROOT}/source/app_src/rte/ASW_RTE.h`,
    swIfDir: args.swIfDir ?? 'project/specs/sw-arch/sw-if',
    skillLoad: args.skillLoad ?? `${PROJECT_ROOT}/tasks/mbd-dev/.spawn/skill-load.json`,
    scopeRules: args.scopeRules ?? `${PROJECT_ROOT}/config/mbd-scope-rules.yaml`,
    skipSkillCheck: args.skipSkillCheck ?? false,
    repoRoot,
    appSrcRoot: 'project/source/app_src',
  }
  const warnings: string[] = []
  const onWarn = (line: string): void => {
    warnings.push(line)
  }
  let ok: boolean
  let reason: string
  try {
    [ok, reason] = checkGate(gate, phase, checkArgs, ctx.cwd, onWarn)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (args.json) {
      const payload = { ok: false, gate, phase, errors: [message], reason: message }
      return { exitCode: 2, output: printJson(payload), data: payload }
    }
    const lines = [...warnings, `[mbd_gate] BLOCK 阶段「${gate}/${phase}」: ${message}`]
    return { exitCode: 2, output: lines.join('\n'), data: { ok: false, gate, phase, reason: message } }
  }
  if (args.json) {
    const arch = readJsonOrNull(resolve(ctx.cwd, args.archModules))
    let assets: { checked_stages: unknown[]; present: unknown[]; planned: unknown[]; missing: unknown[] } = {
      checked_stages: [],
      present: [],
      planned: [],
      missing: [],
    }
    if (isRecord(arch) && ok) {
      try {
        const profile = gate === 'model' ? 'model-post' : gate === 'codegen' ? 'codegen-post' : 'plan-post'
        const full = validateArchAssets(arch, repoRoot, profile)
        assets = {
          checked_stages: full.checked_stages,
          present: full.present,
          planned: full.planned,
          missing: full.missing,
        }
      } catch (_error) {
        assets = { checked_stages: [], present: [], planned: [], missing: [] }
      }
    }
    const payload = {
      schema: 'yxspec.mbd-gate/v1',
      ok,
      rc: ok ? 0 : 2,
      gate,
      phase,
      repo_root: resolve(repoRoot),
      checked_stages: assets.checked_stages,
      present: assets.present,
      planned: assets.planned,
      missing: assets.missing,
      errors: ok ? [] : [reason],
      reason: ok ? '' : reason,
    }
    return { exitCode: ok ? 0 : 2, output: printJson(payload), data: payload }
  }
  if (!ok) {
    const lines = [...warnings, cliEmit(`[mbd_gate] BLOCK 阶段「${gate}/${phase}」${reason}`).trimEnd()]
    return { exitCode: 2, output: lines.join('\n'), data: { ok, gate, phase, reason } }
  }
  return { exitCode: 0, output: warnings.join('\n'), data: { ok, gate, phase, reason } }
}
