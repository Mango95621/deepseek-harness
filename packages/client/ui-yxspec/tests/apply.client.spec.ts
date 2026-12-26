/**
 * The YXSpec plugin's two halves: the browser entry's registrations against the real
 * SlotRegistry (dictionaries, the process section, the project settings sections, and the onboarding
 * gate) and the inert node entry.
 *
 * The registrations are the contract these specs own. The gate's own decision is covered by the
 * wizard's suite; what is proven here is that the layer is *installed* on
 * `conversation.hero.frame` outermost, that it declares the locale namespace its `t` seat needs,
 * and that the data face it injects answers the way a partially deployed host requires —
 * a missing namespace and a refused call both read as "nothing to enumerate", never as an error,
 * because onboarding is the first thing an operator does and it must not be where a half-deployed
 * host looks broken.
 */

import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished } from 'vitest'
import { SlotRegistry } from '@deepseek-ai/dsh-client-ui-renderer/client'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots'
import { TestRemote } from '@deepseek-ai/dsh-client-test-runtime'
import { RemoteError } from '@deepseek-ai/dsh-client-test-runtime'
import { apply as applyLocale, inject as localeInject } from '@deepseek-ai/dsh-client-locale/client'
import type { WorkspaceCreateRequest, WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/types'
import type {
  YxspecDocumentView,
  YxspecInputView,
  YxspecRemoteServerDraft,
  YxspecRemoteServerView,
} from '@deepseek-ai/dsh-yxspec-api/types'
import { apply, inject } from '../src/client/index.ts'
import type { OnboardingWizardInjected } from '../src/client/OnboardingWizard.tsx'
import type {
  InputsSectionInjected, RepositoriesSectionInjected, ServersSectionInjected, YxspecSectionInjected,
} from '../src/client/slots.ts'
import { completeStep, EMPTY_PROGRESS, EMPTY_REQUEST, ONBOARDING_STEPS, type OnboardingProgress } from '../src/client/onboarding.ts'
import { en, NS, zh } from '../src/client/locales.ts'
import { apply as applyNode } from '../src/index.ts'

/** The clips the registrations ride; the root declaration supplies all three. */
const HERO_FRAME = 'conversation.hero.frame'
const PANEL_SECTION = 'conversation.environment.section'
const CONFIG_SECTION = 'conversation.config.section'

/** A project id, branded the way the registry hands one back. */
const wid = (id: string): WorkspaceId => id as WorkspaceId

/** One candidate document, as the Remote would project it. */
const DOCUMENT: YxspecDocumentView = { path: 'specs/spec.md', title: 'spec', size: 12, rootIndex: 0 }

/** One declared build server, as the Remote would project it. */
const SERVER: YxspecRemoteServerView = {
  serverId: 'build-1', title: 'Build farm', destination: 'ci@farm', projectDirectory: '/srv/build',
  transport: 'ssh', recipes: [{ id: 'make', command: 'make' }], timeoutMs: 900000, declaredAt: '2026-01-01T00:00:00.000Z',
}

/** One declaration the operator submitted, as the form hands it on. */
const DRAFT: YxspecRemoteServerDraft = {
  serverId: 'aosp-builder',
  destination: 'ci@build',
  projectDirectory: '/srv/builds',
  recipes: [{ id: 'ninja', command: 'ninja -C {cwd}' }],
}

/** One input document, as the Remote would project it. */
const INPUT: YxspecInputView = {
  id: 'ivi', title: 'IVI', document: 'specs/spec.md', tree: '/aosp/ivi',
  treeReady: true, stages: 3, completedStages: 1, complete: false, missing: ['SWE.1'],
}

/** A project create the Host accepts; the gate only forwards the payload it was handed. */
function created(input: WorkspaceCreateRequest): WorkspaceView {
  const roots = input.roots ?? (input.path === undefined ? [] : [input.path])
  return {
    workspaceId: wid('ws'),
    roots,
    path: roots[0] ?? null,
    title: input.title ?? 'ws',
    sessionIds: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

/**
 * The `workspaces` service key the gate drives.
 *
 * Every mutation the wizard can reach is recorded rather than merely answered: what these specs
 * check is that the wizard routes a step to the *command it names*, so the recorded payloads
 * are the assertion.
 */
function workspacesService(creates: WorkspaceCreateRequest[]) {
  const renames: { workspaceId: string; title: string }[] = []
  const added: { workspaceId: string; path: string }[] = []
  const removed: { workspaceId: string; path: string }[] = []
  const view = (workspaceId: string, roots: readonly string[], title: string): WorkspaceView => ({
    workspaceId: wid(workspaceId), roots, path: roots[0] ?? null, title, sessionIds: [],
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  })
  // The listed projects, empty until a spec stages one. The guided-creation claim resolves its
  // subject from this list, so a spec that needs "there is a project here" stages it rather than
  // mocking the resolver — the rule under test is the guide's, not the catalogue's.
  let items: WorkspaceView[] = []
  return {
    list: { getSnapshot: () => ({ items, phase: 'ready' }), subscribe: () => () => {} },
    /** Stage the projects the claim resolves against. */
    stage: (next: WorkspaceView[]): void => { items = next },
    create: (input: WorkspaceCreateRequest) => {
      creates.push(input)
      return Promise.resolve(created(input))
    },
    rename: (workspaceId: string, title: string) => {
      renames.push({ workspaceId, title })
      return Promise.resolve(view(workspaceId, ['/aosp'], title))
    },
    addRoot: (workspaceId: string, path: string) => {
      added.push({ workspaceId, path })
      return Promise.resolve(view(workspaceId, [path], 'ws'))
    },
    removeRoot: (workspaceId: string, path: string) => {
      removed.push({ workspaceId, path })
      return Promise.resolve(view(workspaceId, [], 'ws'))
    },
    renames,
    added,
    removed,
  }
}

/** One project's onboarding record, as the store holds it. */
const RECORD: OnboardingProgress = completeStep(EMPTY_PROGRESS, 'project', { projectTitle: 'ivi' })

/** A record with every step settled — a project whose walk has nothing left to resume. */
function onboardedRecord(): OnboardingProgress {
  return ONBOARDING_STEPS.reduce<OnboardingProgress>(
    (progress, step) => completeStep(progress, step, {}), EMPTY_PROGRESS,
  )
}

/**
 * The `uiWorkspace` service key the guided-creation flow drives.
 *
 * Two calls matter and are recorded rather than merely answered: `openHome` is how a walk raised
 * from the sidebar reaches the only surface its gate rides, and `startSession` is how a finished
 * walk turns into an opened project. The recorded order is the assertion for both.
 */
function uiWorkspaceService() {
  const calls: string[] = []
  const opened: { readonly workspaceId?: string }[] = []
  return {
    calls,
    opened,
    openHome: () => { calls.push('openHome') },
    startSession: (workspaceId?: string) => {
      calls.push('startSession')
      // Omitted rather than set to `undefined`: `exactOptionalPropertyTypes` distinguishes the
      // two, and the real call site passes either a project id or nothing at all.
      opened.push(workspaceId === undefined ? {} : { workspaceId })
    },
  }
}

/**
 * Boot the browser half over a real slot tree that declares the two clips.
 *
 * The Remote namespaces start scripted and mutable: a spec moves the answer between calls to
 * stage a refused call, and clears the property to stage a Host whose plugin is absent — the two
 * shapes the wizard's reads have to survive.
 * @returns the mounted context, the Remote double, the recorded creates, and the two inject faces.
 */
async function bench() {
  const ctx = new Context()
  await ctx.plugin(SlotRegistry).await()
  ctx.slots.register({
    name: 'root',
    children: {
      [HERO_FRAME]: { kind: 'hoc', scope: 'root' },
      [PANEL_SECTION]: { kind: 'list', scope: 'session' },
      [CONFIG_SECTION]: { kind: 'list', scope: 'root' },
    },
  } as never, () => null)

  const creates: WorkspaceCreateRequest[] = []
  const workspaces = workspacesService(creates)
  ctx.provide('workspaces', workspaces as never)
  // Whether the Client holds the Session a stage request is written into; a Session it does not
  // hold is the state the section's proposal answers `false` for.
  let sessionBinding: { readonly id: string } | undefined = { id: 'session-1' }
  ctx.provide('sessions', {
    list: { getSnapshot: () => ({ ids: [] }), subscribe: () => () => {} },
    binding: (id: string) => (sessionBinding === undefined ? undefined : { id }),
  } as never)
  // The section writes a step request into the Session's composer; the bench records what it was
  // asked to write rather than mounting a conversation shell.
  const drafts: string[] = []
  ctx.provide('conversation', {
    input: {
      requestDraftInitialization: (_binding: unknown, options: { prompt?: string }) => {
        drafts.push(options.prompt ?? '')
        return 'applied'
      },
    },
  } as never)
  // The guided-creation flow navigates through `uiWorkspace`: it is what moves the operator to the
  // blank home the gate rides, and what opens the project a finished walk created. Both are
  // recorded so a spec can assert the navigation happened, not merely that it was reachable.
  const uiWorkspace = uiWorkspaceService()
  ctx.provide('uiWorkspace', uiWorkspace as never)

  const yxspec = {
    status: (_workspaceId: string | undefined, landedStages?: string[]) =>
      Promise.resolve({ ok: true, value: { stages: [], landedStages } }),
    documents: (workspaceId: string) => Promise.resolve({
      ok: true,
      value: {
        documents: [{ ...DOCUMENT, path: `${workspaceId}/spec.md` }],
        searched: [`/projects/${workspaceId}/project/inputs`],
        truncated: false,
      },
    }),
  }
  const yxspecRemote = {
    servers: (workspaceId: string) => Promise.resolve({ ok: true, value: [{ ...SERVER, serverId: workspaceId }] }),
    declareServer: (_workspaceId: string, draft: YxspecRemoteServerDraft) =>
      Promise.resolve({ ok: true, value: { ...SERVER, serverId: draft.serverId } }),
    probeServer: (_workspaceId: string, serverId: string) =>
      Promise.resolve({ ok: true, value: { serverId, reachable: true, platform: 'Linux', outputPresent: true } }),
  }
  const pickerAnswers: { ok: boolean; value?: string; message?: string }[] = []
  const directoryPicker = {
    pick: () => {
      const answer = pickerAnswers.shift()
      if (answer === undefined) throw new Error('no scripted picker answer')
      return Promise.resolve(answer.ok
        ? { ok: true as const, value: answer.value }
        : { ok: false as const, error: new RemoteError('gateway/internal', answer.message ?? '', {}) })
    },
  }
  const remote = new TestRemote(ctx, { yxspec, yxspecRemote, directoryPicker })

  // The locale plugin binds a settings scope, which reads the connection handle and the
  // forwarded-event port.
  ctx.provide('connection', { api: { settings: {} }, isLoopback: false } as never)
  ctx.provide('configForms', { get: () => undefined } as never)
  await ctx.plugin({ inject: localeInject, apply: applyLocale }).await()
  // These specs assert the shipped Chinese copy. There is no jsdom `window` in this lane, so
  // browser-language detection never runs and the locale comes from FALLBACK_LOCALE (en): state
  // the asserted locale explicitly.
  ctx.locale.setLocale('zh')

  const fiber = ctx.plugin({ inject: [...inject], apply })
  await fiber.await()
  onTestFinished(() => ctx.fiber.dispose())

  const sectionFace = ctx.slots.entries(PANEL_SECTION)
    .find(entry => entry.options.id === 'inputs')?.inject as ((sessionId: string) => YxspecSectionInjected) | undefined
  const serversFace = ctx.slots.entries(CONFIG_SECTION)
    .find(entry => entry.options.id === 'servers')?.inject as (() => ServersSectionInjected) | undefined
  const repositoriesFace = ctx.slots.entries(CONFIG_SECTION)
    .find(entry => entry.options.id === 'repositories')?.inject as (() => RepositoriesSectionInjected) | undefined
  const inputsFace = ctx.slots.entries(CONFIG_SECTION)
    .find(entry => entry.options.id === 'inputs')?.inject as (() => InputsSectionInjected) | undefined
  const wizardFace = ctx.slots.entries(HERO_FRAME)[0]?.inject as (() => OnboardingWizardInjected) | undefined
  if (
    sectionFace === undefined || serversFace === undefined || repositoriesFace === undefined
    || inputsFace === undefined || wizardFace === undefined
  ) {
    throw new Error('expected every surface to register an inject face')
  }
  return {
    ctx, fiber, remote, creates, workspaces, uiWorkspace, drafts,
    section: sectionFace('session-1' as never),
    servers: serversFace(),
    repositories: repositoriesFace(),
    inputs: inputsFace(),
    wizard: wizardFace(),
    setYxspec: (next: unknown): void => { Object.assign(remote, { yxspec: next }) },
    setYxspecRemote: (next: unknown): void => { Object.assign(remote, { yxspecRemote: next }) },
    answerPick: (answer: { ok: boolean; value?: string; message?: string }): void => { pickerAnswers.push(answer) },
    setSessionBinding: (next: { readonly id: string } | undefined): void => { sessionBinding = next },
  }
}

describe('ui-yxspec browser half', () => {
  it('declares the services it drives', () => {
    expect(inject).toEqual([
      'remote', 'remote.yxspec', 'remote.yxspecRemote', 'remote.directoryPicker',
      'slots', 'locale', 'workspaces', 'sessions', 'uiWorkspace', 'conversation',
    ])
  })

  it('registers the inputs roster on the Environment page, keyed so its label follows the locale', async () => {
    const b = await bench()
    const entry = b.ctx.slots.entries(PANEL_SECTION).find(candidate => candidate.options.id === 'inputs')
    expect(entry?.options).toMatchObject({ id: 'inputs', order: 10 })
    // Declaring the namespace is what puts the `t` seat on the composed props; the nav label is a
    // locale-following thunk, so an owner resolves it at read time rather than at registration.
    expect(entry?.locale).toBe(NS)
    expect(resolveSlotLabel(entry?.options.label)).toBe(zh['section.inputs'])
  })

  it('registers the project\'s settings sections on the Config page, keyed so their labels follow the locale', async () => {
    const b = await bench()
    // Where the code lives, what the process is performed against, where it builds: the three
    // things a project is made of, in the order the page settles them.
    for (const [id, label] of [
      ['repositories', zh['section.repositories']],
      ['inputs', zh['section.inputs']],
      ['servers', zh['section.servers']],
    ] as const) {
      const entry = b.ctx.slots.entries(CONFIG_SECTION).find(candidate => candidate.options.id === id)
      expect(entry?.locale).toBe(NS)
      expect(resolveSlotLabel(entry?.options.label)).toBe(label)
    }
    expect(b.ctx.slots.entries(CONFIG_SECTION).find(candidate => candidate.options.id === 'repositories')?.options.order).toBe(0)
    expect(b.ctx.slots.entries(CONFIG_SECTION).find(candidate => candidate.options.id === 'inputs')?.options.order).toBe(5)
    expect(b.ctx.slots.entries(CONFIG_SECTION).find(candidate => candidate.options.id === 'servers')?.options.order).toBe(10)
  })

  it('installs the gate as the outermost hero-frame layer, under the locale seat it renders with', async () => {
    const b = await bench()
    const hero = b.ctx.slots.entries(HERO_FRAME)
    expect(hero).toHaveLength(1)
    // Outermost (lowest order wins the outside): the gate decides whether the scroll body exists
    // at all, so it has to wrap the decorative layers rather than sit inside one of them.
    expect(hero[0]?.options).toMatchObject({ id: 'yxspec-onboarding', order: -100 })
    expect(hero[0]?.locale).toBe(NS)
  })

  it('drops every registration and the dictionaries when the fiber unloads', async () => {
    const b = await bench()
    const translate = b.ctx.locale.bind(NS)
    expect(translate('wizard.title')).toBe(zh['wizard.title'])
    b.ctx.locale.setLocale('en')
    expect(translate('wizard.title')).toBe(en['wizard.title'])

    await b.fiber.dispose()
    expect(b.ctx.slots.entries(HERO_FRAME)).toHaveLength(0)
    expect(b.ctx.slots.entries(PANEL_SECTION)).toHaveLength(0)
    expect(b.ctx.slots.entries(CONFIG_SECTION)).toHaveLength(0)
    // Withdrawn dictionaries leave the key unresolved rather than translated.
    expect(translate('wizard.title')).not.toBe(en['wizard.title'])
  })

  it('keeps every shipped dictionary key-identical to the Chinese source of truth', () => {
    // The default locale's shape is the key union; a locale missing a key is a hole the
    // operator would see as a raw key string in one language only.
    for (const dict of [en, zh]) expect(Object.keys(dict).sort()).toEqual(Object.keys(zh).sort())
  })
})

describe('the section data face', () => {
  it('passes the landed-stage list through and unwraps the projected state', async () => {
    const b = await bench()
    // The section renders the value itself: `load` unwraps the carrier's envelope, so what the
    // component sees is the state or nothing — never an `{ ok }` it would have to know about.
    await expect(b.section.load('ws-1', ['design', 'verify'])).resolves.toMatchObject({ landedStages: ['design', 'verify'] })
    await expect(b.section.load('ws-1')).resolves.toMatchObject({ landedStages: undefined })
  })

  it.each([
    ['the namespace is absent', undefined],
    ['the call is refused', { status: () => Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 'no', {}) }) }],
  ])('reads as unavailable when %s', async (_name, namespace) => {
    const b = await bench()
    b.setYxspec(namespace)
    await expect(b.section.load('ws-1')).resolves.toBeUndefined()
  })

  it('enumerates a project\'s specification candidates, and nothing when the host refused', async () => {
    const b = await bench()
    await expect(b.section.loadDocuments('ws-1')).resolves.toEqual({
      documents: [{ ...DOCUMENT, path: 'ws-1/spec.md' }],
      searched: ['/projects/ws-1/project/inputs'],
      truncated: false,
    })
    // A refused enumeration is an empty answer rather than a throw: the picker's own report says
    // why the list is empty, and the section renders that instead of a failure.
    b.setYxspec({ documents: () => Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 'no', {}) }) })
    await expect(b.section.loadDocuments('ws-1')).resolves.toBeUndefined()
    b.setYxspec(undefined)
    await expect(b.section.loadDocuments('ws-1')).resolves.toBeUndefined()
  })

  it('opens the Session of the tree an input names, creating the project when none holds it', async () => {
    const b = await bench()
    await b.section.startInstanceSession({ ...INPUT, title: 'ivi', tree: '/aosp/ivi' })
    // No listed project holds the tree, so the page registers one: a Session needs a project, and
    // this is the moment the input's tree is known.
    expect(b.creates).toEqual([{ title: 'ivi' }])
    expect(b.workspaces.added).toEqual([{ workspaceId: 'ws', path: '/aosp/ivi' }])
    expect(b.uiWorkspace.opened).toEqual([{ workspaceId: 'ws' }])
  })

  it('opens the Session of the project whose roots already hold the tree', async () => {
    const b = await bench()
    b.workspaces.stage([
      { ...created({ path: '/other' }), workspaceId: wid('other') },
      { ...created({ path: '/aosp/ivi' }), workspaceId: wid('ivi') },
    ])
    await b.section.startInstanceSession({ ...INPUT, tree: '/aosp/ivi' })
    // A tree some project already spans is not a second project: the Session opens in that one.
    expect(b.creates).toEqual([])
    expect(b.uiWorkspace.opened).toEqual([{ workspaceId: 'ivi' }])
  })

  it('reads one input\'s own process state, leaving out what the caller did not name', async () => {
    const b = await bench()
    const asked: unknown[] = []
    b.setYxspec({
      inputStatus: (request: { landedStages?: string[] }) => {
        asked.push(request)
        return Promise.resolve({ ok: true, value: { stages: [], landedStages: request.landedStages } })
      },
    })
    await expect(b.section.loadInputStatus('ws-1', 'ivi', ['design'])).resolves.toEqual({ stages: [], landedStages: ['design'] })
    await expect(b.section.loadInputStatus(undefined, 'ivi')).resolves.toEqual({ stages: [] })
    // Absence travels as absence: the host reads a missing project as the deployment's own root
    // and a missing stage list as "compute every stage".
    expect(asked).toEqual([{ workspaceId: 'ws-1', id: 'ivi', landedStages: ['design'] }, { id: 'ivi' }])
  })

  it.each([
    ['the namespace is absent', undefined],
    ['the call is refused', { inputStatus: () => Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 'no', {}) }) }],
  ])('reads no input state when %s', async (_name, namespace) => {
    const b = await bench()
    b.setYxspec(namespace)
    await expect(b.section.loadInputStatus('ws-1', 'ivi')).resolves.toBeUndefined()
  })

  it('unwraps the roster the host projects, and reports what it could not read', async () => {
    const b = await bench()
    b.setYxspec({ inputs: () => Promise.resolve({ ok: true, value: [INPUT] }) })
    await expect(b.section.loadInputs('ws-1')).resolves.toEqual([INPUT])
    b.setYxspec({ inputs: () => Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 'no such project', {}) }) })
    await expect(b.section.loadInputs('ws-1')).rejects.toThrow('no such project')
    // A refusal that carried no words: the section still has to say the roster could not be read.
    b.setYxspec({ inputs: () => Promise.resolve({ ok: false }) })
    await expect(b.section.loadInputs('ws-1')).rejects.toThrow('the roster was refused')
    b.setYxspec(undefined)
    await expect(b.section.loadInputs('ws-1')).rejects.toThrow('the process namespace is not mounted')
  })

  it('writes a stage\'s request into the Session\'s composer without sending it', async () => {
    const b = await bench()
    expect(b.section.proposeStep('write the software requirements specification')).toBe(true)
    expect(b.drafts).toEqual(['write the software requirements specification'])
  })

  it('answers false for a request the Client has no Session to write into', async () => {
    const b = await bench()
    b.setSessionBinding(undefined)
    expect(b.section.proposeStep('write the software requirements specification')).toBe(false)
    expect(b.drafts).toEqual([])
  })

  it('reads the information items and unwraps the report', async () => {
    const b = await bench()
    const items = [{ item: '软件需求规格书', process: 'SWE.1', path: 'a.md', landed: true, findings: [] }]
    b.setYxspec({ informationItems: (_workspaceId?: string) => Promise.resolve({ ok: true, value: items }) })
    await expect(b.section.loadItems('ws-1')).resolves.toEqual(items)
  })

  it.each([
    ['the namespace is absent', undefined],
    ['the call is refused', { informationItems: (_workspaceId?: string) => Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 'no', {}) }) }],
    ['the call answers nothing', { informationItems: (_workspaceId?: string) => Promise.resolve({ ok: true, value: undefined }) }],
  ])('reads no items when %s', async (_name, namespace) => {
    const b = await bench()
    b.setYxspec(namespace)
    await expect(b.section.loadItems('ws-1')).resolves.toEqual([])
  })

  it.each([
    ['adopt', 'adoptItem', 'adopt', '软件需求规格书', 'project/legacy/srs.md'],
    ['collect', 'collectItem', 'collect', '软件需求规格书', 'https://example.test/srs.md'],
    ['unadopt', 'unadoptItem', 'unadopt', '软件需求规格书', undefined],
  ] as const)('carries a %s to the host and answers with the refreshed report', async (_name, face, method, item, value) => {
    const b = await bench()
    const calls: unknown[][] = []
    const items = [{ item, process: 'SWE.1', path: 'project/legacy/srs.md', adoption: 'local', landed: true, findings: [] }]
    b.setYxspec({
      [method]: (...args: unknown[]) => {
        calls.push(args)
        return Promise.resolve({ ok: true, value: items })
      },
    })
    await expect(b.section[face]('ws-1', item, value as string)).resolves.toEqual(items)
    // The refusal contract depends on the arguments being the host's: the item always, and the
    // path or URL the operator named when the operation has one.
    expect(calls).toEqual([value === undefined ? ['ws-1', item] : ['ws-1', item, value]])
  })

  it.each([
    ['the namespace is absent', undefined, 'the process namespace is not mounted'],
    // The carrier reads the message off whatever the host refused with; the code is the Gateway's,
    // and this half never branches on it.
    ['the call is refused', { adopt: () => Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 'the host refused it', {}) }) }, 'the host refused it'],
    // A refusal that carried no words: the section still has to say the recording did not land.
    ['the refusal carries no words', { adopt: () => Promise.resolve({ ok: false }) }, 'the recording was refused'],
  ])('throws the host’s own reason when a recording fails because %s', async (_name, namespace, message) => {
    const b = await bench()
    b.setYxspec(namespace)
    await expect(b.section.adoptItem('ws-1', '软件需求规格书', 'a.md')).rejects.toThrow(message)
  })

  it('carries the metadata offer and its answers', async () => {
    const b = await bench()
    const request = {
      item: '软件需求规格书',
      path: 'project/legacy/srs.md',
      sidecar: 'project/legacy/srs.meta.json',
      derived: [{ name: 'doc_name', value: '软件需求规格书' }],
      fields: [{ name: 'doc_id', detail: '缺少必填字段 doc_id。' }],
    }
    const items = [{ item: '软件需求规格书', process: 'SWE.1', path: 'project/legacy/srs.md', adoption: 'local', landed: true, findings: [] }]
    const asked: Record<string, string>[] = []
    b.setYxspec({
      metadataRequest: (_workspaceId: string | undefined, _item: string) => Promise.resolve({ ok: true, value: request }),
      conformMetadata: (_workspaceId: string | undefined, _item: string, values: Record<string, string>) => {
        asked.push(values)
        return Promise.resolve({ ok: true, value: items })
      },
    })
    await expect(b.section.loadMetadataRequest('ws-1', '软件需求规格书')).resolves.toEqual(request)
    await expect(b.section.conformMetadata('ws-1', '软件需求规格书', { doc_id: 'SWE1-SRS-001' })).resolves.toEqual(items)
    // The answers travel as the operator stated them: the host owns which fields the standard
    // wants and what values it accepts.
    expect(asked).toEqual([{ doc_id: 'SWE1-SRS-001' }])
  })

  it.each([
    ['the namespace is absent', undefined, 'the process namespace is not mounted'],
    ['the call is refused', { metadataRequest: () => Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 'no', {}) }) }, 'no'],
    ['the refusal carries no words', { metadataRequest: () => Promise.resolve({ ok: false }) }, 'the request was refused'],
  ])('throws the host’s own reason when the metadata offer fails because %s', async (_name, namespace, message) => {
    const b = await bench()
    b.setYxspec(namespace)
    await expect(b.section.loadMetadataRequest('ws-1', '软件需求规格书')).rejects.toThrow(message)
  })

  it('throws the host’s own reason when a migration is refused', async () => {
    const b = await bench()
    b.setYxspec({
      conformMetadata: () => Promise.resolve({
        ok: false,
        error: new RemoteError('gateway/internal', 'yxspec: 元数据仍需填写字段「doc_id」', {}),
      }),
    })
    // The domain service's words name the field still missing, which is what the form shows.
    await expect(b.section.conformMetadata('ws-1', '软件需求规格书', {})).rejects.toThrow('仍需填写字段')
  })

  it.each([
    ['the namespace is absent', undefined, 'the process namespace is not mounted'],
    ['the refusal carries no words', { conformMetadata: () => Promise.resolve({ ok: false }) }, 'the migration was refused'],
  ])('throws the host’s own reason when a migration fails because %s', async (_name, namespace, message) => {
    const b = await bench()
    b.setYxspec(namespace)
    await expect(b.section.conformMetadata('ws-1', '软件需求规格书', {})).rejects.toThrow(message)
  })
})

