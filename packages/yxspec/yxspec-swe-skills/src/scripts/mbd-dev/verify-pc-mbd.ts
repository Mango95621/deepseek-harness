/**
 * verify-pc five-state verification report for MBD modules with evidence
 * freshness checks (arch/manifest/model/vector/runner fingerprints).
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/mbd-dev/verify-pc-mbd
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import {
  asArray,
  cliEmit,
  ensureUtf8Stdio,
  isFile,
  isRecord,
  pyJsonDumps,
  pyRepr,
  pyStr,
} from './cli-io.ts'
import type { JsonRecord } from './cli-io.ts'
import {
  ArchError,
  evidenceFilename,
  loadArchModules,
  repoPath,
  resolveArchModules,
  resolveMilRunner,
  sha256File,
} from './mbd-arch.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Five verification states. */
export const VERIFY_STATES: readonly string[] = ['PASS', 'FAIL', 'PROCESS_ONLY', 'OUT_OF_SCOPE', 'BLOCKED']
/** Evidence envelope schema id. */
export const EVIDENCE_SCHEMA = 'yxspec.mbd-evidence/v1'
/** Legal evidence kinds. */
export const EVIDENCE_KINDS: readonly string[] = ['mil', 'sil', 'ert', 'host_compile', 'rte_contract']
const LEGAL_EVIDENCE_STATUS: readonly string[] = ['PASS', 'FAIL', 'BLOCKED', 'SMOKE_PASS']
/** Stable evidence error codes. */
export const EVIDENCE_ERRORS: Readonly<Record<string, string>> = {
  NO_EVIDENCE: '证据文件缺失',
  BAD_JSON: '证据 JSON 不可解析',
  BAD_SCHEMA: '证据 schema 非法/过期',
  BAD_KIND: '证据 kind 不匹配',
  BAD_MODULE: '证据 module_id/model_name 不匹配',
  BAD_STATUS: '证据 status 非法',
  STALE_HASH: '输入哈希不一致（arch/manifest/model/vector/runner 有修改）',
  MISSING_INPUTS: '证据缺 inputs 哈希',
  MISSING_LOG: '证据缺 log_file 或日志文件不存在',
  FUTURE_TIME: '证据时间戳在未来',
  SMOKE_ONLY: '仅冒烟（非功能级）',
  INPUT_NOT_BOUND: 'input_binding_ok=false 或缺失',
  OUTPUT_INCOMPLETE: '输出比较不完整',
  NO_COMPILE: 'host compile 无真实编译证据',
  RTE_INCONSISTENT: 'RTE 文件与契约哈希不一致',
}

/** Normalize a module mode value. */
function modeOf(m: JsonRecord): string {
  const raw = m.mode || m.module_source || 'c'
  if (raw !== 'c' && raw !== 'mbd') {
    throw new Error(`module ${pyStr(m.module_id)} 的 mode 非法: ${pyRepr(raw)}（合法: c/mbd）`)
  }
  return raw
}

/**
 * Modules requiring G1 keyword verification (new/evolve C modules only).
 * @param modules - normalized architecture modules.
 * @returns keyword modules.
 */
export function g1KeywordModules(modules: readonly JsonRecord[]): JsonRecord[] {
  const out: JsonRecord[] = []
  for (const m of modules) {
    if (modeOf(m) === 'mbd') continue
    const action = m.baseline_action || m.module_action || 'new'
    if (action === 'new' || action === 'evolve') {
      out.push({
        module_id: m.module_id,
        module_name: 'module_name' in m ? m.module_name : '',
      })
    }
  }
  return out
}

/**
 * Whether verify-pc should spawn a coding-worker verification.
 * @param mode - module mode.
 * @returns false for MBD modules.
 */
export function shouldSpawnCodingWorker(mode: string): boolean {
  return modeOf({ mode }) !== 'mbd'
}

