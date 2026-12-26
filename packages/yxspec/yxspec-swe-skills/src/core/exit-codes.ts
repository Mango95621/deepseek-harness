/**
 * Unified exit-code dictionary shared by the YXSpec SWE scripts.
 * @module @deepseek-ai/dsh-yxspec-swe-skills/src/core/exit-codes
 */

import type { ScriptResult } from '../types.ts'

/**
 * YXSpec exit-code dictionary.
 *
 * 0/1 keep POSIX success/generic-argument semantics; 2–13 are frozen business
 * gate codes that scripts return to orchestrators.
 */
export const ExitCode = {
  SUCCESS: 0,
  INVALID_ARGS: 1,
  FILE_NOT_FOUND: 2,
  TASK_TYPE_MISMATCH: 3,
  TASKS_PENDING_ON_DONE: 4,
  IMPL_STATUS_MISSING: 5,
  SWR_COVERAGE_GAP: 6,
  BASELINE_FROZEN_VIOLATION: 7,
  BASELINE_DRIFT_VIOLATION: 8,
  FOLLOWUP_BLOCKLIST_VIOLATION: 9,
  INTEGRATION_TASK_MISSING: 10,
  UPSTREAM_APIS_MISSING: 11,
  PLAN_LINT_VIOLATION: 12,
  DONE_ASSERT_VIOLATION: 13,
} as const

/** Numeric value of one {@link ExitCode} entry. */
export type ExitCodeValue = (typeof ExitCode)[keyof typeof ExitCode]

/**
 * Build a script result for a unified exit code, optionally carrying a
 * diagnostic message.
 * @param code - YXSpec exit code.
 * @param message - optional human-readable diagnostic message.
 * @returns exit code and diagnostic output.
 */
export function exitWith(code: ExitCodeValue, message?: string): ScriptResult {
  return message === undefined
    ? { exitCode: code, output: '' }
    : { exitCode: code, output: message }
}