describe('the build-server section data face', () => {
  it.each([
    ['the namespace is absent', undefined, []],
    ['the call is refused', { servers: () => Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 'no', {}) }) }, []],
    ['the call answers nothing', { servers: () => Promise.resolve({ ok: true, value: undefined }) }, []],
  ])('shows no server when %s', async (_name, namespace, expected) => {
    const b = await bench()
    b.setYxspecRemote(namespace)
    // A missing build-server plugin is not a failure of the configuration dialog: the project simply has
    // no servers to show, exactly as the wizard's step reads it.
    await expect(b.servers.loadServers('solo')).resolves.toEqual(expected)
  })

  it('reads the project’s declarations and probes one of them through the namespace', async () => {
    const b = await bench()
    await expect(b.servers.loadServers('solo')).resolves.toEqual([{ ...SERVER, serverId: 'solo' }])
    await expect(b.servers.probeServer('solo', 'build-1')).resolves.toEqual({
      serverId: 'build-1', reachable: true, platform: 'Linux', outputPresent: true,
    })
  })

  it.each([
    ['the namespace is absent', undefined, 'the build-server namespace is not mounted'],
    [
      'the call is refused',
      { probeServer: () => Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 'no such server', {}) }) },
      'no such server',
    ],
    ['the refusal carries no words', { probeServer: () => Promise.resolve({ ok: false }) }, 'the probe was refused'],
  ])('reports a test that could not be made when %s', async (_name, namespace, message) => {
    const b = await bench()
    b.setYxspecRemote(namespace)
    await expect(b.servers.probeServer('solo', 'build-1')).rejects.toThrow(message)
  })

  it('lists a directory on a server through the namespace', async () => {
    const b = await bench()
    const listing = { directory: '/srv/build', entries: ['aosp', 'ivi'], depth: 2, truncated: false }
    const asked: unknown[] = []
    b.setYxspecRemote({
      browseServer: (request: unknown) => {
        asked.push(request)
        return Promise.resolve({ ok: true, value: listing })
      },
    })
    await expect(b.servers.browseServer({ destination: 'ci@farm', directory: '/srv' })).resolves.toEqual(listing)
    // The request travels as the picker composed it: which machine to reach and where to start.
    expect(asked).toEqual([{ destination: 'ci@farm', directory: '/srv' }])
  })

  it.each([
    ['the namespace is absent', undefined, 'the build-server namespace is not mounted'],
    [
      'the call is refused',
      { browseServer: () => Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 'no route to host', {}) }) },
      'no route to host',
    ],
    ['the refusal carries no words', { browseServer: () => Promise.resolve({ ok: false }) }, 'the listing was refused'],
  ])('reports a listing that could not be produced when %s', async (_name, namespace, message) => {
    const b = await bench()
    b.setYxspecRemote(namespace)
    // A machine that could not be reached *inside* the listing is a different case: it comes back
    // as an answer, and the picker renders it. This is the call that never happened at all.
    await expect(b.servers.browseServer({ destination: 'ci@farm' })).rejects.toThrow(message)
  })

  it('reports a declaration the host answered with no words', async () => {
    const b = await bench()
    b.setYxspecRemote({ declareServer: () => Promise.resolve({ ok: false }) })
    await expect(b.servers.declareServer('solo', DRAFT)).rejects.toThrow('the declaration was refused')
  })
})

