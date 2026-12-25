/**
 * Behavior of the converted SWE.4 unit-test pipeline scripts: gates, scope
 * queue, dependency scan, scenario/brief/collect/report checks, prompt
 * rendering, and report generation.
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as gateCheck from '../src/scripts/gate-check.ts'
import * as renderPrompt from '../src/scripts/render-prompt.ts'
import * as briefCheck from '../src/scripts/brief-check.ts'
import * as scenarioCheck from '../src/scripts/scenario-check.ts'
import * as collectCheck from '../src/scripts/collect-check.ts'
import * as depScan from '../src/scripts/dep-scan.ts'
import * as scopeScan from '../src/scripts/scope-scan.ts'
import * as reportCheck from '../src/scripts/report-check.ts'
import * as utReport from '../src/scripts/ut-report.ts'
import type { ScriptResult } from '../src/types.ts'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.reverse()) cleanup()
  cleanups.length = 0
})

/** Create a temporary workspace removed after the test. */
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `dsh-ut-${prefix}-`))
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

describe('gate-check', () => {
  it('passes when all gates and run parameters are present', async () => {
    const cwd = temp('gate')
    write(cwd, 'project/source/app_src/a.c', 'int x;\n')
    write(cwd, 'project/specs/sw-mdg/sw-mdg-1-index-simple.md', '# mdg\n')
    write(cwd, 'project/tests/CMakeLists.txt', 'cmake_minimum_required(VERSION 3.16)\n')
    const result = await gateCheck.run({
      sourceCGlob: 'project/source/**/*.c',
      codingContractGlobs: 'project/specs/sw-mdg/sw-mdg-*-index-simple.md,project/specs/coding-plan/*.md',
      testsCmake: 'project/tests/CMakeLists.txt',
      appBranch: 'main',
      repoUrl: 'https://git.example.com/team/repo.git',
    }, { cwd })
    expect(result.exitCode).toBe(0)
    const output = jsonOutput(result)
    expect(output.ok).toBe(true)
    const stats = output.stats
    expect(isRecord(stats)).toBe(true)
    if (!isRecord(stats)) return
    expect(stats.gate1_c_sources).toBe(1)
    expect(stats.gate5_tests_cmake).toBe(true)
    expect(stats.run_parameters).toEqual({
      app_branch: 'main',
      repo_url: 'https://git.example.com/team/repo.git',
      repo_dir: 'repo',
    })
  })

  it('reports missing gates and required parameters', async () => {
    const cwd = temp('gate-fail')
    const result = await gateCheck.run({
      sourceCGlob: 'none/*.c',
      codingContractGlobs: 'none/*.md',
      testsCmake: 'project/tests/CMakeLists.txt',
      frameworkRootOptional: false,
    }, { cwd })
    expect(result.exitCode).toBe(1)
    const output = jsonOutput(result)
    const issues = output.issues
    expect(Array.isArray(issues)).toBe(true)
    expect(JSON.stringify(issues)).toContain('G1 失败')
    expect(JSON.stringify(issues)).toContain('G2 失败')
    expect(JSON.stringify(issues)).toContain('测试框架未初始化')
    expect(JSON.stringify(issues)).toContain('--app-branch 未配置')
    expect(JSON.stringify(issues)).toContain('--repo-url 未配置')
    const stats = output.stats
    expect(isRecord(stats) && stats.gate5_enforced).toBe(true)
  })
})

