/**
 * The YXSpec artifact ledger. YXSpec's completion rule is that a step is done when its
 * artifacts have landed on disk — never when the agent says it is done. This service is
 * that rule, made mechanical and readable by other plugins.
 *
 * The ledger watches the workspace for file writes the harness performs (through the
 * `fs/write` observation point) and answers `landed(path)` from real filesystem state.
 * It deliberately re-stats on every query rather than trusting an accumulated set, so a
 * file removed out of band is reported as gone: a step that lost its inputs must go back
 * to failing its gate.
 * @module @deepseek-ai/dsh-yxspec-artifact
 */

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { readdir, stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { PROJECT_TREE_ROOTS } from '@deepseek-ai/dsh-yxspec/project'
import type {} from '@deepseek-ai/dsh-yxspec'

/**
 * The most directory entries one pattern query may visit.
 *
 * A declared path is workspace data, so a pattern that fits nothing must not read the
 * whole tree to learn that; the budget bounds the search without keeping a cache, which
 * would be the stale answer the ledger exists to avoid.
 */
const PATTERN_ENTRY_BUDGET = 20_000

/**
 * Whether one path segment fits one directory entry name, where `*` matches any run of
 * characters inside the segment and every other character is literal.
 * @param pattern - the segment pattern, containing at least one `*`.
 * @param name - the entry name to test.
 * @returns whether the name fits.
 */
function segmentMatches(pattern: string, name: string): boolean {
  const parts = pattern.split('*')
  const head = parts[0] ?? ''
  const tail = parts[parts.length - 1] ?? ''
  if (!name.startsWith(head) || !name.endsWith(tail)) return false
  let at = head.length
  for (const part of parts.slice(1, -1)) {
    // An empty part between two stars matches nothing, so it moves the cursor nowhere.
    const found = name.indexOf(part, at)
    if (found < 0) return false
    at = found + part.length
  }
  // The middle parts must not run into the tail, which the ends already claimed.
  return at <= name.length - tail.length
}

/** Plugin configuration. */
export interface Config {
  /**
   * Emission interval for the `yxspec/artifact-write` observation event, in milliseconds.
   * Zero disables emission; the ledger still answers queries.
   */
  emitIntervalMs?: number
}

/** Schemastery configuration for the artifact ledger. */
export const Config: z<Config> = z.object({
  emitIntervalMs: z.natural().default(0),
})

export const name = 'yxspec-artifact'
export const inject = ['yxspec']

/** One observed artifact write. */
export interface ArtifactWrite {
  /** Workspace-relative path (POSIX separators). */
  readonly path: string
  /** Size in bytes at observation time. */
  readonly bytes: number
  /** Whether this path is a declared input of any stage step. */
  readonly declared: boolean
}

/**
 * The artifact ledger. Answers existence queries against the workspace root the YXSpec
 * service resolved, so every consumer shares one path base.
 */
export class YxspecArtifactLedger extends Service {
  // Declared on the class as well as on the module: the loader's `unwrapExports`
  // prefers `export default`, so it reads the class's own `inject` and drops the
  // module-level one. Without this the constructor runs before `yxspec` exists
  // and the ledger dies with "cannot get property yxspec without inject".
  static inject = ['yxspec']

  private readonly root: string
  private readonly emitIntervalMs: number

  /**
   * @param ctx - the owning context.
   * @param config - resolved configuration.
   */
  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'yxspecArtifacts')
    this.root = ctx.yxspec.root
    this.emitIntervalMs = config.emitIntervalMs ?? 0
  }

  /** The workspace root every path in this ledger is relative to. */
  get base(): string {
    return this.root
  }

  /**
   * Whether a project-relative path has landed. Re-reads on every call; a path that
   * vanished since an earlier call reads as absent.
   *
   * A path with no `*` is one entry, and counts whether it is a file or a directory: a
   * cell that emits a tree declares the tree. A path containing `*` matches any entry the
   * pattern fits, which is how a step that writes one file per module declares its
   * product — see {@link PATTERN_ENTRY_BUDGET} for the bound on that search.
   *
   * The path is looked for under every tree the project may keep it in — see
   * {@link PROJECT_TREE_ROOTS} — because a stage declares its artifacts against the tree
   * the process works in, and a project that keeps that tree under `YX_Docs` writes the
   * same relative path the project root would otherwise hold. A session that produced an
   * artifact there and a card that still reports it missing is the failure this avoids.
   * @param rel - the project-relative path (POSIX separators).
   * @returns true when the path exists under one of the project's trees, or when some entry matches the pattern.
   */
  async landed(rel: string): Promise<boolean> {
    const norm = this.normalize(rel)
    for (const base of this.treeBases()) {
      if (!norm.includes('*')) {
        try {
          await stat(resolve(base, norm))
          return true
        } catch {
          continue
        }
      }
      if (await this.matchesPattern(norm.split('/'), base, 0, { left: PATTERN_ENTRY_BUDGET })) return true
    }
    return false
  }

  /**
   * The absolute roots a declared project path may be written under, in the
   * order they are consulted.
   * @returns one absolute root per candidate tree.
   */
  private treeBases(): readonly string[] {
    return PROJECT_TREE_ROOTS.map(relative => relative === '' ? this.root : join(this.root, relative))
  }

  /**
   * Which of the given paths have landed, in one pass.
   * @param rels - workspace-relative paths.
   * @returns the subset that exists on disk, in input order.
   */
  async landedOf(rels: readonly string[]): Promise<readonly string[]> {
    const out: string[] = []
    for (const rel of rels) {
      if (await this.landed(rel)) out.push(rel)
    }
    return out
  }

  /**
   * Which of the given paths are still missing.
   * @param rels - workspace-relative paths.
   * @returns the subset absent from disk, in input order.
   */
  async missingOf(rels: readonly string[]): Promise<readonly string[]> {
    const out: string[] = []
    for (const rel of rels) {
      if (!(await this.landed(rel))) out.push(rel)
    }
    return out
  }

  /**
   * Record an observed write. Called by the plugin's own `fs` observation hook; public so a
   * deployment can feed the ledger from an out-of-band watcher.
   * @param rel - the workspace-relative path written.
   * @returns the recorded observation, or `undefined` when the path is outside the workspace.
   */
  async observe(rel: string): Promise<ArtifactWrite | undefined> {
    const abs = this.resolveOne(rel)
    let bytes = 0
    try {
      const info = await stat(abs)
      if (!info.isFile()) return undefined
      bytes = info.size
    } catch {
      return undefined
    }
    const write: ArtifactWrite = { path: this.relativize(abs), bytes, declared: this.isDeclared(rel) }
    if (this.emitIntervalMs > 0) this.ctx.emit('yxspec/artifact-write', write)
    return write
  }

  /**
   * Whether any stage step declares this path as a required input.
   * @param rel - the workspace-relative path.
   * @returns true when some step gates on it.
   */
  isDeclared(rel: string): boolean {
    const norm = this.normalize(rel)
    for (const stage of this.ctx.yxspec.stages()) {
      for (const step of stage.steps) {
        const declared = [...step.consumes, ...step.produces]
        if (declared.some(artifact => this.normalize(artifact.path) === norm)) return true
      }
    }
    return false
  }

  /**
   * Whether some entry under `dir` fits the remaining path segments.
   *
   * Literal segments descend without listing, so only the `*` segments pay for a
   * `readdir`. The budget is shared across the whole walk, so a pattern like `**` cannot
   * turn a query into a full-tree scan.
   * @param segments - the pattern's path segments.
   * @param dir - the absolute directory to search.
   * @param at - the segment index to match at.
   * @param budget - remaining entry visits for this query.
   * @returns true when a matching entry exists.
   */
  private async matchesPattern(
    segments: readonly string[],
    dir: string,
    at: number,
    budget: { left: number },
  ): Promise<boolean> {
    const segment = segments[at]
    /* v8 ignore next -- every recursive call is guarded by `last`, so `at` never runs past
     * the pattern; the guard is here so a future caller cannot index off the end. */
    if (segment === undefined) return false
    const last = at === segments.length - 1

    if (!segment.includes('*')) {
      const next = join(dir, segment)
      if (last) {
        try {
          await stat(next)
          return true
        } catch {
          return false
        }
      }
      return await this.matchesPattern(segments, next, at + 1, budget)
    }

    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return false
    }
    for (const entry of entries) {
      /* v8 ignore next -- the budget is a safety bound for a workspace far larger than any
       * test builds; reaching it needs 20,000 entries under one wildcard. */
      if (budget.left <= 0) return false
      budget.left--
      if (!segmentMatches(segment, entry.name)) continue
      // Any entry that fits the last segment is the artifact, whatever kind it is.
      if (last) return true
      if (!entry.isDirectory()) continue
      if (await this.matchesPattern(segments, join(dir, entry.name), at + 1, budget)) return true
    }
    return false
  }

  private resolveOne(rel: string): string {
    return resolve(this.root, rel)
  }

  /**
   * The declared path one observed absolute path stands for: its path relative to
   * whichever tree of the project holds it, so a write under `YX_Docs` is recorded
   * under the same name the stage model declared it by.
   */
  private relativize(abs: string): string {
    for (const base of this.treeBases()) {
      const prefix = base.replace(/[\\/]+$/, '')
      if (abs === prefix || abs.startsWith(prefix + sep) || abs.startsWith(`${prefix}/`)) {
        return this.normalize(abs.slice(prefix.length).replace(/^[\\/]+/, ''))
      }
    }
    return this.normalize(abs)
  }

  private normalize(rel: string): string {
    return rel.replace(/\\/g, '/')
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    yxspecArtifacts: YxspecArtifactLedger
  }

  interface Events {
    /**
     * An artifact write was observed in the workspace. Emitted only when
     * `emitIntervalMs` is positive; the ledger answers queries regardless.
     * @param write - the observed write.
     * @mode emit
     */
    'yxspec/artifact-write'(write: ArtifactWrite): void
  }
}

/**
 * Register the artifact ledger.
 * @param ctx - the registrant context.
 * @param config - deployment configuration.
 */
export function apply(ctx: Context, config: Config = {}): void {
  ctx.plugin(YxspecArtifactLedger, config)
}
