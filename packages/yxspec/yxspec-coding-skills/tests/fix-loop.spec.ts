/**
 * Unit tests for fix-loop.ts: spawn parameter construction, round processing,
 * stuck detection, and run-state CLI actions.
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildSpawnParams,
  processRoundResults,
  run,
  type FailureRecord,
} from '../src/scripts/fix-loop.ts'

const BATCH = 'coding-20260101-001'
const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-fix-loop-'))
  tempDirs.push(dir)
  return dir
}

function setupProject(moduleState?: Record<string, unknown>): { root: string; resultDir: string } {
  const root = makeTempDir()
  const batchDir = join(root, 'project', 'tasks', BATCH)
  mkdirSync(batchDir, { recursive: true })
  const modules: Record<string, unknown> = {
    'MOD-001': moduleState ?? { module_id: 'MOD-001', status: 'coding' },
  }
  writeFileSync(join(batchDir, 'pipeline_state.json'), JSON.stringify({
    schema: 'pipeline-state/v1',
    generated_at: '2026-01-01 00:00:00',
    spec_id: '',
    modules,
    drift: [],
  }), 'utf8')
  const resultDir = join(root, 'results')
  mkdirSync(resultDir, { recursive: true })
  return { root, resultDir }
}

describe('buildSpawnParams', () => {
  it('builds one spawn entry for a compile_error with a single module', () => {
    const root = makeTempDir()
    const failureRecords: FailureRecord[] = [{
      failure_type: 'compile_error',
      error_signature: 'x.c:10:5: error: undefined',
      candidate_modules: ['MOD-001'],
      evidence_files: ['build_result.json'],
    }]
    const result = buildSpawnParams(failureRecords, 'build_fix', 1, root)
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({
      module_id: 'MOD-001',
      subagent_type: 'yxspec-coding-worker',
      description: 'fix MOD-001 round 1',
      prompt_params: {
        max_tasks: 1,
        baseline_action: 'evolve',
        fix_round: 1,
        mode: 'build_fix',
      },
    })
  })

  it('does not classify reset_detected failures and keeps the diagnosis confidence', () => {
    const root = makeTempDir()
    const failureRecords: FailureRecord[] = [{
      failure_type: 'reset_detected',
      candidate_modules: ['MOD-002'],
      evidence_files: ['s1_stability.json'],
      extra_context: {
        stage: 'G1_boot',
        reset_evidence: { reconnect_count: 1, usb_reenum_count: 0 },
        diagnosis: { risky_patterns: [{ confidence: 'HIGH' }] },
      },
    }]
    const result = buildSpawnParams(failureRecords, 'verify_fix', 1, root)
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({
      module_id: 'MOD-002',
      prompt_params: {
        fix_context: { confidence: 'high' },
      },
    })
  })

  it('infers a module id from error_signature when candidate_modules is empty', () => {
    const root = makeTempDir()
    const batchDir = join(root, 'project', 'tasks', BATCH)
    const planDir = join(batchDir, 'plan')
    mkdirSync(planDir, { recursive: true })
    writeFileSync(join(planDir, 'coding-plan-mod-003.md'), [
      '---',
      'module_id: MOD-003',
      'module_dir: project/source/app_src/features/led',
      '---',
      '',
      'body',
    ].join('\n'), 'utf8')
    writeFileSync(join(batchDir, 'coding-plan-index.md'), [
      '# index',
      'schema: coding-plan-index/v2',
      'modules:',
      '- module_id: MOD-003',
      '  plan_file: project/tasks/coding-20260101-001/plan/coding-plan-mod-003.md',
      '',
      '## 模块列表',
      '',
    ].join('\n'), 'utf8')
    const failureRecords: FailureRecord[] = [{
      failure_type: 'protocol_compliance',
      error_signature: 'field mismatch',
      candidate_modules: [],
      extra_context: {
        case_id: 'TC-1',
        field: 'speed',
        source_file: 'project/source/app_src/features/led/led.c:42:5: error: bad field',
      },
    }]
    const result = buildSpawnParams(failureRecords, 'verify_fix', 1, root)
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ module_id: 'MOD-003' })
  })
})

describe('processRoundResults', () => {
  it('reports all_passed when every worker passed', () => {
    const { root, resultDir } = setupProject()
    const workerResults = [{ module_id: 'MOD-001', self_check: 'passed', result_file: 'x.md' }]
    const failureRecords: FailureRecord[] = [
      { failure_type: 'compile_error', candidate_modules: ['MOD-001'], error_signature: 'x' },
    ]
    const result = processRoundResults(
      workerResults,
      failureRecords,
      1,
      'i',
      resultDir,
      'build_fix',
      root,
    )
    expect(result['next_action']).toBe('all_passed')
    expect(result['passed_modules']).toContain('MOD-001')
  })

  it('halts when mark-fix-round reports verify_stuck', () => {
    const { root, resultDir } = setupProject({
      module_id: 'MOD-001',
      status: 'coding',
      fix_history: [{
        round: 1,
        trigger_vp: '',
        errors: [{ file: 'x', line: 0, symbol: '', category: 'compile_error' }],
        verdict: 'unknown',
        result_file: 'x.md',
      }],
    })
    const workerResults = [{ module_id: 'MOD-001', self_check: 'failed', result_file: 'x.md' }]
    const failureRecords: FailureRecord[] = [
      { failure_type: 'compile_error', candidate_modules: ['MOD-001'], error_signature: 'x' },
    ]
    const result = processRoundResults(
      workerResults,
      failureRecords,
      2,
      'i',
      resultDir,
      'build_fix',
      root,
    )
    expect(result['next_action']).toBe('halt_stuck')
    expect(result['stuck_modules']).toContain('MOD-001')
  })

  it('halts at the build_fix hard cap', () => {
    const { root, resultDir } = setupProject()
    const workerResults = [{ module_id: 'MOD-001', self_check: 'failed', result_file: 'x.md' }]
    const failureRecords: FailureRecord[] = [
      { failure_type: 'compile_error', candidate_modules: ['MOD-001'], error_signature: 'x' },
    ]
    const result = processRoundResults(
      workerResults,
      failureRecords,
      3,
      'i',
      resultDir,
      'build_fix',
      root,
    )
    expect(result['next_action']).toBe('halt_max_rounds')
    expect(result['hard_cap']).toBe(3)
  })

  it('halts when the same failure fingerprint repeats across consecutive rounds', () => {
    const { root, resultDir } = setupProject()
    writeFileSync(
      join(resultDir, 'round1_errors.json'),
      JSON.stringify([{ category: 'reset_detected' }]),
      'utf8',
    )
    const workerResults = [{ module_id: 'MOD-001', self_check: 'failed', result_file: 'x.md' }]
    const failureRecords: FailureRecord[] = [{
      failure_type: 'reset_detected',
      candidate_modules: ['MOD-001'],
      extra_context: { stage: 'G1_boot' },
    }]
    const result = processRoundResults(
      workerResults,
      failureRecords,
      2,
      'i',
      resultDir,
      'verify_fix',
      root,
    )
    expect(result['next_action']).toBe('halt_stuck_same_type')
    expect(result['same_type_stuck']).toContain('reset_detected')
  })

  it('uses the authorized hard_cap from run_state', () => {
    const { root, resultDir } = setupProject()
    const stateDir = join(resultDir, '.spawn')
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(stateDir, 'run_state.json'), JSON.stringify({
      hard_cap: 5,
      current_round: 0,
      user_overrides: [{ what: 'hard_cap', default: 3, override: 5 }],
    }), 'utf8')
    const workerResults = [{ module_id: 'MOD-001', self_check: 'failed', result_file: 'x.md' }]
    const failureRecords: FailureRecord[] = [
      { failure_type: 'compile_error', candidate_modules: ['MOD-001'], error_signature: 'x' },
    ]
    const result = processRoundResults(
      workerResults,
      failureRecords,
      3,
      'i',
      resultDir,
      'build_fix',
      root,
    )
    expect(result['next_action']).toBe('continue')
    expect(result['hard_cap']).toBe(5)
    expect(result['user_overrides']).toEqual([{ what: 'hard_cap', default: 3, override: 5 }])
  })
})

describe('fix-loop CLI', () => {
  it('initializes run_state relative to ctx.cwd', async () => {
    const root = makeTempDir()
    const result = await run({
      action: 'init-run-state',
      mode: 'verify_fix',
      resultDir: 'results',
      tVerifyStart: '2026-01-01 00:00:00',
    }, { cwd: root })
    expect(result.exitCode).toBe(0)
    const statePath = join(root, 'results', '.spawn', 'run_state.json')
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>
    expect(state['t_verify_start']).toBe('2026-01-01 00:00:00')
    expect(state['hard_cap']).toBe(8)
    expect(state['user_overrides']).toEqual([])
  })

  it('authorizes a hard_cap override and records the audit entry', async () => {
    const root = makeTempDir()
    const init = await run({
      action: 'init-run-state',
      mode: 'verify_fix',
      resultDir: 'results',
      tVerifyStart: '2026-01-01 00:00:00',
    }, { cwd: root })
    expect(init.exitCode).toBe(0)
    const result = await run({
      action: 'authorize-override',
      mode: 'verify_fix',
      resultDir: 'results',
      what: 'hard_cap',
      override: '12',
      reason: 'user approved',
    }, { cwd: root })
    expect(result.exitCode).toBe(0)
    const statePath = join(root, 'results', '.spawn', 'run_state.json')
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>
    expect(state['hard_cap']).toBe(12)
    expect(state['user_overrides']).toEqual([{
      what: 'hard_cap',
      default: 8,
      override: 12,
      reason: 'user approved',
      authorized_at: expect.any(String),
      scope: 'this_run',
    }])
  })

  it('requires --t-verify-start for init-run-state', async () => {
    const root = makeTempDir()
    const result = await run({
      action: 'init-run-state',
      mode: 'build_fix',
      resultDir: 'results',
    }, { cwd: root })
    expect(result.exitCode).toBe(1)
    expect(result.output).toContain('ERROR: --t-verify-start required for init-run-state')
  })
})