describe('render-prompt', () => {
  it('replaces anchors longest-first without double replacement and keeps dollar signs literal', async () => {
    const cwd = temp('render')
    write(cwd, 'tpl.md', 'Hello {{NAME}} {{NAME_LONG}} {{N}} $HOME\r\n')
    const result = await renderPrompt.run({
      prompt: 'tpl.md',
      map: ['{{NAME}}=Short', '{{NAME_LONG}}=Long', '{{N}}=$&$1$$'],
      require: ['{{NAME}}'],
    }, { cwd })
    expect(result.exitCode).toBe(0)
    expect(result.output).toBe('Hello Short Long $&$1$$ $HOME\r\n')
    expect(result.data).toEqual({
      ok: true,
      prompt: 'tpl.md',
      replacements: { '{{NAME_LONG}}': 1, '{{NAME}}': 1, '{{N}}': 1 },
      declared: ['{{NAME_LONG}}', '{{NAME}}', '{{N}}'],
    })
  })

  it('reports usage, missing-anchor, residue, and read failures', async () => {
    const cwd = temp('render-errors')
    write(cwd, 'tpl.md', 'Hello {{NAME}} and {{N}}\n')
    const badMap = await renderPrompt.run({ prompt: 'tpl.md', map: ['=x'] }, { cwd })
    expect(badMap.exitCode).toBe(2)
    expect(badMap.output).toBe('{"ok": false, "error": "--map expects ANCHOR=VALUE, got: \'=x\'"}')

    const missing = await renderPrompt.run({
      prompt: 'tpl.md',
      map: ['{{NAME}}=A'],
      require: ['Hello'],
    }, { cwd })
    expect(missing.exitCode).toBe(3)
    expect(missing.output).toBe('{"ok": false, "error": "REQUIRED_ANCHOR_MISSING", "missing": ["Hello"]}')

    const residue = await renderPrompt.run({
      prompt: 'tpl.md',
      map: ['{{NAME}}=x{{N}}', '{{N}}=42'],
    }, { cwd })
    expect(residue.exitCode).toBe(3)
    expect(residue.output).toBe('{"ok": false, "error": "ANCHOR_RESIDUE", "residue": {"{{N}}": 1}}')

    const io = await renderPrompt.run({ prompt: 'missing.md', map: ['a=b'] }, { cwd })
    expect(io.exitCode).toBe(4)
    expect(io.output).toContain('[Errno 2] No such file or directory')
  })
})

const BRIEF_TEXT = `# brief
## §1 范围
- 模块实现源文件 source_files_impl（强制全量）：
- project/source/app_src/a.c
- 排除源文件 excluded_source_files：
- N/A
effective_test_scope: full
### §1.1 子表
## §2 概述
## §3.1 接口
## §3.2 场景
| 场景ID | 场景键 |
|---|---|
| MOD001-FUNC-NORMAL | normal_ok |
## §3.3 义务
| 义务ID | 说明 |
|---|---|
| COV-1 | x |
## §3.4 hint
| hint | 说明 |
|---|---|
| h1 | y |
## §3.5 其他
## §4 收尾
`

function setupBrief(cwd: string, ok: boolean): void {
  writeJson(cwd, 'project/tasks/task_sw_ut.json', {
    modules: [{ module_id: 'MOD-001', effective_test_scope: 'full', done: false, status: 'pending' }],
  })
  writeJson(cwd, 'project/inputs/extracted/swe-ut/dep-mod-001.json', {
    source_files_impl: ['project/source/app_src/a.c'],
    fallback_note: '',
    coverage_obligations: [{ obligation_id: 'COV-MOD001-001' }],
    first_pass_coverage_hints: [{ hint: 'h1' }],
    entries: [{ name: 'a' }],
  })
  write(cwd, 'project/inputs/extracted/swe-ut/mod-001-scenarios.md',
    '| 场景ID | 场景键 |\n|---|---|\n| MOD001-FUNC-NORMAL | normal_ok |\n')
  const text = ok
    ? BRIEF_TEXT
    : BRIEF_TEXT.replace('## §3.5 其他\n', '').replace('- project/source/app_src/a.c', '- project/source/app_src/b.c')
  write(cwd, 'project/inputs/extracted/swe-ut/sw-ut-brief-mod-001.md', text)
}

function briefArgs() {
  return {
    briefDir: 'project/inputs/extracted/swe-ut',
    queue: 'project/tasks/task_sw_ut.json',
    depDir: 'project/inputs/extracted/swe-ut',
    prefix: 'sw-ut-brief-mod',
    template: 'templates/brief.md.tpl',
    json: true,
  }
}

describe('brief-check', () => {
  it('passes a complete brief pack', async () => {
    const cwd = temp('brief')
    setupBrief(cwd, true)
    const result = await briefCheck.run(briefArgs(), { cwd })
    expect(result.exitCode).toBe(0)
    expect(jsonOutput(result).stats).toEqual({
      briefs_total: 1,
      scope_pass: 1,
      scenario_rows: 1,
      obligation_rows: 1,
      hint_rows: 1,
      brief_dir: 'project/inputs/extracted/swe-ut',
    })
  })

  it('reports section and scope mismatches', async () => {
    const cwd = temp('brief-fail')
    setupBrief(cwd, false)
    const result = await briefCheck.run(briefArgs(), { cwd })
    expect(result.exitCode).toBe(1)
    expect(result.output).toContain('scope_check FAIL')
    expect(result.output).toContain('缺必备章节 ## §3.5')
  })
})

