/**
 * Shared contracts for the converted YXSpec skill-runtime operations.
 * @module @deepseek-ai/dsh-yxspec-common-skills/src/types
 */

/** Run context shared by every converted skill-protocol module. */
export interface ScriptContext {
  /** Workspace root that relative paths resolve against. */
  cwd: string
  /** Aborted when the caller withdraws the tool call. */
  signal?: AbortSignal
}

/** Result shared by every converted skill-protocol module. */
export interface ScriptResult {
  /** Process-style exit code preserving the original script's contract (0 = success). */
  exitCode: number
  /** Human-readable lines the original script printed to stdout/stderr. */
  output: string
  /** Optional structured payload for the tool result. */
  data?: unknown
}
