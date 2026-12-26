/**
 * Unified fail-closed architecture loader and staged asset validator shared by
 * the MBD/C mixed-flow scripts.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/mbd-dev/mbd-arch
 */

import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  asArray,
  cliEmit,
  ensureUtf8Stdio,
  isDir,
  isFile,
  isRecord,
  listDir,
  printJson,
  pyRepr,
} from './cli-io.ts'
import type { JsonRecord } from './cli-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Legal `module.mode` values. */
export const LEGAL_MODULE_MODES: readonly string[] = ['c', 'mbd']
/** Legacy `module.mode` values accepted only by explicit migration. */
export const LEGACY_MODULE_MODES: readonly string[] = ['ai']
/** Legal project-level `implementation.mode` values. */
export const LEGAL_IMPL_MODES: readonly string[] = ['c', 'mbd', 'hybrid']
/** Legal slice types. */
export const LEGAL_SLICE_TYPES: readonly string[] = [
  'mbd_model',
  'c_wrapper',
  'c_scheduler',
  'integration',
  'verification',
]
/** Slice types required for every MBD module. */
export const MBD_REQUIRED_SLICE_TYPES: readonly string[] = [
  'mbd_model',
  'c_wrapper',
  'integration',
  'verification',
]
/** Ordered pipeline stages. */
export const STAGE_ORDER: readonly string[] = [
  'plan',
  'model',
  'codegen',
  'wrapper',
  'integration',
  'verification',
]
/** Legal `stage_status` values. */
export const LEGAL_STAGE_STATUS: readonly string[] = ['required', 'planned']

/** One stage-profile definition. */
export interface ProfileDefinition {
  /** Stages that must exist for the profile. */
  must_present: readonly string[]
  /** Downstream stages allowed to be planned. */
  planned_ok: readonly string[]
}

/** Stage profile definitions. */
export const PROFILES: Readonly<Record<string, ProfileDefinition>> = {
  'plan-post': {
    must_present: ['plan'],
    planned_ok: ['model', 'codegen', 'wrapper', 'integration', 'verification'],
  },
  'model-post': {
    must_present: ['plan', 'model'],
    planned_ok: ['codegen', 'wrapper', 'integration', 'verification'],
  },
  'codegen-post': {
    must_present: ['plan', 'model', 'codegen', 'wrapper', 'integration'],
    planned_ok: ['verification'],
  },
  'verify-post': {
    must_present: ['plan', 'model', 'codegen', 'wrapper', 'integration', 'verification'],
    planned_ok: [],
  },
  'build-ready': {
    must_present: ['plan', 'model', 'codegen', 'wrapper', 'integration'],
    planned_ok: ['verification'],
  },
}

/** Default stage profile. */
export const DEFAULT_PROFILE = 'codegen-post'

/** Architecture data validation failure. */
export class ArchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ArchError'
  }
}

/** Path escape or illegal path failure with a stable code in the message. */
export class PathSandboxError extends ArchError {
  constructor(message: string) {
    super(message)
    this.name = 'PathSandboxError'
  }
}

/** Result of {@link validateArchAssets}. */
export interface ArchAssetsResult {
  ok: boolean
  profile: string
  checked_stages: string[]
  present: string[]
  planned: string[]
  missing: string[]
  present_but_planned: string[]
  errors: string[]
  repo_root: string
}

/** Options accepted by {@link loadArchModules}. */
export interface LoadArchOptions {
  require_mbd_slices?: boolean
  allow_legacy?: boolean
  /** Receives migration warnings that the original script wrote to stderr. */
  onWarning?: (message: string) => void
}

/** Options accepted by {@link repoPath}. */
export interface RepoPathOptions {
  must_exist?: boolean
  file_or_dir?: boolean
}

/**
 * Canonicalize a repository root to an absolute directory path.
 * @param root - optional root path.
 * @param cwd - fallback base directory.
 * @returns absolute existing directory.
 */