describe('scenario-check', () => {
  function setupScenario(cwd: string, rows: string[]): void {
    writeJson(cwd, 'dep.json', {
      effective_test_scope: 'full',
      entries: [{ name: 'foo', kind: 'public_api', proto: 'int foo(int *p)' }],
      mock_headers: [],
      coverage_obligations: [{ function: 'foo', reachability: 'N/A', function_type: 'function', source_file: 'a.c' }],
      source_files_impl: ['a.c'],
    })
    write(cwd, 'scen.md',
      `| 场景ID | 场景键 | 函数名 | 场景类型 | N-A 理由 |\n|---|---|---|---|---|\n${rows.join('\n')}\n`)
  }

  it('passes when every entry is explicitly waived', async () => {
    const cwd = temp('scenario')
    setupScenario(cwd, ['| MOD001-FOO-NORMAL | normal_path | foo | normal | waived reason |'])
    const result = await scenarioCheck.run({
      dep: 'dep.json', scenarios: 'scen.md', minEntry: 2, minFile: 1, json: true,
    }, { cwd })
    expect(result.exitCode).toBe(0)
    const stats = jsonOutput(result).stats
    expect(isRecord(stats) && stats.na_marked_funcs).toBe(1)
  })

  it('reports scenario id/key violations and missing entry scenes', async () => {
    const cwd = temp('scenario-fail')
    setupScenario(cwd, [
      '| bad | 1 | foo | normal |  |',
      '| MOD001-FOO-NEG | negative_path | foo | normal |  |',
      '| MOD001-FOO-NEG | negative_path | foo | normal |  |',
    ])
    const result = await scenarioCheck.run({
      dep: 'dep.json', scenarios: 'scen.md', minEntry: 2, minFile: 1, json: true,
    }, { cwd })
    expect(result.exitCode).toBe(1)
    expect(result.output).toContain('scenario_id 格式违规')
    expect(result.output).toContain('scenario_key 非语义键')
    expect(result.output).toContain('scenario_id 重复')
    expect(result.output).toContain('public_api foo: 0 场景且无 N/A/waiver 理由')
  })
})

describe('collect-check', () => {
  function setupCollect(cwd: string, summary: Record<string, unknown> | null): void {
    write(cwd, 'tests/test_mod1.c', 'int test;\n')
    write(cwd, 'tests/_cmake_snippet_MOD001.txt', '# snippet\n')
    write(cwd, 'trace/mod-001_trace.yml',
      'module: MOD-001\nexecutable: test_mod1\ntests:\n  - test_name: t1\n    verifies: foo\n    source_test_file: test_mod1.c\n')
    write(cwd, 'brief.md',
      '## §1 范围\n- 模块实现源文件 source_files_impl：\n- project/source/a.c\n- 排除源文件 excluded_source_files：\n- N/A\n')
    if (summary !== null) writeJson(cwd, 'summary.json', summary)
  }

  const args = {
    moduleId: 'MOD-001',
    queue: 'q.json',
    testsDir: 'tests',
    traceDir: 'trace',
    brief: 'brief.md',
    summaryFile: 'summary.json',
    json: true,
  }

  it('passes a recovered module with a matching summary', async () => {
    const cwd = temp('collect')
    setupCollect(cwd, {
      split_required: true,
      test_file_layout: 'split',
      test_source_files: ['tests/test_mod1.c'],
      traceability_check: { verifies_cov_count: 0, verifies_baseline_count: 0 },
      self_check: 'passed',
      source_files_impl_covered: ['project/source/a.c'],
    })
    const result = await collectCheck.run(args, { cwd })
    expect(result.exitCode).toBe(0)
    expect(jsonOutput(result).stats).toMatchObject({
      module_id: 'MOD-001',
      test_files: ['test_mod1.c'],
      trace_entries: 1,
      snippet_present: true,
      summary_present: true,
    })
  })

  it('reports bad verifies and incomplete summary coverage', async () => {
    const cwd = temp('collect-fail')
    setupCollect(cwd, {
      split_required: true,
      test_file_layout: 'single',
      test_source_files: ['tests/missing.c'],
      traceability_check: { verifies_cov_count: 2 },
      self_check: 'failed',
      source_files_impl_covered: [],
    })
    write(cwd, 'trace/mod-001_trace.yml',
      'module: MOD-001\ntests:\n  - test_name: t1\n    verifies: COV-MOD001-001\n')
    const result = await collectCheck.run(args, { cwd })
    expect(result.exitCode).toBe(1)
    expect(result.output).toContain('verifies 违规值 COV-MOD001-001')
    expect(result.output).toContain('摘要声明文件不存在: tests/missing.c')
    expect(result.output).toContain('摘要 verifies_cov_count=2 非 0')
    expect(result.output).toContain('Worker self_check=failed')
    expect(result.output).toContain('完成条件 1 未满足')
  })

  it('returns 2 when test files are missing', async () => {
    const cwd = temp('collect-missing')
    setupCollect(cwd, null)
    rmSync(join(cwd, 'tests/test_mod1.c'))
    const result = await collectCheck.run(args, { cwd })
    expect(result.exitCode).toBe(2)
    expect(jsonOutput(result).stats).toEqual({ missing: 'test_*.c' })
  })
})