/**
 * Format the verification matrix label for a mode/state pair.
 * @param mode - module mode.
 * @param state - verification state.
 * @returns labeled mode string.
 */
export function verifyModeLabel(mode: string, state = 'PROCESS_ONLY'): string {
  const base = mode === 'mbd' ? 'mbd_model' : 'pc_c'
  if (!VERIFY_STATES.includes(state)) {
    throw new Error(`非法验证态: ${pyRepr(state)}（合法: ${pyRepr(VERIFY_STATES)}）`)
  }
  return `${base}:${state}`
}

/**
 * Validate and return a five-state label.
 * @param state - verification state.
 * @returns the same state.
 */
export function verifyStateLabel(state: string): string {
  if (!VERIFY_STATES.includes(state)) {
    throw new Error(`非法验证态: ${pyRepr(state)}（合法: ${pyRepr(VERIFY_STATES)}）`)
  }
  return state
}

/** Read a JSON record file, returning null on failure. */
function readJsonRecord(path: string): JsonRecord | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return isRecord(parsed) ? parsed : null
  } catch (_error) {
    return null
  }
}

/** Evidence directory under the repo root. */
function evidenceDirFor(repoRoot: string): string {
  return join(repoRoot, 'project', 'tasks', 'mbd-dev', '.spawn', 'matlab')
}

/** Parse an evidence timestamp to epoch seconds (UTC when naive). */
function parseTime(ts: unknown): number | null {
  if (typeof ts !== 'string' || ts.length === 0) return null
  const normalized = ts.replaceAll('Z', '+00:00')
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?([+-]\d{2}:?\d{2})?$/.exec(normalized)
  if (match !== null) {
    const year = Number.parseInt(match[1] ?? '0', 10)
    const month = Number.parseInt(match[2] ?? '1', 10)
    const day = Number.parseInt(match[3] ?? '1', 10)
    const hour = Number.parseInt(match[4] ?? '0', 10)
    const minute = Number.parseInt(match[5] ?? '0', 10)
    const second = Number.parseInt(match[6] ?? '0', 10)
    const fraction = match[7] ? Number(`0.${match[7]}`) : 0
    let millis = Date.UTC(year, month - 1, day, hour, minute, second) + Math.floor(fraction * 1000)
    const offset = match[8]
    if (offset) {
      const sign = offset.startsWith('-') ? -1 : 1
      const digits = offset.slice(1).replace(':', '')
      const offsetHours = Number.parseInt(digits.slice(0, 2), 10)
      const offsetMinutes = Number.parseInt(digits.slice(2, 4), 10)
      millis -= sign * (offsetHours * 60 + offsetMinutes) * 60_000
    }
    return millis / 1000
  }
  const fallback = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(ts)
  if (fallback !== null) {
    return Date.UTC(
      Number.parseInt(fallback[1] ?? '0', 10),
      Number.parseInt(fallback[2] ?? '1', 10) - 1,
      Number.parseInt(fallback[3] ?? '1', 10),
      Number.parseInt(fallback[4] ?? '0', 10),
      Number.parseInt(fallback[5] ?? '0', 10),
      Number.parseInt(fallback[6] ?? '0', 10),
    ) / 1000
  }
  return null
}

/** Current epoch seconds. */
function nowTs(): number {
  return Date.now() / 1000
}

/**
 * Compute current input fingerprints for a module.
 * @param repoRoot - resolved repository root.
 * @param moduleName - module directory name.
 * @param moduleId - module id.
 * @param archPath - optional explicit arch path.
 * @returns fingerprint map.
 */
