/**
 * Native/attachment copy CLI for the scan-manifest skill variant: skip files
 * whose manifest hash or destination content hash matches, without the
 * source-content comparison used by the full init variant.
 * @module @deepseek-ai/dsh-yxspec-product-skills/src/scripts/init-scan-manifest/copy-native
 */

import type { InferArgs } from '@deepseek-ai/dsh-tools'
import type { ScriptContext, ScriptResult } from '../../types.ts'
import { parameters, runCopyNativeOperation } from '../init/copy-native.ts'

/** Model-facing description re-exported from the full init operation. */
export { description, parameters } from '../init/copy-native.ts'

/** Validated arguments for {@link run}. */
export type Args = InferArgs<typeof parameters>

/**
 * Run the native/attachment copy operation.
 * @param args - validated operation parameters.
 * @param ctx - workspace root and cancellation.
 * @returns exit code, JSON output, and structured payload.
 */
export async function run(args: Args, ctx: ScriptContext): Promise<ScriptResult> {
  return runCopyNativeOperation(args, ctx, false)
}