describe('dep-scan', () => {
  it('writes a dependency document with includes, functions, callbacks, and obligations', async () => {
    const cwd = temp('dep')
    write(cwd, 'project/source/app_src/mod1/foo.c', `#include "ia_can.h"
#include "base_type.h"
#include <stdio.h>
static int helper(int x) {
int pub_api(int *p) {
void MODULE_CREATE(void) {
void register_cb(cb_func_t cb) {
`)
    write(cwd, 'project/specs/sw-arch/sw-arch-001.md', '# arch\n')
    write(cwd, 'project/specs/sw-if/sw-if-mod-001.md', '| 1 | `pub_api` | desc |\n')
    writeJson(cwd, 'project/tasks/task_sw_ut.json', {
      modules: [{
        module_id: 'MOD-001',
        module_name: 'mod1',
        interface_doc: 'project/specs/sw-if/sw-if-mod-001.md',
        effective_test_scope: 'full',
        done: false,
        status: 'pending',
        api_list: [],
        source_hint: 'mod1',
      }],
    })
    const result = await depScan.run({
      queue: 'project/tasks/task_sw_ut.json',
      swArchGlob: 'project/specs/sw-arch/sw-arch-*.md',
      swIfGlob: 'project/specs/sw-if/sw-if-*.md',
      sourceRoot: 'project/source/app_src',
      depDir: 'project/inputs/extracted/swe-ut',
      mockHeaderPats: 'ia_*.h',
      directHeaderPats: 'base_*.h',
      lifecycleMacros: 'MODULE_CREATE',
      callbackRegistrars: 'register_cb',
      callbackRegistrarPats: '*.none',
      json: true,
    }, { cwd })
    expect(result.exitCode).toBe(0)
    const dep = JSON.parse(readFileSync(join(cwd, 'project/inputs/extracted/swe-ut/dep-mod-001.json'), 'utf8'))
    expect(dep.source_files_impl).toEqual(['project/source/app_src/mod1/foo.c'])
    expect(dep.fallback_note).toContain('fallback 探测')
    expect(dep.mock_headers).toEqual(['ia_can.h'])
    expect(dep.direct_headers).toEqual(['base_type.h'])
    expect(dep.other_headers).toEqual(['stdio.h'])
    expect(dep.entries.map((entry: { kind: string }) => entry.kind)).toEqual([
      'public_api', 'internal_static', 'source_public_candidate', 'lifecycle_api', 'source_public_candidate',
    ])
    expect(dep.callback_registrations).toEqual([
      { registrar: 'register_cb', line: 7, callback: 'cb', args_raw: 'cb_func_t cb' },
    ])
    expect(dep.interface_gaps).toEqual(['pub_api', 'register_cb'])
    expect(dep.coverage_obligations[0].obligation_id).toBe('COV-MOD001-001')
  })
})

