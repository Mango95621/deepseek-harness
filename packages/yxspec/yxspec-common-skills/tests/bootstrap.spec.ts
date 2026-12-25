/**
 * Behavior of the converted project-bootstrap and submodule-commit scripts.
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, normalize, resolve } from 'node:path'
import * as checkStructure from '../src/scripts/check-structure.ts'
import * as collectCheck from '../src/scripts/collect-check.ts'
import * as collectCheckPrd from '../src/scripts/collect-check-prd.ts'
import * as renderPrompt from '../src/scripts/render-prompt.ts'
import * as scanSrs from '../src/scripts/scan-srs.ts'
import * as submoduleCommit from '../src/scripts/submodule-commit.ts'
import {
  BlockingIOError,
  atomicWriteJson,
  atomicWriteText,
  isModuleId,
  pyJsonDumps,
  pyRepr,
  withFileLock,
} from '../src/scripts/commit-helpers.ts'
import type { ScriptResult } from '../src/types.ts'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.reverse()) cleanup()
  cleanups.length = 0
})

/** Create a temporary workspace removed after the test. */
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `dsh-common-${prefix}-`))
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

/** Whether a value is a JSON object record. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Parse a script's JSON output. */
function jsonOutput(result: ScriptResult): Record<string, unknown> {
  const parsed: unknown = JSON.parse(result.output)
  if (!isRecord(parsed)) throw new Error('output is not a JSON object')
  return parsed
}

/** Run git in a directory and fail on a non-zero exit. */
function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' })
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`)
  }
  return result.stdout
}

/** Initialize a repository with a local identity. */
function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true })
  git(dir, 'init', '-q')
  git(dir, 'config', 'user.email', 'test@example.invalid')
  git(dir, 'config', 'user.name', 'Test User')
}

describe('check-structure', () => {
  const PLAN = [
    '| 章节 | 裁定 |',
    '|---|---|',
    '| §1 概述 | 保留 |',
    '| §2 架构 | 保留 |',
    '| §9 附录 | 删除 |',
    '',
  ].join('\n')
  const DOC = [
    '# 架构',
    '## §1 概述',
    '正文',
    '## §2 架构',
    '```mermaid',
    'stateDiagram-v2',
    '  [*] --> Idle',
    '  Idle --> Run: ok',
    '```',
    '',
  ].join('\n')

  it('passes a consistent document and trimmed template', async () => {
    const cwd = temp('structure-ok')
    write(cwd, 'plan.md', PLAN)
    write(cwd, 'doc.md', DOC)
    write(cwd, 'tpl.md', '## §1 概述\n')
    const result = await checkStructure.run({ plan: 'plan.md', doc: 'doc.md', tpl: 'tpl.md' }, { cwd })
    expect(result.exitCode).toBe(0)
    expect(result.output).toBe('[OK] 结构校验全部通过')
  })

  it('reports structure, grep, fence, and mermaid violations with their exit codes', async () => {
    const cwd = temp('structure-bad')
    write(cwd, 'plan.md', PLAN)
    write(cwd, 'missing.md', '# 文档\n## §9 附录\n')
    const structure = await checkStructure.run({ plan: 'plan.md', doc: 'missing.md' }, { cwd })
    expect(structure.exitCode).toBe(1)
    expect(structure.output).toContain('[结构] plan 标记保留但文档缺失章节')
    expect(structure.output).toContain('[结构] plan 标记删除但文档仍含章节关键词')

    write(cwd, 'grep.md', '# {{X}}\n<!-- hint -->\n')
    const grep = await checkStructure.run({ plan: 'plan.md', doc: 'grep.md' }, { cwd })
    expect(grep.exitCode).toBe(2)
    expect(grep.output).toContain('[grep] doc 中 占位符 {{ 残留 1 处')
    expect(grep.output).toContain('[grep] doc 中 注释标记 <!-- 残留 1 处')

    write(cwd, 'tpl.md', 'VARIANT(a)\n')
    const tpl = await checkStructure.run({ plan: 'plan.md', tpl: 'tpl.md' }, { cwd })
    expect(tpl.exitCode).toBe(2)
    expect(tpl.output).toContain('[grep] tpl 中 VARIANT( 残留 1 处（剪裁不彻底）')

    write(cwd, 'fence.md', '<!-- MACHINE:x BEGIN -->\n')
    const fence = await checkStructure.run({ plan: 'plan.md', tpl: 'fence.md' }, { cwd })
    expect(fence.exitCode).toBe(3)
    expect(fence.output).toContain('[围栏] tpl MACHINE BEGIN(1)/END(0) 不配对')

    write(cwd, 'mermaid.md', '## §1 概述\n## §2 架构\n```mermaid\nstateDiagram-v2\n  A --> B: bad(1)\n```\n')
    const mermaid = await checkStructure.run({ plan: 'plan.md', doc: 'mermaid.md' }, { cwd })
    expect(mermaid.exitCode).toBe(1)
    expect(mermaid.output).toContain('[mermaid] stateDiagram 标签违规')
  })

  it('reports usage and file errors', async () => {
    const cwd = temp('structure-errors')
    write(cwd, 'plan.md', PLAN)
    const neither = await checkStructure.run({ plan: 'plan.md' }, { cwd })
    expect(neither.exitCode).toBe(4)
    expect(neither.output).toBe('--doc 与 --tpl 至少给一个')

    const noPlan = await checkStructure.run({ plan: 'none.md', doc: 'doc.md' }, { cwd })
    expect(noPlan.exitCode).toBe(4)
    expect(noPlan.output).toContain('[plan] 无法读取: [Errno 2]')

    const noDoc = await checkStructure.run({ plan: 'plan.md', doc: 'none.md' }, { cwd })
    expect(noDoc.exitCode).toBe(4)
    expect(noDoc.output).toContain('[file] 无法读取 none.md: [Errno 2]')

    write(cwd, 'badplan.md', 'no table here\n')
    const badPlan = await checkStructure.run({ plan: 'badplan.md', doc: 'doc.md' }, { cwd })
    expect(badPlan.exitCode).toBe(4)
    expect(badPlan.output).toContain('未解析到任何章节裁定行')
  })
})

