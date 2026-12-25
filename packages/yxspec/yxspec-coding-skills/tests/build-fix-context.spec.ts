/**
 * Unit tests for build-fix-context.ts.
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildFixContext, deriveConfidence, run } from '../src/scripts/build-fix-context.ts'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-build-fix-context-'))
  tempDirs.push(dir)
  return dir
}

describe('buildFixContext', () => {
  it('builds a basic compile_error context', () => {
    const failureRecord = {
      failure_type: 'compile_error',
      error_signature: "undefined reference to 'foo'",
      candidate_modules: ['MOD-001'],
    }
    const ctx = buildFixContext(failureRecord)
    expect(ctx['error_type']).toBe('compile_error')
    expect(ctx['confidence']).toBe('high')
    expect(ctx['fix_hint']).toContain('undefined reference')
  })

  it('derives high confidence from a HIGH diagnosis risk', () => {
    const failureRecord = {
      failure_type: 'reset_detected',
      candidate_modules: ['MOD-002'],
      extra_context: {
        stage: 'G1_boot',
        reset_evidence: { reconnect_count: 3, usb_reenum_count: 2 },
        diagnosis: {
          risky_patterns: [
            { confidence: 'HIGH', file: 'x.c', line: 12 },
          ],
        },
      },
    }
    const ctx = buildFixContext(failureRecord)
    expect(ctx['confidence']).toBe('high')
    expect(ctx['fix_hint']).toContain('G1_boot')
  })

  it('derives low confidence when reset diagnosis has no risky patterns', () => {
    const failureRecord = {
      failure_type: 'reset_detected',
      candidate_modules: ['MOD-002'],
      extra_context: {
        stage: 'G2_runtime',
        reset_evidence: { reconnect_count: 1, usb_reenum_count: 0 },
        diagnosis: { risky_patterns: [] },
      },
    }
    const ctx = buildFixContext(failureRecord)
    expect(ctx['confidence']).toBe('low')
  })

  it('uses high confidence for a single g1_missing candidate and maps vp_ids', () => {
    const failureRecord = {
      failure_type: 'g1_missing',
      candidate_modules: ['MOD-003'],
      vp_ids: ['VP-MOD-003-01'],
      extra_context: { missing_keywords: ['led init'] },
    }
    const ctx = buildFixContext(failureRecord)
    expect(ctx['confidence']).toBe('high')
    expect(ctx['failed_vp']).toEqual(['VP-MOD-003-01'])
  })

  it('uses medium confidence for multiple g1_missing candidates', () => {
    const failureRecord = {
      failure_type: 'g1_missing',
      candidate_modules: ['MOD-003', 'MOD-004'],
      vp_ids: ['VP-MOD-003-01'],
      extra_context: { missing_keywords: ['led init'] },
    }
    const ctx = buildFixContext(failureRecord)
    expect(ctx['confidence']).toBe('medium')
    expect(ctx['failed_vp']).toEqual(['VP-MOD-003-01'])
  })

  it('accepts g1_missing without vp_ids and omits failed_vp', () => {
    const failureRecord = {
      failure_type: 'g1_missing',
      candidate_modules: ['MOD-003'],
      extra_context: { missing_keywords: ['led init'] },
    }
    const ctx = buildFixContext(failureRecord)
    expect(ctx['error_type']).toBe('g1_missing')
    expect(ctx['confidence']).toBe('high')
    expect(ctx).not.toHaveProperty('failed_vp')
  })

  it('honors confidence_hint overrides', () => {
    const failureRecord = {
      failure_type: 'compile_error',
      error_signature: 'x',
      candidate_modules: ['MOD-001'],
      confidence_hint: 'low',
    }
    const ctx = buildFixContext(failureRecord)
    expect(ctx['confidence']).toBe('low')
  })

  it('rejects unknown failure types', () => {
    expect(() => buildFixContext({ failure_type: 'weird_unknown' })).toThrow()
  })

  it('rejects records missing required fields', () => {
    expect(() => buildFixContext({ failure_type: 'compile_error' })).toThrow()
  })

  it('adds the do_stage_missed source marker for static_contract_missed', () => {
    const failureRecord = {
      failure_type: 'static_contract_missed',
      candidate_modules: ['MOD-001'],
      extra_context: {
        contract_id: 'C0-2',
        deviation: 'module not registered',
        location: 'app_main.c:42',
      },
    }
    const ctx = buildFixContext(failureRecord)
    expect(ctx['source']).toBe('do_stage_missed')
  })
})

describe('deriveConfidence', () => {
  it('uses the single-candidate rule for g1_missing', () => {
    expect(deriveConfidence({
      failure_type: 'g1_missing',
      candidate_modules: ['MOD-003'],
    })).toBe('high')
    expect(deriveConfidence({
      failure_type: 'g1_missing',
      candidate_modules: ['MOD-003', 'MOD-004'],
    })).toBe('medium')
  })
})

describe('build-fix-context CLI', () => {
  it('reads a failure record relative to ctx.cwd and prints JSON', async () => {
    const cwd = makeTempDir()
    writeFileSync(join(cwd, 'record.json'), JSON.stringify({
      failure_type: 'compile_error',
      error_signature: "undefined reference to 'foo'",
      candidate_modules: ['MOD-001'],
    }), 'utf8')
    const result = await run({ failureRecordJson: 'record.json' }, { cwd })
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.output)).toMatchObject({
      error_type: 'compile_error',
      confidence: 'high',
    })
    expect(result.data).toMatchObject({ error_type: 'compile_error' })
  })

  it('prints an ERROR line and exits 1 for an unknown failure type', async () => {
    const cwd = makeTempDir()
    writeFileSync(join(cwd, 'record.json'), JSON.stringify({ failure_type: 'weird_unknown' }), 'utf8')
    const result = await run({ failureRecordJson: 'record.json' }, { cwd })
    expect(result.exitCode).toBe(1)
    expect(result.output).toContain('ERROR: Unknown failure_type: weird_unknown')
  })
})