describe('scope-scan', () => {
  function setupScope(cwd: string, options: { source?: boolean; cmake?: boolean } = {}): void {
    if (options.source !== false) write(cwd, 'project/source/app_src/a.c', 'int x;\n')
    write(cwd, 'project/specs/sw-arch/sw-arch-001.md',
      '| module_id | module_name | baseline_action | module_type | source_files | interface_doc |\n'
      + '|---|---|---|---|---|---|\n'
      + '| MOD-001 | alpha | new | service | project/source/app_src/a.c | sw-if-001.md |\n'
      + '| MOD-002 | beta | evolve | service | project/source/app_src/a.c | sw-if-002.md |\n')
    if (options.cmake !== false) write(cwd, 'project/tests/CMakeLists.txt', 'cmake_minimum_required(VERSION 3.16)\n')
  }

  function scopeArgs(overrides: Record<string, unknown> = {}) {
    return {
      sourceCGlob: 'project/source/**/*.c',
      swArchGlob: 'project/specs/sw-arch/sw-arch-*.md',
      testsCmake: 'project/tests/CMakeLists.txt',
      moduleColumns: 'module_id,module_name',
      baselineActions: 'new,evolve,reuse,delete,deprecated',
      targetActions: 'new,evolve',
      queueOut: 'project/tasks/task_sw_ut.json',
      probeEnv: false,
      appBranch: 'main',
      repoUrl: 'https://git.example.com/team/repo.git',
      json: true,
      ...overrides,
    }
  }

  it('extracts modules, decides scopes, and writes the queue', async () => {
    const cwd = temp('scope')
    setupScope(cwd)
    const result = await scopeScan.run(scopeArgs({ testScope: 'changed-api-lite' }), { cwd })
    expect(result.exitCode).toBe(0)
    const queue = JSON.parse(readFileSync(join(cwd, 'project/tasks/task_sw_ut.json'), 'utf8'))
    expect(queue.run_parameters).toEqual({
      app_branch: 'main',
      repo_url: 'https://git.example.com/team/repo.git',
      repo_dir: 'repo',
      probe_env: false,
      remote_gates_owner: 'remote-dispatch',
    })
    expect(queue.modules).toHaveLength(2)
    expect(queue.modules[0].effective_test_scope).toBe('full')
    expect(queue.modules[0].scope_override_reason).toContain('自动降级 full')
    expect(queue.modules[1].effective_test_scope).toBe('changed-api-lite')
  })

  it('keeps done rows on resume and detects queue drift', async () => {
    const cwd = temp('scope-resume')
    setupScope(cwd)
    writeJson(cwd, 'project/tasks/task_sw_ut.json', {
      run_parameters: {},
      modules: [{ module_id: 'MOD-001', done: true, status: 'done', test_count: 5 }],
    })
    const resumed = await scopeScan.run(scopeArgs(), { cwd })
    expect(resumed.exitCode).toBe(0)
    const queue = JSON.parse(readFileSync(join(cwd, 'project/tasks/task_sw_ut.json'), 'utf8'))
    expect(queue.modules[0]).toMatchObject({ module_id: 'MOD-001', done: true, status: 'done', test_count: 5 })

    writeJson(cwd, 'project/tasks/task_sw_ut.json', {
      run_parameters: {},
      modules: [{ module_id: 'MOD-009', done: true, status: 'done' }],
    })
    const drifted = await scopeScan.run(scopeArgs(), { cwd })
    expect(drifted.exitCode).toBe(2)
    expect(jsonOutput(drifted).stats).toEqual({ drift: ['MOD-009'] })
  })

  it('fails gates before writing a queue', async () => {
    const cwd = temp('scope-gate')
    setupScope(cwd, { source: false, cmake: false })
    rmSync(join(cwd, 'project/specs/sw-arch/sw-arch-001.md'))
    const result = await scopeScan.run(scopeArgs(), { cwd })
    expect(result.exitCode).toBe(1)
    expect(result.output).toContain('Gate 1 失败')
    expect(result.output).toContain('Gate 2 失败')
    expect(result.output).toContain('Gate 3 失败')
    expect(existsSync(join(cwd, 'project/tasks/task_sw_ut.json'))).toBe(false)
  })
})