describe('collect-check', () => {
  const BOUNDARY_RULES = {
    keep_whitelist: ['MODULE_ID_KEEP'],
    classes: {
      A_platform_mechanism: { modules: ['MODULE_ID_A'], title_patterns: ['平台编排'] },
      B_internal_middleware: { modules: ['MODULE_ID_B'] },
      C_fs_log_facility: { modules: ['MODULE_ID_C'] },
      D_test_debug: { modules: ['MODULE_ID_D'] },
      E_skeleton_stub: { title_patterns: ['骨架占位'] },
      F_internal_iface_detail: { merge_threshold: 1 },
    },
    scopes: {
      business: { apply_classes: ['A', 'B', 'C', 'D', 'E', 'F'] },
      'business+platform': { apply_classes: ['B', 'C', 'D', 'E', 'F'] },
      full: { apply_classes: [] },
    },
  }

  it('checks the watchdog timeline', async () => {
    const cwd = temp('watchdog')
    const missing = await collectCheck.run({ check: 'watchdog', groupId: 'G03', spawnDir: '.spawn' }, { cwd })
    expect(missing.exitCode).toBe(1)
    expect(missing.output).toBe('{"ok": false, "error": "worker_timeouts.jsonl_missing"}')

    const now = Math.trunc(Date.now() / 1000)
    write(cwd, '.spawn/worker_timeouts.jsonl', [
      'not json',
      JSON.stringify({ group_id: 'G01', start_ts: now - 9999 }),
      JSON.stringify({ group_id: 'G03', start_ts: now }),
      '',
    ].join('\n'))
    const fresh = await collectCheck.run(
      { check: 'watchdog', groupId: 'G03', spawnDir: '.spawn', timeout: 1800 },
      { cwd },
    )
    expect(fresh.exitCode).toBe(0)
    expect(jsonOutput(fresh)).toMatchObject({ ok: true, group_id: 'G03', timeout_s: 1800 })

    const old = await collectCheck.run(
      { check: 'watchdog', groupId: 'G01', spawnDir: '.spawn', timeout: 10 },
      { cwd },
    )
    expect(old.exitCode).toBe(1)
    expect(jsonOutput(old)).toMatchObject({ ok: false, error: 'watchdog_timeout', timeout_s: 10 })

    const absent = await collectCheck.run({ check: 'watchdog', groupId: 'G99', spawnDir: '.spawn' }, { cwd })
    expect(absent.exitCode).toBe(1)
    expect(jsonOutput(absent)).toEqual({ ok: false, error: 'start_ts_not_found', group_id: 'G99' })
  })

  it('validates decision JSON files', async () => {
    const cwd = temp('decision')
    const missing = await collectCheck.run({ check: 'decision', groupId: 'G03', spawnDir: '.spawn' }, { cwd })
    expect(missing.exitCode).toBe(1)
    expect(jsonOutput(missing).error).toBe('decision_file_not_landed')

    write(cwd, '.spawn/G03.decision.json', '{bad')
    const invalid = await collectCheck.run({ check: 'decision', groupId: 'G03', spawnDir: '.spawn' }, { cwd })
    expect(invalid.exitCode).toBe(2)
    expect(jsonOutput(invalid).error).toBe('decision_schema_invalid')

    writeJson(cwd, '.spawn/G03.decision.json', { group_id: 'G04', status: 'running' })
    const mismatched = await collectCheck.run({ check: 'decision', groupId: 'G03', spawnDir: '.spawn' }, { cwd })
    expect(mismatched.exitCode).toBe(2)
    const mismatch = jsonOutput(mismatched)
    expect(mismatch.group_id_mismatch).toBe('G04')
    expect(Array.isArray(mismatch.missing) && mismatch.missing.length).toBe(3)

    writeJson(cwd, '.spawn/G03.decision.json', {
      group_id: 'G03',
      status: 'running',
      fun_count: 1,
      if_count: 1,
      fragment_file: 'G03.fragment.md',
    })
    const badStatus = await collectCheck.run({ check: 'decision', groupId: 'G03', spawnDir: '.spawn' }, { cwd })
    expect(badStatus.exitCode).toBe(2)
    expect(jsonOutput(badStatus).bad_status).toBe('running')

    writeJson(cwd, '.spawn/G03.decision.json', {
      group_id: 'G03',
      status: 'done',
      fun_count: 2,
      if_count: 1,
      fragment_file: 'G03.fragment.md',
      tbd: ['a', 'b'],
    })
    const done = await collectCheck.run({ check: 'decision', groupId: 'G03', spawnDir: '.spawn' }, { cwd })
    expect(done.exitCode).toBe(0)
    expect(jsonOutput(done)).toEqual({
      ok: true,
      group_id: 'G03',
      status: 'done',
      fun_count: 2,
      if_count: 1,
      tbd_count: 2,
    })
  })

  it('validates fragment markers and content', async () => {
    const cwd = temp('fragment')
    const missing = await collectCheck.run({ check: 'fragment', groupId: 'G03', spawnDir: '.spawn' }, { cwd })
    expect(missing.exitCode).toBe(1)
    expect(jsonOutput(missing).error).toBe('fragment_missing')

    write(cwd, '.spawn/G03.fragment.md', '<!-- FRAGMENT:FUN:G03 -->\n')
    const incomplete = await collectCheck.run({ check: 'fragment', groupId: 'G03', spawnDir: '.spawn' }, { cwd })
    expect(incomplete.exitCode).toBe(3)
    expect(jsonOutput(incomplete).error).toBe('fragment_markers_incomplete')

    write(cwd, '.spawn/G03.fragment.md', [
      '<!-- FRAGMENT:FUN:G03 -->',
      'text only',
      '<!-- /FRAGMENT:FUN:G03 -->',
      '<!-- FRAGMENT:IF:G03 -->',
      '<!-- /FRAGMENT:IF:G03 -->',
      '',
    ].join('\n'))
    const empty = await collectCheck.run({ check: 'fragment', groupId: 'G03', spawnDir: '.spawn' }, { cwd })
    expect(empty.exitCode).toBe(3)
    expect(jsonOutput(empty).error).toBe('fragment_empty')

    const fragment = [
      '<!-- FRAGMENT:FUN:G03 -->',
      '#### A',
      '#### B',
      '<!-- /FRAGMENT:FUN:G03 -->',
      '<!-- FRAGMENT:IF:G03 -->',
      '#### C',
      '<!-- /FRAGMENT:IF:G03 -->',
      '',
    ].join('\n')
    write(cwd, '.spawn/G03.fragment.md', fragment)
    const ok = await collectCheck.run({ check: 'fragment', groupId: 'G03', spawnDir: '.spawn' }, { cwd })
    expect(ok.exitCode).toBe(0)
    expect(jsonOutput(ok)).toEqual({
      ok: true,
      group_id: 'G03',
      fun_headings: 2,
      if_headings: 1,
      bytes: Buffer.byteLength(fragment, 'utf8'),
    })
  })

  it('validates params files', async () => {
    const cwd = temp('params')
    const missing = await collectCheck.run({ check: 'params', paramsFile: 'none.json' }, { cwd })
    expect(missing.exitCode).toBe(4)
    expect(jsonOutput(missing)).toEqual({
      ok: false,
      error: 'params_file_not_found',
      path: 'none.json',
    })

    write(cwd, 'bad.json', '{oops')
    const invalid = await collectCheck.run({ check: 'params', paramsFile: 'bad.json' }, { cwd })
    expect(invalid.exitCode).toBe(4)
    expect(jsonOutput(invalid).error).toBe('params_invalid_json')

    writeJson(cwd, 'partial.json', { group_id: 'G03' })
    const partial = await collectCheck.run({ check: 'params', paramsFile: 'partial.json' }, { cwd })
    expect(partial.exitCode).toBe(4)
    const missingFields = jsonOutput(partial).missing
    expect(Array.isArray(missingFields)).toBe(true)
    expect(missingFields).toContain('fun_section')
    expect(missingFields).toContain('processes(non-empty list)')

    writeJson(cwd, 'empty.json', {
      group_id: 'G03',
      group_name: 'n',
      spec_id: 's',
      fun_section: '4.1',
      if_section: '5.1',
      temp_id_prefix: 'T',
      processes: [],
    })
    const empty = await collectCheck.run({ check: 'params', paramsFile: 'empty.json' }, { cwd })
    expect(empty.exitCode).toBe(4)
    expect(jsonOutput(empty).missing).toEqual(['processes(non-empty list)'])

    writeJson(cwd, 'ok.json', {
      group_id: 'G03',
      group_name: 'n',
      spec_id: 's',
      fun_section: '4.1',
      if_section: '5.1',
      temp_id_prefix: 'T',
      processes: [{ modules: [{}, {}] }, { modules: [{}] }],
    })
    const ok = await collectCheck.run({ check: 'params', paramsFile: 'ok.json' }, { cwd })
    expect(ok.exitCode).toBe(0)
    expect(jsonOutput(ok)).toEqual({ ok: true, group_id: 'G03', processes: 2, modules: 3 })
  })

  it('classifies SRS boundary candidates and writes the report', async () => {
    const cwd = temp('boundary')
    const noFile = await collectCheck.run({ check: 'boundary', swrsFile: 'none.md' }, { cwd })
    expect(noFile.exitCode).toBe(5)
    expect(jsonOutput(noFile).error).toBe('swrs_file_not_found')

    write(cwd, 'swrs.md', '## 4.1 业务\n')
    const noRules = await collectCheck.run({ check: 'boundary', swrsFile: 'swrs.md' }, { cwd })
    expect(noRules.exitCode).toBe(5)
    const noRulesOutput = jsonOutput(noRules)
    expect(noRulesOutput.error).toBe('boundary_rules_not_found')
    expect(String(noRulesOutput.path)).toContain('boundary_rules.json')

    writeJson(cwd, 'yxspec-skills/common/project-bootstrap/references/boundary_rules.json', BOUNDARY_RULES)
    write(cwd, 'swrs.md', [
      '## 4.1 业务',
      '#### SPEC-SWR-FUN-0001：电源控制',
      '- **实现追溯**: `MODULE_ID_KEEP` 提供',
      '#### SPEC-SWR-FUN-0002：平台编排',
      '- **实现追溯**: `MODULE_ID_A`',
      '#### SPEC-SWR-FUN-0003：普通业务',
      '- **实现追溯**: `MODULE_ID_X`',
      '#### SPEC-SWR-FUN-0004：中间件',
      '- **实现追溯**: `MODULE_ID_B`',
      '#### SPEC-SWR-FUN-0005：骨架占位',
      '- **实现追溯**: `MODULE_ID_Y`',
      '## 5.1 接口',
      '#### SPEC-SWR-IF-0001：接口一',
      '- **实现追溯**: `MODULE_ID_X`',
      '#### SPEC-SWR-IF-0002：接口二',
      '- **实现追溯**: `MODULE_ID_X`',
      '',
    ].join('\n'))

    mkdirSync(join(cwd, '.spawn'), { recursive: true })
    const result = await collectCheck.run({
      check: 'boundary',
      swrsFile: 'swrs.md',
      scope: 'business',
      outReport: '.spawn/boundary_report.json',
    }, { cwd })
    expect(result.exitCode).toBe(0)
    expect(jsonOutput(result)).toEqual({
      ok: true,
      scope: 'business',
      total: 7,
      drop_total: 2,
      to_tbd_total: 1,
      keep_total: 4,
      merge_hint_mods: 1,
      report: normalize('.spawn/boundary_report.json'),
    })
    const report = JSON.parse(readFileSync(join(cwd, '.spawn/boundary_report.json'), 'utf8')) as Record<string, unknown>
    expect(report['drop_total']).toBe(2)
    expect(report['merge_hints']).toEqual([
      { mod: 'MODULE_ID_X', if_count: 2, ids: ['SPEC-SWR-IF-0001', 'SPEC-SWR-IF-0002'] },
    ])
    expect(Array.isArray(report['detail_drop_or_tbd']) && report['detail_drop_or_tbd'].length).toBe(3)

    const platform = await collectCheck.run({
      check: 'boundary',
      swrsFile: 'swrs.md',
      scope: 'business+platform',
    }, { cwd })
    expect(platform.exitCode).toBe(0)
    expect(jsonOutput(platform)).toMatchObject({ drop_total: 1, to_tbd_total: 1, keep_total: 5 })

    const unknownScope = await collectCheck.run({
      check: 'boundary',
      swrsFile: 'swrs.md',
      scope: 'bogus' as 'business',
    }, { cwd })
    expect(unknownScope.exitCode).toBe(5)
    expect(jsonOutput(unknownScope)).toEqual({ ok: false, error: 'unknown_scope', scope: 'bogus' })
  })

  it('requires the mode-specific arguments', async () => {
    const cwd = temp('collect-args')
    const params = await collectCheck.run({ check: 'params' }, { cwd })
    expect(params.exitCode).toBe(2)
    expect(jsonOutput(params)).toEqual({ ok: false, error: '--params-file required' })

    const boundary = await collectCheck.run({ check: 'boundary' }, { cwd })
    expect(boundary.exitCode).toBe(2)
    expect(jsonOutput(boundary)).toEqual({ ok: false, error: '--swrs-file required' })

    const missingGroup = await collectCheck.run({ check: 'decision', spawnDir: '.spawn' }, { cwd })
    expect(missingGroup.exitCode).toBe(2)
    expect(jsonOutput(missingGroup)).toEqual({ ok: false, error: '--group-id and --spawn-dir required' })
  })
})

