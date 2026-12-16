/**
 * Shared pieces of the child_process-backed subprocess stand-ins the suites hand
 * to the git runner.
 *
 * The host face is fully explicit: every stdio disposition carries its own flat
 * byte cap, and a collected stream answers `readFrom` with a resumable read.
 * The stand-ins keep a whole decoded tail and no spill storage, so these
 * helpers translate that simpler double into the host face in one place.
 *
 * Each stand-in validates its input instead of trusting it (`SpawnSpec` applies
 * no defaults), which is why {@link StandInSpawnInput} is looser than the spec
 * the git runner sends and why a refusal test can feed it a stale disposition.
 */
import type { SubprocessCollect, SubprocessOutputMode, SubprocessOutputRead, SubprocessOutputReader, SubprocessStdinMode } from '@deepseek-ai/dsh-subprocess'

/**
 * The pre-flat `{ collect: { maxBytes } }` wrapper the host face no longer
 * accepts. A refusal test still feeds it, so the stand-in's input type admits it
 * and the disposition readers reject it.
 */
export interface ObsoleteCollect {
  readonly collect: { readonly maxBytes: number }
}

/**
 * Spawn input a stand-in accepts: the fully specified spec the git runner
 * builds, or a deliberately malformed one a refusal test feeds. Fields stay
 * optional because refusing a bad spec is the double's documented behavior —
 * the git runner itself always supplies every one of them.
 */
export interface StandInSpawnInput {
  readonly argv?: readonly string[] | undefined
  readonly cwd?: string | undefined
  readonly graceMs?: number | undefined
  readonly signal?: AbortSignal | undefined
  readonly env?: NodeJS.ProcessEnv | undefined
  readonly stdio?: {
    readonly stdin?: SubprocessStdinMode | undefined
    readonly stdout?: SubprocessOutputMode | ObsoleteCollect | undefined
    readonly stderr?: SubprocessOutputMode | ObsoleteCollect | undefined
  } | undefined
}

/**
 * Narrow the argv of a stand-in spawn to a program and its arguments.
 * @param argv - the spawn input's argv.
 * @returns the program followed by its arguments.
 * @throws when the input names no program.
 */
export function spawnArgv (argv: readonly string[] | undefined): [string, string[]] {
  const [program, ...args] = argv ?? []
  if (program === undefined) throw new Error('argv needs a program')
  return [program, args]
}

/**
 * Narrow one stdio disposition to the collect mode the git runner sends, or
 * refuse it: a stand-in has no retained tail without a flat finite cap.
 * @param mode - the disposition from the spawn input.
 * @param stream - the stream name used in the refusal ('stdout' or 'stderr').
 * @returns the same disposition, narrowed to its collect form.
 * @throws when the disposition is not a flat collect mode or carries no byte cap.
 */
export function collectMode (mode: SubprocessOutputMode | ObsoleteCollect | undefined, stream: 'stdout' | 'stderr'): SubprocessCollect {
  if (typeof mode !== 'object' || mode === null || !('maxBytes' in mode)) throw new Error(`${stream} needs a flat finite byte cap`)
  if (!(Number.isSafeInteger(mode.maxBytes) && mode.maxBytes > 0)) throw new Error(`${stream} needs a flat finite byte cap`)
  return mode
}

/**
 * One collected stream that is explicitly not resumable: every read serves the
 * whole retained tail, so the next offset reports the offset the caller asked
 * for rather than advancing.
 * @param read - produces the retained tail and whether bytes were dropped.
 * @returns the reader the host face expects.
 */
export function tailReader (read: () => { text: string; lossy: boolean }): SubprocessOutputReader {
  return { readFrom: (fromByte: number): SubprocessOutputRead => ({ ...read(), nextOffset: fromByte }) }
}
