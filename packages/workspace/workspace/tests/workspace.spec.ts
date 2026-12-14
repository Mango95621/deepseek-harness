import { brandString } from '@deepseek-ai/dsh-brand'
import type { z } from 'zod'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, relative } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import type { StorageBackend } from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import type { DomainChanged } from '@deepseek-ai/dsh-storage-domain'
import SessionStore, { SESSION_FORMAT_VERSION, type SessionId } from '@deepseek-ai/dsh-session'
import type { SessionHeader } from '@deepseek-ai/dsh-session'
import type { SessionPersistenceRevision } from '@deepseek-ai/dsh-session-persistence'
import type { SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import WorkspaceRegistry, {
  type WorkspaceId,
  type workspaceDomainState,
  WorkspaceMoveInvalidError,
  WorkspaceOrderInvalidError,
  workspaceRecord,
} from '../src/index.ts'
import type { WorkspaceDomainState, WorkspaceRecord } from '../src/index.ts'
import { defaultWorkspaceTitle, fullyQualifiedWorkspacePath } from '../src/paths.ts'
import * as workspacePaths from '../src/paths.ts'

const DOMAIN_VERSION = 3

/**
 * Domain version whose records still carried a single `path`. Kept so the
 * preprocess-lift upgrade path stays under test: a v2 medium must open under
 * the v3 spec and read its lone directory back as `roots: [path]`.
 */
const LEGACY_DOMAIN_VERSION = 2

const header = (id: string, cwd?: string, createdAt = 0): SessionHeader => ({
  version: SESSION_FORMAT_VERSION,
  id: brandString<SessionId>(id),
  createdAt,
  isSeeded: false,
  ...(cwd === undefined ? {} : { cwd }),
})

interface HarnessOptions {
  pool?: MemoryMediaPool
  sessions?: SessionHeader[]
  liveSessions?: SessionHeader[]
  sessionStore?: boolean
  backend?: StorageBackend
}

/** Boot the real storage/domain/registry composition over controllable header-only peers. */
async function harness(options: HarnessOptions = {}) {
  const pool = options.pool ?? new MemoryMediaPool()
  const ctx = new Context()
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', options.backend ?? new MemoryStorageBackend(pool))
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)

  let listed = options.sessions ?? []
  const list = vi.fn(async (): Promise<SessionPersistenceSnapshot[]> =>
    listed.map(header => ({ header, revision: brandString<SessionPersistenceRevision>(`rev-${header.id}`) })))
  const open = vi.fn(() => { throw new Error('event bodies must not be opened') })
  const stat = vi.fn(() => { throw new Error('per-session stat must not be needed') })
  const removed: SessionId[] = []
  const remove = vi.fn(async (id: SessionId): Promise<boolean> => { removed.push(id); return true })
  ctx.provide('sessionPersistence', { list, open, stat, remove } as never)

  if (options.sessionStore === true) {
    await ctx.plugin(SessionStore)
  } else if (options.liveSessions !== undefined) {
    const live = new Map(options.liveSessions.map(meta => [meta.id, { header: meta }]))
    ctx.provide('sessions', {
      get: (id: SessionId) => live.get(id),
      list: () => [...live.values()],
    } as never)
  }

  const changes: DomainChanged[] = []
  ctx.on('domain/changed', (change) => { changes.push(change) })
  const fiber = await ctx.plugin(WorkspaceRegistry)
  const initChanges = [...changes]
  changes.length = 0
  return {
    ctx,
    fiber,
    pool,
    registry: ctx.workspaceRegistry,
    changes,
    initChanges,
    list,
    open,
    stat,
    removed,
    setSessions: (headers: SessionHeader[]) => { listed = headers },
  }
}

/** Boot only the storage side, for dependency-pending and startup-failure cases. */
async function storageContext(pool: MemoryMediaPool, backend: StorageBackend = new MemoryStorageBackend(pool)) {
  const ctx = new Context()
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', backend)
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  return ctx
}

/** Backend wrapper that injects one selected bootstrap write failure. */
function selectiveFailureBackend(
  pool: MemoryMediaPool,
  failure: { putAt?: number; deleteAt?: number; globalAt?: number | readonly number[] },
): StorageBackend {
  const inner = new MemoryStorageBackend(pool)
  let puts = 0
  let deletes = 0
  let globals = 0
  return {
    kv: {
      open: async (descriptor) => {
        const unit = await inner.kv.open(descriptor)
        return {
          loadAll: () => unit.loadAll(),
          putRecord: async (table, key, value) => {
            puts += 1
            if (puts === failure.putAt) throw new Error('selected bootstrap put failure')
            await unit.putRecord(table, key, value)
          },
          deleteRecord: async (table, key) => {
            deletes += 1
            if (deletes === failure.deleteAt) throw new Error('selected rollback delete failure')
            await unit.deleteRecord(table, key)
          },
          deleteRecords: (table, keys) => unit.deleteRecords(table, keys),
          setGlobal: async (value) => {
            globals += 1
            const failAt = Array.isArray(failure.globalAt) ? failure.globalAt : [failure.globalAt]
            if (failAt.includes(globals)) throw new Error('selected bootstrap marker failure')
            await unit.setGlobal(value)
          },
          close: () => unit.close(),
        }
      },
    },
    close: () => inner.close(),
  }
}

function record(path: string, sessionIds: string[], createdAt = '2026-07-24T00:00:00.000Z'): WorkspaceRecord {
  return {
    roots: [path],
    title: basename(path),
    sessionIds: sessionIds.map(brandString<SessionId>),
    createdAt,
    updatedAt: createdAt,
  }
}

/**
 * A record in the pre-multi-root shape: one `path` field, no `roots`. Only
 * used to seed a medium at {@link LEGACY_DOMAIN_VERSION}, proving the v3
 * schema reads v2 records without a startup rewrite.
 */
function legacyRecord(path: string, sessionIds: string[], createdAt = '2026-07-24T00:00:00.000Z'): unknown {
  return {
    path,
    title: basename(path),
    sessionIds: sessionIds.map(brandString<SessionId>),
    createdAt,
    updatedAt: createdAt,
  }
}

/** A record over several roots, primary first. */
function multiRecord(roots: string[], sessionIds: string[], createdAt = '2026-07-24T00:00:00.000Z'): WorkspaceRecord {
  return {
    roots: [...roots],
    title: basename(roots[0]!),
    sessionIds: sessionIds.map(brandString<SessionId>),
    createdAt,
    updatedAt: createdAt,
  }
}

/**
 * Media written before archivedSessionIds and pinnedSessionIds existed omit
 * the fields; keeping the fixtures in that shape continuously proves the
 * schema defaults upgrade them.
 */
type StoredDomainState = z.input<typeof workspaceDomainState>

function storedPool(
  entries: Array<[string, WorkspaceRecord]>,
  state: StoredDomainState,
  version: number = DOMAIN_VERSION,
): MemoryMediaPool {
  const pool = new MemoryMediaPool()
  pool.versions.set('workspace', version)
  pool.media.set('workspace', {
    tables: new Map([['workspaces', new Map<string, unknown>(entries)]]),
    global: state,
  })
  return pool
}

function storedRecord(pool: MemoryMediaPool, id: string): WorkspaceRecord {
  return pool.media.get('workspace')!.tables.get('workspaces')!.get(id) as WorkspaceRecord
}

function storedState(pool: MemoryMediaPool): WorkspaceDomainState {
  return pool.media.get('workspace')!.global as WorkspaceDomainState
}

let base: string
const tempDirs: string[] = []

async function makeDir(name: string): Promise<string> {
  base ??= await realpath(await mkdtemp(join(tmpdir(), 'dsh-workspace-')))
  if (tempDirs.length === 0) tempDirs.push(base)
  const dir = join(base, name)
  await mkdir(dir, { recursive: true })
  return dir
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
  base = undefined as never
})

describe('WorkspaceRegistry lifecycle and bootstrap', () => {
  it('stays pending without sessionPersistence and never opens or marks the domain', async () => {
    const pool = new MemoryMediaPool()
    const ctx = await storageContext(pool)
    const fiber = await ctx.plugin(WorkspaceRegistry)
    expect(ctx.get('workspaceRegistry')).toBeUndefined()
    expect(pool.media.has('workspace')).toBe(false)

    const list = vi.fn(async () => [] as SessionPersistenceSnapshot[])
    ctx.provide('sessionPersistence', { list } as never)
    await fiber.await()
    expect(ctx.workspaceRegistry.list()).toEqual([])
    expect(list).toHaveBeenCalledTimes(1)
    expect(storedState(pool)).toEqual({ initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] })
  })

  it('bootstraps once from list headers only, in workspace/session createdAt order', async () => {
    const older = await makeDir('older')
    const newer = await makeDir('newer')
    const alias = join(base, 'older-link')
    const plain = join(base, 'plain.txt')
    await symlink(older, alias)
    await writeFile(plain, 'not a directory')
    const missing = join(base, 'missing')
    const result = await harness({
      sessions: [
        header('older-first', older, 100),
        header('newer-only', newer, 500),
        header('older-latest', alias, 300),
        header('no-cwd', undefined, 900),
        header('missing-dir', missing, 800),
        header('plain-file', plain, 700),
      ],
    })

    expect(result.list).toHaveBeenCalledTimes(1)
    expect(result.open).not.toHaveBeenCalled()
    expect(result.stat).not.toHaveBeenCalled()
    // A session left behind would outlive its project under the ungrouped bucket, which is the
    // state deleting a project is meant to end.
    expect(result.removed).toEqual([brandString<SessionId>('kept-session')])
    expect(result.registry.list().map(workspace => workspace.path)).toEqual([newer, older])
    expect(result.registry.list().map(workspace => workspace.sessionIds)).toEqual([
      ['newer-only'],
      ['older-latest', 'older-first'],
    ])
    expect(storedState(result.pool)).toEqual({
      initialized: true,
      workspaceIds: result.registry.list().map(workspace => workspace.id),
      archivedSessionIds: [],
      pinnedSessionIds: [],
    })
  })

  it('breaks equal bootstrap timestamps by session id and canonical path', async () => {
    const first = await makeDir('tie-first')
    const second = await makeDir('tie-second')
    const result = await harness({
      sessions: [
        header('z-session', first, 100),
        header('a-session', first, 100),
        header('second-session', second, 100),
      ],
    })
    expect(new Set(result.registry.list().map(workspace => workspace.path))).toEqual(new Set([first, second]))
    expect(result.registry.list().find(workspace => workspace.path === first)!.sessionIds)
      .toEqual(['a-session', 'z-session'])
  })

  it('does not rerun bootstrap for a genuinely initialized empty registry', async () => {
    const late = await makeDir('late-cwd-only')
    const pool = new MemoryMediaPool()
    const first = await harness({ pool, sessions: [] })
    expect(first.list).toHaveBeenCalledTimes(1)
    await first.fiber.dispose()

    const second = await harness({ pool, sessions: [header('late', late, 100)] })
    expect(second.list).not.toHaveBeenCalled()
    expect(second.registry.list()).toEqual([])
    expect(storedState(pool)).toEqual({ initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] })
  })

  it('reuses partial records after a bootstrap record write fails', async () => {
    const firstDir = await makeDir('partial-first')
    const secondDir = await makeDir('partial-second')
    const sessions = [header('first', firstDir, 200), header('second', secondDir, 100)]
    const pool = new MemoryMediaPool()
    await expect(harness({
      pool,
      sessions,
      backend: selectiveFailureBackend(pool, { putAt: 2 }),
    })).rejects.toThrow(/selected bootstrap put failure/)
    expect(pool.media.get('workspace')!.tables.get('workspaces')!.size).toBe(1)
    expect(pool.media.get('workspace')!.global).toBeNull()

    const retried = await harness({ pool, sessions })
    expect(retried.registry.list()).toHaveLength(2)
    expect(pool.media.get('workspace')!.tables.get('workspaces')!.size).toBe(2)
    expect(storedState(pool).initialized).toBe(true)
  })

  it('reuses durable order when the final initialized marker write fails', async () => {
    const dir = await makeDir('marker-retry')
    const sessions = [header('session', dir, 100)]
    const pool = new MemoryMediaPool()
    await expect(harness({
      pool,
      sessions,
      backend: selectiveFailureBackend(pool, { globalAt: 2 }),
    })).rejects.toThrow(/selected bootstrap marker failure/)
    expect(storedState(pool)).toMatchObject({ initialized: false })
    expect(storedState(pool).workspaceIds).toHaveLength(1)

    const retried = await harness({ pool, sessions })
    expect(retried.registry.list()).toHaveLength(1)
    expect(pool.media.get('workspace')!.tables.get('workspaces')!.size).toBe(1)
    expect(storedState(pool).initialized).toBe(true)
  })

  it('merges partial records and leaves an already-accounted cwd drift ungrouped', async () => {
    const owned = await makeDir('partial-owned')
    const prior = await makeDir('partial-prior')
    const drifted = await makeDir('partial-drifted')
    const ownedId = brandString<WorkspaceId>('00000000-0000-4000-8000-000000000010')
    const priorId = brandString<WorkspaceId>('00000000-0000-4000-8000-000000000011')
    const pool = storedPool(
      [
        [ownedId, record(owned, ['old'], '2026-07-24T00:00:00.000Z')],
        [priorId, record(prior, ['drift'], '2026-07-23T00:00:00.000Z')],
      ],
      { initialized: false, workspaceIds: [] },
    )
    const result = await harness({
      pool,
      sessions: [header('new', owned, 200), header('old', owned, 100), header('drift', drifted, 300)],
    })
    expect(result.registry.list().map(workspace => workspace.id)).toContain(ownedId)
    expect(result.registry.get(ownedId)!.sessionIds).toEqual(['new', 'old'])
    expect(result.registry.list().some(workspace => workspace.path === drifted)).toBe(false)
  })

  it('orders headerless partial records by prior order, then stable id', async () => {
    const first = await makeDir('fallback-first')
    const second = await makeDir('fallback-second')
    const firstId = brandString<WorkspaceId>('00000000-0000-4000-8000-000000000020')
    const secondId = brandString<WorkspaceId>('00000000-0000-4000-8000-000000000021')
    const entries: Array<[string, WorkspaceRecord]> = [
      [secondId, record(second, [], '2026-07-24T00:00:00.000Z')],
      [firstId, record(first, [], '2026-07-24T00:00:00.000Z')],
    ]
    const prior = await harness({
      pool: storedPool(entries, { initialized: false, workspaceIds: [secondId, firstId] }),
    })
    expect(prior.registry.list().map(workspace => workspace.id)).toEqual([secondId, firstId])

    const byId = await harness({
      pool: storedPool(entries, { initialized: false, workspaceIds: [] }),
    })
    expect(byId.registry.list().map(workspace => workspace.id)).toEqual([firstId, secondId])
  })

  it('closes its domain on disposal and reloads the persisted stable order', async () => {
    const dir = await makeDir('replug')
    const result = await harness()
    const first = await result.registry.create(dir)
    await result.fiber.dispose()
    const nextFiber = await result.ctx.plugin(WorkspaceRegistry)
    expect(result.ctx.workspaceRegistry.list().map(workspace => workspace.id)).toEqual([first.id])
    await nextFiber.dispose()
  })
})