export function resolveRepoRoot(root?: string | null, cwd?: string): string {
  const base = resolve(cwd ?? '.', root && root.length > 0 ? root : '.')
  if (!isDir(base)) {
    throw new ArchError(`repo_root 不存在或不可达: ${pyRepr(root ?? null)}（resolve 后 ${base}）`)
  }
  return base
}

/**
 * Resolve a candidate path inside a repository sandbox.
 * @param repoRoot - repository root.
 * @param rel - candidate repository-relative path.
 * @param options - existence requirements.
 * @returns `[ok, normalizedRelOrErrorCode]`.
 */
export function repoPath(
  repoRoot: string,
  rel: unknown,
  options: RepoPathOptions = {},
): [boolean, string] {
  if (typeof rel !== 'string' || rel.length === 0) return [false, 'ASSET_MISSING']
  if (rel.includes('\x00')) return [false, 'NUL_BYTE']
  if (rel.includes('*') || rel.includes('?')) return [false, 'WILDCARD']
  if (/^[A-Za-z]:/.test(rel)) {
    return [false, /^[A-Za-z]:[\\/]/.test(rel) ? 'ABSOLUTE_PATH' : 'DRIVE_RELATIVE_PATH']
  }
  if (/^\\\\/.test(rel)) return [false, 'UNC_PATH']
  if (/^[\\/]/.test(rel)) return [false, 'ABSOLUTE_PATH']
  const base = resolve(repoRoot)
  const joined = resolve(base, rel)
  if (!(joined === base || joined.startsWith(base + sep))) return [false, 'PATH_ESCAPE']
  let realJoined = joined
  try {
    realJoined = realpathSync(joined)
  } catch (_error) {
    realJoined = joined
  }
  let realBase = base
  try {
    realBase = realpathSync(base)
  } catch (_error) {
    realBase = base
  }
  if (!(realJoined === realBase || realJoined.startsWith(realBase + sep))) {
    return [false, 'SYMLINK_ESCAPE']
  }
  const fileOrDir = options.file_or_dir ?? true
  if (options.must_exist === true && !(isFile(joined) || (fileOrDir && isDir(joined)))) {
    return [false, 'ASSET_MISSING']
  }
  return [true, relative(base, joined).split(sep).join('/')]
}

/** Read and validate the root architecture JSON object. */
function readArchJson(path: string): JsonRecord {
  if (!path || !isFile(path)) throw new ArchError(`.arch_modules.json 文件不存在：${path}`)
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new ArchError(`.arch_modules.json 损坏/非法 JSON：${path}（${detail}）`)
  }
  if (!isRecord(parsed)) throw new ArchError(`.arch_modules.json 根节点必须是对象：${path}`)
  return parsed
}

/**
 * Normalize a module mode value.
 * @param mId - module id for diagnostics.
 * @param raw - raw mode value.
 * @param options - legacy migration switch.
 * @returns normalized `c` or `mbd`.
 */
export function normalizeMode(mId: unknown, raw: unknown, options: { allow_legacy?: boolean } = {}): string {
  const allowLegacy = options.allow_legacy ?? false
  if (raw === null || raw === undefined) {
    if (allowLegacy) return 'c'
    throw new ArchError(
      `module ${String(mId)} 缺 mode（正式 schema 必须显式声明 c|mbd；旧数据请显式执行 migration）`,
    )
  }
  if (typeof raw !== 'string') {
    throw new ArchError(`module ${String(mId)} 的 mode 非法（非字符串）：${pyRepr(raw)}`)
  }
  if (raw === 'ai') {
    if (allowLegacy) return 'c'
    throw new ArchError(
      `module ${String(mId)} 的 mode=ai 为旧值（正式 schema 只允许 c/mbd；旧数据请显式执行 migration）`,
    )
  }
  if (!LEGAL_MODULE_MODES.includes(raw)) {
    throw new ArchError(`module ${String(mId)} 的 mode 非法: ${pyRepr(raw)}（合法: c/mbd）`)
  }
  return raw
}

