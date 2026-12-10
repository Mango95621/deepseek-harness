/**
 * The adoption domain declaration: the information items a project satisfies with a
 * document it already holds, as recorded through the host.
 *
 * These records are held here rather than written back to the project's own `yxspec.json`
 * for the same reason the workspace registry is: that file is hand-maintained — a set of
 * top-level keys carrying decision records — so a read-modify-write would reorder its keys
 * and reformat it, and a failed write would leave it half-written. The file's `adopted` key
 * stays the declaration an operator writes by hand; these rows are what an operator records
 * from a client, and the domain service merges the two.
 *
 * A row is keyed by the workspace root and the item, because one host serves every
 * workspace it is pointed at and two of them may adopt the same item.
 * @module @deepseek-ai/dsh-yxspec/spec
 */

import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'

/**
 * How a recorded adoption came to name its document.
 *
 * `local` — the operator pointed at a document the workspace already holds.
 * `url` — the host collected the document from a URL into the item's path.
 */
export const adoptionSourceRecord = z.enum(['local', 'url'])

/**
 * Durable shape of one adoption recorded through the host.
 *
 * The path is workspace-relative, as every other path the flow carries is, so a record
 * survives the workspace being read from another mount point.
 */
export const adoptionRecord = z.object({
  /** Absolute workspace root the adoption belongs to. */
  workspaceRoot: z.string(),
  /** The information item's name, as the standard gives it. */
  item: z.string(),
  /** Workspace-relative path of the document that satisfies the item. */
  path: z.string(),
  /** Where the document came from. */
  source: adoptionSourceRecord,
  /** The URL the document was collected from; present only for a collected one. */
  url: z.string().optional(),
  /** ISO-8601 instant the adoption was recorded. */
  recordedAt: z.string(),
})

/** One stored adoption, inferred from {@link adoptionRecord}. */
export type AdoptionRecord = z.infer<typeof adoptionRecord>

/** Durable domain state for recorded adoptions. */
export const adoptionDomainSpec = defineDomain({
  name: 'yxspec_adoption',
  version: 1,
  tables: { adoptions: domainTable<string, AdoptionRecord>(adoptionRecord) },
})

/**
 * Durable shape of one input document recorded through the host.
 *
 * The tree is stored as the operator's own path (absolute, or relative to the project root the
 * record belongs to), because an input's instance is a directory the operator may put wherever
 * their delivery keeps it, and the parent's root is what makes it findable again.
 */
export const inputRecord = z.object({
  /** Absolute workspace root of the project the input belongs to. */
  workspaceRoot: z.string(),
  /** Stable identity of the input within that project. */
  id: z.string(),
  /** Display name the operator reads. */
  title: z.string(),
  /** Workspace-relative path of the document the input was read from. */
  document: z.string(),
  /** Path of the tree this input's process runs in. */
  tree: z.string(),
  /** ISO-8601 instant the input was recorded. */
  recordedAt: z.string(),
})

/** One stored input, inferred from {@link inputRecord}. */
export type InputRecord = z.infer<typeof inputRecord>

/** Durable domain state for recorded inputs. */
export const inputDomainSpec = defineDomain({
  name: 'yxspec_input',
  version: 1,
  tables: { inputs: domainTable<string, InputRecord>(inputRecord) },
})

/**
 * Key of one input row.
 *
 * Inputs belong to exactly one project, and two projects may name their input the same way, so
 * the key carries the root as the adoption rows do.
 * @param workspaceRoot - the absolute workspace root the input belongs to.
 * @param id - the input's stable identity within that project.
 * @returns the row key.
 */
export function inputKey(workspaceRoot: string, id: string): string {
  return `${workspaceRoot}:${id}`
}

/**
 * Key of one adoption row.
 *
 * An adoption belongs to exactly one workspace, and two projects may adopt an item the
 * standard gives the same name, so the key carries both rather than the item alone. The
 * record repeats the root because a reader filters by it instead of parsing keys back
 * apart.
 * @param workspaceRoot - the absolute workspace root the adoption belongs to.
 * @param item - the information item's name.
 * @returns the row key.
 */
export function adoptionKey(workspaceRoot: string, item: string): string {
  return `${workspaceRoot}:${item}`
}

/**
 * Durable shape of the step one Session is working.
 *
 * The step is remembered against the Session rather than against the agent, because a restart
 * rebuilds the agent object and mints it a new identity — the Session id is the one name that
 * survives, and a gate that silently stopped applying after a restart would be the deadlock
 * this record exists to prevent.
 */
export const activeStepRecord = z.object({
  /** Absolute workspace root the step's project runs at. */
  workspaceRoot: z.string(),
  /** The Session whose work stands at that step. */
  session: z.string(),
  /** The stage that declares the step. */
  stage: z.string(),
  /** The step within that stage. */
  step: z.string(),
  /** ISO-8601 instant the step was taken. */
  recordedAt: z.string(),
})

/** One stored step, inferred from {@link activeStepRecord}. */
export type ActiveStepRecord = z.infer<typeof activeStepRecord>

/** Durable domain state for the step a Session is working. */
export const activeStepDomainSpec = defineDomain({
  name: 'yxspec_active_step',
  version: 1,
  tables: { steps: domainTable<string, ActiveStepRecord>(activeStepRecord) },
})

/**
 * Key of one active-step row.
 * @param workspaceRoot - the absolute workspace root the step's project runs at.
 * @param session - the Session working that step.
 * @returns the row key.
 */
export function activeStepKey(workspaceRoot: string, session: string): string {
  return `${workspaceRoot}:${session}`
}