describe('collect-check-prd', () => {
  it('validates PRD decision and fragment checks', async () => {
    const cwd = temp('prd')
    writeJson(cwd, '.spawn/P03.decision.json', {
      group_id: 'P03',
      status: 'done',
      f_count: 4,
      nfr_count: 2,
      fragment_file: 'P03.fragment.md',
      oi: ['x'],
      tbd: ['y', 'z'],
    })
    const decision = await collectCheckPrd.run({ check: 'decision', groupId: 'P03', spawnDir: '.spawn' }, { cwd })
    expect(decision.exitCode).toBe(0)
    expect(jsonOutput(decision)).toEqual({
      ok: true,
      group_id: 'P03',
      status: 'done',
      f_count: 4,
      nfr_count: 2,
      oi_count: 1,
      tbd_count: 2,
    })

    write(cwd, '.spawn/P03.fragment.md', [
      '<!-- FRAGMENT:F:P03 -->',
      '| REQ-F-001 | 名称 | 描述 |',
      '<!-- /FRAGMENT:F:P03 -->',
      '<!-- FRAGMENT:NFR:P03 -->',
      '<!-- NFR-EMPTY: 性能类无源 -->',
      '<!-- /FRAGMENT:NFR:P03 -->',
      '',
    ].join('\n'))
    const fragment = await collectCheckPrd.run({ check: 'fragment', groupId: 'P03', spawnDir: '.spawn' }, { cwd })
    expect(fragment.exitCode).toBe(0)
    expect(jsonOutput(fragment)).toMatchObject({ ok: true, f_rows: 1, nfr_rows: 0 })

    write(cwd, '.spawn/P03.fragment.md', [
      '<!-- FRAGMENT:F:P03 -->',
      '3.2.[FC-1] 占位',
      '<!-- /FRAGMENT:F:P03 -->',
      '<!-- FRAGMENT:NFR:P03 -->',
      '<!-- /FRAGMENT:NFR:P03 -->',
      '',
    ].join('\n'))
    const emptyNfr = await collectCheckPrd.run({ check: 'fragment', groupId: 'P03', spawnDir: '.spawn' }, { cwd })
    expect(emptyNfr.exitCode).toBe(3)
    expect(jsonOutput(emptyNfr).error).toBe('nfr_block_empty_without_marker')

    write(cwd, '.spawn/P03.fragment.md', [
      '<!-- FRAGMENT:F:P03 -->',
      '<!-- /FRAGMENT:F:P03 -->',
      '<!-- FRAGMENT:NFR:P03 -->',
      '<!-- NFR-EMPTY: 无源 -->',
      '<!-- /FRAGMENT:NFR:P03 -->',
      '',
    ].join('\n'))
    const emptyF = await collectCheckPrd.run({ check: 'fragment', groupId: 'P03', spawnDir: '.spawn' }, { cwd })
    expect(emptyF.exitCode).toBe(3)
    expect(jsonOutput(emptyF).error).toBe('fragment_empty')
  })

  it('validates PRD params and reports description leaks', async () => {
    const cwd = temp('prd-leak')
    writeJson(cwd, 'params.json', {
      group_id: 'P03',
      group_name: 'n',
      spec_id: 's',
      fc_list: ['FC-1', 'FC-2'],
      srs_sections: ['4.1'],
      temp_id_prefix: 'T',
    })
    const params = await collectCheckPrd.run({ check: 'params', paramsFile: 'params.json' }, { cwd })
    expect(params.exitCode).toBe(0)
    expect(jsonOutput(params)).toEqual({ ok: true, group_id: 'P03', fc_list: 2, srs_sections: 1 })

    writeJson(cwd, 'yxspec-skills/common/project-bootstrap/references/boundary_rules.json', {
      leak_patterns: { patterns: ['MODULE_ID_', 'topic_', 'TL_A/'] },
    })
    write(cwd, 'prd.md', [
      '| REQ-F-001 | 名称 | 描述含 MODULE_ID_X 与 topic_foo | 高 | a | b | c | d | e |',
      '| REQ-N-001 | 名称 | MODULE_ID_X | 高 | a | b | c | d | e |',
      '| D1-PRD-F-002 | 名称 | 正常描述 | 高 | a | b | c | d | e |',
      '| D1-PRD-F-003 | 名称 | TL_A/x | 高 | a | b | c | d | e |',
      '',
    ].join('\n'))
    const leak = await collectCheckPrd.run({
      check: 'leak',
      prdFile: 'prd.md',
      outReport: 'reports/leak.json',
    }, { cwd })
    expect(leak.exitCode).toBe(0)
    expect(jsonOutput(leak)).toEqual({
      ok: true,
      candidate_total: 2,
      report: normalize('reports/leak.json'),
    })
    const report = JSON.parse(readFileSync(join(cwd, 'reports/leak.json'), 'utf8')) as Record<string, unknown>
    expect(report['file']).toBe('prd.md')
    expect(report['rows_scanned_kind']).toBe('REQ-F')
    expect(report['candidates']).toEqual([
      {
        line: 1,
        req_id: 'REQ-F-001',
        desc: '描述含 MODULE_ID_X 与 topic_foo',
        hit_patterns: ['MODULE_ID_', 'topic_'],
      },
      {
        line: 4,
        req_id: 'D1-PRD-F-003',
        desc: 'TL_A/x',
        hit_patterns: ['TL_A/'],
      },
    ])

    write(cwd, 'clean.md', '| REQ-F-010 | 名称 | 纯产品描述 | 高 | a | b | c | d | e |\n')
    const noLeak = await collectCheckPrd.run({ check: 'leak', prdFile: 'clean.md' }, { cwd })
    expect(noLeak.exitCode).toBe(0)
    expect(jsonOutput(noLeak)).toEqual({ ok: true, candidate_total: 0, report: null })
  })
})