/** Validate slice integrity for MBD modules. */
function validateSlicesForMbd(modules: JsonRecord[], slices: unknown): string[] {
  const errs: string[] = []
  const mbdMids = new Set<string>()
  for (const module of modules) {
    if (module.mode === 'mbd' && typeof module.module_id === 'string') mbdMids.add(module.module_id)
  }
  if (mbdMids.size === 0) return errs
  const seen = new Set<unknown>()
  const sliceList = Array.isArray(slices) ? slices : []
  for (const rawSlice of sliceList) {
    if (!isRecord(rawSlice)) {
      errs.push('slices 项必须为对象')
      continue
    }
    const sid = rawSlice.id ?? ''
    if (seen.has(sid)) errs.push(`slice id 重复: ${String(sid)}`)
    seen.add(sid)
    const stype = rawSlice.type
    if (stype && !(typeof stype === 'string' && LEGAL_SLICE_TYPES.includes(stype))) {
      errs.push(`slice ${String(sid)} 非法 type: ${pyRepr(stype)}（合法: ${JSON.stringify(LEGAL_SLICE_TYPES)}）`)
    }
  }
  for (const mid of [...mbdMids].sort()) {
    const typesForMod = new Set<unknown>()
    for (const rawSlice of sliceList) {
      if (isRecord(rawSlice) && rawSlice.module_id === mid) typesForMod.add(rawSlice.type)
    }
    const missing = MBD_REQUIRED_SLICE_TYPES.filter(t => !typesForMod.has(t))
    if (missing.length > 0) {
      errs.push(`MBD 模块 ${mid} 缺必备 slice，无法完整 RTE 闭环: ${pyRepr(missing)}`)
    }
  }
  return errs
}

/** Validate project-level implementation mode against module modes. */
function validateImplConsistency(
  d: JsonRecord,
  allowLegacy: boolean,
  onWarning?: (message: string) => void,
): void {
  let modsRaw = d.modules
  if (isRecord(modsRaw)) modsRaw = Object.values(modsRaw)
  if (!Array.isArray(modsRaw) || modsRaw.length === 0) return
  const kinds = new Set<string>()
  for (const rawModule of modsRaw) {
    if (!isRecord(rawModule)) continue
    const mid = rawModule.module_id || '?'
    kinds.add(normalizeMode(mid, rawModule.mode, { allow_legacy: allowLegacy }))
  }
  const hasC = kinds.has('c')
  const hasMbd = kinds.has('mbd')
  const derived = hasC && hasMbd ? 'hybrid' : hasMbd ? 'mbd' : 'c'
  const impl = d.implementation
  const formal = isRecord(impl) && typeof impl.mode === 'string' && impl.mode.length > 0
    ? impl.mode
    : null
  if (formal !== null) {
    if (!LEGAL_IMPL_MODES.includes(formal)) {
      throw new ArchError(`implementation.mode 非法: ${pyRepr(formal)}（合法: ${JSON.stringify(LEGAL_IMPL_MODES)}）`)
    }
    if (formal !== derived) {
      throw new ArchError(
        `implementation.mode=${pyRepr(formal)} 与模块清单不一致（应为 ${pyRepr(derived)}，`
        + '依据 module.mode 清单推导）。修正 implementation.mode 或模块 mode，禁止不一致混流。',
      )
    }
    return
  }
  const legacy = d.implementation_mode
  if (typeof legacy === 'string' && LEGAL_IMPL_MODES.includes(legacy)) {
    if (legacy !== derived) {
      throw new ArchError(`legacy implementation_mode=${pyRepr(legacy)} 与模块清单不一致（应为 ${pyRepr(derived)}）`)
    }
    const archName = typeof d.arch_file === 'string' && d.arch_file.length > 0 ? d.arch_file : 'arch'
    onWarning?.(
      `[mbd_arch] MIGRATE-WARN: ${archName} 缺正式 implementation.mode，仅存在 legacy `
      + `implementation_mode=${pyRepr(legacy)}——请迁移为 implementation={'mode': ...}（本字段将弃用）`,
    )
    return
  }
  if (legacy !== null && legacy !== undefined) {
    throw new ArchError(`legacy implementation_mode 非法: ${pyRepr(legacy)}（合法: ${JSON.stringify(LEGAL_IMPL_MODES)}）`)
  }
}

