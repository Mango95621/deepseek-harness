/**
 * Verify that every MBD module's model code, wrapper, and RTE adapter appear in
 * the IAR `.ewp` build graph (fail-closed).
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/scripts/mbd-dev/check-build-coverage
 */

import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { globPaths, isRecord, iterElements, parseXml, pyJsonDumps } from './cli-io.ts'
import type { JsonRecord } from './cli-io.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/**
 * Parse build units from IAR ewp files into normalized lowercase relative paths.
 * @param ewpPaths - IAR project files to scan.
 * @returns normalized lowercase relative paths.
 */
export function loadBuildUnits(ewpPaths: readonly string[]): Set<string> {
  const units = new Set<string>()
  for (const path of ewpPaths) {
    if (!path) continue
    let isRegularFile = false
    try {
      isRegularFile = statSync(path).isFile()
    } catch (_error) {
      isRegularFile = false
    }
    if (!isRegularFile) continue
    try {
      const root = parseXml(readFileSync(path, 'utf8'))
      for (const element of iterElements(root, 'name')) {
        const text = element.text?.trim() ?? ''
        if (text.length > 0 && text.toLowerCase().endsWith('.c')) {
          units.add(text.replace(/\\/g, '/').toLowerCase())
        }
      }
    } catch (_error) {
      // Fallback for malformed XML fragments: regex scan for .c name entries.
      const text = readFileSync(path, 'utf8')
      for (const match of text.matchAll(/<name>([^<]+\.c)<\/name>/g)) {
        const name = match[1] ?? ''
        units.add(name.replace(/\\/g, '/').toLowerCase())
      }
    }
  }
  return units
}

/**
 * Derive the expected build units (model, wrapper, adapter) for one module.
 * @param module - architecture module record.
 * @param wrapperDir - wrapper directory name.
 * @param cwd - workspace root.
 * @returns expected build unit identifiers.
 */
export function expectedUnits(
  module: JsonRecord,
  wrapperDir: string,
  cwd: string,
): string[] {
  const mk = typeof module.module === 'string' ? module.module : ''
  const mid = typeof module.module_id === 'string' ? module.module_id : ''
  let model: string | null = null
  let wrapperC: string | null = null
  const manifestPath = resolve(cwd, 'project', 'source', 'app_src', 'mbd_gen', mk, 'mbd_codegen_manifest.json')
  try {
    const raw: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'))
    if (isRecord(raw)) {
      const md = raw
      const modelRaw = typeof md.model === 'string' ? md.model : ''
      model = modelRaw.endsWith('.slx') ? modelRaw.slice(0, -4) : modelRaw || null
      wrapperC = typeof md.wrapper_c === 'string' && md.wrapper_c.length > 0 ? md.wrapper_c : null
    }
  } catch (_error) {
    // Missing or malformed manifests leave model/wrapper unset.
    void _error
  }
  const expected: string[] = []
  if (model) expected.push(`model:${mk}/${model}.c`)
  if (wrapperC) expected.push(`wrapper:${wrapperDir}/${wrapperC}`)
  if (mid) expected.push(`adapter:${mk}_rte_adapter.c`)
  return expected
}

/** Model-facing description of the build-graph coverage check. */
export const description = 'Verify that every MBD module model source, wrapper, and RTE adapter are '
  + 'present in the IAR ewp compile unit list, writing a coverage report.'