export function moduleInputFingerprints(
  repoRoot: string,
  moduleName: string,
  moduleId: string,
  archPath?: string | null,
): Record<string, string> {
  const base = resolve(repoRoot)
  const archResolved = archPath ? resolveArchModules(base, archPath) : resolveArchModules(base)
  const arch = archResolved[0] ? archResolved[0] : join(base, '__no_arch__')
  const runnerResolved = resolveMilRunner(base)
  const runner = runnerResolved[0] ? runnerResolved[0] : join(base, '__no_runner__')
  const genDir = join(base, 'project', 'source', 'app_src', 'mbd_gen', moduleName)
  const manifest = join(genDir, 'mbd_codegen_manifest.json')
  const modelC = join(genDir, 'model.c')
  const vector = join(base, 'project', 'tests', 'mbd', 'mil_vectors', `${moduleId}.json`)
  return {
    arch_sha256: sha256File(arch) || 'MISSING',
    manifest_sha256: sha256File(manifest) || 'MISSING',
    model_sha256: sha256File(modelC) || 'MISSING',
    vector_sha256: sha256File(vector) || 'MISSING',
    runner_sha256: sha256File(runner) || 'MISSING',
  }
}

/** Model `.c`/`.h` fingerprint based on manifest filenames. */
function fingerprintModel(repoRoot: string, moduleName: string, manifest: JsonRecord | null): string {
  const base = join(repoRoot, 'project', 'source', 'app_src', 'mbd_gen', moduleName)
  if (manifest !== null) {
    const hash = createHash('sha256')
    let found = false
    for (const rel of ['model_c', 'model_h']) {
      const fileName = manifest[rel]
      if (typeof fileName === 'string' && fileName.length > 0) {
        hash.update(Buffer.from(sha256File(join(base, fileName)), 'utf8'))
        found = true
      }
    }
    if (found) return hash.digest('hex')
  }
  return 'MISSING'
}

/** Coerce evidence inputs into a string map. */
function evidenceInputs(d: JsonRecord): Record<string, string> {
  const ins = d.inputs
  if (!isRecord(ins)) return {}
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(ins)) out[key] = pyStr(value)
  return out
}

/**
 * Validate one evidence record against expected kind/module/fingerprints.
 * @param evPath - evidence file path.
 * @param d - parsed evidence value.
 * @param kind - expected kind.
 * @param moduleId - expected module id.
 * @param moduleName - expected module name.
 * @param modelName - expected model name.
 * @param fingerprints - expected input fingerprints.
 * @param repoRoot - repository root.
 * @returns `[status, staleReasons]`.
 */