/**
 * Load and validate `.arch_modules.json`, returning normalized modules.
 * @param path - architecture modules JSON path.
 * @param options - slice-check and legacy-mode switches.
 * @returns normalized module records.
 */
export function loadArchModules(path: string, options: LoadArchOptions = {}): JsonRecord[] {
  const requireSlices = options.require_mbd_slices ?? true
  const allowLegacy = options.allow_legacy ?? false
  const d = readArchJson(path)
  let modsRaw = d.modules
  if (isRecord(modsRaw)) modsRaw = Object.values(modsRaw)
  if (!Array.isArray(modsRaw) || modsRaw.length === 0) {
    throw new ArchError(`.arch_modules.json modules 缺失或为空：${path}`)
  }
  validateImplConsistency(d, allowLegacy, options.onWarning)
  const modules: JsonRecord[] = []
  for (const rawModule of modsRaw) {
    if (!isRecord(rawModule)) throw new ArchError(`module 项必须为对象：${path}`)
    const mid = rawModule.module_id
    if (!mid) throw new ArchError(`module 缺 module_id：${path}`)
    if (!rawModule.module_name) throw new ArchError(`module ${String(mid)} 缺 module_name`)
    const norm: JsonRecord = { ...rawModule }
    norm.mode = normalizeMode(mid, rawModule.mode, { allow_legacy: allowLegacy })
    norm.module_source = norm.mode
    modules.push(norm)
  }
  if (requireSlices) {
    const errs = validateSlicesForMbd(modules, d.slices)
    if (errs.length > 0) throw new ArchError(errs.slice(0, 5).join('; '))
  }
  return modules
}

/**
 * Derive the project-level implementation mode from module modes.
 * @param archOrRaw - architecture JSON object.
 * @returns `c`, `mbd`, or `hybrid`.
 */
export function deriveImplementationMode(archOrRaw: unknown): string {
  if (!isRecord(archOrRaw)) throw new ArchError('implementation.mode 推导失败：arch 必须为对象')
  const impl = archOrRaw.implementation
  const formal = isRecord(impl) && typeof impl.mode === 'string' && impl.mode.length > 0 ? impl.mode : null
  if (formal !== null) {
    if (!LEGAL_IMPL_MODES.includes(formal)) {
      throw new ArchError(`implementation.mode 非法: ${pyRepr(formal)}（合法: ${JSON.stringify(LEGAL_IMPL_MODES)}）`)
    }
    return formal
  }
  const legacy = archOrRaw.implementation_mode
  if (typeof legacy === 'string' && LEGAL_IMPL_MODES.includes(legacy)) return legacy
  let modsRaw = archOrRaw.modules
  if (isRecord(modsRaw)) modsRaw = Object.values(modsRaw)
  if (!Array.isArray(modsRaw) || modsRaw.length === 0) {
    throw new ArchError('implementation.mode 无法推导：modules 缺失或为空')
  }
  const kinds = new Set<string>()
  for (const rawModule of modsRaw) {
    if (!isRecord(rawModule)) continue
    const mid = rawModule.module_id || '?'
    const raw = rawModule.mode || rawModule.module_source
    kinds.add(normalizeMode(mid, raw))
  }
  const hasC = kinds.has('c')
  const hasMbd = kinds.has('mbd')
  if (hasC && hasMbd) return 'hybrid'
  if (hasC) return 'c'
  if (hasMbd) return 'mbd'
  throw new ArchError('implementation.mode 无法推导：无任何模块')
}

/**
 * Filter modules whose normalized mode is `mbd`.
 * @param archOrRaw - normalized modules.
 * @returns MBD module records.
 */
export function getMbdModules(archOrRaw: unknown): JsonRecord[] {
  return asArray(archOrRaw).filter(
    (module): module is JsonRecord => isRecord(module) && module.mode === 'mbd',
  )
}

/**
 * Check whether all modules are pure C.
 * @param modulesRaw - raw module collection.
 * @param options - legacy migration switch.
 * @returns `[isPureC, reason]`.
 */