describe('render-prompt', () => {
  it('replaces anchors longest-first without double substitution', async () => {
    const cwd = temp('render')
    write(cwd, 'tpl.md', '{{NAME_LONG}} {{NAME}} {{N}} $HOME\r\n')
    const result = await renderPrompt.run({
      prompt: 'tpl.md',
      map: ['{{NAME}}=Short', '{{NAME_LONG}}=Long', '{{N}}=$&$1$$'],
      require: ['{{NAME}}'],
    }, { cwd })
    expect(result.exitCode).toBe(0)
    expect(result.output).toBe('Long Short $&$1$$ $HOME\r\n')
    expect(result.data).toEqual({
      ok: true,
      prompt: 'tpl.md',
      replacements: { '{{NAME_LONG}}': 1, '{{NAME}}': 1, '{{N}}': 1 },
      declared: ['{{NAME_LONG}}', '{{NAME}}', '{{N}}'],
    })

    write(cwd, 'nested.md', '{{A}} {{B}}')
    const nested = await renderPrompt.run({
      prompt: 'nested.md',
      map: ['{{A}}=x{{B}}', '{{B}}=42'],
    }, { cwd })
    expect(nested.exitCode).toBe(0)
    expect(nested.output).toBe('x{{B}} 42')
  })

  it('reports usage, duplicate, missing-anchor, and read errors', async () => {
    const cwd = temp('render-errors')
    write(cwd, 'tpl.md', 'Hello {{NAME}}\n')
    const badMap = await renderPrompt.run({ prompt: 'tpl.md', map: ['=x'] }, { cwd })
    expect(badMap.exitCode).toBe(2)
    expect(badMap.output).toBe('{"ok": false, "error": "--map expects ANCHOR=VALUE, got: \'=x\'"}')

    const duplicate = await renderPrompt.run({ prompt: 'tpl.md', map: ['a=1', 'a=2'] }, { cwd })
    expect(duplicate.exitCode).toBe(2)
    expect(duplicate.output).toBe('{"ok": false, "error": "duplicate anchor: \'a\'"}')

    const missing = await renderPrompt.run({
      prompt: 'tpl.md',
      map: ['{{NAME}}=A'],
      require: ['Hello'],
    }, { cwd })
    expect(missing.exitCode).toBe(3)
    expect(missing.output).toBe('{"ok": false, "error": "REQUIRED_ANCHOR_MISSING", "missing": ["Hello"]}')

    const io = await renderPrompt.run({ prompt: 'missing.md', map: ['a=b'] }, { cwd })
    expect(io.exitCode).toBe(4)
    expect(io.output).toContain('read failed: [Errno 2] No such file or directory')
  })
})

