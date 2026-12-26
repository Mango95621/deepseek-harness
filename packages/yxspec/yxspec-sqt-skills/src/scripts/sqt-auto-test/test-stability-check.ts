/**
 * Self-test suite for the stability-check verdict paths (originally a unittest
 * driver spawning search_log.py). Runs the same twelve scenarios in-process
 * against the converted stability analyzer.
 * @module @deepseek-ai/dsh-yxspec-sqt-skills/src/scripts/sqt-auto-test/test-stability-check
 */

import type { InferArgs, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import { splitLines } from './common.ts'
import type { JsonObject } from './common.ts'
import {
  analyzeStabilityLines,
  type CrashAnalysis,
  type FatalAnalysis,
  type HeapAnalysis,
  type ResetAnalysis,
} from './search-log.ts'
import type { ScriptContext, ScriptResult } from '../../types.ts'

/** Model-facing description of the stability-check self-test runner. */
export const description = 'Run the converted stability-check self-test scenarios covering stable, reset, '
  + 'periodic crash, fatal keyword, word-boundary, and heap-trend verdict paths.'

/** Operation parameters (the original suite takes no CLI configuration). */
export const parameters = {} as const satisfies ParameterSchemaSpec

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/** Result of one self-test scenario. */
export interface StabilityCaseResult {
  /** Scenario name matching the original unittest method. */
  name: string
  /** Failure messages, empty when the scenario passed. */
  failures: string[]
}

/** One test scenario definition. */
interface StabilityCase {
  name: string
  postContent: string
  check: (payload: JsonObject, exitCode: number, failures: string[]) => void
}

/** Add one assertion failure when a condition is false. */
function expect(condition: boolean, message: string, failures: string[]): void {
  if (!condition) failures.push(message)
}

/** Read the reset section of a payload. */
function resetOf(payload: JsonObject): ResetAnalysis {
  return payload['reset'] as ResetAnalysis
}

/** Read the crash section of a payload. */
function crashOf(payload: JsonObject): CrashAnalysis {
  return payload['crash'] as CrashAnalysis
}

/** Read the fatal section of a payload. */
function fatalOf(payload: JsonObject): FatalAnalysis {
  return payload['fatal'] as FatalAnalysis
}

/** Read the heap section of a payload. */
function heapOf(payload: JsonObject): HeapAnalysis {
  return payload['heap'] as HeapAnalysis
}

/** Read the reasons array of a payload. */
function reasonsOf(payload: JsonObject): string[] {
  const value = payload['reasons']
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

/** All converted scenarios in numeric order. */
const CASES: readonly StabilityCase[] = [
  {
    name: 'test_01_all_clear',
    postContent: '[10:00:01.000] heartbeat\n[10:00:02.000] heartbeat\n[10:00:03.000] heartbeat\n',
    check: (payload, exitCode, failures) => {
      expect(exitCode === 0, `expected stable, got rc=${exitCode}`, failures)
      expect(payload['verdict'] === 'stable', 'verdict should be stable', failures)
      expect(reasonsOf(payload).length === 0, 'reasons should be empty', failures)
    },
  },
  {
    name: 'test_02_reconnect_only',
    postContent: '[10:00:01.000] heartbeat\n[10:00:02.000] [CAT_LOG][RECONNECT] restart #1\n[10:00:08.000] startup ok again\n',
    check: (payload, exitCode, failures) => {
      expect(exitCode === 1, `expected rc=1, got ${exitCode}`, failures)
      expect(payload['verdict'] === 'unstable', 'verdict should be unstable', failures)
      expect(reasonsOf(payload).includes('reset'), 'reasons should include reset', failures)
      expect(resetOf(payload).reconnect_count >= 1, 'reconnect_count should be >= 1', failures)
    },
  },
  {
    name: 'test_03_periodic_crash',
    postContent: '[10:00:00.100] [I-link.c:0142] connecting\n[10:00:04.100] [I-link.c:0142] connecting\n'
      + '[10:00:08.100] [I-link.c:0142] connecting\n[10:00:12.100] [I-link.c:0142] connecting\n',
    check: (payload, exitCode, failures) => {
      expect(exitCode === 1, `expected rc=1, got ${exitCode}`, failures)
      expect(payload['verdict'] === 'unstable', 'verdict should be unstable', failures)
      expect(reasonsOf(payload).includes('crash_periodic'), 'reasons should include crash_periodic', failures)
      expect(crashOf(payload).is_periodic, 'crash.is_periodic should be true', failures)
    },
  },
  {
    name: 'test_04_fatal_keyword',
    postContent: '[10:00:00.500] heartbeat\n[10:00:01.000] heartbeat\n'
      + '[10:00:01.500] [E-rtos.c:0050] Assert failed at line 42\n[10:00:02.000] heartbeat\n',
    check: (payload, exitCode, failures) => {
      expect(exitCode === 1, `expected rc=1, got ${exitCode}`, failures)
      expect(payload['verdict'] === 'unstable', 'verdict should be unstable', failures)
      expect(reasonsOf(payload).includes('fatal_keyword'), 'reasons should include fatal_keyword', failures)
      expect((fatalOf(payload).hits['Assert'] ?? 0) >= 1, 'fatal hits Assert should be >= 1', failures)
    },
  },
  {
    name: 'test_05_all_three',
    postContent: '[10:00:00.100] [I-link.c:0142] connecting\n[10:00:04.100] [I-link.c:0142] connecting\n'
      + '[10:00:08.100] [E-rtos.c:0050] fault occurred\n[10:00:08.500] [CAT_LOG][RECONNECT] restart #1\n'
      + '[10:00:12.100] [I-link.c:0142] connecting\n',
    check: (payload, exitCode, failures) => {
      expect(exitCode === 1, `expected rc=1, got ${exitCode}`, failures)
      expect(payload['verdict'] === 'unstable', 'verdict should be unstable', failures)
      expect(reasonsOf(payload).includes('reset'), 'reasons should include reset', failures)
      expect(reasonsOf(payload).includes('fatal_keyword'), 'reasons should include fatal_keyword', failures)
    },
  },
  {
    name: 'test_06_empty_window',
    postContent: '',
    check: (payload, exitCode, failures) => {
      expect(exitCode === 1, `expected rc=1, got ${exitCode}`, failures)
      expect(payload['verdict'] === 'unstable', 'verdict should be unstable', failures)
      expect(reasonsOf(payload).includes('reset'), 'reasons should include reset', failures)
    },
  },
  {
    name: 'test_07_word_boundary_no_false_positive',
    postContent: '[10:00:00.500] [I-alarm.c:0171] default mask applied 0x00000048\n'
      + '[10:00:01.000] [I-cfg.c:0010] timeoutValue=300 set ok\n'
      + '[10:00:01.500] [I-cm.c:0010] virt_at_event_queue already exist\n'
      + '[10:00:02.000] heartbeat\n',
    check: (payload, exitCode, failures) => {
      const hits = fatalOf(payload).hits
      expect((hits['fault'] ?? 0) === 0, 'default should not match fault', failures)
      expect((hits['timeout'] ?? 0) === 0, 'timeoutValue should not match timeout', failures)
      expect(!('already exist' in hits), 'already exist should not be a diag key', failures)
      expect(!('\\balready exist\\b' in hits), 'already exist regex key should not exist', failures)
      expect(exitCode === 0, `expected rc=0, got ${exitCode}`, failures)
      expect(payload['verdict'] === 'stable', 'verdict should be stable', failures)
    },
  },
  {
    name: 'test_08_word_boundary_still_catches_real_fatal',
    postContent: '[10:00:00.500] heartbeat\n[10:00:01.000] [E-rtos.c:0050] fault detected at PC=0x12345678\n'
      + '[10:00:01.500] [E-rtos.c:0051] Assert failed\n[10:00:02.000] [E-app.c:0001] dereference NULL pointer\n',
    check: (payload, exitCode, failures) => {
      expect(exitCode === 1, `expected rc=1, got ${exitCode}`, failures)
      expect(payload['verdict'] === 'unstable', 'verdict should be unstable', failures)
      expect(reasonsOf(payload).includes('fatal_keyword'), 'reasons should include fatal_keyword', failures)
      const hits = fatalOf(payload).hits
      expect((hits['fault'] ?? 0) >= 1, 'fault hits should be >= 1', failures)
      expect((hits['Assert'] ?? 0) >= 1, 'Assert hits should be >= 1', failures)
      expect((hits['NULL'] ?? 0) >= 1, 'NULL hits should be >= 1', failures)
    },
  },
  {
    name: 'test_09_heap_suspected_leak',
    postContent: '[10:00:01.000] [D-timer.c:0432] heapinfo: total:1384444 free:677304 used:707140 hismin:677304\n'
      + '[10:00:02.000] [D-timer.c:0432] heapinfo: total:1384444 free:665100 used:719344 hismin:665100\n'
      + '[10:00:03.000] [D-timer.c:0432] heapinfo: total:1384444 free:654232 used:730212 hismin:654232\n',
    check: (payload, exitCode, failures) => {
      expect(exitCode === 0, `heap trend must not affect verdict, got rc=${exitCode}`, failures)
      const heap = heapOf(payload)
      expect(heap.trend === 'suspected_leak', 'heap trend should be suspected_leak', failures)
      expect(heap.samples === 3, 'heap samples should be 3', failures)
      expect(heap.net_drop_bytes > 0, 'net_drop_bytes should be positive', failures)
      expect(!reasonsOf(payload).includes('heap'), 'heap must not be a verdict reason', failures)
    },
  },
  {
    name: 'test_10_heap_stable',
    postContent: '[10:00:01.000] [D-timer.c:0432] heapinfo: total:1384444 free:677304 used:707140 hismin:677304\n'
      + '[10:00:02.000] [D-timer.c:0432] heapinfo: total:1384444 free:677300 used:707144 hismin:677300\n'
      + '[10:00:03.000] [D-timer.c:0432] heapinfo: total:1384444 free:677304 used:707140 hismin:677300\n',
    check: (payload, exitCode, failures) => {
      expect(exitCode === 0, `expected rc=0, got ${exitCode}`, failures)
      expect(heapOf(payload).trend === 'stable', 'heap trend should be stable', failures)
    },
  },
  {
    name: 'test_11_heap_insufficient',
    postContent: '[10:00:01.000] [D-timer.c:0432] heapinfo: total:1384444 free:677304 used:707140 hismin:677304\n'
      + '[10:00:02.000] heartbeat\n',
    check: (payload, exitCode, failures) => {
      expect(exitCode === 0, `expected rc=0, got ${exitCode}`, failures)
      const heap = heapOf(payload)
      expect(heap.trend === 'insufficient', 'heap trend should be insufficient', failures)
      expect(heap.samples === 1, 'heap samples should be 1', failures)
      expect('min_free' in heap, 'min_free should exist', failures)
      expect('free_seq' in heap, 'free_seq should exist', failures)
    },
  },
  {
    name: 'test_12_heap_dip_then_recover',
    postContent: '[10:00:01.000] [D-timer.c:0432] heapinfo: total:1384444 free:677304 used:707140 hismin:677304\n'
      + '[10:00:02.000] [D-timer.c:0432] heapinfo: total:1384444 free:660000 used:724444 hismin:660000\n'
      + '[10:00:03.000] [D-timer.c:0432] heapinfo: total:1384444 free:670000 used:714444 hismin:660000\n',
    check: (payload, exitCode, failures) => {
      expect(exitCode === 0, `expected rc=0, got ${exitCode}`, failures)
      expect(heapOf(payload).trend === 'stable', 'heap trend should be stable', failures)
    },
  },
]

/**
 * Run all converted stability-check scenarios in-process.
 * @returns one result with failures per scenario.
 */
export function runStabilityCheckCases(): StabilityCaseResult[] {
  return CASES.map((testCase) => {
    const lines = splitLines(testCase.postContent).map(line => line.trimEnd())
    const analysis = analyzeStabilityLines(lines, 1, 3, '', '')
    const failures: string[] = []
    testCase.check(analysis.output, analysis.exitCode, failures)
    return { name: testCase.name, failures }
  })
}

/**
 * Run the stability-check self-test suite.
 * @param _args - validated operation parameters (unused).
 * @param _ctx - workspace root and cancellation.
 * @returns exit code 0 when all scenarios pass and verbose test lines.
 */
export async function run(_args: Args, _ctx: ScriptContext): Promise<ScriptResult> {
  await Promise.resolve()
  const results = runStabilityCheckCases()
  const lines: string[] = []
  let failed = 0
  for (const result of results) {
    if (result.failures.length === 0) {
      lines.push(`${result.name} ... ok`)
    } else {
      failed += 1
      lines.push(`${result.name} ... FAIL`)
      for (const failure of result.failures) lines.push(`  ${failure}`)
    }
  }
  lines.push('')
  lines.push(`Ran ${results.length} tests in 0.000s`)
  lines.push('')
  if (failed > 0) lines.push(`FAILED (failures=${failed})`)
  else lines.push('OK')
  return { exitCode: failed > 0 ? 1 : 0, output: lines.join('\n'), data: results }
}