export function checkPureCOnly(
  modulesRaw: unknown,
  options: { allow_legacy?: boolean } = {},
): [boolean, string] {
  const allowLegacy = options.allow_legacy ?? false
  const kinds = new Set<string>()
  for (const rawModule of asArray(modulesRaw)) {
    if (!isRecord(rawModule)) continue
    const mid = rawModule.module_id || '?'
    kinds.add(normalizeMode(
      mid,
      rawModule.mode || rawModule.module_source,
      { allow_legacy: allowLegacy },
    ))
  }
  if (kinds.has('mbd')) return [false, '存在 mbd 模块']
  return [true, '']
}

/** Validate planned metadata for one slice/stage. */
function plannedMetaErrors(s: JsonRecord, stage: string): string[] {
  const errs: string[] = []
  const ss = s.stage_status
  if (ss !== null && ss !== undefined && !isRecord(ss)) {
    errs.push(`slice ${String(s.id)} stage_status 必须为对象`)
    return errs
  }
  if (isRecord(ss) && stage in ss) {
    const st = ss[stage]
    if (!(typeof st === 'string' && LEGAL_STAGE_STATUS.includes(st))) {
      errs.push(
        `slice ${String(s.id)} stage_status.${stage}=${pyRepr(st)} 非法`
        + `（合法: ${JSON.stringify(LEGAL_STAGE_STATUS)}）`,
      )
    }
  }
  const reason = s.planned_reason ?? {}
  if (!isRecord(reason) || !reason[stage]) {
    errs.push(
      `slice ${String(s.id)} planned 但 planned_reason.${stage} 为空`
      + '（planned 必须说明为什么仍未交付）',
    )
  }
  const evid = s.planned_evidence
  if (!Array.isArray(evid) || evid.length === 0) {
    errs.push(`slice ${String(s.id)} planned 但 planned_evidence 为空（必须引用计划/任务书/issue 文件）`)
  }
  return errs
}

/** Whether evidence references contain the module id and stage. */
function evidenceHasStageRef(evidPaths: unknown[], s: JsonRecord, stage: string, repoRoot: string): boolean {
  const mid = typeof s.module_id === 'string' ? s.module_id : ''
  for (const rel of evidPaths) {
    const [ok, norm] = repoPath(repoRoot, rel, { must_exist: true })
    if (!ok) continue
    const full = resolve(repoRoot, norm.split('/').join(sep))
    let text: string
    try {
      text = readFileSync(full, 'utf8').slice(0, 4096)
    } catch (_error) {
      continue
    }
    if (text.includes(mid) && text.includes(stage)) return true
  }
  return false
}

/**
 * Validate staged assets under one profile.
 * @param arch - architecture JSON object.
 * @param repoRoot - repository root.
 * @param profile - stage profile name.
 * @returns validation result with sorted present/planned/missing lists.
 */