export function validateEvidence(
  evPath: string,
  d: unknown,
  kind: string,
  moduleId: string,
  moduleName: string,
  modelName: string,
  fingerprints: Record<string, string>,
  repoRoot = '.',
): [string, string[]] {
  void evPath
  void moduleName
  const reasons: string[] = []
  if (!isRecord(d)) return ['BLOCKED', [EVIDENCE_ERRORS.BAD_JSON ?? '']]
  if (d.schema !== EVIDENCE_SCHEMA) {
    return ['BLOCKED', [`${EVIDENCE_ERRORS.BAD_SCHEMA}: ${pyRepr(d.schema)}`]]
  }
  if (d.kind !== kind) {
    return ['BLOCKED', [`${EVIDENCE_ERRORS.BAD_KIND}: ${pyRepr(d.kind)} != ${kind}`]]
  }
  if (d.module_id !== moduleId) {
    return ['BLOCKED', [`${EVIDENCE_ERRORS.BAD_MODULE}: module_id=${pyRepr(d.module_id)}`]]
  }
  if (kind !== 'host_compile' && d.model_name && d.model_name !== modelName) {
    return ['BLOCKED', [`${EVIDENCE_ERRORS.BAD_MODULE}: model_name=${pyRepr(d.model_name)}`]]
  }
  let st = typeof d.status === 'string' ? d.status : ''
  if (!LEGAL_EVIDENCE_STATUS.includes(st)) {
    return ['BLOCKED', [`${EVIDENCE_ERRORS.BAD_STATUS}: ${pyRepr(d.status)}`]]
  }
  const ins = evidenceInputs(d)
  if (Object.keys(ins).length === 0) reasons.push(EVIDENCE_ERRORS.MISSING_INPUTS ?? '')
  for (const [key, current] of Object.entries(fingerprints)) {
    if (!ins[key]) {
      reasons.push(`${EVIDENCE_ERRORS.MISSING_INPUTS}:${key}`)
    } else if (ins[key] !== current) {
      reasons.push(
        `${EVIDENCE_ERRORS.STALE_HASH}:${key}（evidence=${String(ins[key]).slice(0, 8)}… `
        + `current=${String(current).slice(0, 8)}…）`,
      )
    }
  }
  const t0 = parseTime(d.started_at)
  const t1 = parseTime(d.finished_at)
  if (t0 !== null && t0 > nowTs() + 300) reasons.push(EVIDENCE_ERRORS.FUTURE_TIME ?? '')
  if (t1 !== null && t1 > nowTs() + 300) reasons.push(EVIDENCE_ERRORS.FUTURE_TIME ?? '')
  const logf = d.log_file
  if (logf) {
    const [ok, norm] = repoPath(repoRoot, String(logf))
    const full = resolve(repoRoot, norm.split('/').join(sep))
    if (!ok || !existsSync(full)) reasons.push(EVIDENCE_ERRORS.MISSING_LOG ?? '')
  } else {
    reasons.push(EVIDENCE_ERRORS.MISSING_LOG ?? '')
  }
  if (kind === 'mil' && st === 'PASS') {
    if (d.verification_depth !== 'functional') reasons.push(EVIDENCE_ERRORS.SMOKE_ONLY ?? '')
    if (d.input_binding_ok !== true) reasons.push(EVIDENCE_ERRORS.INPUT_NOT_BOUND ?? '')
    if (d.output_count && d.compared_output_count !== d.output_count) {
      reasons.push(EVIDENCE_ERRORS.OUTPUT_INCOMPLETE ?? '')
    }
    if (d.failed_ports) {
      const ports = Array.isArray(d.failed_ports) ? d.failed_ports.slice(0, 3) : d.failed_ports
      reasons.push(`FAILED_PORTS: ${pyRepr(ports)}`)
    }
  }
  if (kind === 'host_compile' && st === 'PASS') {
    if (!d.command) reasons.push(EVIDENCE_ERRORS.NO_COMPILE ?? '')
    if (d.rc !== 0) reasons.push(EVIDENCE_ERRORS.NO_COMPILE ?? '')
    if (!d.compiler_version) reasons.push(EVIDENCE_ERRORS.NO_COMPILE ?? '')
  }
  if (reasons.length > 0 && (st === 'PASS' || st === 'SMOKE_PASS')) st = 'BLOCKED'
  return [st, reasons]
}

/** Resolve a module's model name from its manifest, falling back to module name. */
function modelNameOf(repoRoot: string, moduleName: string): string {
  const manifest = readJsonRecord(
    join(repoRoot, 'project', 'source', 'app_src', 'mbd_gen', moduleName, 'mbd_codegen_manifest.json'),
  )
  if (manifest !== null && manifest.model_name) return String(manifest.model_name)
  return moduleName
}

/**
 * Aggregate mil/sil/ert evidence for one module with freshness checks.
 * @param evidenceDir - evidence root directory.
 * @param mid - module id.
 * @param moduleName - module name.
 * @param repoRoot - repository root.
 * @param archPath - optional explicit arch path.
 * @returns evidence state record.
 */
