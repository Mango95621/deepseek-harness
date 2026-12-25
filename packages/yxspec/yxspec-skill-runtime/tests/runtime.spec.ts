/**
 * Shared skill-runtime behavior: ledger, snapshot, fault capture, injection,
 * and helper parity checks against deterministic temporary workspaces.
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { run as ledgerStep } from '../src/protocol/ledger-step.ts'
import { run as ledgerCommand } from '../src/protocol/ledger-command.ts'
import { run as ledgerReport } from '../src/protocol/ledger-report.ts'
import { run as snapshotCheckpoint } from '../src/protocol/snapshot-checkpoint.ts'
import { run as faultRecord } from '../src/protocol/fault-record.ts'
import { run as faultReport } from '../src/protocol/fault-report.ts'
import { run as skillInject } from '../src/protocol/inject.ts'
import { atomicWriteJson, atomicWriteText } from '../src/helpers/atomic-write.ts'
import { ExitCode, exitWith } from '../src/helpers/exit-codes.ts'
import { isModuleId, MODULE_ID_RE, MODULE_ID_SEARCH_RE } from '../src/helpers/module-id.ts'
import { withFileLock } from '../src/helpers/file-lock.ts'
import { runWithTimeout, SubprocessTimeoutError } from '../src/helpers/subprocess.ts'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.reverse()) cleanup()
  cleanups.length = 0
})

/** Create a temporary directory removed after the test. */
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `dsh-${prefix}-`))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('step protocol tools', () => {
  it('records metrics in the latest run directory', async () => {
    const cwd = temp('ledger-step')
    const first = await ledgerStep({
      traceRoot: 'project/traceability',
      stage: 'swe-arch',
      node: 'mapping',
      action: 'map/run',
      summary: 'mapped 2 modules',
      inputCount: 2,
      outputCount: 1,
      skipped: 0,
      retry: 0,
      error: 0,
      decision: 'keep',
      decisionReason: 'stable',
    }, { cwd })
    expect(first.exitCode).toBe(0)
    expect(first.output).toContain('metrics 已记录：mapping')
    const runsDir = join(cwd, 'project/traceability/swe-arch/runs')
    expect(existsSync(runsDir)).toBe(true)
    const runs = readdirSync(runsDir)
    expect(runs).toHaveLength(1)
    const metrics = readFileSync(join(runsDir, runs[0] ?? '', 'metrics.jsonl'), 'utf8')
    expect(metrics).toContain('"node":"mapping"')
    expect(metrics).toContain('"optimization_signal":"none"')
  })

  it('creates the config skeleton once and preserves an existing file', async () => {
    const cwd = temp('ledger-command')
    mkdirSync(join(cwd, 'project'), { recursive: true })
    const created = await ledgerCommand({}, { cwd })
    expect(created.exitCode).toBe(0)
    expect(created.output).toContain('config 已创建')
    const config = join(cwd, 'project/config/yxspec.json')
    expect(JSON.parse(readFileSync(config, 'utf8'))).toMatchObject({ schema: 'yxspec-config/v1' })
    const again = await ledgerCommand({}, { cwd })
    expect(again.output).toContain('config 已存在')
  })

  it('renders a report from trace and metrics', async () => {
    const cwd = temp('ledger-report')
    mkdirSync(join(cwd, 'out'), { recursive: true })
    writeFileSync(join(cwd, 'trace.jsonl'), [
      JSON.stringify({ event: 'run_start', run: 'RUN-1', stage: 'swe-arch', ts: '2026-01-01T00:00:00' }),
      JSON.stringify({ event: 'step_open', run: 'RUN-1', seq: 0, node: 'mapping', ts: '2026-01-01T00:00:01', skill: 'steps/01-mapping.md' }),
      JSON.stringify({ event: 'step_close', run: 'RUN-1', node: 'mapping', ts: '2026-01-01T00:00:03', duration_ms: 2000 }),
      JSON.stringify({ event: 'run_end', run: 'RUN-1', ts: '2026-01-01T00:00:04', total_ms: 4000, status: 'done' }),
    ].join('\n'))
    writeFileSync(join(cwd, 'metrics.jsonl'), JSON.stringify({
      run: 'RUN-1', node: 'mapping', input_count: 2, output_count: 1, skipped: 0, retry: 0,
      error: 0, optimization_signal: 'cpu_bound', note: 'scan heavy', event_summary: 'mapped 2',
    }) + '\n')
    const result = await ledgerReport({ trace: 'trace.jsonl', metrics: 'metrics.jsonl', out: 'out/report.md' }, { cwd })
    expect(result.exitCode).toBe(0)
    const report = readFileSync(join(cwd, 'out/report.md'), 'utf8')
    expect(report).toContain('# run-report — swe-arch / RUN-1')
    expect(report).toContain('**最慢节点**：mapping（2.0s）')
    expect(report).toContain('**优化候选**')
  })

  it('creates a snapshot commit, tag, and table row', async () => {
    const cwd = temp('snapshot')
    for (const args of [['init'], ['config', 'user.email', 'test@example.com'], ['config', 'user.name', 'Test']]) {
      expect(spawnSync('git', args, { cwd, encoding: 'utf8' }).status).toBe(0)
    }
    mkdirSync(join(cwd, 'project/inputs'), { recursive: true })
    writeFileSync(join(cwd, 'project/inputs/a.md'), 'one\n')
    const result = await snapshotCheckpoint({
      traceRoot: 'project/traceability',
      stage: 'swe-arch',
      node: 'mapping',
      outputs: ['project/inputs/a.md'],
      runId: 'RUN-1',
      tagPrefix: 'yxspec',
      summary: 'mapping done',
    }, { cwd })
    expect(result.exitCode).toBe(0)
    expect(result.output).toContain('snapshot: mapping →')
    expect(readFileSync(join(cwd, 'project/traceability/swe-arch/snapshots.md'), 'utf8')).toContain('mapping done')
    const tag = spawnSync('git', ['tag', '--list', 'yxspec/RUN-1/mapping'], { cwd, encoding: 'utf8' })
    expect(tag.stdout.trim()).toBe('yxspec/RUN-1/mapping')
  })

  it('records faults and generates a bug report', async () => {
    const cwd = temp('fault')
    const recorded = await faultRecord({
      traceRoot: 'project/traceability',
      stage: 'swe-arch',
      node: 'freeze',
      phase: 'gate',
      category: 'gate_missing_input',
      severity: 'block',
      action: 'gate/run',
      rc: 2,
      repro: 'run gate',
      evidence: 'missing input',
      guess: 'input absent',
    }, { cwd })
    expect(recorded.exitCode).toBe(0)
    const runDir = readdirSync(join(cwd, 'project/traceability/swe-arch/runs'))[0] ?? ''
    const reported = await faultReport({
      faults: `project/traceability/swe-arch/runs/${runDir}/faults.jsonl`,
      out: 'out/bug-report.md',
    }, { cwd })
    expect(reported.exitCode).toBe(0)
    const report = readFileSync(join(cwd, 'out/bug-report.md'), 'utf8')
    expect(report).toContain('# bug-report')
    expect(report).toContain('freeze')
    expect(report).toContain('gate_missing_input')
    const empty = await faultReport({ faults: 'missing.jsonl', out: 'out/empty.md' }, { cwd })
    expect(empty.output).toContain('零失败')
  })
})