describe('the repositories section data face', () => {
  it('appends and drops a project’s roots through the Workspace Controller', async () => {
    const b = await bench()
    await b.repositories.addRepository(wid('ws'), '/aosp')
    await b.repositories.removeRepository(wid('ws'), '/aosp')
    // Both writes go to the project rather than to the Conversation, so every Session of one
    // project reads the same rows.
    expect(b.workspaces.added).toEqual([{ workspaceId: 'ws', path: '/aosp' }])
    expect(b.workspaces.removed).toEqual([{ workspaceId: 'ws', path: '/aosp' }])
  })

  it('asks for a directory, answering a cancelled pick and reporting a refused one', async () => {
    const b = await bench()
    b.answerPick({ ok: true, value: '/aosp' })
    await expect(b.repositories.pickDirectory()).resolves.toBe('/aosp')
    // A picker that answered with no path is a cancellation, not a failure.
    b.answerPick({ ok: true })
    await expect(b.repositories.pickDirectory()).resolves.toBeUndefined()
    b.answerPick({ ok: false, message: 'picker unavailable' })
    await expect(b.repositories.pickDirectory()).rejects.toThrow('picker unavailable')
  })
})

describe('the project configuration dialog’s inputs section data face', () => {
  it('unwraps the roster the host projects', async () => {
    const b = await bench()
    b.setYxspec({ inputs: () => Promise.resolve({ ok: true, value: [INPUT] }) })
    await expect(b.inputs.loadInputs('ws-1')).resolves.toEqual([INPUT])
  })

  it.each([
    ['the namespace is absent', undefined, 'the process namespace is not mounted'],
    ['the call is refused', { inputs: () => Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 'no such project', {}) }) }, 'no such project'],
    ['the refusal carries no words', { inputs: () => Promise.resolve({ ok: false }) }, 'the roster was refused'],
  ])('reports a roster that could not be read when %s', async (_name, namespace, message) => {
    const b = await bench()
    b.setYxspec(namespace)
    await expect(b.inputs.loadInputs('ws-1')).rejects.toThrow(message)
  })

  it('forwards the directories the operator attached to the host’s search', async () => {
    const b = await bench()
    const asked: unknown[][] = []
    b.setYxspec({
      documents: (workspaceId: string, extraDirectories: string[]) => {
        asked.push([workspaceId, extraDirectories])
        return Promise.resolve({ ok: true, value: { documents: [], searched: [], truncated: false } })
      },
    })
    await expect(b.inputs.loadDocuments('solo', ['/shared/spec'])).resolves.toEqual({ documents: [], searched: [], truncated: false })
    await b.inputs.loadDocuments('solo')
    // A search the operator did not widen sends no directories rather than an undefined list.
    expect(asked).toEqual([['solo', ['/shared/spec']], ['solo', []]])
  })

  it('adds an input document and answers with the refreshed roster', async () => {
    const b = await bench()
    const asked: unknown[] = []
    b.setYxspec({
      addInput: (request: unknown) => {
        asked.push(request)
        return Promise.resolve({ ok: true, value: [INPUT] })
      },
    })
    const request = { workspaceId: 'ws-1', id: 'ivi', title: 'IVI', document: 'specs/spec.md' }
    await expect(b.inputs.addInput(request)).resolves.toEqual([INPUT])
    expect(asked).toEqual([request])
  })

  it.each([
    ['the namespace is absent', undefined, 'the process namespace is not mounted'],
    ['the call is refused', { addInput: () => Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 'the document is outside the project', {}) }) }, 'the document is outside the project'],
    ['the refusal carries no words', { addInput: () => Promise.resolve({ ok: false }) }, 'the addition was refused'],
  ])('reports an addition that did not land when %s', async (_name, namespace, message) => {
    const b = await bench()
    b.setYxspec(namespace)
    // The operator has to read which document was missing or which id was unusable.
    await expect(b.inputs.addInput({ workspaceId: 'ws-1', id: 'ivi', title: 'IVI', document: '../out.md' })).rejects.toThrow(message)
  })

  it('drops an input and answers with the remaining roster', async () => {
    const b = await bench()
    const asked: unknown[] = []
    b.setYxspec({
      removeInput: (request: unknown) => {
        asked.push(request)
        return Promise.resolve({ ok: true, value: [] })
      },
    })
    const request = { workspaceId: 'ws-1', id: 'ivi' }
    await expect(b.inputs.removeInput(request)).resolves.toEqual([])
    expect(asked).toEqual([request])
  })

  it.each([
    ['the namespace is absent', undefined, 'the process namespace is not mounted'],
    ['the call is refused', { removeInput: () => Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 'no such input', {}) }) }, 'no such input'],
    ['the refusal carries no words', { removeInput: () => Promise.resolve({ ok: false }) }, 'the removal was refused'],
  ])('reports a removal that did not land when %s', async (_name, namespace, message) => {
    const b = await bench()
    b.setYxspec(namespace)
    await expect(b.inputs.removeInput({ workspaceId: 'ws-1', id: 'ivi' })).rejects.toThrow(message)
  })

  it('names the project’s own flow and answers with the refreshed roster', async () => {
    const b = await bench()
    const asked: unknown[] = []
    b.setYxspec({
      setOwnInput: (request: unknown) => {
        asked.push(request)
        return Promise.resolve({ ok: true, value: [INPUT] })
      },
    })
    const request = { workspaceId: 'ws-1', title: 'ivi', document: 'specs/spec.md' }
    await expect(b.inputs.setOwnInput(request)).resolves.toEqual([INPUT])
    expect(asked).toEqual([request])
  })

  it.each([
    ['the namespace is absent', undefined, 'the process namespace is not mounted'],
    ['the call is refused', { setOwnInput: () => Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 'the naming was rejected', {}) }) }, 'the naming was rejected'],
    ['the refusal carries no words', { setOwnInput: () => Promise.resolve({ ok: false }) }, 'the naming was refused'],
  ])('reports a naming that did not land when %s', async (_name, namespace, message) => {
    const b = await bench()
    b.setYxspec(namespace)
    await expect(b.inputs.setOwnInput({ workspaceId: 'ws-1', title: 'ivi' })).rejects.toThrow(message)
  })

  it('registers a created instance as a project of its own', async () => {
    const b = await bench()
    await expect(b.inputs.registerInstance('ivi', '/aosp/ivi')).resolves.toBeUndefined()
    // The tree the instance was created in is the project's root: that is what a Session opened
    // in it works against.
    expect(b.creates).toEqual([{ title: 'ivi' }])
    expect(b.workspaces.added).toEqual([{ workspaceId: 'ws', path: '/aosp/ivi' }])
  })
})