export function moduleEvidence(
  evidenceDir: string,
  mid: string,
  moduleName: string,
  repoRoot = '.',
  archPath?: string | null,
): JsonRecord {
  const d = join(evidenceDir, mid)
  const ev: JsonRecord = {
    mil: 'BLOCKED',
    sil: 'BLOCKED',
    ert: 'BLOCKED',
    mil_reason: '',
    sil_reason: '',
    ert_reason: '',
    evidence: [],
    stale_reasons: [],
    input_fingerprints: {},
  }
  const modelName = modelNameOf(repoRoot, moduleName)
  ev._model_name = modelName
  const fps = moduleInputFingerprints(repoRoot, moduleName, mid, archPath)
  const manifest = readJsonRecord(
    join(repoRoot, 'project', 'source', 'app_src', 'mbd_gen', moduleName, 'mbd_codegen_manifest.json'),
  )
  fps.model_sha256 = fingerprintModel(repoRoot, moduleName, manifest)
  ev.input_fingerprints = fps
  const files: Record<string, string> = {
    mil: join(d, evidenceFilename(modelName, 'mil')),
    sil: join(d, evidenceFilename(modelName, 'SIL')),
    ert: join(d, evidenceFilename(modelName, 'ERT')),
  }
  const evidenceList = ev.evidence as string[]
  const staleReasons = ev.stale_reasons as string[]
  for (const [kind, fpath] of Object.entries(files)) {
    const content = readJsonRecord(fpath)
    if (content === null) {
      ev[`${kind}_reason`] = `无证据文件 ${basename(fpath)}`
      staleReasons.push(`${kind}:${EVIDENCE_ERRORS.NO_EVIDENCE}`)
      continue
    }
    const [initialStatus, reasons] = validateEvidence(
      fpath,
      content,
      kind,
      mid,
      moduleName,
      modelName,
      fps,
      repoRoot,
    )
    let status = initialStatus
    if (reasons.length > 0 && (status === 'PASS' || status === 'SMOKE_PASS')) status = 'BLOCKED'
    ev[kind] = status
    if (kind === 'mil') {
      ev.mil_depth = 'verification_depth' in content ? content.verification_depth : 'smoke'
      ev.mil_compared = 'compared_output_count' in content ? content.compared_output_count : 0
      ev.mil_output_count = 'output_count' in content ? content.output_count : 0
      ev.mil_reason = content.reason || ''
      if (status === 'PASS') {
        ev.mil_reason = `${pyStr(content.reason || '')}（evidence ${basename(fpath)} 哈希校验通过）`
      }
    } else {
      ev[`${kind}_reason`] = content.reason || `${kind} 证据状态 ${status}`
    }
    if (reasons.length > 0) staleReasons.push(...reasons.map(reason => `${kind}:${reason}`))
    evidenceList.push(`${kind}:${status}`)
  }
  return ev
}

/**
 * Aggregate RTE and host-compile evidence for one module.
 * @param repoRoot - repository root.
 * @param moduleName - module name.
 * @returns rte/host evidence record.
 */
export function rteHostEvidence(repoRoot: string, moduleName: string): JsonRecord {
  const src = join(repoRoot, 'project', 'source', 'app_src', 'rte')
  let rteOk = isFile(join(src, 'ASW_RTE.h'))
    && isFile(join(src, 'ASW_RTE.c'))
    && isFile(join(src, `${moduleName}_rte_adapter.c`))
  const rteReasons: string[] = []
  if (rteOk) {
    const contract = readJsonRecord(
      join(repoRoot, 'project', 'tasks', 'mbd-dev', '.spawn', 'rte_contract.json'),
    )
    if (contract === null) {
      rteOk = false
      rteReasons.push('RTE_INCONSISTENT: rte_contract.json 缺失/损坏')
    }
  }
  const hcPath = join(src, `${moduleName}-host-compile-result.json`)
  const hc = readJsonRecord(hcPath)
  let hcValid = false
  let hcReasons: string[] = []
  if (hc === null) {
    hcReasons.push('NO_COMPILE: 缺 host-compile-result.json（文件存在≠编译证据）')
  } else {
    const archResolved = resolveArchModules(repoRoot)
    const hcInputs = isRecord(hc.inputs) ? hc.inputs : {}
    const hcFps: Record<string, string> = {
      arch_sha256: archResolved[0] ? sha256File(archResolved[0]) : '',
      manifest_sha256: pyStr(hcInputs.manifest_sha256 ?? ''),
      model_sha256: pyStr(hcInputs.model_sha256 ?? ''),
      wrapper_sha256: pyStr(hcInputs.wrapper_sha256 ?? ''),
      adapter_sha256: pyStr(hcInputs.adapter_sha256 ?? ''),
      rte_sha256: pyStr(hcInputs.rte_sha256 ?? ''),
    }
    const hcResult = validateEvidence(
      hcPath,
      hc,
      'host_compile',
      hc.module_id === undefined ? '' : String(hc.module_id),
      moduleName,
      moduleName,
      hcFps,
      repoRoot,
    )
    let hcStatus = hcResult[0]
    hcReasons = hcResult[1]
    if (hcStatus === 'PASS' && !(hc.command && hc.rc === 0 && hc.compiler_version)) {
      hcStatus = 'BLOCKED'
      hcReasons.push(EVIDENCE_ERRORS.NO_COMPILE ?? '')
    }
    hcValid = hcStatus === 'PASS'
  }
  const rteState = rteOk ? 'PASS' : 'FAIL'
  return {
    rte: rteState,
    host_compile: hcValid ? 'PASS' : 'BLOCKED',
    evidence: [`rte:${rteState}`, `host_compile:${hcValid ? 'PASS' : 'BLOCKED'}`],
    rte_reasons: rteReasons,
    host_compile_reasons: hcReasons,
  }
}

