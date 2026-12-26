/**
 * Shared SW-IF/RTE contract primitives for the MBD stages (stage 2 / stage 4).
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/mbd-dev/mbd-contract
 */

import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { isDir, isFile, isRecord } from './cli-io.ts'
import type { JsonRecord } from './cli-io.ts'
import { loadArchModules } from './mbd-arch.ts'
import { normCtype } from './check-port-bridge.ts'

/** Generated-code manifest filename. */
export const MANIFEST_NAME = 'mbd_codegen_manifest.json'

/** Manifest origin value indicating a genuine MATLAB MCP codegen path. */
export const MANIFEST_ORIGIN_MCP = 'matlab-mcp'

const C_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Read a JSON file, returning null on missing/corrupt content. */
function readJsonOrNull(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (_error) {
    return null
  }
}

/**
 * List MBD modules from `.arch_modules.json` (fail-closed).
 * @param archModulesPath - architecture modules JSON path.
 * @returns sorted `{module_id, module_name}` records.
 */
export function mbdModulesFromArch(archModulesPath: string): JsonRecord[] {
  const modules = loadArchModules(archModulesPath)
  return modules
    .filter(module => module.mode === 'mbd')
    .map(module => ({ module_id: module.module_id, module_name: module.module_name }))
    .sort((left, right) => {
      const a = String(left.module_id)
      const b = String(right.module_id)
      return a < b ? -1 : a > b ? 1 : 0
    })
}

/**
 * List MBD module ids from `.arch_modules.json` (legacy helper name preserved).
 * @param archModulesPath - architecture modules JSON path.
 * @returns module ids for MBD modules.
 */
export function mbdModuleNamesFromArch(archModulesPath: string): unknown[] {
  const modules = loadArchModules(archModulesPath)
  return modules.filter(module => module.mode === 'mbd').map(module => module.module_id)
}

/**
 * Load a module's generated-code manifest.
 * @param gdir - module generated-code directory.
 * @returns manifest record or null when missing/corrupt.
 */
export function loadCodegenManifest(gdir: string): JsonRecord | null {
  const path = join(gdir, MANIFEST_NAME)
  if (!isFile(path)) return null
  const parsed = readJsonOrNull(path)
  return isRecord(parsed) ? parsed : null
}

/**
 * Read a module manifest's origin marker.
 * @param gdir - module generated-code directory.
 * @returns origin string or null.
 */
export function manifestOrigin(gdir: string): string | null {
  const manifest = loadCodegenManifest(gdir)
  if (manifest === null) return null
  const origin = manifest.origin
  return typeof origin === 'string' && origin.length > 0 ? origin : null
}

/**
 * Check that every MBD module has generated ERT code per its manifest.
 * @param archModulesPath - architecture modules JSON path.
 * @param mbdGenRoot - generated code root.
 * @returns `[ok, missing]`.
 */
export function checkMbdGenerated(
  archModulesPath: string,
  mbdGenRoot: string,
): [boolean, JsonRecord[]] {
  const mbd = mbdModulesFromArch(archModulesPath)
  const missing: JsonRecord[] = []
  for (const module of mbd) {
    const mid = module.module_id
    const moduleName = String(module.module_name)
    const gdir = join(mbdGenRoot, moduleName)
    if (!isDir(gdir)) {
      missing.push({ module_id: mid, path: gdir, item: '生成目录缺失' })
      continue
    }
    const manifest = loadCodegenManifest(gdir)
    if (manifest === null) {
      missing.push({
        module_id: mid,
        path: join(gdir, MANIFEST_NAME),
        item: `缺 ${MANIFEST_NAME}（不再由 module_name 猜文件名）`,
      })
      continue
    }
    for (const rel of ['model_c', 'model_h', 'rtwtypes_h']) {
      const fileName = manifest[rel]
      if (typeof fileName !== 'string' || fileName.length === 0) {
        missing.push({ module_id: mid, path: gdir, item: `manifest 缺 ${rel}` })
        continue
      }
      const path = join(gdir, fileName)
      let size = 0
      try {
        size = statSync(path).size
      } catch (_error) {
        size = 0
      }
      if (!isFile(path) || size === 0) {
        missing.push({
          module_id: mid,
          path,
          item: `manifest 声明 ${rel}=${fileName} 但文件缺失/为空`,
        })
      }
    }
  }
  return [missing.length === 0, missing]
}

/**
 * Validate one RTE signal record's formal fields.
 * @param s - candidate signal record.
 * @returns error messages (empty means valid).
 */