describe('skill step injector', () => {
  it('walks steps from reset to DONE with cursor and telemetry', async () => {
    const cwd = temp('inject')
    const skillRoot = join(cwd, 'yxspec-skills/yxspec/yxspec-swe-arch')
    mkdirSync(join(skillRoot, 'steps'), { recursive: true })
    writeFileSync(join(skillRoot, 'SKILL.md'), '---\nname: yxspec-swe-arch\n---\n')
    const steps: [string, string][] = [
      ['mapping', '01-mapping.md'], ['impl-judge', '02-impl-judge.md'],
      ['freeze', '03-freeze.md'], ['contract', '04-contract.md'],
      ['docgen', '05-docgen.md'], ['cr-finalize', '06-cr-finalize.md'],
    ]
    for (const [, file] of steps) writeFileSync(join(skillRoot, 'steps', file), `BODY ${file}\n`)

    const first = await skillInject({ skill: 'yxspec-swe-arch', reset: true }, { cwd })
    expect(first.exitCode).toBe(0)
    expect(first.output).toContain('=== STEP 0: mapping ===')
    expect(first.output).toContain('BODY 01-mapping.md')

    const second = await skillInject({ skill: 'yxspec-swe-arch', next: true }, { cwd })
    expect(second.output).toContain('=== STEP 1: impl-judge ===')

    const jump = await skillInject({ skill: 'yxspec-swe-arch', goto: 'cr-finalize' }, { cwd })
    expect(jump.output).toContain('=== STEP 5: cr-finalize ===')
    const done = await skillInject({ skill: 'yxspec-swe-arch', next: true }, { cwd })
    expect(done.output).toContain('=== DONE ===')

    const stageMismatch = await skillInject({ skill: 'yxspec-swe-arch', stage: 'other' }, { cwd })
    expect(stageMismatch.exitCode).toBe(1)
    const unknown = await skillInject({ skill: 'nope' }, { cwd })
    expect(unknown.exitCode).toBe(1)
  })
})

describe('shared helpers', () => {
  it('writes text and JSON atomically', () => {
    const cwd = temp('atomic')
    atomicWriteText(join(cwd, 'nested/a.txt'), 'hello\n')
    expect(readFileSync(join(cwd, 'nested/a.txt'), 'utf8')).toBe('hello\n')
    atomicWriteJson(join(cwd, 'nested/a.json'), { a: 1 })
    expect(JSON.parse(readFileSync(join(cwd, 'nested/a.json'), 'utf8'))).toEqual({ a: 1 })
  })

  it('pins exit codes and module ids', () => {
    expect(ExitCode.SUCCESS).toBe(0)
    expect(ExitCode.DONE_ASSERT_VIOLATION).toBe(13)
    expect(exitWith(ExitCode.FILE_NOT_FOUND, 'missing').exitCode).toBe(2)
    expect(isModuleId('MOD-001')).toBe(true)
    expect(isModuleId('MOD-01')).toBe(false)
    expect(MODULE_ID_RE.test('MOD-002')).toBe(true)
    expect(MODULE_ID_SEARCH_RE.test('x MOD-003 y')).toBe(true)
  })

  it('locks a sidecar file and runs commands with a timeout', async () => {
    const cwd = temp('helpers')
    const value = await withFileLock(join(cwd, 'target.txt'), false, () => 42)
    expect(value).toBe(42)
    const result = runWithTimeout([process.execPath, '-e', 'process.stdout.write("ok")'], 5, { cwd })
    expect(result.rc).toBe(0)
    expect(result.stdout).toBe('ok')
    expect(() => runWithTimeout([process.execPath, '-e', ''], 0)).toThrow(RangeError)
    expect(new SubprocessTimeoutError(['x'], 1).message).toContain('timeout')
    expect(() => runWithTimeout([process.execPath, '-e', 'process.exit(2)'], 5, { check: true })).toThrow()
  })
})