describe('the wizard data face', () => {
  it('hands the store over as a source rather than reading it through a closure', async () => {
    const b = await bench()
    const store = b.wizard.hooks.onboardingProgress
    expect(store.getSnapshot()).toEqual({})
    const seen: unknown[] = []
    store.subscribe(() => { seen.push(store.getSnapshot()) })
    b.wizard.saveProgress('solo', RECORD)
    // The renderer binds this source to a selector hook, so a save has to notify: a value read
    // inside a callback would decide correctly once and never re-render.
    expect(store.getSnapshot()).toEqual({ solo: RECORD })
    expect(seen).toEqual([{ solo: RECORD }])
  })

  it('records nothing without a project to key the record by', async () => {
    const b = await bench()
    b.wizard.saveProgress(undefined, RECORD)
    expect(b.wizard.hooks.onboardingProgress.getSnapshot()).toEqual({})
  })

  it('keys each project separately', async () => {
    const b = await bench()
    b.wizard.saveProgress('one', RECORD)
    b.wizard.saveProgress('two', EMPTY_PROGRESS)
    expect(b.wizard.hooks.onboardingProgress.getSnapshot()).toEqual({ one: RECORD, two: EMPTY_PROGRESS })
  })

  it.each([
    ['the namespace is absent', undefined, { documents: [], searched: [], truncated: false }],
    ['the call is refused', { documents: () => Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 'no', {}) }) }, { documents: [], searched: [], truncated: false }],
    ['the call answers nothing', { documents: () => Promise.resolve({ ok: true, value: undefined }) }, { documents: [], searched: [], truncated: false }],
  ])('enumerates no document when %s', async (_name, namespace, expected) => {
    const b = await bench()
    b.setYxspec(namespace)
    await expect(b.wizard.loadDocuments('solo', [])).resolves.toEqual(expected)
  })

  it('reads the documents of the project it was handed', async () => {
    const b = await bench()
    await expect(b.wizard.loadDocuments('solo', [])).resolves.toEqual({
      documents: [{ ...DOCUMENT, path: 'solo/spec.md' }],
      searched: ['/projects/solo/project/inputs'],
      truncated: false,
    })
  })

  it('forwards the operator’s added directories to the host rather than filtering host-side', async () => {
    // The additions are the caller's to hold: this face is what carries them across the Remote
    // boundary, so a listing that silently dropped them would show the project's own layout for
    // a search the operator had already widened.
    const b = await bench()
    const asked: unknown[][] = []
    b.setYxspec({
      documents: (workspaceId: string, extraDirectories: string[]) => {
        asked.push([workspaceId, extraDirectories])
        return Promise.resolve({ ok: true, value: { documents: [], searched: [], truncated: false } })
      },
    })
    await b.wizard.loadDocuments('solo', ['/shared/spec', '/delivered/prd'])
    // Copied into a fresh array: the host receives a value it can hold, not the caller's own
    // list, which a later edit could change under it.
    expect(asked).toEqual([['solo', ['/shared/spec', '/delivered/prd']]])
  })

  it.each([
    ['the namespace is absent', undefined, []],
    ['the call is refused', { servers: () => Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 'no', {}) }) }, []],
    ['the call answers nothing', { servers: () => Promise.resolve({ ok: true, value: undefined }) }, []],
  ])('declares no server when %s', async (_name, namespace, expected) => {
    const b = await bench()
    b.setYxspecRemote(namespace)
    // An absent remote plugin is not a failure: the step's answer is still "none declared".
    await expect(b.wizard.loadServers('solo')).resolves.toEqual(expected)
  })

  it('reads the servers declared for the project it was handed', async () => {
    const b = await bench()
    await expect(b.wizard.loadServers('solo')).resolves.toEqual([{ ...SERVER, serverId: 'solo' }])
  })

  it('probes a declared server through the namespace', async () => {
    const b = await bench()
    await expect(b.wizard.probeServer('solo', 'build-1')).resolves.toEqual({
      serverId: 'build-1', reachable: true, platform: 'Linux', outputPresent: true,
    })
  })

  it.each([
    ['the namespace is absent', undefined, 'the build-server namespace is not mounted'],
    [
      'the call is refused',
      { probeServer: () => Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 'no such server', {}) }) },
      'no such server',
    ],
    ['the refusal carries no words', { probeServer: () => Promise.resolve({ ok: false }) }, 'the probe was refused'],
  ])('reports a probe that could not be made when %s', async (_name, namespace, message) => {
    const b = await bench()
    b.setYxspecRemote(namespace)
    // An unreachable *host* answers rather than throws; this is the other case — the call itself
    // never happened, and the operator has to know the difference.
    await expect(b.wizard.probeServer('solo', 'build-1')).rejects.toThrow(message)
  })

  it('lists a server directory through the namespace', async () => {
    const b = await bench()
    const listing = { directory: '/srv/build', entries: ['aosp'], depth: 1, truncated: false }
    b.setYxspecRemote({ browseServer: () => Promise.resolve({ ok: true, value: listing }) })
    await expect(b.wizard.browseServer({ destination: 'ci@build' })).resolves.toEqual(listing)
  })

  it('declares a server through the namespace and answers with what the host stored', async () => {
    const b = await bench()
    await expect(b.wizard.declareServer('solo', DRAFT)).resolves.toEqual({ ...SERVER, serverId: 'aosp-builder' })
  })

  it('names the project’s own flow through the namespace', async () => {
    const b = await bench()
    const asked: unknown[] = []
    b.setYxspec({
      setOwnInput: (request: unknown) => {
        asked.push(request)
        return Promise.resolve({ ok: true, value: [INPUT] })
      },
    })
    const request = { workspaceId: 'ws-1', title: 'ivi', document: 'specs/spec.md' }
    // The wizard commits the step behind the write, so the carrier's answer is discarded — but the
    // write itself has to have happened, which is what the recorded request shows.
    await expect(b.wizard.setOwnInput(request)).resolves.toBeUndefined()
    expect(asked).toEqual([request])
  })

  it.each([
    ['the namespace is absent', undefined, 'the build-server namespace is not mounted'],
    [
      'the call is refused',
      { declareServer: () => Promise.resolve({ ok: false, error: new RemoteError('gateway/internal', 'the host refused it', {}) }) },
      'the host refused it',
    ],
    ['the refusal carries no words', { declareServer: () => Promise.resolve({ ok: false }) }, 'the declaration was refused'],
  ])('reports a declaration that did not land when %s', async (_name, namespace, message) => {
    const b = await bench()
    b.setYxspecRemote(namespace)
    // A declaration that landed nowhere must not look like one that landed: the operator would
    // otherwise walk on believing the project builds remotely.
    await expect(b.wizard.declareServer('solo', DRAFT)).rejects.toThrow(message)
  })

  it('creates a project over a name alone, then records the step against the id it answered', async () => {
    const b = await bench()
    await b.wizard.nameProject(undefined, 'ivi-hmi')
    // A title and no directory: the shape that makes "name the work first, point it at code
    // after" expressible, and the reason step 2 can be an append rather than a second create.
    expect(b.creates).toEqual([{ title: 'ivi-hmi' }])
    // The create's own id keys both writes. This is why the seam lives here: the component
    // never renders with this id, so it could not have written either record itself.
    expect(b.wizard.hooks.onboardingTarget.getSnapshot()).toEqual({ workspaceId: 'ws' })
    expect(b.wizard.hooks.onboardingProgress.getSnapshot().ws?.completed).toEqual(['project'])
    expect(b.wizard.hooks.onboardingProgress.getSnapshot().ws?.answers.projectTitle).toBe('ivi-hmi')
  })

  it('renames the project it already resolved instead of creating a second one', async () => {
    const b = await bench()
    // A rootless project has no path for `create` to match on, so "create always and let the
    // host dedupe" would silently make a second project on every revisit.
    await b.wizard.nameProject(wid('existing'), 'ivi-hmi')
    expect(b.creates).toEqual([])
    expect(b.workspaces.renames).toEqual([{ workspaceId: 'existing', title: 'ivi-hmi' }])
    expect(b.wizard.hooks.onboardingTarget.getSnapshot()).toEqual({ workspaceId: 'existing' })
  })

  it('keeps a later step’s answers when step 1 is reached again', async () => {
    const b = await bench()
    // Reopening step 1 from a walk already past it must not clear what the later steps
    // recorded — the save merges, it does not replace.
    b.wizard.saveProgress('ws', {
      completed: ['project', 'repositories'], answers: { repositories: ['/aosp'] },
    })
    await b.wizard.nameProject(undefined, 'renamed')
    const record = b.wizard.hooks.onboardingProgress.getSnapshot().ws
    expect(record?.completed).toEqual(['project', 'repositories'])
    expect(record?.answers).toEqual({ repositories: ['/aosp'], projectTitle: 'renamed' })
  })

  it('appends and drops repository roots through the project, never through a create', async () => {
    const b = await bench()
    await b.wizard.addRepositoryRoot(wid('ws'), '/aosp')
    await b.wizard.removeRepositoryRoot(wid('ws'), '/aosp')
    expect(b.workspaces.added).toEqual([{ workspaceId: 'ws', path: '/aosp' }])
    expect(b.workspaces.removed).toEqual([{ workspaceId: 'ws', path: '/aosp' }])
  })

  it('answers a chosen directory, and a cancelled pick as undefined', async () => {
    const b = await bench()
    b.answerPick({ ok: true, value: '/aosp' })
    await expect(b.wizard.pickDirectory()).resolves.toBe('/aosp')
    // A picker that answered with no path is a cancellation, not a failure.
    b.answerPick({ ok: true })
    await expect(b.wizard.pickDirectory()).resolves.toBeUndefined()
  })

  it('reports a refused pick as an error the step can show', async () => {
    const b = await bench()
    b.answerPick({ ok: false, message: 'picker unavailable' })
    // The wizard catches this into its notice line; swallowing it here would leave the operator
    // with a button that appears to do nothing.
    await expect(b.wizard.pickDirectory()).rejects.toThrow('picker unavailable')
  })
})