describe('scan-srs', () => {
  it('writes the SRS inventory and reports counts', async () => {
    const cwd = temp('scan')
    const srs = [
      '# SRS',
      '## 4.1 业务功能',
      '#### SPEC-SWR-FUN-0001：登录流程',
      '#### SPEC-SWR-FUN-0002：注册流程',
      '## 5.1 接口功能',
      '#### SPEC-SWR-IF-0001：登录接口',
      '',
    ].join('\n')
    write(cwd, 'srs.md', srs)
    const result = await scanSrs.run({ srsFile: 'srs.md', out: '.spawn/srs_scan.md' }, { cwd })
    expect(result.exitCode).toBe(0)
    expect(jsonOutput(result)).toEqual({
      ok: true,
      total: 3,
      fun: 2,
      if: 1,
      sections: 2,
      out: normalize('.spawn/srs_scan.md'),
    })
    expect(readFileSync(join(cwd, '.spawn/srs_scan.md'), 'utf8')).toBe([
      '# SRS 盘点（swr-srs-to-prd Phase 0）',
      '',
      '- 上游：`srs.md`（6 行）',
      '- 条目总数：3（FUN 2 / IF 1）',
      '- 功能域子节：2 个',
      '',
      '| SRS 子节 | FUN | IF | 标题抽样 |',
      '|---|---:|---:|---|',
      '| §4.1 业务功能 | 2 | 0 | 0001 登录流程；0002 注册流程 |',
      '| §5.1 接口功能 | 0 | 1 | 0001 登录接口 |',
      '',
      '> 分组依据 srs_domain_hints（references/prd-anchor-spec.yaml）；',
      '> 每组吸收条目 ≤60，超出按条目语义面拆组。',
      '',
    ].join('\n'))
  })

  it('reports missing files and skeleton documents', async () => {
    const cwd = temp('scan-errors')
    const missing = await scanSrs.run({ srsFile: 'none.md', out: 'out.md' }, { cwd })
    expect(missing.exitCode).toBe(1)
    expect(jsonOutput(missing)).toEqual({ ok: false, error: 'srs_file_not_found', path: 'none.md' })

    write(cwd, 'skeleton.md', '# SRS\n## 4.1 空\n')
    const skeleton = await scanSrs.run({ srsFile: 'skeleton.md', out: 'out.md' }, { cwd })
    expect(skeleton.exitCode).toBe(2)
    const output = jsonOutput(skeleton)
    expect(output.error).toBe('srs_skeleton_no_entries')
    expect(output.hint).toContain('code-to-srs')
  })
})