describe('WorkspaceRegistry create and lookup', () => {
  it('accepts fully qualified roots and directories without accepting drive-relative paths', () => {
    expect(fullyQualifiedWorkspacePath('C:\\', 'win32')).toBe(true)
    expect(fullyQualifiedWorkspacePath('C:\\work', 'win32')).toBe(true)
    expect(fullyQualifiedWorkspacePath('\\\\server\\share', 'win32')).toBe(true)
    expect(defaultWorkspaceTitle('C:\\', 'win32')).toBe('C:\\')
    expect(defaultWorkspaceTitle('C:\\work', 'win32')).toBe('work')
    expect(defaultWorkspaceTitle('\\\\server\\share', 'win32')).toBe('share')
    expect(fullyQualifiedWorkspacePath('C:', 'win32')).toBe(false)
    expect(fullyQualifiedWorkspacePath('C:work', 'win32')).toBe(false)
    expect(fullyQualifiedWorkspacePath('\\work', 'win32')).toBe(false)
    expect(fullyQualifiedWorkspacePath('.', 'win32')).toBe(false)
    expect(fullyQualifiedWorkspacePath('/', 'linux')).toBe(true)
    expect(fullyQualifiedWorkspacePath('/work', 'darwin')).toBe(true)
    expect(defaultWorkspaceTitle('/', 'linux')).toBe('/')
    expect(defaultWorkspaceTitle('/work', 'darwin')).toBe('work')
    expect(fullyQualifiedWorkspacePath('work', 'linux')).toBe(false)
  })

  it('creates newest-first and idempotently reuses a canonical path without retitling', async () => {
    const firstDir = await makeDir('first')
    const secondDir = await makeDir('second')
    const alias = join(base, 'first-link')
    await symlink(firstDir, alias)
    const { registry, pool } = await harness()
    const first = await registry.create(firstDir, 'Original')
    const second = await registry.create(secondDir)
    const reused = await registry.create(alias, 'Ignored')
    expect(reused).toBe(first)
    expect(first.title).toBe('Original')
    expect(registry.list()).toEqual([second, first])
    expect(storedState(pool).workspaceIds).toEqual([second.id, first.id])
    expect(await registry.resolveByPath(alias)).toBe(first)
    expect(await registry.resolveByPath(await makeDir('unowned'))).toBeUndefined()
  })

  it('serializes concurrent same-path creates into one entity', async () => {
    const dir = await makeDir('concurrent')
    const { registry, pool } = await harness()
    const [left, right] = await Promise.all([
      registry.create(dir, 'Winner'),
      registry.create(dir, 'Loser'),
    ])
    expect(left).toBe(right)
    expect(registry.list()).toEqual([left])
    expect(pool.media.get('workspace')!.tables.get('workspaces')!.size).toBe(1)
  })

  it('allows a duplicate display name on a different canonical path', async () => {
    const firstDir = await makeDir('named-first')
    const secondDir = await makeDir('named-second')
    const { registry } = await harness()
    const first = await registry.create(firstDir, 'Shared')
    const second = await registry.create(secondDir, 'Shared')
    expect(first.title).toBe('Shared')
    expect(second.title).toBe('Shared')
    expect(registry.list()).toEqual([second, first])
  })

  it('rejects nonexistent and non-directory paths without changing order', async () => {
    const parent = await makeDir('invalid')
    const file = join(parent, 'plain.txt')
    await writeFile(file, 'file')
    const { registry } = await harness()
    await expect(registry.create(join(parent, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(registry.create(file)).rejects.toThrow(/not a directory/)
    await expect(registry.resolveByPath(join(parent, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(registry.list()).toEqual([])
  })

  it('rejects a resolvable relative path instead of adopting it from the Host cwd', async () => {
    const { registry } = await harness()
    const fromHostCwd = '.'
    await expect(registry.create(fromHostCwd)).rejects.toThrow(/fully qualified/)
    await expect(registry.resolveByPath(fromHostCwd)).rejects.toThrow(/fully qualified/)
    expect(registry.list()).toEqual([])
  })

  it('rolls back the provisional cache when the record write fails', async () => {
    const dir = await makeDir('write-failure')
    const pool = new MemoryMediaPool()
    const result = await harness({
      pool,
      backend: selectiveFailureBackend(pool, { putAt: 1 }),
    })
    await expect(result.registry.create(dir)).rejects.toThrow(/selected bootstrap put failure/)
    expect(result.registry.list()).toEqual([])
    expect(await result.registry.create(dir)).toBeDefined()
  })

  it('does not publish a Workspace when its pending marker cannot be written', async () => {
    const dir = await makeDir('pending-marker-write-failure')
    const pool = new MemoryMediaPool()
    const result = await harness({
      pool,
      backend: selectiveFailureBackend(pool, { globalAt: 2 }),
    })
    await expect(result.registry.create(dir)).rejects.toThrow(/selected bootstrap marker failure/)
    expect(result.registry.list()).toEqual([])
    expect(pool.media.get('workspace')!.tables.get('workspaces')?.size ?? 0).toBe(0)
  })

  it('rolls back a record when registry-order persistence fails', async () => {
    const dir = await makeDir('order-write-failure')
    const pool = new MemoryMediaPool()
    const result = await harness({
      pool,
      backend: selectiveFailureBackend(pool, { globalAt: 3 }),
    })
    await expect(result.registry.create(dir)).rejects.toThrow(/marker failure/)
    expect(result.registry.list()).toEqual([])
    expect(pool.media.get('workspace')!.tables.get('workspaces')!.size).toBe(0)
  })

  it('reports both order and rollback failures while retaining the recoverable record', async () => {
    const dir = await makeDir('rollback-write-failure')
    const pool = new MemoryMediaPool()
    const result = await harness({
      pool,
      backend: selectiveFailureBackend(pool, { globalAt: 3, deleteAt: 1 }),
    })
    await expect(result.registry.create(dir)).rejects.toBeInstanceOf(AggregateError)
    expect(pool.media.get('workspace')!.tables.get('workspaces')!.size).toBe(1)
  })

  it('reports a record write and pending-marker rollback failure together', async () => {
    const dir = await makeDir('record-marker-rollback-failure')
    const pool = new MemoryMediaPool()
    const result = await harness({
      pool,
      backend: selectiveFailureBackend(pool, { putAt: 1, globalAt: 3 }),
    })
    await expect(result.registry.create(dir)).rejects.toBeInstanceOf(AggregateError)
    expect(storedState(pool)).toMatchObject({
      pendingMutation: { operation: 'create' },
    })
  })

  it('reports an order write and pending-marker rollback failure together', async () => {
    const dir = await makeDir('order-marker-rollback-failure')
    const pool = new MemoryMediaPool()
    const result = await harness({
      pool,
      backend: selectiveFailureBackend(pool, { globalAt: [3, 4] }),
    })
    await expect(result.registry.create(dir)).rejects.toBeInstanceOf(AggregateError)
    expect(storedState(pool)).toMatchObject({
      pendingMutation: { operation: 'create' },
    })
  })

  it('deletes the registration with its sessions, and leaves its directory alone', async () => {
    const dir = await makeDir('delete-registration')
    const result = await harness({ sessions: [header('kept-session', dir)] })
    const workspace = await result.registry.create(dir)
    await workspace.attachSession(brandString<SessionId>('kept-session'))

    await expect(result.registry.delete(workspace.id)).resolves.toBe(true)
    await expect(result.registry.delete(workspace.id)).resolves.toBe(false)
    expect(result.registry.get(workspace.id)).toBeUndefined()
    expect(result.registry.list()).toEqual([])
    expect(storedState(result.pool)).toEqual({ initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] })
    expect(result.pool.media.get('workspace')!.tables.get('workspaces')!.has(workspace.id)).toBe(false)
    await expect(realpath(dir)).resolves.toBe(dir)
    expect(result.list).toHaveBeenCalledTimes(1)
    expect(result.open).not.toHaveBeenCalled()
    expect(result.stat).not.toHaveBeenCalled()

    const reregistered = await result.registry.create(dir)
    expect(reregistered.id).not.toBe(workspace.id)
    expect(reregistered.path).toBe(dir)
    expect(reregistered.sessionIds).toEqual([])
  })

  it('rolls registry order and cache back when record deletion fails', async () => {
    const dir = await makeDir('delete-rollback')
    const pool = new MemoryMediaPool()
    const result = await harness({
      pool,
      backend: selectiveFailureBackend(pool, { deleteAt: 1 }),
    })
    const workspace = await result.registry.create(dir)

    await expect(result.registry.delete(workspace.id)).rejects.toThrow(/selected rollback delete failure/)
    expect(result.registry.get(workspace.id)).toBe(workspace)
    expect(result.registry.list()).toEqual([workspace])
    expect(storedState(pool).workspaceIds).toEqual([workspace.id])
    expect(storedRecord(pool, workspace.id)).toMatchObject({ roots: [dir] })
  })

  it('commits deletion and leaves a recoverable marker when marker cleanup fails', async () => {
    const dir = await makeDir('delete-marker-cleanup')
    const pool = new MemoryMediaPool()
    const first = await harness({
      pool,
      backend: selectiveFailureBackend(pool, { globalAt: 5 }),
    })
    const workspace = await first.registry.create(dir)

    await expect(first.registry.delete(workspace.id)).resolves.toBe(true)
    expect(first.registry.list()).toEqual([])
    expect(storedState(pool)).toEqual({
      initialized: true,
      workspaceIds: [],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      pendingMutation: { operation: 'delete', workspaceId: workspace.id },
    })
    const reregistered = await first.registry.create(dir)
    expect(reregistered.id).not.toBe(workspace.id)
    expect(storedState(pool)).toEqual({
      initialized: true,
      workspaceIds: [reregistered.id],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    })
    await first.fiber.dispose()

    const restarted = await harness({ pool })
    expect(restarted.registry.list().map(item => item.id)).toEqual([reregistered.id])
  })

  it('keeps the failed deletion unpublished when record and order rollback both fail', async () => {
    const dir = await makeDir('delete-double-failure')
    const pool = new MemoryMediaPool()
    const result = await harness({
      pool,
      backend: selectiveFailureBackend(pool, { deleteAt: 1, globalAt: 5 }),
    })
    const workspace = await result.registry.create(dir)

    await expect(result.registry.delete(workspace.id)).rejects.toBeInstanceOf(AggregateError)
    expect(result.registry.get(workspace.id)).toBeUndefined()
    expect(storedState(pool)).toMatchObject({
      workspaceIds: [],
      pendingMutation: { operation: 'delete', workspaceId: workspace.id },
    })
  })

  it('rejects table access before the registry has started', async () => {
    const dir = await makeDir('unstarted')
    const registry = new WorkspaceRegistry(new Context())
    await expect(registry.create(dir)).rejects.toThrow(/not started/)
    expect(() => registry.list()).toThrow(/not started/)
    const internals = registry as unknown as { requireTable(): unknown }
    expect(() => internals.requireTable()).toThrow(/not started/)
  })
})

describe('Workspace registry ordering', () => {
  it('moves a workspace before an anchor or to the end and restores that order after restart', async () => {
    const firstDir = await makeDir('order-first')
    const secondDir = await makeDir('order-second')
    const thirdDir = await makeDir('order-third')
    const result = await harness()
    const first = await result.registry.create(firstDir)
    const second = await result.registry.create(secondDir)
    const third = await result.registry.create(thirdDir)
    expect(result.registry.list().map(item => item.id)).toEqual([third.id, second.id, first.id])

    await expect(result.registry.insertBefore(first.id, second.id))
      .resolves.toEqual([third.id, first.id, second.id])
    await expect(result.registry.insertBefore(third.id))
      .resolves.toEqual([first.id, second.id, third.id])
    expect(storedState(result.pool).workspaceIds).toEqual([first.id, second.id, third.id])

    const restarted = await harness({ pool: result.pool })
    expect(restarted.registry.list().map(item => item.id)).toEqual([first.id, second.id, third.id])
  })

  it('keeps self-anchored and already-positioned moves write-free and rejects unknown ids', async () => {
    const firstDir = await makeDir('order-noop-first')
    const secondDir = await makeDir('order-noop-second')
    const result = await harness()
    const first = await result.registry.create(firstDir)
    const second = await result.registry.create(secondDir)
    const written = result.changes.length

    await result.registry.insertBefore(second.id, second.id)
    await result.registry.insertBefore(second.id, first.id)
    await result.registry.insertBefore(first.id)
    expect(result.changes).toHaveLength(written)
    expect(result.registry.list().map(item => item.id)).toEqual([second.id, first.id])

    await expect(result.registry.insertBefore(brandString<WorkspaceId>('missing')))
      .rejects.toBeInstanceOf(WorkspaceOrderInvalidError)
    await expect(result.registry.insertBefore(second.id, brandString<WorkspaceId>('missing-anchor')))
      .rejects.toMatchObject({ workspaceId: 'missing-anchor' })
    expect(result.changes).toHaveLength(written)
  })
})

describe('Workspace session ordering', () => {
  it('prepends new attaches and keeps repeat attach idempotent', async () => {
    const dir = await makeDir('attach-order')
    const result = await harness()
    result.setSessions([
      header('s1', dir, 1),
      header('s2', dir, 2),
    ])
    const workspace = await result.registry.create(dir)
    await workspace.attachSession(brandString<SessionId>('s1'))
    await workspace.attachSession(brandString<SessionId>('s2'))
    expect(workspace.sessionIds).toEqual(['s2', 's1'])
    await workspace.attachSession(brandString<SessionId>('s1'))
    expect(workspace.sessionIds).toEqual(['s2', 's1'])
    expect(workspace.getSessionHeaders()).toEqual([header('s2', dir, 2), header('s1', dir, 1)])
    expect(storedRecord(result.pool, workspace.id).sessionIds).toEqual(['s2', 's1'])
  })

  it('includes a newly created and attached Session in later header lists', async () => {
    const dir = await makeDir('attach-headers')
    const result = await harness()
    result.setSessions([header('s1', dir, 1)])
    const workspace = await result.registry.create(dir)
    await workspace.attachSession(brandString<SessionId>('s1'))
    const before = workspace.getSessionHeaders()
    expect(before).toEqual([header('s1', dir, 1)])

    result.setSessions([header('s1', dir, 1), header('s2', dir, 2)])
    await workspace.attachSession(brandString<SessionId>('s2'))
    expect(workspace.getSessionHeaders()).toEqual([header('s2', dir, 2), header('s1', dir, 1)])
    expect(before).toEqual([header('s1', dir, 1)])
  })

  it('moves one id before an anchor or to the end, durably', async () => {
    const dir = await makeDir('insert-before')
    const result = await harness()
    result.setSessions([header('s1', dir, 1), header('s2', dir, 2), header('s3', dir, 3)])
    const workspace = await result.registry.create(dir)
    await workspace.attachSession(brandString<SessionId>('s1'))
    await workspace.attachSession(brandString<SessionId>('s2'))
    await workspace.attachSession(brandString<SessionId>('s3'))
    expect(workspace.sessionIds).toEqual(['s3', 's2', 's1'])

    await workspace.insertSessionBefore(brandString<SessionId>('s1'), brandString<SessionId>('s2'))
    expect(workspace.sessionIds).toEqual(['s3', 's1', 's2'])
    await workspace.insertSessionBefore(brandString<SessionId>('s3'))
    expect(workspace.sessionIds).toEqual(['s1', 's2', 's3'])
    expect(storedRecord(result.pool, workspace.id).sessionIds).toEqual(['s1', 's2', 's3'])
  })

  it('treats self-anchored and already-in-place moves as no-ops without writing', async () => {
    const dir = await makeDir('insert-noop')
    const result = await harness()
    result.setSessions([header('s1', dir, 1), header('s2', dir, 2)])
    const workspace = await result.registry.create(dir)
    await workspace.attachSession(brandString<SessionId>('s1'))
    await workspace.attachSession(brandString<SessionId>('s2'))
    const written = result.changes.length

    await workspace.insertSessionBefore(brandString<SessionId>('s1'), brandString<SessionId>('s1'))
    await workspace.insertSessionBefore(brandString<SessionId>('s2'), brandString<SessionId>('s1'))
    await workspace.insertSessionBefore(brandString<SessionId>('s1'))
    await workspace.detachSession(brandString<SessionId>('absent'))
    expect(result.changes).toHaveLength(written)
    expect(workspace.sessionIds).toEqual(['s2', 's1'])
  })

  it('rejects moves naming an unaccounted session or anchor', async () => {
    const dir = await makeDir('insert-invalid')
    const result = await harness()
    result.setSessions([header('s1', dir, 1)])
    const workspace = await result.registry.create(dir)
    await workspace.attachSession(brandString<SessionId>('s1'))
    const written = result.changes.length

    await expect(workspace.insertSessionBefore(brandString<SessionId>('ghost')))
      .rejects.toBeInstanceOf(WorkspaceMoveInvalidError)
    await expect(workspace.insertSessionBefore(brandString<SessionId>('s1'), brandString<SessionId>('ghost')))
      .rejects.toThrow(/anchor session is not accounted/)
    expect(result.changes).toHaveLength(written)
    expect(workspace.sessionIds).toEqual(['s1'])
  })

  it('validates a lazy live session without requiring it in persistence.list()', async () => {
    const dir = await makeDir('live')
    const result = await harness({ sessions: [], liveSessions: [header('live', dir, 1)] })
    const workspace = await result.registry.create(dir)
    await workspace.attachSession(brandString<SessionId>('live'))
    expect(workspace.sessionIds).toEqual(['live'])
    expect(result.list).toHaveBeenCalledTimes(1)
  })

  it('rejects mismatched, missing, unresolved, non-directory, and unknown cwd facts', async () => {
    const dir = await makeDir('strict')
    const elsewhere = await makeDir('elsewhere')
    const gone = await makeDir('gone')
    const file = join(base, 'cwd-file')
    await writeFile(file, 'file')
    const result = await harness()
    result.setSessions([
      header('mismatch', elsewhere),
      header('no-cwd'),
      header('gone', gone),
      header('file', file),
    ])
    await rm(gone, { recursive: true })
    const workspace = await result.registry.create(dir)
    await expect(workspace.attachSession(brandString<SessionId>('mismatch'))).rejects.toThrow(/resolves to/)
    await expect(workspace.attachSession(brandString<SessionId>('no-cwd'))).rejects.toThrow(/no cwd/)
    await expect(workspace.attachSession(brandString<SessionId>('gone'))).rejects.toThrow(/does not resolve/)
    await expect(workspace.attachSession(brandString<SessionId>('file'))).rejects.toThrow(/not a directory/)
    await expect(workspace.attachSession(brandString<SessionId>('unknown'))).rejects.toThrow(/no such session/)
    expect(workspace.sessionIds).toEqual([])
  })

  it('decides detach/attach membership at domain write-chain slots', async () => {
    const dir = await makeDir('race')
    const result = await harness({ sessions: [header('s1', dir)] })
    const workspace = await result.registry.create(dir)
    await workspace.attachSession(brandString<SessionId>('s1'))
    const detached = workspace.detachSession(brandString<SessionId>('s1'))
    const attached = workspace.attachSession(brandString<SessionId>('s1'))
    await Promise.all([detached, attached])
    expect(workspace.sessionIds).toEqual(['s1'])
  })

})

describe('header-validated membership projection', () => {
  it('preserves owned sessions and manual order after directory removal and restart', async () => {
    const dir = await makeDir('removed-owned')
    const sessions = [header('first', dir), header('second', dir)]
    const initial = await harness()
    onTestFinished(() => initial.ctx.fiber.dispose())
    initial.setSessions(sessions)
    const workspace = await initial.registry.create(dir)
    await workspace.attachSession(brandString<SessionId>('first'))
    await workspace.attachSession(brandString<SessionId>('second'))
    await initial.ctx.fiber.dispose()
    await rm(dir, { recursive: true })

    const restarted = await harness({ pool: initial.pool, sessions: [...sessions, header('unowned', dir)] })
    onTestFinished(() => restarted.ctx.fiber.dispose())
    const restored = restarted.registry.get(workspace.id)!
    expect(restored.sessionIds).toEqual(['second', 'first'])
    expect(await restored.status()).toBe('missing-dir')
    await restored.setTitle('Still owned')
    await restored.insertSessionBefore(brandString<SessionId>('first'), brandString<SessionId>('second'))
    expect(storedRecord(initial.pool, workspace.id).sessionIds).toEqual(['first', 'second'])
    await expect(restored.attachSession(brandString<SessionId>('unowned'))).rejects.toThrow(/does not resolve/)
    expect(restored.sessionIds).toEqual(['first', 'second'])
    await restarted.ctx.fiber.dispose()

    const again = await harness({ pool: initial.pool, sessions })
    onTestFinished(() => again.ctx.fiber.dispose())
    expect(again.registry.get(workspace.id)!.sessionIds).toEqual(['first', 'second'])
  })

  it('preserves an owned session when its symlink target disappears without bootstrapping missing paths', async () => {
    const target = await makeDir('removed-symlink-target')
    const alias = join(base, 'removed-symlink-alias')
    await symlink(target, alias, 'junction')
    const sessions = [header('linked', alias)]
    const initial = await harness()
    onTestFinished(() => initial.ctx.fiber.dispose())
    initial.setSessions(sessions)
    const workspace = await initial.registry.create(target)
    await workspace.attachSession(brandString<SessionId>('linked'))
    await initial.ctx.fiber.dispose()
    await rm(target, { recursive: true })

    const restarted = await harness({ pool: initial.pool, sessions })
    onTestFinished(() => restarted.ctx.fiber.dispose())
    expect(restarted.registry.get(workspace.id)!.sessionIds).toEqual(['linked'])
    const fresh = await harness({ sessions })
    onTestFinished(() => fresh.ctx.fiber.dispose())
    expect(fresh.registry.list()).toEqual([])
  })

  it('preserves an owned session when the directory disappears between realpath and stat', async () => {
    const dir = await makeDir('stat-missing')
    const id = brandString<WorkspaceId>('stat-missing-workspace')
    const pool = storedPool([[id, record(dir, ['kept'])]], { initialized: true, workspaceIds: [id] })
    const normalize = workspacePaths.realpathNormalize
    const spy = vi.spyOn(workspacePaths, 'realpathNormalize').mockImplementation(async (path) => {
      const canonical = await normalize(path)
      if (path === dir) await rm(dir, { recursive: true })
      return canonical
    })
    onTestFinished(() => { spy.mockRestore() })
    const result = await harness({ pool, sessions: [header('kept', dir)] })
    onTestFinished(() => result.ctx.fiber.dispose())
    expect(result.registry.get(id)!.sessionIds).toEqual(['kept'])
  })

  it.each(['EACCES', 'ELOOP', 'ENOTDIR'])('does not preserve candidates after a %s path failure', async (code) => {
    const dir = await makeDir(`path-error-${code}`)
    const id = brandString<WorkspaceId>(`path-error-${code}`)
    const pool = storedPool([[id, record(dir, ['invalid'])]], { initialized: true, workspaceIds: [id] })
    const spy = vi.spyOn(workspacePaths, 'realpathNormalize').mockRejectedValue(Object.assign(new Error(code), { code }))
    onTestFinished(() => { spy.mockRestore() })
    const result = await harness({ pool, sessions: [header('invalid', dir)] })
    onTestFinished(() => result.ctx.fiber.dispose())
    const workspace = result.registry.get(id)!
    expect(workspace.sessionIds).toEqual([])
    await workspace.setTitle('Pruned')
    expect(storedRecord(pool, id).sessionIds).toEqual([])
  })

  it('clears the missing-path exemption when a later header index resolves elsewhere or becomes invalid', async () => {
    const dir = await makeDir('reindexed-missing')
    const elsewhere = await makeDir('reindexed-elsewhere')
    const id = brandString<WorkspaceId>('reindexed-workspace')
    const pool = storedPool([[id, record(dir, ['kept'])]], { initialized: true, workspaceIds: [id] })
    await rm(dir, { recursive: true })
    const result = await harness({ pool, sessions: [header('kept', dir)] })
    onTestFinished(() => result.ctx.fiber.dispose())
    const workspace = result.registry.get(id)!
    expect(workspace.sessionIds).toEqual(['kept'])
    result.setSessions([header('kept', elsewhere), header('trigger-one', elsewhere)])
    await result.registry.pinSession(brandString<SessionId>('trigger-one'))
    expect(workspace.sessionIds).toEqual([])
    result.setSessions([header('kept', dir), header('trigger-two', elsewhere)])
    await result.registry.pinSession(brandString<SessionId>('trigger-two'))
    expect(workspace.sessionIds).toEqual(['kept'])
    result.setSessions([header('kept'), header('trigger-three', elsewhere)])
    await result.registry.pinSession(brandString<SessionId>('trigger-three'))
    expect(workspace.sessionIds).toEqual([])
    await workspace.setTitle('Pruned')
    expect(storedRecord(pool, id).sessionIds).toEqual([])
  })

  it('filters absent headers and invalid cwd facts while retaining only missing-directory candidates', async () => {
    const dir = await makeDir('candidate-validation')
    const elsewhere = await makeDir('candidate-elsewhere')
    const missing = join(base, 'candidate-missing')
    const file = join(base, 'candidate-file')
    await writeFile(file, 'not a directory')
    const id = brandString<WorkspaceId>('candidate-validation')
    const pool = storedPool(
      [[id, record(dir, ['missing-dir', 'no-header', 'no-cwd', 'relative', 'file', 'elsewhere'])]],
      { initialized: true, workspaceIds: [id] },
    )
    const result = await harness({
      pool,
      sessions: [
        header('missing-dir', missing), header('no-cwd'), header('relative', 'relative-missing'),
        header('file', file), header('elsewhere', elsewhere), header('unowned', missing),
      ],
    })
    onTestFinished(() => result.ctx.fiber.dispose())
    const workspace = result.registry.get(id)!
    expect(workspace.sessionIds).toEqual(['missing-dir'])
    expect(workspace.getSessionHeaders()).toEqual([header('missing-dir', missing)])
    await workspace.setTitle('Validated')
    expect(storedRecord(pool, id).sessionIds).toEqual(['missing-dir'])
  })

  it('can detach and reattach a missing-directory candidate after the directory is restored', async () => {
    const dir = await makeDir('reattach-restored')
    const id = brandString<WorkspaceId>('reattach-restored')
    const pool = storedPool([[id, record(dir, ['restored'])]], { initialized: true, workspaceIds: [id] })
    await rm(dir, { recursive: true })
    const result = await harness({ pool, sessions: [header('restored', dir)] })
    onTestFinished(() => result.ctx.fiber.dispose())
    const workspace = result.registry.get(id)!
    await workspace.detachSession(brandString<SessionId>('restored'))
    expect(workspace.sessionIds).toEqual([])
    await mkdir(dir)
    await workspace.attachSession(brandString<SessionId>('restored'))
    expect(workspace.sessionIds).toEqual(['restored'])
    expect(await workspace.status()).toBe('ok')
  })

  it('requires both candidate id and matching canonical cwd without re-reading on list()', async () => {
    const owned = await makeDir('owned')
    const elsewhere = await makeDir('projection-elsewhere')
    const id = brandString<WorkspaceId>('00000000-0000-4000-8000-000000000001')
    const pool = storedPool(
      [[id, record(owned, ['good', 'mismatch', 'missing'])]],
      { initialized: true, workspaceIds: [id] },
    )
    const result = await harness({
      pool,
      sessions: [
        header('good', owned),
        header('mismatch', elsewhere),
        header('cwd-only', owned),
      ],
    })
    const workspace = result.registry.list()[0]!
    expect(workspace.sessionIds).toEqual(['good'])
    expect(result.registry.list()[0]!.sessionIds).toEqual(['good'])
    expect(result.list).toHaveBeenCalledTimes(1)
    expect(storedRecord(pool, id).sessionIds).toEqual(['good', 'mismatch', 'missing'])

    await workspace.setTitle('pruned')
    expect(storedRecord(pool, id).sessionIds).toEqual(['good'])
    expect(workspace.sessionIds).not.toContain('cwd-only')
  })

  it('rejects duplicate candidate ownership, duplicate paths, and initialized order drift', async () => {
    const first = await makeDir('corrupt-first')
    const second = await makeDir('corrupt-second')
    const firstId = '00000000-0000-4000-8000-000000000002'
    const secondId = '00000000-0000-4000-8000-000000000003'
    const duplicateSession = storedPool(
      [[firstId, record(first, ['dup'])], [secondId, record(second, ['dup'])]],
      { initialized: true, workspaceIds: [brandString<WorkspaceId>(firstId), brandString<WorkspaceId>(secondId)] },
    )
    await expect(harness({ pool: duplicateSession })).rejects.toThrow(/accounted/)

    const duplicatePath = storedPool(
      [[firstId, record(first, [])], [secondId, record(first, [])]],
      { initialized: true, workspaceIds: [brandString<WorkspaceId>(firstId), brandString<WorkspaceId>(secondId)] },
    )
    await expect(harness({ pool: duplicatePath })).rejects.toThrow(/claimed/)

    const orphan = storedPool(
      [[firstId, record(first, [])], [secondId, record(second, [])]],
      { initialized: true, workspaceIds: [brandString<WorkspaceId>(firstId)] },
    )
    await expect(harness({ pool: orphan })).rejects.toThrow(/absent from registry order/)

    const repeated = storedPool(
      [[firstId, record(first, [])]],
      { initialized: true, workspaceIds: [brandString<WorkspaceId>(firstId), brandString<WorkspaceId>(firstId)] },
    )
    await expect(harness({ pool: repeated })).rejects.toThrow(/repeats workspace/)

    const missing = storedPool(
      [],
      { initialized: true, workspaceIds: [brandString<WorkspaceId>(firstId)] },
    )
    await expect(harness({ pool: missing })).rejects.toThrow(/references missing workspace/)
  })

  it('fails list if the durable order and entity cache are externally diverged', async () => {
    const dir = await makeDir('cache-diverged')
    const result = await harness()
    const workspace = await result.registry.create(dir)
    const internals = result.registry as unknown as { entities: Map<WorkspaceId, unknown> }
    internals.entities.delete(workspace.id)
    expect(() => result.registry.list()).toThrow(/references missing workspace/)
  })

  it('recovers only an explicitly marked interrupted create or delete', async () => {
    const createDir = await makeDir('pending-create')
    const deleteDir = await makeDir('pending-delete')
    const createId = brandString<WorkspaceId>('00000000-0000-4000-8000-000000000004')
    const deleteId = brandString<WorkspaceId>('00000000-0000-4000-8000-000000000005')

    const interruptedCreate = storedPool(
      [[createId, record(createDir, [])]],
      {
        initialized: true,
        workspaceIds: [],
        pendingMutation: { operation: 'create', workspaceId: createId },
      },
    )
    const createRecovery = await harness({ pool: interruptedCreate })
    expect(createRecovery.registry.list()).toEqual([])
    expect(interruptedCreate.media.get('workspace')!.tables.get('workspaces')!.has(createId)).toBe(false)
    expect(storedState(interruptedCreate)).toEqual({ initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] })

    const interruptedDelete = storedPool(
      [[deleteId, record(deleteDir, [])]],
      {
        initialized: true,
        workspaceIds: [],
        pendingMutation: { operation: 'delete', workspaceId: deleteId },
      },
    )
    const deleteRecovery = await harness({ pool: interruptedDelete })
    expect(deleteRecovery.registry.list()).toEqual([])
    expect(interruptedDelete.media.get('workspace')!.tables.get('workspaces')!.has(deleteId)).toBe(false)
    expect(storedState(interruptedDelete)).toEqual({ initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] })

    const corruptPending = storedPool(
      [[deleteId, record(deleteDir, [])]],
      {
        initialized: true,
        workspaceIds: [deleteId],
        pendingMutation: { operation: 'delete', workspaceId: deleteId },
      },
    )
    await expect(harness({ pool: corruptPending })).rejects.toThrow(/still present in registry order/)
  })
})

describe('workspace mutation and status', () => {
  it('keeps createdAt stable, advances updatedAt, and preserves snapshot on write failure', async () => {
    const dir = await makeDir('timestamps')
    const result = await harness()
    const workspace = await result.registry.create(dir)
    const createdAt = workspace.createdAt
    expect(workspace.updatedAt).toBe(createdAt)
    await workspace.setTitle('kept')
    expect(workspace.createdAt).toBe(createdAt)
    expect(Date.parse(workspace.updatedAt)).toBeGreaterThanOrEqual(Date.parse(createdAt))
    result.pool.failNextWrites = 1
    await expect(workspace.setTitle('lost')).rejects.toThrow(/injected/)
    expect(workspace.title).toBe('kept')
  })

  it('reports directory disappearance without mutating the workspace', async () => {
    const dir = await makeDir('vanishing')
    const { registry } = await harness()
    const workspace = await registry.create(dir)
    expect(await workspace.status()).toBe('ok')
    await rm(dir, { recursive: true })
    expect(await workspace.status()).toBe('missing-dir')
    await writeFile(dir, 'now a file')
    expect(await workspace.status()).toBe('missing-dir')
    expect(registry.get(workspace.id)).toBe(workspace)
  })
})

describe('registry-global session archive', () => {
  it('archives durably in order, idempotently skips repeats, and leaves accounting untouched', async () => {
    const dir = await makeDir('archive-home')
    const result = await harness({ sessions: [header('kept', dir, 100), header('gone', dir, 200)] })
    const workspace = result.registry.list()[0]!
    expect(result.registry.archivedSessionIds).toEqual([])

    await result.registry.archiveSession(brandString<SessionId>('gone'))
    expect(result.registry.archivedSessionIds).toEqual(['gone'])
    // Archiving is a display-set write: the workspace account keeps the id.
    expect(workspace.sessionIds).toContain('gone')
    expect(storedState(result.pool).archivedSessionIds).toEqual(['gone'])
    const changesAfterFirst = result.changes.filter(change => change.table === '').length

    await result.registry.archiveSession(brandString<SessionId>('gone'))
    expect(result.registry.archivedSessionIds).toEqual(['gone'])
    // The idempotent repeat neither rewrites the medium nor emits a change.
    expect(result.changes.filter(change => change.table === '').length).toBe(changesAfterFirst)

    await result.registry.archiveSession(brandString<SessionId>('kept'))
    expect(result.registry.archivedSessionIds).toEqual(['gone', 'kept'])
  })

  it('accepts unaccounted and live sessions but rejects unknown ids without writing', async () => {
    const dir = await makeDir('archive-strays')
    const live = await makeDir('archive-live')
    const result = await harness({
      sessions: [header('stray', dir, 100)],
      liveSessions: [header('live-only', live, 200)],
    })
    await result.registry.archiveSession(brandString<SessionId>('stray'))
    await result.registry.archiveSession(brandString<SessionId>('live-only'))
    expect(result.registry.archivedSessionIds).toEqual(['stray', 'live-only'])

    await expect(result.registry.archiveSession(brandString<SessionId>('ghost')))
      .rejects.toThrow(/cannot archive session 'ghost'/)
    expect(storedState(result.pool).archivedSessionIds).toEqual(['stray', 'live-only'])
  })

  it('propagates a persistence-listing failure instead of reporting an unknown session', async () => {
    const result = await harness({ sessions: [] })
    result.list.mockRejectedValueOnce(new Error('persistence backend down'))
    // The storage fault is the error — never WorkspaceUnknownSessionError,
    // which the API layer would misreport as session-not-found.
    await expect(result.registry.archiveSession(brandString<SessionId>('unlisted')))
      .rejects.toThrow(/persistence backend down/)
    expect(storedState(result.pool).archivedSessionIds).toEqual([])
  })

  it('refuses a session the activity waterfall reports active and writes nothing', async () => {
    const dir = await makeDir('archive-active')
    const result = await harness({ sessions: [header('busy', dir, 100), header('quiet', dir, 200)] })
    const asked: SessionId[] = []
    result.ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
      asked.push(sessionId)
      const rest = await next()
      return sessionId === 'busy'
        ? [{ kind: 'probe' }, { kind: 'probe-items', items: [{ id: 'item-1', label: 'build' }] }, ...rest]
        : rest
    })

    await expect(result.registry.archiveSession(brandString<SessionId>('busy'))).rejects.toMatchObject({
      name: 'WorkspaceActiveSessionError',
      sessionId: 'busy',
      activity: [{ kind: 'probe' }, { kind: 'probe-items', items: [{ id: 'item-1', label: 'build' }] }],
    })
    expect(result.registry.archivedSessionIds).toEqual([])
    expect(storedState(result.pool).archivedSessionIds).toEqual([])
    expect(result.changes.filter(change => change.table === '')).toEqual([])

    await result.registry.archiveSession(brandString<SessionId>('quiet'))
    expect(result.registry.archivedSessionIds).toEqual(['quiet'])
    expect(asked).toEqual(['busy', 'quiet'])

    // The idempotent repeat resolves before any activity question is asked.
    await result.registry.archiveSession(brandString<SessionId>('quiet'))
    expect(asked).toEqual(['busy', 'quiet'])
  })

  it('with stopActivity, writes the archive and then asks providers to stop, even when one of them fails', async () => {
    const dir = await makeDir('archive-stop')
    const result = await harness({ sessions: [header('busy', dir, 100)] })
    const order: string[] = []
    result.ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
      order.push(`activity:${sessionId}`)
      return [{ kind: 'probe' }, ...(await next())]
    })
    result.ctx.on('workspace/session-stop', ({ sessionId }) => { order.push(`stop:${sessionId}`) })
    result.ctx.on('workspace/session-stop', () => { throw new Error('job kill exploded') })
    result.ctx.on('domain/changed', (change) => { if (change.table === '') order.push('write') })
    const warn = vi.spyOn(result.ctx.logger, 'warn').mockImplementation(() => {})

    await result.registry.archiveSession(brandString<SessionId>('busy'), { stopActivity: true })
    expect(result.registry.archivedSessionIds).toEqual(['busy'])
    expect(storedState(result.pool).archivedSessionIds).toEqual(['busy'])
    // The archive write lands first, so a provider's gate sees the archived
    // set before any stop-induced wake; the activity question is not asked
    // because the caller already chose to stop what runs.
    expect(order).toEqual(['write', 'stop:busy'])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('job kill exploded'))

    // A repeat resolves before stopping anything again.
    order.length = 0
    await result.registry.archiveSession(brandString<SessionId>('busy'), { stopActivity: true })
    expect(order).toEqual([])
    // An unknown session is still refused before any provider is asked to stop.
    await expect(result.registry.archiveSession(brandString<SessionId>('ghost'), { stopActivity: true }))
      .rejects.toThrow(/cannot archive session 'ghost'/)
    expect(order).toEqual([])
  })

  it('asks about activity only after the session is known, and archives when every listener delegates', async () => {
    const dir = await makeDir('archive-quiet')
    const result = await harness({ sessions: [header('known', dir, 100)] })
    const asked: SessionId[] = []
    result.ctx.on('workspace/session-activity', ({ sessionId }, next) => {
      asked.push(sessionId)
      return next()
    })
    await expect(result.registry.archiveSession(brandString<SessionId>('ghost')))
      .rejects.toThrow(/cannot archive session 'ghost'/)
    expect(asked).toEqual([])

    await result.registry.archiveSession(brandString<SessionId>('known'))
    expect(asked).toEqual(['known'])
    expect(result.registry.archivedSessionIds).toEqual(['known'])
  })

  it('restores the archive set across restarts and defaults it for pre-field media', async () => {
    const dir = await makeDir('archive-restart')
    const pool = new MemoryMediaPool()
    const first = await harness({ pool, sessions: [header('s1', dir, 100)] })
    await first.registry.archiveSession(brandString<SessionId>('s1'))
    await first.fiber.dispose()

    const second = await harness({ pool, sessions: [header('s1', dir, 100)] })
    expect(second.registry.archivedSessionIds).toEqual(['s1'])
    await second.fiber.dispose()

    // A medium written before the field existed parses through the schema default.
    const legacyId = brandString<WorkspaceId>('00000000-0000-4000-8000-00000000000a')
    const legacy = storedPool(
      [[legacyId, record(dir, [])]],
      { initialized: true, workspaceIds: [legacyId] },
    )
    const upgraded = await harness({ pool: legacy })
    expect(upgraded.registry.archivedSessionIds).toEqual([])
  })
})

