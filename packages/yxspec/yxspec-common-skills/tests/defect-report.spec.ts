/**
 * Behavior of the converted defect-report scripts: priority/severity
 * derivation, module candidate lookup, module-map overrides, the context →
 * report → enhancement pipeline, and error paths.
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  VALID_DEFECT_SEVERITIES,
  VALID_SCOPE_TAGS,
  VALID_TEST_PRIORITIES,
  computeSeverityFromTags,
  defectPriorityRank,
  defectSeverityRank,
  deriveDefectFields,
  testPriorityRank,
} from '../src/scripts/build-def-context.ts'
import * as buildDefContext from '../src/scripts/build-def-context.ts'
import * as findModuleCandidates from '../src/scripts/find-module-candidates.ts'
import * as moduleMapIo from '../src/scripts/module-map-io.ts'
import * as contextBuild from '../src/scripts/context-build.ts'
import * as reportRender from '../src/scripts/report-render.ts'
import * as enhancePatches from '../src/scripts/enhance-patches.ts'
import * as applyEnhancementPatches from '../src/scripts/apply-enhancement-patches.ts'
import * as verifyDefectEnhancement from '../src/scripts/verify-defect-enhancement.ts'
import type { ScriptResult } from '../src/types.ts'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.reverse()) cleanup()
  cleanups.length = 0
})

/** Create a temporary workspace removed after the test. */
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `dsh-defect-${prefix}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Write a UTF-8 file with parent directories. */
function write(root: string, rel: string, text: string): void {
  const path = join(root, rel)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text, 'utf8')
}

/** Write a pretty JSON file. */
function writeJson(root: string, rel: string, value: unknown): void {
  write(root, rel, JSON.stringify(value, null, 2))
}

/** Parse a JSON object from a script's data or output. */
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('not a record')
  return value as Record<string, unknown>
}

/** Read the bundled DEF report template. */
function repoTemplate(): string {
  return readFileSync(
    fileURLToPath(new URL('../../../../yxspec-skills/yxspec/yxspec-defect-report/templates/def-report.md.tpl', import.meta.url)),
    'utf8',
  )
}

describe('priority and severity', () => {
  it('orders test priorities P0 > P1 > P2 > P3', () => {
    expect(testPriorityRank('P0')).toBeGreaterThan(testPriorityRank('P1'))
    expect(testPriorityRank('P1')).toBeGreaterThan(testPriorityRank('P2'))
    expect(testPriorityRank('P2')).toBeGreaterThan(testPriorityRank('P3'))
    expect(testPriorityRank('')).toBe(0)
  })

  it('derives scope and priority from feature tags', () => {
    expect(computeSeverityFromTags(new Set(['P0', 'smoke']))).toEqual(['smoke', 'P0'])
    expect(computeSeverityFromTags(new Set(['P1', 'regression']))).toEqual(['regression', 'P1'])
    expect(computeSeverityFromTags(new Set(['P3', 'full']))).toEqual(['full', 'P3'])
    expect(computeSeverityFromTags(new Set())).toEqual(['full', 'P3'])
    expect(computeSeverityFromTags(new Set(['smoke', 'regression', 'P1']))[0]).toBe('smoke')
  })

  it('exposes the valid upstream value sets', () => {
    expect(VALID_TEST_PRIORITIES).toEqual(new Set(['P0', 'P1', 'P2', 'P3']))
    expect(VALID_SCOPE_TAGS).toEqual(new Set(['smoke', 'regression', 'full']))
    expect(VALID_DEFECT_SEVERITIES).toEqual(new Set(['Critical', 'Major', 'Minor', 'Trivial']))
  })

  it('derives defect severity and priority from tc_priority', () => {
    expect(deriveDefectFields('P0')).toEqual(['Major', 'P2-High'])
    expect(deriveDefectFields('P3')).toEqual(['Trivial', 'P4-Low'])
    expect(deriveDefectFields('P0', new Set(['known-fail']))).toEqual(['Trivial', 'P4-Low'])
    expect(deriveDefectFields('')[0]).toBe('Minor')
    expect(defectPriorityRank('P1-Immediate')).toBeGreaterThan(defectPriorityRank('P2-High'))
    expect(defectPriorityRank('P2-High')).toBeGreaterThan(defectPriorityRank('P4-Low'))
    expect(defectPriorityRank('P0')).toBe(0)
    expect(defectSeverityRank('Critical')).toBeGreaterThan(defectSeverityRank('Major'))
    expect(defectSeverityRank('Minor')).toBeGreaterThan(defectSeverityRank('Trivial'))
  })
})

describe('module-map-io', () => {
  it('loads overrides and degrades missing or malformed files to empty', () => {
    const cwd = temp('module-map')
    expect(moduleMapIo.loadOverride(null)).toEqual({})
    expect(moduleMapIo.loadOverride(join(cwd, 'missing.json'))).toEqual({})
    write(cwd, 'bad.json', '{not json')
    expect(moduleMapIo.loadOverride(join(cwd, 'bad.json'))).toEqual({})
    writeJson(cwd, 'array.json', [1, 2])
    expect(moduleMapIo.loadOverride(join(cwd, 'array.json'))).toEqual({})
    writeJson(cwd, 'override.json', {
      arch_modules: { 'MOD-004': { module_name: 'override' } },
      path_to_module: [['features/tl_mqtt', 'MOD-004']],
      keyword_to_module: [['MQTT', 'MOD-004']],
    })
    const override = moduleMapIo.loadOverride(join(cwd, 'override.json'))
    const [paths, keywords, arch] = moduleMapIo.mergedMaps(
      override,
      [['features/tsp', 'MOD-001']],
      [['OTA', 'MOD-003']],
      { 'MOD-001': { module_name: 'tsp' } },
    )
    expect(paths).toEqual([['features/tl_mqtt', 'MOD-004'], ['features/tsp', 'MOD-001']])
    expect(keywords).toEqual([['MQTT', 'MOD-004'], ['OTA', 'MOD-003']])
    expect(arch).toEqual({ 'MOD-001': { module_name: 'tsp' }, 'MOD-004': { module_name: 'override' } })
  })
})

describe('find-module-candidates', () => {
  it('expands command literals, keywords, and path matches', () => {
    expect(findModuleCandidates.cmdHexVariants('0x0A00')).toContain('0x0A00')
    expect(findModuleCandidates.cmdHexVariants('0x0A00')).toContain('0x0A, 0x00')
    const expanded = findModuleCandidates.expandKeywords(['心跳'])
    expect(expanded).toContain('心跳')
    expect(expanded).toContain('heartbeat')
    expect(expanded).toContain('keepalive')
    expect(findModuleCandidates.inferModuleMatch('features/tl_mqtt/main.c')).toEqual([
      'MOD-004',
      'project/source/app_src/features/tl_mqtt',
    ])
    expect(findModuleCandidates.inferModuleMatch('unknown/path.c')[0]).toBe('mod-unknown')
  })

  it('probes candidates from the SW-ARCH module catalog and source tree', async () => {
    const cwd = temp('probe')
    write(cwd, 'project/specs/sw-arch/sw-arch-tlc25-2026.md', [
      '<!-- yxspec:block:module_catalog -->',
      '| module_id | module_name | layer | module_action | responsibility | parent_req_ids |',
      '|---|---|---|---|---|---|',
      '| MOD-004 | tl_mqtt | app | init | mqtt | SYS-REQ-1 |',
      '<!-- yxspec:endblock:module_catalog -->',
      '',
    ].join('\n'))
    write(cwd, 'project/source/app_src/features/tl_mqtt/main.c', '#define CMD 0x0A00\n/* IOT_ABILITY MQTT TL_MQTT keepalive heartbeat */\n')
    const results = findModuleCandidates.probe(resolve(cwd, 'project/source/app_src'), {
      cmdHex: '0x0A00',
      keywords: ['心跳'],
      top: 3,
      archDoc: 'project/specs/sw-arch/sw-arch-tlc25-2026.md',
      cwd,
    })
    expect(results.length).toBeGreaterThan(0)
    expect(results[0]?.module_id).toBe('MOD-004')
    expect(results[0]?.module_name).toBe('tl_mqtt')

    const result = await findModuleCandidates.run({
      sourceRoot: 'project/source/app_src',
      cmdHex: '0x0A00',
      keywords: '心跳',
      top: 3,
      archDoc: 'project/specs/sw-arch/sw-arch-tlc25-2026.md',
      pretty: true,
    }, { cwd })
    expect(result.exitCode).toBe(0)
    const parsed: unknown = JSON.parse(result.output)
    expect(Array.isArray(parsed)).toBe(true)
  })
})

describe('defect-report pipeline', () => {
  /** Build a minimal workspace with one failed case, source tree, and docs. */
  function workspace(): string {
    const cwd = temp('pipeline')
    write(cwd, 'project/traceability/mounts/templates/def-report.md.tpl', repoTemplate())
    write(cwd, 'project/specs/sw-arch/sw-arch-tlc25-2026.md', [
      '<!-- yxspec:block:module_catalog -->',
      '| module_id | module_name | layer | module_action | responsibility | parent_req_ids |',
      '|---|---|---|---|---|---|',
      '| MOD-004 | tl_mqtt | app | init | mqtt | SYS-REQ-1 |',
      '<!-- yxspec:endblock:module_catalog -->',
      '',
    ].join('\n'))
    write(cwd, 'project/specs/sys/sys-req-1.md', '### SYS-REQ-1 心跳保活\n\n设备应按周期上报心跳。\n')
    write(cwd, 'project/source/app_src/features/tl_mqtt/main.c', '#define CMD 0x0A00\n/* IOT_ABILITY MQTT TL_MQTT keepalive heartbeat */\n')
    const logs = 'project/tests/auto_test/logs/2026-01-01_120000'
    writeJson(cwd, `${logs}/run.json`, {
      run_id: '2026-01-01_120000',
      started: '2026-01-01 12:00:00',
      finished: '2026-01-01 12:01:00',
      duration: '1m',
      imei: '860000000000001',
      product_key: 'PK',
      total: 2,
      passed: 1,
      failed: 1,
      errored: 0,
      skipped: 0,
      cases: [
        {
          tc_id: 'TC-IF-BLE-001',
          tc_dir_name: 'TC-IF-BLE-001',
          status: 'failed',
          title: '心跳测试 -- @1.1',
          error: '等待上报超时',
          duration: 1,
        },
        {
          tc_id: 'TC-IF-BLE-002',
          tc_dir_name: 'TC-IF-BLE-002',
          status: 'passed',
          title: '通过用例',
        },
      ],
    })
    write(cwd, `${logs}/console.log`, '[TC-IF-BLE-001] @TC-IF-BLE-001 start\nwait timeout\n')
    write(cwd, `${logs}/device_asr.log`, 'TL_S recv command\n')
    write(cwd, `${logs}/TC-IF-BLE-001/api_calls.jsonl`, `${JSON.stringify({
      seq: 1,
      ts: '2026-01-01 12:00:01',
      service: 'TL_MQTT',
      method: 'POST',
      path: '/api/tl_mqtt/cmd',
      req: { cmd_hex: '0x0A00', msg_type: 'N_SET_GETINFO' },
      resp: { success: true, message: 'ok', data: { downlink_sent: true, downlink_result: { success: true } } },
      latency_ms: 10,
      http_status: 200,
    })}\n`)
    writeJson(cwd, `${logs}/TC-IF-BLE-001/assertions.json`, [
      { name: '等待上报 msg_type=N_SET_GETINFO', status: 20, error: '等待上报超时' },
    ])
    write(cwd, `${logs}/TC-IF-BLE-001/protocol_check.log`, 'timeout waiting N_SET_GETINFO\n')
    return cwd
  }

  it('builds def-ctx through context-build, renders reports, and enhances the batch', async () => {
    const cwd = workspace()
    const built = await contextBuild.run({
      logsRoot: 'project/tests/auto_test/logs',
      runId: '2026-01-01_120000',
      defectReportsRoot: 'project/tests/defect-reports',
      out: 'project/inputs/defect-report/def-ctx.json',
      sourceRoot: 'project/source/app_src',
      archDocDir: 'project/specs/sw-arch',
      archDocGlob: 'sw-arch-*.md',
      sysReqDocDir: 'project/specs/sys',
      sysReqDocGlob: 'sys-req-*.md',
      sqtTcDir: 'project/specs/sqt-tc',
      json: true,
    }, { cwd })
    expect(built.exitCode).toBe(0)
    const builtPayload = record(built.data)
    expect(builtPayload.ok).toBe(true)
    expect(builtPayload.step).toBe('defect-context')
    expect(builtPayload.defects).toBe(1)
    expect(builtPayload.failures).toBe(1)
    expect(builtPayload.clusters).toBe(0)

    const ctxPath = join(cwd, 'project/inputs/defect-report/def-ctx.json')
    expect(existsSync(ctxPath)).toBe(true)
    const ctx = record(JSON.parse(readFileSync(ctxPath, 'utf8')))
    expect(record(ctx.run).imei).toBe('860000000000001')
    expect(ctx.logs_dir).toBe('project/tests/auto_test/logs/2026-01-01_120000')
    const failures = ctx.failures as Array<Record<string, unknown>>
    const defects = ctx.defects as Array<Record<string, unknown>>
    expect(failures).toHaveLength(1)
    expect(defects).toHaveLength(1)
    expect(String(defects[0]?.def_id)).toMatch(/^def-\d{4}-0001$/)
    expect(defects[0]?.severity).toBe('Trivial')
    expect(defects[0]?.def_priority).toBe('P4-Low')
    const candidates = defects[0]?.candidate_modules as Array<Record<string, unknown>>
    expect(candidates[0]?.module_id).toBe('MOD-004')
    expect(defects[0]?.target_root_cause).toBe('协议/字段问题')
    expect(defects[0]?.responsibility_class).toBe('待确定')
    expect(ctx.non_def_cases).toHaveLength(1)

    const rendered = await reportRender.run({
      ctx: 'project/inputs/defect-report/def-ctx.json',
      defectReportsRoot: 'project/tests/defect-reports',
      logsRoot: 'project/tests/auto_test/logs',
      json: true,
    }, { cwd })
    expect(rendered.exitCode).toBe(0)
    const renderedPayload = record(rendered.data)
    expect(renderedPayload.ok).toBe(true)
    expect(renderedPayload.reports).toBe(1)
    expect(renderedPayload.defects).toBe(1)
    expect(renderedPayload.archive_logs).toBe(true)
    const batchAbs = resolve(cwd, String(renderedPayload.batch_dir))
    expect(existsSync(join(batchAbs, 'def-ctx.json'))).toBe(true)
    expect(existsSync(join(batchAbs, 'logs', 'run.json'))).toBe(true)
    const summaryPath = String(renderedPayload.summary)
    expect(existsSync(resolve(cwd, summaryPath))).toBe(true)
    const reportDirs = readdirSync(batchAbs, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith('def-'))
      .map(entry => entry.name)
    expect(reportDirs).toHaveLength(1)
    const reportPath = join(batchAbs, reportDirs[0] ?? '', 'report.md')
    const reportText = readFileSync(reportPath, 'utf8')
    expect(reportText).toContain('### 责任归属特别说明（AI 增强占位）')
    expect(reportText).not.toContain('{def.id}')

    const preVerify = await verifyDefectEnhancement.run({ batchDir: String(renderedPayload.batch_dir) }, { cwd })
    expect(preVerify.exitCode).toBe(1)
    expect(preVerify.output).toContain('anchor batch.non_def_cases is enhanced but heading still says placeholder')

    const enhanced = await enhancePatches.run({
      batchSummaryGlob: 'project/tests/defect-reports/*/defect-summary-*.md',
      out: 'project/inputs/defect-report/enhance-status.json',
      context: 'project/inputs/defect-report/final-ctx.json',
      json: true,
    }, { cwd })
    expect(enhanced.exitCode, `${enhanced.output}\n${JSON.stringify(enhanced.data)}`).toBe(0)
    const status = record(enhanced.data)
    expect(status.ok).toBe(true)
    expect(status.verify_ok).toBe(true)
    expect(status.shards).toBe(1)
    expect(status.applied).toBe(1)
    expect(status.cleanup_remaining).toBe(0)
    expect(existsSync(join(cwd, 'project/inputs/defect-report/enhance-status.json'))).toBe(true)
    expect(existsSync(join(cwd, 'project/inputs/defect-report/final-ctx.json'))).toBe(true)
    expect(readdirSync(batchAbs).filter(name => name.startsWith('enhancement'))).toEqual([])

    const reportAfter = readFileSync(reportPath, 'utf8')
    expect(reportAfter).not.toContain('### 责任归属特别说明（AI 增强占位）')
    expect(reportAfter).toContain('### 责任归属特别说明')
    expect(reportAfter).toContain('判定:')
    const finalVerify = await verifyDefectEnhancement.run({
      batchDir: String(renderedPayload.batch_dir),
      requireEnhanced: true,
      forbidProcessArtifacts: true,
    }, { cwd })
    expect(finalVerify.exitCode).toBe(0)
  })

  it('reports missing run.json and missing def-ctx with the original messages', async () => {
    const cwd = temp('errors')
    mkdirSync(join(cwd, 'logs'), { recursive: true })
    const missingRun = await buildDefContext.run({ logsDir: 'logs' }, { cwd })
    expect(missingRun.exitCode).toBe(1)
    expect(missingRun.output).toContain('ERROR: run.json 不存在或不可读')

    const missingCtx = await reportRender.run({
      ctx: 'missing.json',
      defectReportsRoot: 'reports',
      logsRoot: 'logs',
    }, { cwd })
    expect(missingCtx.exitCode).toBe(1)
    expect(missingCtx.output).toContain('[ERR] def-ctx.json 不存在：missing.json')

    const missingBatch = await verifyDefectEnhancement.run({ batchDir: 'no-such-batch' }, { cwd })
    expect(missingBatch.exitCode).toBe(1)
    expect(missingBatch.output).toContain('batch dir not found:')
  })

  it('rejects escaping patch paths', async () => {
    const cwd = temp('apply')
    mkdirSync(join(cwd, 'batch'), { recursive: true })
    writeJson(cwd, 'patch.json', {
      patches: [{
        path: '../escape.md',
        anchor_id: 'def.summary.responsibility',
        replacement: '判定: x\n证据: y\n下一步: z',
        evidence_refs: ['def-ctx.json'],
      }],
    })
    const result: ScriptResult = await applyEnhancementPatches.run({
      batchDir: 'batch',
      patchFile: 'patch.json',
    }, { cwd })
    expect(result.exitCode).toBe(1)
    expect(result.output).toContain('patch[1]: patch path escapes batch_dir: ../escape.md')
  })
})