describe('submodule-commit', () => {
  it('rejects non-repositories and empty file lists', async () => {
    const cwd = temp('commit-errors')
    const notRepo = await submoduleCommit.run({
      files: 'a.txt',
      prefix: 'Added',
      messageBody: 'x',
      json: true,
    }, { cwd })
    expect(notRepo.exitCode).toBe(2)
    expect(jsonOutput(notRepo)).toMatchObject({
      status: 'failed',
      blockers: [{ type: 'not_a_git_repo', path: resolve(cwd) }],
    })

    const human = await submoduleCommit.run({
      files: 'a.txt',
      prefix: 'Added',
      messageBody: 'x',
    }, { cwd })
    expect(human.exitCode).toBe(2)
    expect(human.output).toContain('status: failed')
    expect(human.output).toContain("blockers:\n  - {'type': 'not_a_git_repo'")

    initRepo(cwd)
    const empty = await submoduleCommit.run({
      files: ' , ',
      prefix: 'Added',
      messageBody: 'x',
      json: true,
    }, { cwd })
    expect(empty.exitCode).toBe(2)
    expect(jsonOutput(empty)).toMatchObject({
      status: 'failed',
      blockers: [{ type: 'empty_files_arg' }],
    })
  })

  it('groups files in dry-run mode and reports missing or uninitialized targets', async () => {
    const cwd = temp('commit-dry')
    initRepo(cwd)
    write(cwd, '.gitmodules', [
      '[submodule "mod"]',
      '\tpath = sub/mod',
      '\turl = https://example.invalid/mod.git',
      '[submodule "uninit"]',
      '\tpath = uninit',
      '\turl = https://example.invalid/uninit.git',
      '',
    ].join('\n'))
    write(cwd, 'main.txt', 'main\n')
    write(cwd, 'sub/mod/a.txt', 'a\n')
    mkdirSync(join(cwd, 'sub/mod/.git'), { recursive: true })
    write(cwd, 'uninit/b.txt', 'b\n')

    const dry = await submoduleCommit.run({
      files: 'main.txt, sub/mod/a.txt',
      prefix: 'Added',
      messageBody: 'dry run',
      dryRun: true,
      json: true,
    }, { cwd })
    expect(dry.exitCode).toBe(0)
    const summary = jsonOutput(dry)
    expect(summary).toMatchObject({
      status: 'ok',
      main_sha: 'dryrun',
      submodule_shas: { 'sub/mod': 'dryrun' },
      files_committed: 2,
    })
    expect(summary.groups).toEqual([
      {
        target: 'submodule:sub/mod',
        files: ['sub/mod/a.txt'],
        sha: 'dryrun',
        commit_message: 'Added: dry run',
      },
      {
        target: 'main',
        files: ['main.txt'],
        sha: 'dryrun',
        commit_message: 'Added: dry run',
      },
    ])

    const partial = await submoduleCommit.run({
      files: 'main.txt,missing.txt,uninit/b.txt',
      prefix: 'Added',
      messageBody: 'partial',
      dryRun: true,
      json: true,
    }, { cwd })
    expect(partial.exitCode).toBe(1)
    const partialSummary = jsonOutput(partial)
    expect(partialSummary.status).toBe('partial')
    expect(partialSummary.blockers).toEqual([
      { type: 'file_not_found', path: 'missing.txt' },
      { type: 'submodule_not_initialized', path: 'uninit' },
    ])

    const human = await submoduleCommit.run({
      files: 'main.txt,sub/mod/a.txt',
      prefix: 'Added',
      messageBody: 'dry run',
      dryRun: true,
    }, { cwd })
    expect(human.exitCode).toBe(0)
    expect(human.output).toContain('status: ok')
    expect(human.output).toContain('main_sha: dryrun')
    expect(human.output).toContain('  - sub/mod: dryrun')
    expect(human.output).toContain('  - submodule:sub/mod: dryrun (1 files)')
  })

  it('commits main and submodule files separately', async () => {
    const cwd = temp('commit-real')
    initRepo(cwd)
    initRepo(join(cwd, 'sub/mod'))
    write(cwd, '.gitmodules', '[submodule "mod"]\n\tpath = sub/mod\n\turl = https://example.invalid/mod.git\n')
    write(cwd, 'main.txt', 'main\n')
    write(cwd, 'sub/mod/a.txt', 'a\n')

    const first = await submoduleCommit.run({
      files: 'main.txt,sub/mod/a.txt',
      prefix: 'Fixed',
      messageBody: 'split commit',
      json: true,
    }, { cwd })
    expect(first.exitCode).toBe(0)
    const summary = jsonOutput(first)
    expect(summary.status).toBe('ok')
    expect(typeof summary.main_sha).toBe('string')
    expect(String(summary.main_sha).length).toBe(10)
    expect(summary.submodule_shas).toEqual({ 'sub/mod': expect.any(String) })
    expect(summary.files_committed).toBe(2)

    expect(git(cwd, 'log', '--format=%s', '-1').trim()).toBe('Fixed: split commit')
    expect(git(join(cwd, 'sub/mod'), 'log', '--format=%s', '-1').trim()).toBe('Fixed: split commit')
    const mainFiles = git(cwd, 'show', '--name-only', '--format=', 'HEAD')
    expect(mainFiles).toContain('main.txt')
    expect(mainFiles).not.toContain('sub/mod/a.txt')

    const second = await submoduleCommit.run({
      files: 'main.txt,sub/mod/a.txt',
      prefix: 'Fixed',
      messageBody: 'split commit',
      json: true,
    }, { cwd })
    expect(second.exitCode).toBe(1)
    expect(jsonOutput(second)).toMatchObject({
      status: 'nothing_to_commit',
      main_sha: null,
      files_committed: 0,
    })
  })
})