describe('registry-global session unarchive', () => {
  it('unarchives durably in order, idempotently skips absent ids, and leaves accounting untouched', async () => {
    const dir = await makeDir('unarchive-home')
    const result = await harness({
      sessions: [header('one', dir, 100), header('two', dir, 200), header('three', dir, 300)],
    })
    const workspace = result.registry.list()[0]!
    await result.registry.archiveSession(brandString<SessionId>('one'))
    await result.registry.archiveSession(brandString<SessionId>('two'))
    await result.registry.archiveSession(brandString<SessionId>('three'))
    expect(result.registry.archivedSessionIds).toEqual(['one', 'two', 'three'])

    await result.registry.unarchiveSession(brandString<SessionId>('two'))
    // Removal keeps the survivors in archive order.
    expect(result.registry.archivedSessionIds).toEqual(['one', 'three'])
    // Unarchiving is a display-set write: the workspace account keeps the id.
    expect(workspace.sessionIds).toContain('two')
    expect(storedState(result.pool).archivedSessionIds).toEqual(['one', 'three'])
    const changesAfterFirst = result.changes.filter(change => change.table === '').length

    await result.registry.unarchiveSession(brandString<SessionId>('two'))
    expect(result.registry.archivedSessionIds).toEqual(['one', 'three'])
    // The absent-id repeat neither rewrites the medium nor emits a change.
    expect(result.changes.filter(change => change.table === '').length).toBe(changesAfterFirst)

    await result.registry.unarchiveSession(brandString<SessionId>('never-archived'))
    expect(result.registry.archivedSessionIds).toEqual(['one', 'three'])
    expect(result.changes.filter(change => change.table === '').length).toBe(changesAfterFirst)
  })

  it('unarchives an entry whose session is gone without consulting session persistence', async () => {
    const dir = await makeDir('unarchive-vanished')
    const result = await harness({ sessions: [header('vanished', dir, 100)] })
    await result.registry.archiveSession(brandString<SessionId>('vanished'))
    result.setSessions([])
    const listingsBefore = result.list.mock.calls.length
    result.list.mockRejectedValueOnce(new Error('persistence backend down'))

    // Removing an id cannot introduce an unknown one, so the archive entry
    // resolves even though no session backs it and no listing runs.
    await expect(result.registry.unarchiveSession(brandString<SessionId>('vanished'))).resolves.toBeUndefined()
    expect(result.registry.archivedSessionIds).toEqual([])
    expect(result.list.mock.calls.length).toBe(listingsBefore)
  })

  it('keeps the surviving archive set across restarts', async () => {
    const dir = await makeDir('unarchive-restart')
    const pool = new MemoryMediaPool()
    const sessions = [header('kept', dir, 100), header('restored', dir, 200)]
    const first = await harness({ pool, sessions })
    await first.registry.archiveSession(brandString<SessionId>('kept'))
    await first.registry.archiveSession(brandString<SessionId>('restored'))
    await first.registry.unarchiveSession(brandString<SessionId>('restored'))
    await first.fiber.dispose()

    const second = await harness({ pool, sessions })
    expect(second.registry.archivedSessionIds).toEqual(['kept'])
  })
})