/** Existing evidence file paths for one module. */
function evidencePaths(
  evidenceDir: string,
  mid: string,
  modelName: string,
  displayBase: string | null,
): string[] {
  const outs: string[] = []
  for (const mode of ['mil', 'SIL', 'ERT']) {
    const file = join(evidenceDir, mid, evidenceFilename(modelName, mode))
    if (isFile(file)) {
      outs.push(displayBase === null ? file : relative(displayBase, file))
    }
  }
  return outs
}

/** Aggregate one module's five-state overall result. */
function overallState(ev: JsonRecord): string {
  const stale = Array.isArray(ev.stale_reasons) ? ev.stale_reasons : []
  const states = ['mil', 'sil', 'ert', 'rte']
  if (stale.length > 0) {
    if (states.some(key => ev[key] === 'FAIL')) return 'FAIL'
    return 'BLOCKED'
  }
  if (states.some(key => ev[key] === 'FAIL')) return 'FAIL'
  if (ev.mil === 'SMOKE_PASS') return 'BLOCKED'
  if (['mil', 'sil', 'ert', 'rte', 'host_compile'].every(key => ev[key] === 'PASS')) return 'PASS'
  return 'BLOCKED'
}

/**
 * Build the MBD five-state verification report.
 * @param archModulesPath - `.arch_modules.json` path.
 * @param repoRootRaw - repository root as supplied by the caller.
 * @param phase - `plan`, `run`, or `report`.
 * @param cwd - workspace root for relative resolution.
 * @returns report record.
 */