describe('ui-yxspec node half', () => {
  it('contributes no host behavior', () => {
    // The node half exists only so the plugin appears in the Loader tree.
    expect(applyNode).not.toThrow()
    expect(EMPTY_PROGRESS.completed).toEqual([])
  })
})

/**
 * The guided-creation port the workspace surfaces claim the add gesture with.
 *
 * What these specs own is the *decision* `begin` makes, because that is the one thing the caller
 * cannot make for it: whether the gesture means "resume the walk already in flight" or "start a
 * new one" needs the resolved project's stored progress, which belongs to this package. The port
 * existing at all is the other claim — `ctx.provide` under the name the surfaces read.
 */
describe('the guided-creation port', () => {
  it('is registered as an optional service the workspace surfaces can read', async () => {
    const b = await bench()
    // Read the way the surfaces read it: `ctx.get` from another Context. Registration is what
    // makes the add gesture composable rather than replaced, so it is the port's own existence
    // that is asserted — not merely that `begin` is reachable through the returned face.
    expect(b.ctx.get('projectOnboarding')).toBeDefined()
  })

  it('starts a fresh walk when nothing is outstanding, and lands on the blank home', async () => {
    const b = await bench()
    // No project resolves from the empty catalogues, so there is nothing to resume: the gesture
    // means "let me name a new piece of work".
    b.ctx.projectOnboarding.begin()
    expect(b.wizard.hooks.onboardingRequest.getSnapshot()).toEqual({ starting: true })
    // The gate rides the blank home and nowhere else, so the navigation is part of the claim: a
    // request raised without it would sit unread until the operator happened to close their view.
    expect(b.uiWorkspace.calls).toEqual(['openHome'])
  })

  it('resumes the outstanding step of a project whose walk is unfinished', async () => {
    const b = await bench()
    b.workspaces.stage([created({ title: 'ivi' })])
    b.wizard.saveProgress('ws', RECORD)
    b.ctx.projectOnboarding.begin()
    // Nothing is raised: the gate already gates this project, so its home is what shows the
    // outstanding step, and a request would only be a second statement of the same thing.
    expect(b.wizard.hooks.onboardingRequest.getSnapshot()).toEqual(EMPTY_REQUEST)
    expect(b.uiWorkspace.calls).toEqual(['openHome'])
  })

  it('resumes an adopted project, whose roots already answered the first two steps', async () => {
    const b = await bench()
    // The case the record alone would answer wrongly the *other* way: a project adopted by
    // pointing at a directory has no record and has still answered steps 1 and 2, so reading the
    // stored record alone would call it unstarted and raise a fresh walk — which is exactly the
    // gesture that created it over a directory in the first place.
    b.workspaces.stage([created({ path: '/aosp' })])
    expect(b.wizard.hooks.onboardingProgress.getSnapshot()).toEqual({})
    b.ctx.projectOnboarding.begin()
    expect(b.wizard.hooks.onboardingRequest.getSnapshot()).toEqual(EMPTY_REQUEST)
    expect(b.uiWorkspace.calls).toEqual(['openHome'])
  })

  it('resumes rather than restarts a project whose walk was fully recorded but is being read again', async () => {
    const b = await bench()
    b.workspaces.stage([created({ title: 'ivi' })])
    // A finished project's walk has no outstanding step, so `begin` cannot resume it — and
    // restarting over it would ask for a title the project already has.
    b.wizard.saveProgress('ws', onboardedRecord())
    b.ctx.projectOnboarding.begin()
    expect(b.wizard.hooks.onboardingRequest.getSnapshot()).toEqual({ starting: true })
  })

  it('clears the request instead of navigating when the operator chose something else', async () => {
    const b = await bench()
    b.ctx.projectOnboarding.begin()
    b.uiWorkspace.calls.length = 0
    // Withdrawing answers a navigation gesture, so the caller is already on its way somewhere:
    // moving the view again would fight it. Writing the shared constant back is a no-op for a
    // store that already holds it, which is what makes "nothing outstanding" free.
    b.ctx.projectOnboarding.cancel()
    expect(b.wizard.hooks.onboardingRequest.getSnapshot()).toEqual(EMPTY_REQUEST)
    expect(b.uiWorkspace.calls).toEqual([])
  })

  it('opens the project a finished walk created, through the surface that gives it its blank', async () => {
    const b = await bench()
    await b.wizard.nameProject(undefined, 'ivi')
    b.wizard.finishOnboarding(wid('ws'))
    // The walk runs with no Session selected — a project with no root cannot have one — so
    // finishing is the first moment its project is somewhere the operator can work.
    expect(b.uiWorkspace.opened).toEqual([{ workspaceId: 'ws' }])
    // `startSession` rather than `openWorkspace`: it resolves the reusable blank the host already
    // has instead of minting a second one on a re-walk.
    expect(b.uiWorkspace.calls).toEqual(['startSession'])
  })

  it('leaves a walk for a project that already holds the chosen directory, and opens it', async () => {
    const b = await bench()
    b.ctx.projectOnboarding.begin()
    b.uiWorkspace.calls.length = 0
    b.wizard.openExistingProject(wid('ws'))

    // The request goes with the walk: left standing, it would open this walk again on the next
    // blank home over a project that exists — the operator chose the project instead of finishing.
    expect(b.wizard.hooks.onboardingRequest.getSnapshot()).toEqual(EMPTY_REQUEST)
    expect(b.uiWorkspace.opened).toEqual([{ workspaceId: 'ws' }])
    expect(b.uiWorkspace.calls).toEqual(['startSession'])
  })

  it('answers the requested walk the moment step 1 creates the project', async () => {
    const b = await bench()
    b.ctx.projectOnboarding.begin()
    expect(b.wizard.hooks.onboardingRequest.getSnapshot()).toEqual({ starting: true })
    await b.wizard.nameProject(undefined, 'ivi')
    // Cleared here rather than when the walk finishes: a request still standing would keep
    // suppressing the resolution, so steps 2 onward would render against no project at all.
    expect(b.wizard.hooks.onboardingRequest.getSnapshot()).toEqual(EMPTY_REQUEST)
  })
})