describe('registry-global session pin', () => {
  it('pins durably in prepend order, idempotently skips repeats, and leaves accounting untouched', async () => {
    const dir = await makeDir('pin-home')
    const result = await harness({ sessions: [header('first', dir, 100), header('second', dir, 200)] })
    const workspace = result.registry.list()[0]!
    expect(result.registry.pinnedSessionIds).toEqual([])

    await result.registry.pinSession(brandString<SessionId>('first'))
    expect(result.registry.pinnedSessionIds).toEqual(['first'])
    const firstEntry = result.registry.pinnedSessionIds[0]!
    expect(firstEntry).toEqual(brandString<SessionId>('first'))
    // Pinning is a display-set write: the workspace account keeps the id.
    expect(workspace.sessionIds).toContain('first')
    expect(storedState(result.pool).pinnedSessionIds).toEqual([firstEntry])
    const changesAfterFirst = result.changes.filter(change => change.table === '').length

    await result.registry.pinSession(brandString<SessionId>('first'))
    expect(result.registry.pinnedSessionIds).toEqual([firstEntry])
    expect(result.changes.filter(change => change.table === '').length).toBe(changesAfterFirst)

    // The most recent pin lands first (display order).
    await result.registry.pinSession(brandString<SessionId>('second'))
    expect(result.registry.pinnedSessionIds).toEqual(['second', 'first'])
    expect(storedState(result.pool).pinnedSessionIds).toEqual([
      brandString<SessionId>('second'), brandString<SessionId>('first'),
    ])
  })

  it('rejects pinning archived and unknown sessions without writing', async () => {
    const dir = await makeDir('pin-rejects')
    const result = await harness({ sessions: [header('stored', dir, 100)] })
    await result.registry.archiveSession(brandString<SessionId>('stored'))

    await expect(result.registry.pinSession(brandString<SessionId>('stored')))
      .rejects.toThrow(/cannot pin session 'stored': the session is archived/)
    await expect(result.registry.pinSession(brandString<SessionId>('ghost')))
      .rejects.toThrow(/cannot pin session 'ghost'/)
    expect(storedState(result.pool).pinnedSessionIds).toEqual([])
  })

  it('propagates a persistence-listing failure instead of reporting an unknown session', async () => {
    const result = await harness({ sessions: [] })
    result.list.mockRejectedValueOnce(new Error('persistence backend down'))
    // The storage fault is the error — never WorkspaceUnknownSessionError,
    // which the API layer would misreport as session-not-found.
    await expect(result.registry.pinSession(brandString<SessionId>('unlisted')))
      .rejects.toThrow(/persistence backend down/)
    expect(storedState(result.pool).pinnedSessionIds).toEqual([])
  })

  it('archiving drops the pin in the same durable write', async () => {
    const dir = await makeDir('pin-then-archive')
    const result = await harness({ sessions: [header('s1', dir, 100), header('s2', dir, 200)] })
    await result.registry.pinSession(brandString<SessionId>('s1'))
    await result.registry.pinSession(brandString<SessionId>('s2'))

    await result.registry.archiveSession(brandString<SessionId>('s1'))
    expect(result.registry.pinnedSessionIds).toEqual(['s2'])
    expect(result.registry.archivedSessionIds).toEqual(['s1'])
    const stored = storedState(result.pool)
    expect(stored.pinnedSessionIds).toEqual(['s2'])
    expect(stored.archivedSessionIds).toEqual(['s1'])
  })

  it('restores the pin set across restarts', async () => {
    const dir = await makeDir('pin-restart')
    const pool = new MemoryMediaPool()
    const sessions = [header('kept', dir, 100)]
    const first = await harness({ pool, sessions })
    await first.registry.pinSession(brandString<SessionId>('kept'))
    const pinned = [...first.registry.pinnedSessionIds]
    await first.fiber.dispose()

    const second = await harness({ pool, sessions })
    expect(second.registry.pinnedSessionIds).toEqual(pinned)
  })

})