/** Operation parameters mirroring the original `check_build_coverage.py` CLI flags. */
export const parameters = {
  rteContract: {
    type: 'string',
    required: true,
    description: 'rte_contract.json (v2+) path.',
  },
  ewp: {
    type: 'array',
    items: { type: 'string' },
    description: 'IAR ewp project file paths (repeatable; defaults to build/*.ewp).',
  },
  genRoot: {
    type: 'string',
    description: 'MBD generated code root (default project/source/app_src/mbd_gen).',
  },
  wrapperDir: {
    type: 'string',
    description: 'Wrapper directory segment used in expected paths (default mbd_wrapper).',
  },
  appSrcRoot: {
    type: 'string',
    description: 'Application source root used to locate build/*.ewp.',
  },
  out: {
    type: 'string',
    description: 'Output JSON path (default project/tasks/mbd-dev/.spawn/build-coverage.json).',
  },
} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the build-graph coverage check.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, printed lines, and the coverage report.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  const wrapperDir = args.wrapperDir ?? 'mbd_wrapper'
  const appSrcRoot = args.appSrcRoot ?? 'project/source/app_src'
  const outDisplay = args.out ?? 'project/tasks/mbd-dev/.spawn/build-coverage.json'
  const outPath = resolve(ctx.cwd, outDisplay)
  const contractPath = resolve(ctx.cwd, args.rteContract)

  let rtc: JsonRecord
  try {
    const parsed: unknown = JSON.parse(readFileSync(contractPath, 'utf8'))
    if (!isRecord(parsed)) throw new Error('契约根节点非法')
    rtc = parsed
    const schema = typeof rtc.schema === 'string' ? rtc.schema : ''
    if (!schema.startsWith('yxspec.rte-contract/v')) throw new Error('契约 schema 非法')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { exitCode: 2, output: `[check_build_coverage] BLOCK: ${message}` }
  }

  let ewpDisplay = [...(args.ewp ?? [])]
  if (ewpDisplay.length === 0) {
    const buildDir = resolve(ctx.cwd, appSrcRoot, 'build')
    let isDirectory = false
    try {
      isDirectory = statSync(buildDir).isDirectory()
    } catch (_error) {
      isDirectory = false
    }
    if (isDirectory) {
      ewpDisplay = globPaths(ctx.cwd, join(appSrcRoot, 'build', '*.ewp')).sort()
    }
  }
  if (ewpDisplay.length === 0) {
    return {
      exitCode: 2,
      output: '[check_build_coverage] BLOCK: 未提供 --ewp 且常规位无 ewp'
        + '（构建图不可知时禁止静默通过）',
    }
  }

  const resolvedEwp = ewpDisplay.map(item => resolve(ctx.cwd, item))
  const units = loadBuildUnits(resolvedEwp)
  if (units.size === 0) {
    const joined = `[${ewpDisplay.map(item => `'${item}'`).join(', ')}]`
    return {
      exitCode: 2,
      output: `[check_build_coverage] BLOCK: ewp 解析得 0 编译单元（${joined}）`,
    }
  }

  const modulesOut: JsonRecord[] = []
  const missing: string[] = []
  const modules = Array.isArray(rtc.modules) ? rtc.modules : []
  for (const mod of modules) {
    if (!isRecord(mod)) continue
    const record = mod
    const mk = typeof record.module === 'string' ? record.module : ''
    const expected = expectedUnits(record, wrapperDir, ctx.cwd)
    const rowMissing: string[] = []
    const row: JsonRecord = {
      module: mk,
      module_id: record.module_id,
      expected,
      missing: rowMissing,
    }
    for (const entry of expected) {
      const separator = entry.indexOf(':')
      const kind = separator < 0 ? entry : entry.slice(0, separator)
      const path = separator < 0 ? '' : entry.slice(separator + 1)
      const normalized = path.replace(/\\/g, '/').toLowerCase()
      const segments = normalized.split('/').filter(seg => seg.length > 0 && seg !== '..' && seg !== '.')
      const tail2 = segments.length >= 2 ? segments.slice(-2).join('/') : normalized
      const tail1 = segments.length > 0 ? segments[segments.length - 1] ?? normalized : normalized
      let hit = false
      for (const unit of units) {
        if (unit.endsWith(tail2) || unit.endsWith(tail1)) {
          hit = true
          break
        }
      }
      if (!hit) rowMissing.push(`${kind}:${path}`)
    }
    modulesOut.push(row)
    for (const item of rowMissing) missing.push(`${mk}:${item}`)
  }

  const result: JsonRecord = {
    schema: 'yxspec.mbd-build-coverage/v1',
    ewp: ewpDisplay,
    units_total: units.size,
    modules: modulesOut,
    missing,
  }
  writeFileSync(outPath, pyJsonDumps(result, { indent: 1 }), 'utf8')
  const lines = [
    `[check_build_coverage] ${modulesOut.length} modules / `
    + `${units.size} units / missing=${missing.length} → ${outDisplay}`,
  ]
  if (missing.length > 0) {
    for (const item of missing.slice(0, 6)) lines.push(`  MISSING ${item}`)
    return { exitCode: 2, output: lines.join('\n'), data: result }
  }
  return { exitCode: 0, output: lines.join('\n'), data: result }
}