describe('commit-helpers', () => {
  it('writes atomically, locks sidecars, and formats Python-compatible JSON', () => {
    const cwd = temp('helpers')
    atomicWriteText(join(cwd, 'nested/a.txt'), 'hello\n')
    expect(readFileSync(join(cwd, 'nested/a.txt'), 'utf8')).toBe('hello\n')

    atomicWriteJson(join(cwd, 'data.json'), { name: '中文', count: 2 })
    expect(readFileSync(join(cwd, 'data.json'), 'utf8')).toBe('{\n  "name": "中文",\n  "count": 2\n}')

    const target = join(cwd, 'locked.txt')
    writeFileSync(target, 'x', 'utf8')
    let nestedError: unknown
    withFileLock(target, () => {
      expect(existsSync(join(cwd, '.locked.txt.lock'))).toBe(true)
      try {
        withFileLock(target, () => undefined, { blocking: false })
      } catch (error) {
        nestedError = error
      }
    })
    expect(nestedError).toBeInstanceOf(BlockingIOError)
    expect(existsSync(join(cwd, '.locked.txt.lock'))).toBe(false)

    expect(isModuleId('MOD-001')).toBe(true)
    expect(isModuleId('MOD-01')).toBe(false)
    expect(pyRepr({ type: 'x', path: 'a\\b' })).toBe("{'type': 'x', 'path': 'a\\\\b'}")
    expect(pyJsonDumps({ ok: false, list: [1, '中文'] })).toBe('{"ok": false, "list": [1, "中文"]}')
    expect(pyJsonDumps({ ok: false, value: '中文' }, { ensureAscii: true }))
      .toBe('{"ok": false, "value": "\\u4e2d\\u6587"}')
  })
})