describe('registry-global session unpin', () => {
  it('unpins durably in place and idempotently skips absent ids', async () => {
    const dir = await makeDir('unpin-home')
    const result = await harness({
      sessions: [header('one', dir, 100), header('two', dir, 200), header('three', dir, 300)],
    })
    await result.registry.pinSession(brandString<SessionId>('one'))
    await result.registry.pinSession(brandString<SessionId>('two'))
    await result.registry.pinSession(brandString<SessionId>('three'))
    expect(result.registry.pinnedSessionIds).toEqual(['three', 'two', 'one'])

    await result.registry.unpinSession(brandString<SessionId>('two'))
    // Removal keeps the survivors in pin order.
    expect(result.registry.pinnedSessionIds).toEqual(['three', 'one'])
    expect(storedState(result.pool).pinnedSessionIds).toEqual(['three', 'one'])
    const changesAfterFirst = result.changes.filter(change => change.table === '').length

    await result.registry.unpinSession(brandString<SessionId>('two'))
    expect(result.registry.pinnedSessionIds).toEqual(['three', 'one'])
    // The absent-id repeat neither rewrites the medium nor emits a change.
    expect(result.changes.filter(change => change.table === '').length).toBe(changesAfterFirst)
  })

  it('unpins an entry whose session is gone without consulting session persistence', async () => {
    const dir = await makeDir('unpin-vanished')
    const result = await harness({ sessions: [header('vanished', dir, 100)] })
    await result.registry.pinSession(brandString<SessionId>('vanished'))
    result.setSessions([])
    const listingsBefore = result.list.mock.calls.length
    result.list.mockRejectedValueOnce(new Error('persistence backend down'))

    // Removing an id cannot introduce an unknown one, so the pin entry
    // resolves even though no session backs it and no listing runs.
    await expect(result.registry.unpinSession(brandString<SessionId>('vanished'))).resolves.toBeUndefined()
    expect(result.registry.pinnedSessionIds).toEqual([])
    expect(result.list.mock.calls.length).toBe(listingsBefore)
  })
})