describe('report-check', () => {
  function setupReport(cwd: string, options: { coverageInfo?: boolean; spec?: string } = {}): void {
    writeJson(cwd, 'project/tasks/task_sw_ut.json', {
      modules: [{ module_id: 'MOD-001', status: 'done', done: true }],
    })
    write(cwd, 'reports/sw-ut-mod-001.md', '# report\n')
    write(cwd, 'trace/mod-001_trace.yml', 'module: MOD-001\n')
    writeJson(cwd, 'coverage/mod-001-result.json', {
      module_id: 'MOD-001',
      module_name: 'mod1',
      effective_test_scope: 'full',
      status: 'done',
      coverage_gate: 'PASS',
    })
    if (options.coverageInfo !== false) write(cwd, 'coverage/mod1.module.info', 'LF:1\nLH:1\n')
    write(cwd, 'tests/test_mod1.c', 'int test;\n')
    write(cwd, 'specs/ts-ut-2026-001.md', options.spec ?? '| a | b |\n|---|---|\n| x | y |\n')
  }

  const args = {
    queue: 'project/tasks/task_sw_ut.json',
    reportsDir: 'reports',
    coverageDir: 'coverage',
    traceDir: 'trace',
    testsDir: 'tests',
    specGlob: 'specs/ts-ut-*.md',
    json: true,
  }

  it('passes a complete report family', async () => {
    const cwd = temp('report')
    setupReport(cwd)
    const result = await reportCheck.run(args, { cwd })
    expect(result.exitCode).toBe(0)
    expect(jsonOutput(result).stats).toMatchObject({
      modules_total: 1,
      done_total: 1,
      mod_reports: 1,
      trace_files: 1,
      result_jsons: 1,
      coverage_infos: 1,
      test_files: 1,
    })
  })

  it('downgrades coverage when skipped and flags unfilled or missing artifacts', async () => {
    const cwd = temp('report-skip')
    setupReport(cwd, { spec: '| a | b |\n|---|---|\n| <!-- AI_FILL --> | TBD |\n' })
    const skipped = await reportCheck.run({ ...args, skipCoverage: true }, { cwd })
    expect(skipped.exitCode).toBe(1)
    expect(skipped.output).toContain('声明：本会话 --skip-coverage')
    expect(skipped.output).toContain('疑似未填充')

    rmSync(join(cwd, 'reports/sw-ut-mod-001.md'))
    rmSync(join(cwd, 'coverage/mod-001-result.json'))
    const missing = await reportCheck.run(args, { cwd })
    expect(missing.exitCode).toBe(1)
    expect(missing.output).toContain('模块报告缺失')
    expect(missing.output).toContain('结构化结果缺失')
  })
})

