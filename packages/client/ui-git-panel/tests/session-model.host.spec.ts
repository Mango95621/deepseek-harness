/**
 * The session model route is read per request: a projection service that comes
 * up (or is replaced) after the plugin activated must be the one consulted.
 */
import { expect, it } from 'vitest'

import { sessionModelReader } from '../src/host/session-model.ts'

const session = { id: 's1' }

/** The model projection's `next` selection, as a stand-in reports it. */
type NextSelection = { provider?: string; model?: string; reasoningEffort?: string } | null

/** The slice of a projection read the reader consults. */
interface ModelProjectionRead {
  readonly meta?: { readonly modelSelection?: { readonly error?: boolean } }
  readonly values?: { readonly modelSelection?: { readonly next?: NextSelection } | null }
}

/** One service the reader looks up by name, with the read faces it may expose. */
interface ServiceStub {
  get?: (id: string) => unknown
  getProjections?: (session: unknown, keys: readonly string[]) => ModelProjectionRead
  snapshot?: (session: unknown, keys: readonly string[]) => ModelProjectionRead
}

/** A projection service that exposes the read face the reader prefers. */
interface ProjectionStub extends ServiceStub {
  getProjections: (session: unknown, keys: readonly string[]) => ModelProjectionRead
}

const projectionsWith = (next: NextSelection): ProjectionStub => ({ getProjections(s, keys) {
  expect(s).toBe(session)
  expect(keys).toEqual(['modelSelection'])
  return { values: { modelSelection: { next } } }
} })

it('projections registered after the reader was built are read', () => {
  const services: Map<string, ServiceStub> = new Map([['sessions', { get: (id: string) => (id === 's1' ? session : undefined) }]])
  const read = sessionModelReader(key => services.get(key))
  expect(read('s1'), 'no projection service yet: no session route').toBe(undefined)
  services.set('sessionProjections', projectionsWith({ provider: 'p', model: 'm', reasoningEffort: 'high' }))
  expect(read('s1'), 'the late service is picked up').toEqual({ provider: 'p', model: 'm', reasoningEffort: 'high' })
  services.set('sessionProjections', projectionsWith({ provider: 'p2', model: 'm2' }))
  expect(read('s1'), 'a restarted service replaces the old one').toEqual({ provider: 'p2', model: 'm2' })
})

it('an unknown session, a throwing projection or an incomplete pair yields no route', () => {
  const services: Map<string, ServiceStub> = new Map([['sessions', { get: (id: string) => (id === 's1' ? session : undefined) }]])
  const read = sessionModelReader(key => services.get(key))
  services.set('sessionProjections', projectionsWith({ provider: 'p', model: 'm' }))
  expect(read('nope')).toBe(undefined)
  services.set('sessionProjections', { getProjections: () => { throw new Error('disposed') } })
  expect(read('s1')).toBe(undefined)
  services.set('sessionProjections', projectionsWith({ provider: 'p', model: '' }))
  expect(read('s1')).toBe(undefined)
  services.set('sessionProjections', projectionsWith(null))
  expect(read('s1')).toBe(undefined)
  services.set('sessionProjections', projectionsWith({ provider: 'p', model: 'm', reasoningEffort: '' }))
  expect(read('s1'), 'a blank effort is left out').toEqual({ provider: 'p', model: 'm' })
})

it('legacy hosts keep their session model route', () => {
  const services: Map<string, ServiceStub> = new Map([
    ['sessions', { get: () => session }],
    ['sessionProjections', { snapshot: projectionsWith({ provider: 'legacy', model: 'm' }).getProjections }],
  ])
  expect(sessionModelReader(key => services.get(key))('s1')).toEqual({ provider: 'legacy', model: 'm' })
})

it('a stopped model projection never returns its stale route or retries the legacy method', () => {
  const services: Map<string, ServiceStub> = new Map([['sessions', { get: () => session }]])
  const read = sessionModelReader(key => services.get(key))
  const projection = projectionsWith({ provider: 'p', model: 'stale' })
  let legacyReads = 0
  services.set('sessionProjections', {
    getProjections(s: unknown, keys: readonly string[]) {
      return { ...projection.getProjections(s, keys), meta: { modelSelection: { error: true } } }
    },
    snapshot() { legacyReads++; return projection.getProjections(session, ['modelSelection']) },
  })
  expect(read('s1')).toBe(undefined)
  expect(legacyReads).toBe(0)
})