describe('first-use Workspace preparation', () => {
  const contexts: Context[] = []

  afterEach(async () => {
    for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  })

  async function firstUse(options: HarnessOptions = {}) {
    const directoryRoot = await makeDir('first-use')
    const result = await harness({ liveSessions: [], ...options })
    contexts.push(result.ctx)
    const resolveDirectory = vi.fn(async () => join(directoryRoot, 'nested', 'Workspace'))
    return { ...result, directoryRoot, resolveDirectory }
  }

  it('creates parent directories and resolves only one directory for concurrent initialization', async () => {
    const h = await firstUse()
    const laterDirectory = vi.fn(async () => { throw new Error('directory lookup unavailable') })
    const [first, repeated] = await Promise.all([
      h.registry.initializeDefault(h.resolveDirectory), h.registry.initializeDefault(laterDirectory),
    ])
    expect(first).toBeDefined()
    expect(repeated).toBe(first)
    expect(h.resolveDirectory).toHaveBeenCalledOnce()
    expect(laterDirectory).not.toHaveBeenCalled()
    expect(first?.path).toBe(await realpath(join(h.directoryRoot, 'nested', 'Workspace')))
    // The caller supplies no title: the initial one is the directory's final segment.
    expect(first?.title).toBe('Workspace')
    expect(h.registry.list()).toEqual([first])
    expect(storedState(h.pool).defaultWorkspaceId).toBe(first?.id)
    expect(h.ctx.sessions.list()).toEqual([])
    expect(h.open).not.toHaveBeenCalled()
  })

  it('reuses an existing directory without changing its contents', async () => {
    const h = await firstUse()
    const directory = join(h.directoryRoot, 'nested', 'Workspace')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'keep.txt'), 'keep')
    expect((await h.registry.initializeDefault(h.resolveDirectory))?.path).toBe(directory)
    const { readFile } = await import('node:fs/promises')
    expect(await readFile(join(directory, 'keep.txt'), 'utf8')).toBe('keep')
  })

  it('leaves initialization retryable when directory resolution fails', async () => {
    const h = await firstUse()
    h.resolveDirectory.mockRejectedValueOnce(new Error('lookup unavailable'))
    await expect(h.registry.initializeDefault(h.resolveDirectory)).rejects.toThrow('lookup unavailable')
    expect(storedState(h.pool).defaultWorkspaceId).toBeUndefined()
    expect(await h.registry.initializeDefault(h.resolveDirectory)).toBeDefined()
  })

  it('rejects a relative candidate before creating its directory', async () => {
    const h = await firstUse()
    const candidate = join(h.directoryRoot, 'relative')
    h.resolveDirectory.mockResolvedValueOnce(relative(h.directoryRoot, candidate))
    await expect(h.registry.initializeDefault(h.resolveDirectory)).rejects.toThrow('fully qualified')
    await expect(realpath(candidate)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(h.registry.list()).toEqual([])
    expect(storedState(h.pool).defaultWorkspaceId).toBeUndefined()
  })

  it('keeps the initialization marker across deletion and restart', async () => {
    const h = await firstUse()
    const workspace = (await h.registry.initializeDefault(h.resolveDirectory))!
    await workspace.setTitle('Renamed')
    expect((await h.registry.initializeDefault(h.resolveDirectory))?.title).toBe('Renamed')
    await h.registry.delete(workspace.id)
    await h.ctx.fiber.dispose()
    const restarted = await firstUse({ pool: h.pool })
    await expect(restarted.registry.initializeDefault(restarted.resolveDirectory)).resolves.toBeUndefined()
    expect(storedState(h.pool).defaultWorkspaceId).toBe(workspace.id)
    expect(restarted.registry.list()).toEqual([])
    expect(restarted.resolveDirectory).not.toHaveBeenCalled()
  })

  it.each(['persisted', 'live', 'archived'] as const)('refuses automatic creation for a %s cwd-less Session', async (kind) => {
    const history = header('old')
    const h = await firstUse(kind === 'persisted' ? { sessions: [history] } : { liveSessions: [history] })
    if (kind === 'archived') await h.registry.archiveSession(history.id)
    await expect(h.registry.initializeDefault(h.resolveDirectory)).resolves.toBeUndefined()
    expect(h.registry.list()).toEqual([])
    expect(storedState(h.pool).defaultWorkspaceId).toBeUndefined()
    expect(h.resolveDirectory).not.toHaveBeenCalled()
  })

  it('refuses a non-empty Workspace list and newly persisted history', async () => {
    const h = await firstUse()
    const explicit = await h.registry.create(h.directoryRoot)
    await expect(h.registry.initializeDefault(h.resolveDirectory)).resolves.toBeUndefined()
    await h.registry.delete(explicit.id)
    h.setSessions([header('arrived')])
    await expect(h.registry.initializeDefault(h.resolveDirectory)).resolves.toBeUndefined()
  })

  it('fails on a same-path file and remains eligible after it is removed', async () => {
    const h = await firstUse()
    const parent = join(h.directoryRoot, 'nested')
    await mkdir(parent)
    const path = join(parent, 'Workspace')
    await writeFile(path, 'occupied')
    await expect(h.registry.initializeDefault(h.resolveDirectory)).rejects.toThrow()
    expect(storedState(h.pool).defaultWorkspaceId).toBeUndefined()
    expect(h.registry.list()).toEqual([])
    await rm(path)
    expect((await h.registry.initializeDefault(h.resolveDirectory))?.path).toBe(path)
  })

  it('titles the Workspace after the requested directory when that path is a symlink', async () => {
    const h = await firstUse()
    const target = join(h.directoryRoot, 'elsewhere')
    await mkdir(target)
    await mkdir(join(h.directoryRoot, 'nested'))
    await symlink(target, join(h.directoryRoot, 'nested', 'Workspace'))
    const workspace = await h.registry.initializeDefault(h.resolveDirectory)
    expect(workspace?.path).toBe(await realpath(target))
    // Not 'elsewhere': the title names the directory the caller asked for, so
    // the caller can still recognize a Workspace it has not renamed.
    expect(workspace?.title).toBe('Workspace')
  })

  it.each(['persisted', 'live'] as const)('refuses registration when a %s Session appears during directory preparation', async (kind) => {
    const h = await firstUse()
    const arrived = header('arrived-during-preparation')
    if (kind === 'persisted') {
      h.list.mockResolvedValueOnce([]).mockResolvedValueOnce([
        { header: arrived, revision: brandString<SessionPersistenceRevision>('arrived-revision') },
      ])
    } else {
      vi.spyOn(h.ctx.sessions, 'list').mockReturnValueOnce([]).mockReturnValueOnce([{ header: arrived }] as never)
    }
    await expect(h.registry.initializeDefault(h.resolveDirectory)).resolves.toBeUndefined()
    expect(h.registry.list()).toEqual([])
    expect(storedState(h.pool).defaultWorkspaceId).toBeUndefined()
  })

  it('does not infer an empty live Session store when the peer is unavailable', async () => {
    const h = await harness()
    contexts.push(h.ctx)
    const resolveDirectory = vi.fn(async () => { throw new Error('unexpected directory lookup') })
    await expect(h.registry.initializeDefault(resolveDirectory)).rejects.toThrow('Session store')
    expect(resolveDirectory).not.toHaveBeenCalled()
    expect(storedState(h.pool).defaultWorkspaceId).toBeUndefined()
  })

  it('rolls back a failed final marker write and allows a retry', async () => {
    const pool = new MemoryMediaPool()
    const h = await firstUse({ pool, backend: selectiveFailureBackend(pool, { globalAt: 3 }) })
    await expect(h.registry.initializeDefault(h.resolveDirectory)).rejects.toThrow('marker failure')
    expect(h.registry.list()).toEqual([])
    expect(storedState(pool).defaultWorkspaceId).toBeUndefined()
    await expect(realpath(join(h.directoryRoot, 'nested', 'Workspace'))).resolves.toBe(join(h.directoryRoot, 'nested', 'Workspace'))
    expect(await h.registry.initializeDefault(h.resolveDirectory)).toBeDefined()
  })
})