export function buildVerifyReport(
  archModulesPath: string,
  repoRootRaw = '.',
  phase = 'report',
  cwd = '.',
): JsonRecord {
  const modules = loadArchModules(archModulesPath)
  const parsed: unknown = JSON.parse(readFileSync(archModulesPath, 'utf8'))
  const raw = isRecord(parsed) ? parsed : {}
  const mbd = modules.filter(m => m.mode === 'mbd')
  const repoRoot = resolve(cwd, repoRootRaw)
  const displayBase = isAbsolute(repoRootRaw) ? null : resolve(cwd)
  const evDir = evidenceDirFor(repoRoot)

  const report: JsonRecord = {
    schema: 'yxspec.verify-pc-mbd/v2',
    phase,
    implementation: 'implementation' in raw ? raw.implementation : {},
    g1_keyword_modules: g1KeywordModules(modules).map(m => m.module_id),
    modules: [],
  }
  const reportModules = report.modules as JsonRecord[]
  for (const m of mbd) {
    const mid = String(m.module_id)
    const mn = String(m.module_name)
    const ev = moduleEvidence(evDir, mid, mn, repoRoot, archModulesPath)
    const rteEv = rteHostEvidence(repoRoot, mn)
    const evidenceList = ev.evidence as string[]
    for (const key of ['mil', 'sil', 'ert']) {
      if (ev[key] !== 'BLOCKED') evidenceList.push(`${key}:${pyStr(ev[key])}`)
    }
    const rteEvidence = asArray(rteEv.evidence).map(pyStr)
    evidenceList.push(...rteEvidence)
    const evEvidence = [...new Set(evidenceList)].sort()
    Object.assign(ev, rteEv)
    ev.evidence = [...new Set([...evEvidence, ...rteEvidence])].sort()
    if (phase === 'plan') {
      reportModules.push({
        module_id: mid,
        module_name: mn,
        planned: ['mil', 'sil', 'ert', 'rte', 'host_compile'],
        state: 'PLANNED',
      })
    } else {
      const staleReasons = Array.isArray(ev.stale_reasons) ? ev.stale_reasons : []
      const modelName = typeof ev._model_name === 'string' ? ev._model_name : mn
      reportModules.push({
        module_id: mid,
        module_name: mn,
        state: overallState(ev),
        mil: ev.mil,
        mil_depth: 'mil_depth' in ev ? ev.mil_depth : 'smoke',
        mil_compared: 'mil_compared' in ev ? ev.mil_compared : 0,
        mil_output_count: 'mil_output_count' in ev ? ev.mil_output_count : 0,
        sil: ev.sil,
        ert: ev.ert,
        rte: ev.rte,
        host_compile: ev.host_compile,
        mil_reason: ev.mil_reason,
        sil_reason: ev.sil_reason,
        ert_reason: ev.ert_reason,
        evidence_valid: staleReasons.length === 0,
        stale_reason: staleReasons,
        input_fingerprints: ev.input_fingerprints || {},
        evidence: ev.evidence,
        evidence_files: evidencePaths(evDir, mid, modelName, displayBase),
        reason: overallState(ev),
      })
    }
  }
  return report
}

/** Model-facing description of the verify-pc MBD report. */
export const description = 'Produce the five-state MBD verification report (MIL/SIL/ERT/RTE/host compile) '
  + 'with evidence freshness validation.'

/** Operation parameters mirroring the original `verify_pc_mbd.py` CLI flags. */
export const parameters = {
  archModules: {
    type: 'string',
    required: true,
    description: '.arch_modules.json path.',
  },
  phase: {
    type: 'string',
    enum: ['plan', 'run', 'report'],
    description: 'Verification report phase (default report).',
  },
  out: {
    type: 'string',
    description: 'Optional output JSON path (default stdout).',
  },
  repoRoot: {
    type: 'string',
    description: 'Repository root for evidence resolution (default .).',
  },
  json: {
    type: 'boolean',
    description: 'Accepted for CLI parity; output is always JSON.',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the verify-pc MBD report CLI.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed JSON, and report payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  ensureUtf8Stdio()
  const repoRootRaw = args.repoRoot ?? '.'
  let report: JsonRecord
  try {
    report = buildVerifyReport(
      resolve(ctx.cwd, args.archModules),
      repoRootRaw,
      args.phase ?? 'report',
      ctx.cwd,
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (error instanceof ArchError) {
      return { exitCode: 2, output: cliEmit(`[verify_pc_mbd] BLOCK: ${message}`).trimEnd() }
    }
    return { exitCode: 2, output: cliEmit(`[verify_pc_mbd] ERROR: ${message}`).trimEnd() }
  }
  const text = pyJsonDumps(report, { indent: 2, ensureAscii: true })
  if (args.out) {
    const outPath = resolve(ctx.cwd, args.out)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, text, 'utf8')
  }
  return { exitCode: 0, output: `${text}\n`, data: report }
}