export function validateArchAssets(
  arch: JsonRecord,
  repoRoot = '.',
  profile = DEFAULT_PROFILE,
): ArchAssetsResult {
  const base = resolveRepoRoot(repoRoot)
  if (!(profile in PROFILES)) {
    throw new ArchError(`未知 profile: ${pyRepr(profile)}（合法: ${JSON.stringify(Object.keys(PROFILES).sort())}）`)
  }
  const pdef = PROFILES[profile]
  if (pdef === undefined) throw new ArchError(`未知 profile: ${pyRepr(profile)}`)
  const errs: string[] = []
  const present: string[] = []
  const planned: string[] = []
  const missing: string[] = []
  const presentButPlanned: string[] = []
  const checked: string[] = []

  const slices = arch.slices
  if (!Array.isArray(slices) || slices.length === 0) {
    return {
      ok: false,
      profile,
      checked_stages: [],
      present: [],
      planned: [],
      missing: [],
      present_but_planned: [],
      errors: ['slices 缺失或为空（追溯断链）'],
      repo_root: base,
    }
  }
  for (const rawSlice of slices) {
    if (!isRecord(rawSlice)) {
      errs.push('slices 项必须为对象')
      continue
    }
    const s = rawSlice
    const sid = s.id || '?'
    const tree = s.asset_tree
    if (!isRecord(tree)) {
      errs.push(`slice ${String(sid)}: asset_tree 必须为 dict`)
      continue
    }
    let ss: JsonRecord = {}
    if (s.stage_status !== null && s.stage_status !== undefined) {
      if (!isRecord(s.stage_status)) {
        errs.push(`slice ${String(sid)}: stage_status 必须为对象`)
      } else {
        ss = s.stage_status
      }
    }
    for (const [st, v] of Object.entries(ss)) {
      if (!STAGE_ORDER.includes(st)) {
        errs.push(`slice ${String(sid)}: stage_status 含未知 stage ${pyRepr(st)}`)
      } else if (!(typeof v === 'string' && LEGAL_STAGE_STATUS.includes(v))) {
        errs.push(
          `slice ${String(sid)}: stage_status.${st}=${pyRepr(v)} 非法`
          + `（合法: ${JSON.stringify(LEGAL_STAGE_STATUS)}）`,
        )
      }
    }
    for (const stage of STAGE_ORDER) {
      const rel = tree[stage]
      if (typeof rel !== 'string' || rel.length === 0) continue
      checked.push(`${String(sid)}:${stage}`)
      const [ok, norm] = repoPath(base, rel)
      if (!ok) {
        errs.push(`slice ${String(sid)}: asset_tree.${stage} 非法路径 ${pyRepr(rel)} → ${norm}`)
        continue
      }
      const full = resolve(base, norm.split('/').join(sep))
      const exists = isFile(full) || isDir(full)
      if (pdef.must_present.includes(stage)) {
        if (!exists) {
          missing.push(`${String(sid)}:${stage}（${norm}）`)
          errs.push(`slice ${String(sid)}: asset_tree.${stage} 指向不存在: ${norm}`)
        } else {
          present.push(`${String(sid)}:${stage}`)
        }
        continue
      }
      if (!pdef.planned_ok.includes(stage)) {
        errs.push(
          `slice ${String(sid)}: stage ${stage} 不在 profile ${profile} 范围`
          + `（must=${pyRepr(pdef.must_present)} planned=${pyRepr(pdef.planned_ok)}）`,
        )
        continue
      }
      if (exists) {
        if (ss[stage] === 'planned') {
          presentButPlanned.push(`${String(sid)}:${stage}（${norm}）`)
          errs.push(...plannedMetaErrors(s, stage))
        } else {
          present.push(`${String(sid)}:${stage}`)
        }
        continue
      }
      if (ss[stage] === 'planned') {
        planned.push(`${String(sid)}:${stage}`)
        errs.push(...plannedMetaErrors(s, stage))
        const evid = Array.isArray(s.planned_evidence) ? s.planned_evidence : []
        if (!evidenceHasStageRef(evid, s, stage, base)) {
          errs.push(
            `slice ${String(sid)}: planned_evidence 无匹配 module_id/stage 引用: `
            + pyRepr(evid.slice(0, 2)),
          )
        }
      } else {
        missing.push(`${String(sid)}:${stage}（${norm}）`)
        errs.push(`slice ${String(sid)}: asset_tree.${stage} 指向不存在且未声明 planned: ${norm}`)
      }
    }
  }
  const uniqSorted = (items: string[]): string[] => [...new Set(items)].sort()
  return {
    ok: errs.length === 0,
    profile,
    checked_stages: uniqSorted(checked),
    present: uniqSorted(present),
    planned: uniqSorted(planned),
    missing: uniqSorted(missing),
    present_but_planned: uniqSorted(presentButPlanned),
    errors: errs,
    repo_root: base,
  }
}

/**
 * Whether a slice stage is declared `planned`.
 * @param s - slice record.
 * @param stage - stage name.
 * @returns true when planned.
 */
export function isStagePlanned(s: JsonRecord, stage: string): boolean {
  return isRecord(s.stage_status) && s.stage_status[stage] === 'planned'
}