// The registry knows no family: the providers merge theirs, and this suite merges its own.
declare module '@deepseek-ai/dsh-workspace/types' {
  interface SessionActivityKindMap {
    probe: true
    'probe-items': true
  }
}

describe('archive follow-up lifecycle', () => {
  it('dispatches only after durability and waits before unarchiving', async () => {
    const result = await harness({ sessions: [header('cleanup')] })
    try {
      const archived = vi.fn(() => {
        expect(result.registry.archivedSessionIds).toContain('cleanup')
        expect(storedState(result.pool).archivedSessionIds).toContain('cleanup')
      })
      result.ctx.on('workspace/session-archived', archived)
      await result.registry.archiveSession(brandString<SessionId>('cleanup'))
      await result.registry.archiveSession(brandString<SessionId>('cleanup'))
      expect(archived).toHaveBeenCalledTimes(1)
      const entered = Promise.withResolvers<undefined>()
      const release = Promise.withResolvers<undefined>()
      result.ctx.on('workspace/session-unarchiving', async () => {
        entered.resolve(undefined)
        await release.promise
      })
      const unarchive = result.registry.unarchiveSession(brandString<SessionId>('cleanup'))
      await entered.promise
      expect(result.registry.archivedSessionIds).toContain('cleanup')
      release.resolve(undefined)
      await unarchive
      expect(result.registry.archivedSessionIds).toEqual([])
    } finally { await result.ctx.fiber.dispose() }
  })

  it('retains successful archival when follow-up admission fails', async () => {
    const result = await harness({ sessions: [header('cleanup-error')] })
    try {
      const warning = vi.spyOn(result.ctx.logger, 'warn').mockImplementation(() => {})
      result.ctx.on('workspace/session-archived', () => { throw new Error('inspection unavailable') })
      await result.registry.archiveSession(brandString<SessionId>('cleanup-error'))
      expect(storedState(result.pool).archivedSessionIds).toEqual(['cleanup-error'])
      expect(warning).toHaveBeenCalled()
    } finally { await result.ctx.fiber.dispose() }
  })
})

