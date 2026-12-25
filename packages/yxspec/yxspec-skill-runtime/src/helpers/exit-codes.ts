/**
 * Frozen YXSpec exit-code dictionary shared by converted skill scripts.
 * @module @deepseek-ai/dsh-yxspec-skill-runtime/src/helpers/exit-codes
 */

/** YXSpec script exit codes; 0-13 are frozen. */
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

/** One frozen exit-code value. */
export type ExitCodeValue = (typeof ExitCode)[keyof typeof ExitCode]

/**
 * Build a result-like exit error carrying the frozen code.
 * @param code - exit code.
 * @param message - optional diagnostic.
 * @returns an error with a numeric `exitCode` property.
 */
export function exitWith(code: ExitCodeValue, message?: string): Error & { exitCode: number } {
  const error = new Error(message ?? `exit ${code}`) as Error & { exitCode: number }
  error.exitCode = code
  return error
}