/**
 * Compute a file's SHA-256 hex digest, or an empty string when unreadable.
 * @param path - file path.
 * @returns lowercase hex digest or `''`.
 */
export function sha256File(path: string): string {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex')
  } catch (_error) {
    return ''
  }
}

/** Resolve the current coding batch token by scanning batch directories. */
function currentBatch(root: string): string {
  const tasks = resolve(root, 'project', 'tasks')
  let maxSeq = 0
  let maxDate = ''
  for (const name of listDir(tasks)) {
    if (!isDir(join(tasks, name))) continue
    const match = /^coding-(\d{8})-(\d{3})$/.exec(name)
    if (match === null) continue
    const seq = Number.parseInt(match[2] ?? '0', 10)
    if (seq > maxSeq) {
      maxSeq = seq
      maxDate = match[1] ?? ''
    }
  }
  if (maxSeq === 0) return ''
  return `${maxDate}-${String(maxSeq).padStart(3, '0')}`
}

/**
 * Resolve the `.arch_modules.json` path using batch layout then legacy layout.
 * @param root - repository root.
 * @param explicit - explicit path override.
 * @returns `[path, error]`.
 */
export function resolveArchModules(root: string, explicit?: string | null): [string, string] {
  const rootp = resolve(root)
  if (explicit) {
    const candidate = isAbsolute(explicit) ? explicit : join(rootp, explicit)
    const normalized = resolve(candidate)
    if (isFile(normalized)) return [normalized, '']
    return ['', `指定的 --arch-modules 不存在: ${explicit}`]
  }
  const tried: string[] = []
  const batch = currentBatch(rootp)
  const candidates: string[] = []
  if (batch) candidates.push(`project/tasks/coding-${batch}/plan/.arch_modules.json`)
  candidates.push('project/tasks/coding-plan/.arch_modules.json')
  for (const rel of candidates) {
    const candidate = resolve(rootp, rel)
    tried.push(candidate)
    if (isFile(candidate)) return [candidate, '']
  }
  return ['', `未找到 .arch_modules.json，已尝试: ${tried.join('; ')}（请用 --arch-modules 显式指定）`]
}

/**
 * Resolve the MIL runner (`mil_run.m`) path.
 * @param root - repository root.
 * @returns `[path, error]`.
 */
export function resolveMilRunner(root: string): [string, string] {
  const rootp = resolve(root)
  const rels = ['yxspec/tools/matlab/mil_run.m', 'project/tools/matlab/mil_run.m']
  for (const rel of rels) {
    const candidate = resolve(rootp, rel)
    if (isFile(candidate)) return [candidate, '']
  }
  const tried = rels.map(rel => resolve(rootp, rel))
  return ['', `未找到 mil_run.m，已尝试: ${tried.join('; ')}`]
}

/** Evidence filename and kind mapping for MIL/SIL/ERT results. */
export const EVIDENCE_MODE_MAP: Readonly<Record<string, { suffix: string; kind: string }>> = {
  mil: { suffix: '-mil-result.json', kind: 'mil' },
  SIL: { suffix: '-sil-result.json', kind: 'sil' },
  ERT: { suffix: '-ert-codegen-result.json', kind: 'ert' },
}

/** Resolve one evidence mode's spec or throw. */
function evidenceSpec(mode: string): { suffix: string; kind: string } {
  const spec = EVIDENCE_MODE_MAP[mode]
  if (spec === undefined) {
    throw new ArchError(`未知 MIL 模式 ${pyRepr(mode)}（合法: ${pyRepr(Object.keys(EVIDENCE_MODE_MAP).sort())}）`)
  }
  return spec
}

/**
 * Build the MIL/SIL/ERT result filename for a model.
 * @param modelName - model name.
 * @param mode - `mil`, `SIL`, or `ERT`.
 * @returns evidence filename.
 */
export function evidenceFilename(modelName: string, mode: string): string {
  return `${modelName}${evidenceSpec(mode).suffix}`
}

/**
 * Return the evidence `kind` value for a mode.
 * @param mode - `mil`, `SIL`, or `ERT`.
 * @returns lowercase kind.
 */