export function validateRteSignal(s: unknown): string[] {
  const errs: string[] = []
  if (!isRecord(s)) return ['信号必须为对象']
  if (!('id' in s) || !s.id) errs.push('缺 id')
  if (!('name' in s) || !s.name) {
    errs.push('缺 name')
  } else if (typeof s.name !== 'string' || !C_IDENT_RE.test(s.name)) {
    errs.push(`name 非法 C 标识符或含非法字符: ${JSON.stringify(s.name)}`)
  }
  if (!('ctype' in s) || !s.ctype) errs.push('缺 ctype')
  if (!('direction' in s) || !s.direction) {
    errs.push('缺 direction')
  } else if (s.direction !== 'IN' && s.direction !== 'OUT') {
    errs.push(`direction 非法: ${JSON.stringify(s.direction)}（合法 IN/OUT）`)
  }
  const producer = s.producer
  const producerOk = (typeof producer === 'string' && producer.length > 0)
    || (Array.isArray(producer) && producer.length > 0)
  if (!('producer' in s) || !producerOk) errs.push('缺 producer')
  if (!('consumers' in s) || !Array.isArray(s.consumers)) errs.push('缺 consumers 或非 list')
  if (!('period_ms' in s) || typeof s.period_ms !== 'number' || !Number.isInteger(s.period_ms)) {
    errs.push('period_ms 必须为 int')
  }
  if (!('derived_from' in s) || !Array.isArray(s.derived_from) || s.derived_from.length === 0) {
    errs.push('缺 derived_from')
  }
  for (const field of ['name', 'id']) {
    const value = s[field]
    if (typeof value === 'string' && value.includes('*')) errs.push(`${field} 含通配符 *`)
  }
  return errs
}

/** Escape regex metacharacters for literal matching. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Check rte_contract.json against ASW_RTE.h (extern types, task prototypes,
 * and reverse-declared symbol consistency).
 * @param rteContractPath - rte_contract.json path.
 * @param rteFilePath - ASW_RTE.h path.
 * @returns `[ok, missing]`.
 */
export function checkRteContract(
  rteContractPath: string,
  rteFilePath: string,
): [boolean, JsonRecord[]] {
  const parsed = readJsonOrNull(rteContractPath)
  if (!isRecord(parsed)) {
    return [false, [{ module_id: '?', item: `rte_contract.json 缺失/损坏: ${rteContractPath}` }]]
  }
  if (!isFile(rteFilePath)) {
    return [false, [{ module_id: '?', item: `ASW_RTE.h 缺失: ${rteFilePath}` }]]
  }
  const text = readFileSync(rteFilePath, 'utf8')
  const missing: JsonRecord[] = []
  const seenNames = new Set<unknown>()
  const modules = Array.isArray(parsed.modules) ? parsed.modules : []
  for (const rawModule of modules) {
    if (!isRecord(rawModule)) continue
    const m = rawModule
    const mid = m.module || '?'
    const signals = Array.isArray(m.signals) ? m.signals : []
    for (const rawSignal of signals) {
      if (!isRecord(rawSignal)) continue
      const s = rawSignal
      const nm = s.name
      if (nm && seenNames.has(nm)) {
        missing.push({ module_id: mid, item: `重复信号: ${String(nm)}` })
      }
      if (nm) seenNames.add(nm)
      const errs = validateRteSignal(s)
      if (errs.length > 0) {
        missing.push({
          module_id: mid,
          item: `信号 ${String(nm)} 字段非法: ${errs.slice(0, 3).join(';')}`,
        })
        continue
      }
      const ctype = s.ctype
      const name = String(s.name)
      const declRe = new RegExp(`extern\\s+([\\w_]+)\\s+${escapeRegExp(name)}\\s*;`)
      const decl = declRe.exec(text)
      if (decl === null) {
        missing.push({ module_id: mid, item: `信号 ${name} 缺失` })
      } else if (normCtype(decl[1] ?? '') !== normCtype(String(ctype))) {
        missing.push({
          module_id: mid,
          item: `信号 ${name} 类型不一致（期望 ${String(ctype)}，实得 ${decl[1] ?? ''}）`,
        })
      }
    }
    const tasks = Array.isArray(m.tasks) ? m.tasks : []
    for (const rawTask of tasks) {
      let period: unknown
      if (isRecord(rawTask)) period = rawTask.period_ms
      else period = rawTask
      if (period) {
        const name = `Task_${String(mid)}_${String(period)}ms`
        if (!text.includes(`${name}(`)) {
          missing.push({ module_id: mid, item: `任务原型 ${name} 缺失` })
        }
      }
    }
  }

  const declared = new Set<unknown>()
  for (const rawModule of modules) {
    if (!isRecord(rawModule)) continue
    for (const rawSignal of Array.isArray(rawModule.signals) ? rawModule.signals : []) {
      if (isRecord(rawSignal) && rawSignal.name) declared.add(rawSignal.name)
    }
  }
  const seenRev = new Set<string>()
  for (const rawModule of modules) {
    if (!isRecord(rawModule)) continue
    const mn = typeof rawModule.module === 'string' ? rawModule.module : ''
    const mid = rawModule.module_id || rawModule.module || '?'
    if (!mn) continue
    for (const match of text.matchAll(/extern\s+(\w+)\s+(\w+)\s*;/g)) {
      const name = match[2] ?? ''
      if (name.startsWith(`${mn}_`) && !seenRev.has(name)) {
        seenRev.add(name)
        if (!declared.has(name)) {
          missing.push({
            module_id: mid,
            item: `ASW_RTE.h 信号 ${name} 未声明于 rte_contract`
              + '（反向校验：实际 extern 必须有一致声明）',
          })
        }
      }
    }
  }
  return [missing.length === 0, missing]
}