// A vehicle program spans several electronic systems, so one project routinely
// tracks more than one repository: the IVI application, the MCU firmware, a
// shared middleware checkout. The registry models that as an ordered root
// list whose first entry stays primary, and the suite below locks the whole
// surface: creation from a list, resolution and session attachment through any
// root, per-root health, root add/remove, the invariants that keep the list
// unambiguous, and the v2 → v3 medium upgrade that lifts a lone `path`.
describe('project multi-root repositories', () => {
  it('creates a project over several roots and keeps the first as primary', async () => {
    const ivi = await makeDir('multi-ivi')
    const mcu = await makeDir('multi-mcu')
    const shared = await makeDir('multi-shared')
    const result = await harness()
    onTestFinished(() => result.ctx.fiber.dispose())

    const project = await result.registry.create([ivi, mcu, shared])
    expect(project.roots).toEqual([ivi, mcu, shared])
    expect(project.path).toBe(ivi)
    // `path` is an alias for the primary root, never a separate field.
    expect(project.path).toBe(project.roots[0])
    expect(storedRecord(result.pool, project.id)).toMatchObject({ roots: [ivi, mcu, shared] })
  })

  it('accepts a one-element list exactly like a bare path', async () => {
    const sole = await makeDir('single-as-list')
    const result = await harness()
    onTestFinished(() => result.ctx.fiber.dispose())

    const project = await result.registry.create([sole])
    expect(project.roots).toEqual([sole])
    expect(project.path).toBe(sole)
    // The same directory resolving through the bare-path form returns it.
    await expect(result.registry.create(sole)).resolves.toBe(project)
  })

  it('resolves the project from any declared root, not only the primary', async () => {
    const ivi = await makeDir('resolve-ivi')
    const mcu = await makeDir('resolve-mcu')
    const project = await harness()
    onTestFinished(() => project.ctx.fiber.dispose())
    const created = await project.registry.create([ivi, mcu])

    await expect(project.registry.resolveByPath(ivi)).resolves.toBe(created)
    await expect(project.registry.resolveByPath(mcu)).resolves.toBe(created)
    const elsewhere = await makeDir('resolve-elsewhere')
    await expect(project.registry.resolveByPath(elsewhere)).resolves.toBeUndefined()
  })

  it('attaches a session whose cwd sits in a secondary root and rejects a non-root cwd', async () => {
    const ivi = await makeDir('attach-ivi')
    const mcu = await makeDir('attach-mcu')
    const outside = await makeDir('attach-outside')
    const sessions = [header('in-mcu', mcu), header('outside', outside)]
    const result = await harness({ sessions })
    onTestFinished(() => result.ctx.fiber.dispose())
    const project = await result.registry.create([ivi, mcu])

    // The agent routinely starts a session in the firmware root while the
    // primary root is the application checkout.
    await expect(project.attachSession(brandString<SessionId>('in-mcu'))).resolves.toBeUndefined()
    expect(project.sessionIds).toEqual(['in-mcu'])
    await expect(project.attachSession(brandString<SessionId>('outside'))).rejects.toThrow(/none of 2 declared root\(s\)/)
    expect(project.sessionIds).toEqual(['in-mcu'])
    expect(storedRecord(result.pool, project.id).sessionIds).toEqual(['in-mcu'])
  })

  it('reports missing-directory when any single root disappears, and ok only when all exist', async () => {
    const ivi = await makeDir('status-ivi')
    const mcu = await makeDir('status-mcu')
    const result = await harness()
    onTestFinished(() => result.ctx.fiber.dispose())
    const project = await result.registry.create([ivi, mcu])
    await expect(project.status()).resolves.toBe('ok')

    await rm(mcu, { recursive: true })
    await expect(project.status()).resolves.toBe('missing-dir')
    // The primary root being the healthy one does not mask a dead sibling.
    await expect(realpath(ivi)).resolves.toBe(ivi)
  })

  it('creates a project from a title alone, with no repository root yet', async () => {
    const result = await harness()
    onTestFinished(() => result.ctx.fiber.dispose())

    const project = await result.registry.create([], 'Vehicle platform')
    expect(project.roots).toEqual([])
    expect(project.path).toBeUndefined()
    expect(project.title).toBe('Vehicle platform')
    expect(storedRecord(result.pool, project.id)).toMatchObject({ roots: [], title: 'Vehicle platform' })
    expect(result.registry.list()).toEqual([project])

    // A rootless project has no path to match on, so reuse cannot apply: the
    // same title asked for twice yields two distinct projects.
    const second = await result.registry.create([], 'Vehicle platform')
    expect(second).not.toBe(project)
    expect(second.id).not.toBe(project.id)

    // A blank title is no title: it cannot stand in for the missing directory.
    await expect(result.registry.create([], '   ')).rejects.toThrow(/without a directory or a title/)
    // A blank title on a rooted create leaves the root's segment to name it.
    await expect(result.registry.create(await makeDir('blank-title'), '   '))
      .resolves.toMatchObject({ title: 'blank-title' })
  })

  it('appends and removes roots without ever moving the primary', async () => {
    const ivi = await makeDir('roots-ivi')
    const mcu = await makeDir('roots-mcu')
    const shared = await makeDir('roots-shared')
    const result = await harness()
    onTestFinished(() => result.ctx.fiber.dispose())
    const project = await result.registry.create(ivi)

    await result.registry.addRoot(project.id, mcu)
    await result.registry.addRoot(project.id, shared)
    expect(project.roots).toEqual([ivi, mcu, shared])
    expect(project.path).toBe(ivi)

    await result.registry.removeRoot(project.id, mcu)
    expect(project.roots).toEqual([ivi, shared])
    expect(project.path).toBe(ivi)
    expect(storedRecord(result.pool, project.id).roots).toEqual([ivi, shared])
  })

  it('treats add/remove of an already-settled root as a no-op write', async () => {
    const ivi = await makeDir('idempotent-ivi')
    const mcu = await makeDir('idempotent-mcu')
    const result = await harness()
    onTestFinished(() => result.ctx.fiber.dispose())
    const project = await result.registry.create([ivi, mcu])

    await result.registry.addRoot(project.id, mcu)
    await result.registry.removeRoot(project.id, await makeDir('idempotent-unrelated'))
    expect(project.roots).toEqual([ivi, mcu])
  })

  it('drops the last root, leaving a project with no repository', async () => {
    const sole = await makeDir('last-root')
    const elsewhere = await makeDir('last-root-elsewhere')
    const result = await harness()
    onTestFinished(() => result.ctx.fiber.dispose())
    result.setSessions([header('unrooted', elsewhere)])
    const project = await result.registry.create(sole)

    await result.registry.removeRoot(project.id, sole)
    expect(project.roots).toEqual([])
    // With no root there is no working directory, so no session can be attached —
    // refused before its own cwd is even compared against a root list.
    expect(project.path).toBeUndefined()
    await expect(project.attachSession(brandString<SessionId>('unrooted')))
      .rejects.toThrow(/declares no repository root yet/)
  })

  it('rejects a duplicated root, a non-directory root, and a rootless untitled create', async () => {
    const dir = await makeDir('invalid-roots')
    const file = join(base, 'invalid-roots-file')
    await writeFile(file, 'not a directory')
    const result = await harness()
    onTestFinished(() => result.ctx.fiber.dispose())

    await expect(result.registry.create([dir, dir])).rejects.toThrow(/declared once/)
    await expect(result.registry.create([])).rejects.toThrow(/without a directory or a title/)
    await expect(result.registry.create([dir, file])).rejects.toThrow(/not a directory/)
    expect(result.registry.list()).toEqual([])
  })

  it('refuses a root that is not a directory, for create and for a later add alike', async () => {
    const dir = await makeDir('add-root-not-a-dir')
    const file = join(base, 'add-root-not-a-dir-file')
    await writeFile(file, 'not a directory')
    const result = await harness()
    onTestFinished(() => result.ctx.fiber.dispose())
    const project = await result.registry.create(dir)

    // The guard runs before the project lookup and before any write, so a
    // refused add leaves both the roots and the durable record untouched.
    await expect(result.registry.addRoot(project.id, file)).rejects.toThrow(/not a directory/)
    await expect(result.registry.addRoot(project.id, join(base, 'add-root-missing')))
      .rejects.toMatchObject({ code: 'ENOENT' })
    expect(project.roots).toEqual([dir])
    expect(storedRecord(result.pool, project.id).roots).toEqual([dir])
  })

  it('refuses to lead a project with a directory another one spans, naming that project', async () => {
    const held = await makeDir('owned-held')
    const theirs = await makeDir('owned-theirs')
    const result = await harness()
    onTestFinished(() => result.ctx.fiber.dispose())
    const first = await result.registry.create(held, 'ivi')
    // A project with no directory yet, which is what a client creates when it asks for a name
    // before the directories: its first appended root is the directory it will work in.
    const second = await result.registry.create([], 'second')

    await expect(result.registry.addRoot(second.id, first.roots[0] as string))
      .rejects.toThrow(/cannot lead a project with .*: project 'ivi' already spans it/)
    // A refused add leaves the asking project as it was, roots and durable record alike.
    expect(second.roots).toEqual([])
    expect(storedRecord(result.pool, second.id).roots).toEqual([])

    // A later root may repeat it: a project that already works somewhere may also track a tree
    // another project leads.
    await result.registry.addRoot(second.id, theirs)
    await result.registry.addRoot(second.id, first.roots[0] as string)
    expect(second.roots).toEqual([theirs, held])
  })

  it('refuses to create a project led by a directory another one already spans', async () => {
    const shared = await makeDir('create-shared')
    const mine = await makeDir('create-mine')
    const result = await harness()
    onTestFinished(() => result.ctx.fiber.dispose())
    const first = await result.registry.create(shared, 'first')
    // A directory the first project merely lists behind its own is still not a way for a second
    // project to *lead* with it: naming it first is the case reuse cannot answer, because reuse
    // matches on the primary root alone.
    await result.registry.addRoot(first.id, mine)

    await expect(result.registry.create(mine, 'second'))
      .rejects.toThrow(/cannot lead a project with .*: project 'first' already spans it/)
    // The directory a project leads with stays a reuse rather than a refusal: a second operator
    // naming it lands on the project their colleague created.
    await expect(result.registry.create(shared, 'second')).resolves.toBe(first)
    expect([...result.registry.list()].filter(project => project.roots.includes(mine))).toHaveLength(1)
  })

  it('refuses to add a root to an unknown project', async () => {
    const dir = await makeDir('unknown-root-add')
    const result = await harness()
    onTestFinished(() => result.ctx.fiber.dispose())

    await expect(result.registry.addRoot(brandString<WorkspaceId>('11111111-1111-4111-8111-111111111111'), dir))
      .rejects.toThrow(/no project carries id/)
  })

  it('refuses to remove a root from an unknown project', async () => {
    const dir = await makeDir('unknown-root-remove')
    const result = await harness()
    onTestFinished(() => result.ctx.fiber.dispose())

    await expect(result.registry.removeRoot(brandString<WorkspaceId>('22222222-2222-4222-8222-222222222222'), dir))
      .rejects.toThrow(/no project carries id/)
  })

  it('lifts a legacy path only from a well-formed record and defers anything else to the object schema', () => {
    const legacy = legacyRecord('/w/legacy', ['legacy-session']) as Record<string, unknown>

    // A record already carrying `roots` is returned untouched: no double lift.
    expect(workspaceRecord.parse({ ...legacy, roots: ['/w/current'] }).roots).toEqual(['/w/current'])

    // The preprocess step is a lift, not a validator: a value that is not an
    // object at all, or an object with neither `roots` nor a string `path`, is
    // handed to the object schema unchanged and fails there.
    for (const value of [null, 42, 'workspace', ['/w/array']]) {
      expect(workspaceRecord.safeParse(value).success).toBe(false)
    }
    expect(workspaceRecord.safeParse({ ...legacy, path: 42 }).success).toBe(false)
    expect(workspaceRecord.safeParse({ title: 'no roots and no path' }).success).toBe(false)
    // The lifted shape is still subject to the object schema's own rules.
    expect(workspaceRecord.safeParse({ ...legacy, title: 42 }).success).toBe(false)
  })

  it('reads a v2 medium lazily, lifting its lone path into roots without a startup rewrite', async () => {
    const dir = await makeDir('legacy-lift')
    const id = brandString<WorkspaceId>('00000000-0000-4000-8000-0000000000c1')
    const pool = storedPool(
      [[id, legacyRecord(dir, []) as WorkspaceRecord]],
      { initialized: true, workspaceIds: [id] },
      LEGACY_DOMAIN_VERSION,
    )
    const result = await harness({ pool, sessions: [header('legacy-session', dir)] })
    onTestFinished(() => result.ctx.fiber.dispose())

    const project = result.registry.get(id)!
    expect(project.roots).toEqual([dir])
    expect(project.path).toBe(dir)
    // No record-level write happened during bootstrap, so the raw medium still
    // carries the old shape — the upgrade is on read, not on open.
    expect(storedRecord(pool, id)).toMatchObject({ path: dir })
    expect(storedRecord(pool, id).roots).toBeUndefined()
  })

  it('boots a multi-root record back from the medium with its roots intact', async () => {
    const ivi = await makeDir('boot-ivi')
    const mcu = await makeDir('boot-mcu')
    const id = brandString<WorkspaceId>('00000000-0000-4000-8000-0000000000c2')
    const pool = storedPool(
      [[id, multiRecord([ivi, mcu], ['in-mcu'])]],
      { initialized: true, workspaceIds: [id] },
    )
    const result = await harness({ pool, sessions: [header('in-mcu', mcu)] })
    onTestFinished(() => result.ctx.fiber.dispose())

    const project = result.registry.get(id)!
    expect(project.roots).toEqual([ivi, mcu])
    expect(project.path).toBe(ivi)
    expect(project.sessionIds).toEqual(['in-mcu'])
  })

  it('orders rootless records by creation time against a rooted one and against each other', async () => {
    const rooted = await makeDir('rank-rooted')
    const rootedId = brandString<WorkspaceId>('00000000-0000-4000-8000-000000000030')
    const olderId = brandString<WorkspaceId>('00000000-0000-4000-8000-000000000031')
    const newerId = brandString<WorkspaceId>('00000000-0000-4000-8000-000000000032')
    const rootless = (createdAt: string): WorkspaceRecord =>
      ({ ...record(rooted, [], createdAt), roots: [] })
    // A rootless record has no summary row to rank by, so the comparator falls
    // back to its own createdAt; a rooted one still ranks by its session group.
    // Two rootless records are seeded so both sides of the fallback are
    // exercised, and the prior order names the rooted project first so only the
    // time fallback can lift a rootless project ahead of it.
    const pool = storedPool(
      [
        [rootedId, record(rooted, [], '2026-07-24T00:00:00.000Z')],
        [olderId, rootless('2026-07-25T00:00:00.000Z')],
        [newerId, rootless('2026-07-26T00:00:00.000Z')],
      ],
      { initialized: false, workspaceIds: [rootedId, olderId, newerId] },
    )

    const result = await harness({ pool, sessions: [header('rooted-session', rooted, 100)] })
    expect(result.registry.list().map(workspace => workspace.id)).toEqual([newerId, olderId, rootedId])
    expect(result.registry.get(newerId)!.path).toBeUndefined()
    expect(result.registry.get(newerId)!.roots).toEqual([])
  })

  it('rejects a medium where two projects claim the same root', async () => {
    const shared = await makeDir('conflict-shared')
    const onlyA = await makeDir('conflict-a')
    const onlyB = await makeDir('conflict-b')
    const firstId = '00000000-0000-4000-8000-0000000000d1'
    const secondId = '00000000-0000-4000-8000-0000000000d2'
    const pool = storedPool(
      [
        [firstId, multiRecord([shared, onlyA], [])],
        [secondId, multiRecord([shared, onlyB], [])],
      ],
      { initialized: true, workspaceIds: [brandString<WorkspaceId>(firstId), brandString<WorkspaceId>(secondId)] },
    )

    await expect(harness({ pool })).rejects.toThrow(/claimed/)
  })
})

describe('session removal lifecycle', () => {
  it('announces each removed record after it is gone', async () => {
    const dir = await makeDir('removal-announced')
    const result = await harness({ sessions: [header('gone', dir)] })
    try {
      const removed: string[] = []
      result.ctx.on('workspace/session-removed', ({ sessionId }) => {
        // Announced after the record, not before: a listener that re-lists sees the removal.
        expect(result.pool.media.get('workspace')).toBeDefined()
        removed.push(sessionId)
      })
      const workspace = await result.registry.create(dir)
      await workspace.attachSession(brandString<SessionId>('gone'))
      await result.registry.delete(workspace.id)
      expect(removed).toEqual(['gone'])
    } finally { await result.ctx.fiber.dispose() }
  })

  it('retains the deletion when a removal follow-up fails', async () => {
    const dir = await makeDir('removal-follow-up')
    const result = await harness({ sessions: [header('gone-error', dir)] })
    try {
      const warning = vi.spyOn(result.ctx.logger, 'warn').mockImplementation(() => {})
      result.ctx.on('workspace/session-removed', () => { throw new Error('surface unavailable') })
      const workspace = await result.registry.create(dir)
      await workspace.attachSession(brandString<SessionId>('gone-error'))
      await expect(result.registry.delete(workspace.id)).resolves.toBe(true)
      expect(result.removed).toEqual([brandString<SessionId>('gone-error')])
      expect(warning).toHaveBeenCalled()
    } finally { await result.ctx.fiber.dispose() }
  })
})