export function evidenceKind(mode: string): string {
  return evidenceSpec(mode).kind
}

/**
 * Compute a UTF-8 text SHA-256 digest.
 * @param text - text to hash.
 * @returns lowercase hex digest.
 */
export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Model-facing description of the architecture helper CLI. */
export const description = 'Load and validate .arch_modules.json, report implementation mode and MBD modules, '
  + 'check pure-C status, or validate staged slice assets.'

/** Operation parameters mirroring the original `mbd_arch.py` CLI flags. */
export const parameters = {
  archModules: {
    type: 'string',
    required: true,
    description: '.arch_modules.json path.',
  },
  mode: {
    type: 'string',
    enum: ['load', 'impl', 'mbd', 'check', 'assets'],
    description: 'load validates and loads; impl prints implementation.mode; mbd lists MBD modules; '
      + 'check reports pure-C; assets validates a stage profile.',
  },
  profile: {
    type: 'string',
    enum: Object.keys(PROFILES).sort(),
    description: 'Stage profile for assets mode.',
  },
  repoRoot: {
    type: 'string',
    description: 'Repository root for asset existence resolution (default .).',
  },
  allowLegacyMigration: {
    type: 'boolean',
    description: 'Explicit legacy migration: normalize ai/missing mode to c.',
  },
  json: {
    type: 'boolean',
    description: 'Emit JSON output.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the architecture helper CLI.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed output, and structured data.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  ensureUtf8Stdio()
  const archPath = resolve(ctx.cwd, args.archModules)
  const repoRoot = resolve(ctx.cwd, args.repoRoot ?? '.')
  const profile = args.profile ?? DEFAULT_PROFILE
  const mode = args.mode ?? 'load'
  const allowLegacy = args.allowLegacyMigration ?? false
  const warnings: string[] = []
  try {
    const raw = readArchJson(archPath)
    const modules = loadArchModules(archPath, {
      allow_legacy: allowLegacy,
      onWarning: message => warnings.push(message),
    })
    if (mode === 'impl') {
      const value = deriveImplementationMode(raw)
      if (args.json) {
        return { exitCode: 0, output: printJson({ implementation: { mode: value } }), data: { implementation: { mode: value } } }
      }
      return { exitCode: 0, output: `${value}\n`, data: { implementation: { mode: value } } }
    }
    if (mode === 'mbd') {
      const mbd = getMbdModules(modules)
      const rows = mbd.map(m => ({ module_id: m.module_id, module_name: m.module_name }))
      if (args.json) return { exitCode: 0, output: printJson(rows), data: rows }
      const lines = mbd.map(m => `${String(m.module_id)}\t${String(m.module_name)}`)
      return { exitCode: 0, output: lines.join('\n'), data: rows }
    }
    if (mode === 'check') {
      const [isC, reason] = checkPureCOnly(raw.modules, { allow_legacy: allowLegacy })
      const payload = { pure_c: isC, reason }
      if (args.json) return { exitCode: isC ? 0 : 2, output: printJson(payload), data: payload }
      return {
        exitCode: isC ? 0 : 2,
        output: isC ? 'pure_c' : `not_pure_c: ${reason}`,
        data: payload,
      }
    }
    if (mode === 'assets') {
      const res = validateArchAssets(raw, repoRoot, profile)
      if (args.json) return { exitCode: res.ok ? 0 : 2, output: printJson(res), data: res }
      const lines = [...warnings, ...res.errors.map(e => cliEmit(`  - ${e}`).trimEnd())]
      return { exitCode: res.ok ? 0 : 2, output: lines.join('\n'), data: res }
    }
    const payload = { ok: true, module_count: modules.length }
    if (args.json) return { exitCode: 0, output: printJson(payload), data: payload }
    return {
      exitCode: 0,
      output: [...warnings, `arch ok: ${modules.length} modules`].join('\n'),
      data: payload,
    }
  } catch (error) {
    if (error instanceof ArchError) {
      return { exitCode: 2, output: `[mbd_arch] BLOCK: ${error.message}` }
    }
    throw error
  }
}