describe('ut-report', () => {
  const RESULT = {
    module_id: 'MOD-001',
    module_name: 'mod1',
    nnn: '001',
    effective_test_scope: 'full',
    status: 'done',
    self_check: 'passed',
    test_count: 3,
    tests_passed: 3,
    tests_failed: 0,
    coverage_gate: 'PASS',
    coverage_skipped_reason: '',
    line_threshold: 80,
    branch_threshold: 70,
    module_info_path: 'project/tests/reports/coverage/mod1.module.info',
    trace_yml_path: 'project/tests/reports/traceability/mod-001_trace.yml',
    has_gap_report: true,
    has_unreachable_report: false,
    fallback_to_full_reason: '',
  }
  const TEMPLATE = `# {{SPEC_ID}}-TS-UT
**项目名称：** {{PROJECT_NAME}}
**版本：** {{VERSION}}
**作者：** {{AUTHOR}}
**父文档：** {{PARENT_ID}}
**日期：** {{DATETIME:YYYYMMDD hh:mm:ss}}
## 4. 测试用例矩阵
| 用例ID | 说明 |
|---|---|
| old | row |
## 5. 测试结果汇总
### 5.2 覆盖率统计
| 模块ID | 说明 |
|---|---|
| old | row |
### 5.4 覆盖率执行证据
| 模块ID | 说明 |
|---|---|
| old | row |
## 6. 问题记录
| 问题ID | 说明 |
|---|---|
| old | row |
## 7. 追溯矩阵
| 模块ID | 说明 |
|---|---|
| old | row |
`

  function setupUt(cwd: string, result: Record<string, unknown> = RESULT): void {
    writeJson(cwd, `project/tests/reports/coverage/mod-${String(result.nnn)}-result.json`, result)
    write(cwd, 'project/tests/reports/coverage/mod1.module.info',
      'LF:4\nLH:3\nFNF:2\nFNH:1\nBRF:2\nBRH:1\nFNDA:0,unused_fn\n')
    write(cwd, 'project/traceability/mounts/templates/ts-ut.md.tpl', TEMPLATE)
    writeJson(cwd, 'project/config/yxspec.json', { spec_id: 'v1', product_name: 'Demo' })
  }

  it('renders a module report from result JSON and lcov data', async () => {
    const cwd = temp('ut-module')
    setupUt(cwd)
    const result = await utReport.run({ module: 'MOD-001' }, { cwd })
    expect(result.exitCode).toBe(0)
    expect(result.output).toContain('module report written:')
    const report = readFileSync(join(cwd, 'project/tests/reports/sw-ut-mod-001.md'), 'utf8')
    expect(report).toContain('# sw-ut-mod-001.md — mod1 模块单元测试报告 (SWE.4)')
    expect(report).toContain('| 行 | 3 | 4 | 75.0% | >= 80% | ❌/N/A |')
    expect(report).toContain('| 分支 | 1 | 2 | 50.0% | >= 70% | ❌ |')
    expect(report).toContain('未覆盖函数（N/A/waiver 需在 gap/unreachable 中说明）：unused_fn')
    expect(report).toContain('| 覆盖率缺口矩阵 | `project/tests/reports/coverage/mod1-gap.md` |')
  })

  it('reports missing result data with exit code 2', async () => {
    const cwd = temp('ut-missing')
    setupUt(cwd)
    const result = await utReport.run({ module: 'MOD-999' }, { cwd })
    expect(result.exitCode).toBe(2)
    expect(result.output).toContain('[ut_report] required data missing:')
    expect(result.output).toContain('mod-999-result.json')
  })

  it('aggregates the TS-UT summary with coverage, failure, and config metadata', async () => {
    const cwd = temp('ut-summary')
    setupUt(cwd)
    writeJson(cwd, 'project/tests/reports/coverage/mod-002-result.json', {
      ...RESULT,
      module_id: 'MOD-002',
      module_name: 'mod2',
      nnn: '002',
      effective_test_scope: 'changed-api-lite',
      test_count: 2,
      tests_passed: 1,
      tests_failed: 1,
      coverage_gate: 'skipped',
      module_info_path: '',
      trace_yml_path: '',
      has_gap_report: false,
    })
    const result = await utReport.run({ summary: true, specId: 'ts-ut-2026-001' }, { cwd })
    expect(result.exitCode).toBe(0)
    expect(result.output).toContain('TS-UT summary written:')
    const summary = readFileSync(join(cwd, 'project/specs/ts-ut-2026-001.md'), 'utf8')
    expect(summary).toContain('# ts-ut-2026-001-TS-UT')
    expect(summary).toContain('**项目名称：** Demo')
    expect(summary).toContain('**版本：** v1')
    expect(summary).toContain('| MOD-001 | mod1 | >= 80% | 75.0% | >= 70% | 50.0% | 50.0% | `project/tests/reports/coverage/mod1.module.info` | ❌ |')
    expect(summary).toContain('| MOD-002 | test_mod2 | 待确认 | - | - | coverage 数据缺失（--skip-coverage） |')
    expect(summary).toContain('| MOD-002 UT 失败 | 关联 mod2 | 用例失败需补测/人工处理 | Major |')
    expect(summary).not.toContain('{{')
    expect(summary).not.toContain('<!-- AI_FILL -->')
  })

  it('enforces usage and template errors', async () => {
    const cwd = temp('ut-errors')
    setupUt(cwd)
    const noSpec = await utReport.run({ summary: true }, { cwd })
    expect(noSpec.exitCode).toBe(3)
    expect(noSpec.output).toContain('--summary requires --spec-id')

    const neither = await utReport.run({}, { cwd })
    expect(neither.exitCode).toBe(2)
    expect(neither.output).toContain('one of the arguments --module --summary is required')

    const both = await utReport.run({ module: 'MOD-001', summary: true }, { cwd })
    expect(both.exitCode).toBe(2)

    rmSync(join(cwd, 'project/traceability/mounts/templates/ts-ut.md.tpl'))
    const noTemplate = await utReport.run({ summary: true, specId: 'ts-ut-2026-001' }, { cwd })
    expect(noTemplate.exitCode).toBe(1)
    expect(noTemplate.output).toContain('[ut_report] template missing:')
  })
})
