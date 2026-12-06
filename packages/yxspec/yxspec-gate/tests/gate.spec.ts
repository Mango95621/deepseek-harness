/**
 * The YXSpec stage gate: the two structural checks that decide whether a model
 * tool call may proceed — frozen-artifact protection and the active step's input
 * gate — plus the optional deterministic gate script routed on `rc`.
 *
 * These specs drive a real tool pipeline rather than the hook in isolation: the
 * plugin's own contribution is a `tools/pre-execute` listener, so mounting it
 * beside a real registry and executing a call is the only way to observe the
 * decision the way a session does. Both checks read live state, so the workspace
 * and the artifact ledger are real too.
 * @module
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import YxspecService from '@deepseek-ai/dsh-yxspec'
import type { YxspecStage } from '@deepseek-ai/dsh-yxspec'
import { YxspecArtifactLedger, YxspecProjects } from '@deepseek-ai/dsh-yxspec-artifact'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as yxspecGate from '../src/index.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  cleanups.length = 0
})

/** The frozen output the gate protects, and the input the last step needs. */
const FROZEN = 'project/inputs/extracted/swe-arch/baseline-modules.json'
const INPUT = 'project/inputs/extracted/swe-arch/mod-swr-mapping.json'

/**
 * A stage whose middle step is a ❄ point and whose last step gates on `INPUT`,
 * so one stage exercises both the frozen check and the input gate.
 */
const STAGES: YxspecStage[] = [{
  id: 'swe-arch',
  title: '软件架构设计',
  aspice: 'SWE.2',
  group: 'design',
  steps: [
    { id: 'mapping', cell: '01.md', title: 'SWR→模块映射', frozen: false, consumes: [], produces: [] },
    {
      id: 'freeze',
      cell: '03.md',
      title: '❄ 映射冻结',
      frozen: true,
      consumes: [
        { path: FROZEN },
      ],
      produces: [],
      gateScript: 'scripts/gate.py',
    },
    { id: 'docgen', cell: '05.md', title: '架构文档生成', frozen: false, consumes: [{ path: INPUT }], produces: [] },
  ],
}]

/** A registered tool that echoes, so a gate decision is the only variable. */
const probe = defineTool({
  name: 'probe',
  description: 'probe',
  parameters: { file_path: { type: 'string' }, path: { type: 'string' } },
  output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
  async execute() {
    return 'ran'
  },
})

/** A writer tool the frozen check applies to. */
const write = defineTool({
  name: 'write',
  description: 'write',
  parameters: { file_path: { type: 'string' }, path: { type: 'string' } },
  output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
  async execute() {
    return 'ran'
  },
})

let callSeq = 0
/** Distinct session-backed identities, so per-agent state never collides across cases. */
let agentSeq = 0

/**
 * An Agent as the pipeline hands one to a tool call. The gate only needs an
 * identity to scope its per-agent state, so a real one is built from its id
 * rather than asserted into shape.
 * @returns a fresh Agent identity.
 */
function fakeAgent(): Agent {
  // The pipeline only ever reads the identity, so the rest of the live Agent
  // is not needed; a single assertion matches the repository's test idiom.
  return { id: brandString<Agent['id']>(`gate-agent-${agentSeq++}`) } as Agent
}

/**
 * Execute one tool through the real pipeline and report whether the gate let it
 * through. A denied call settles as an error result whose message carries the
 * gate's reason, which is what a session sees.
 */
async function call(ctx: Context, name: string, args: Record<string, unknown>, agent?: Agent) {
  const result = await executeToolFixture(ctx, {
    signal: new AbortController().signal,
    callId: brandString<ToolCallId>(`gate-${callSeq++}`),
    name,
    arguments: args,
    ...agent === undefined ? {} : { agent },
  })
  return { isError: result.isError, text: JSON.stringify(result.content), result }
}

/** Mount the domain service, the ledger, the tool pipeline, and the gate. */
async function harness(
  config: Parameters<typeof yxspecGate.apply>[1] = {},
  present: readonly string[] = [],
  files: Readonly<Record<string, string>> = {},
  stages: readonly YxspecStage[] = STAGES,
) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-yxspec-gate-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(join(root, rel, '..'), { recursive: true })
    await writeFile(join(root, rel), body, 'utf8')
  }
  for (const rel of present) {
    await mkdir(join(root, rel, '..'), { recursive: true })
    await writeFile(join(root, rel), '{}', 'utf8')
  }

  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  // The hook reads the directory a guarded call works in; one project, one directory.
  ctx.provide('workingDirectory', { get: () => root } as never)
  await ctx.plugin(YxspecService, { workspaceRoot: root, stages: [...stages] })
  const ledgerFiber = await ctx.plugin(YxspecArtifactLedger)
  cleanups.push(() => ledgerFiber.dispose())
  ctx.tools.register(probe)
  ctx.tools.register(write)
  const fiber = await ctx.plugin(yxspecGate, config)
  cleanups.push(() => fiber.dispose())
  return { ctx, root }
}

/** The document the conformance check reads, and the sidecar that describes it. */
const DOC = 'project/specs/sw-srs/sw-srs-a.md'
const SIDECAR = 'project/specs/sw-srs/sw-srs-a.meta.json'

/** A stage whose one step builds on a document that realizes an information item. */
const DOCUMENTED: YxspecStage[] = [{
  id: 'swe-analysis',
  title: '软件需求分析',
  aspice: 'SWE.1',
  group: 'requirements',
  steps: [{
    id: 'merge', cell: '07-merge.md', title: '需求合并编号', frozen: false,
    consumes: [{ item: '软件需求规格书', path: DOC }],
    produces: [],
  }],
}]

/** The metadata the standard's own example carries, minus whatever a case removes. */
function sidecar(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    doc_id: 'SWE1-SRS-001', doc_name: '软件需求规格书', process: 'SWE.1', info_item: '17-00',
    version: '1.2', status: 'baselined', owner: '软件需求工程师', reviewers: ['系统架构师'],
    approved_by: '项目经理', upstream: [], downstream: [], baseline_date: '2027-01-15',
    ...overrides,
  })
}

describe('document conformance', () => {
  /** Mount the documented stage and put one agent on its only step. */
  async function onTheStep(files: Readonly<Record<string, string>>) {
    const { ctx } = await harness({}, [DOC], files, DOCUMENTED)
    const who = fakeAgent()
    ctx.yxspec.setActiveStep(who, 'swe-analysis', 'merge')
    return { ctx, who }
  }

  it('denies a step whose document departs from the standard', async () => {
    const { ctx, who } = await onTheStep({
      [SIDECAR]: sidecar({ status: 'signed', owner: undefined }),
    })
    const { isError, text } = await call(ctx, 'probe', { file_path: DOC }, who)
    expect(isError).toBe(true)
    expect(text).toContain('status')
    expect(text).toContain('owner')
  })

  it('lets the step through once the metadata conforms', async () => {
    const { ctx, who } = await onTheStep({ [SIDECAR]: sidecar() })
    expect((await call(ctx, 'probe', { file_path: DOC }, who)).isError).toBe(false)
  })

  it('leaves an adopted document alone, because keeping one is a migration', async () => {
    const { ctx, who } = await onTheStep({
      'yxspec.json': JSON.stringify({
        mode: 'brownfield',
        adopted: [{ item: '软件需求规格书', path: DOC }],
      }),
      [SIDECAR]: sidecar({ status: 'signed' }),
    })
    expect((await call(ctx, 'probe', { file_path: DOC }, who)).isError).toBe(false)
  })

  it('denies a sidecar that is not JSON', async () => {
    const { ctx, who } = await onTheStep({ [SIDECAR]: 'not json' })
    const { isError, text } = await call(ctx, 'probe', { file_path: DOC }, who)
    expect(isError).toBe(true)
    expect(text).toContain('metadata')
  })

  it('passes a document the flow has written no sidecar for', async () => {
    // Whether the document is there at all is the input gate's question; a sidecar the
    // flow never claimed to write would refuse every step of a project without the
    // metadata convention.
    const { ctx, who } = await onTheStep({})
    expect((await call(ctx, 'probe', { file_path: DOC }, who)).isError).toBe(false)
  })
})

describe('frozen-artifact protection', () => {
  it('reads the project the calling agent works in, not the deployment root', async () => {
    // A deployment serves many projects. Its own root is not the agent's, and the agent's
    // project keeps its tree under `YX_Docs`, which is where the model's paths — and its
    // frozen artifacts — are relative to. An absolute target under that tree is the case
    // that tells the two apart: the gate can only place it against the root it resolved.
    const deployment = await mkdtemp(join(tmpdir(), 'dsh-yxspec-gate-deploy-'))
    cleanups.push(() => rm(deployment, { recursive: true, force: true }))
    const project = await mkdtemp(join(tmpdir(), 'dsh-yxspec-gate-project-'))
    cleanups.push(() => rm(project, { recursive: true, force: true }))
    const tree = join(project, 'YX_Docs')
    await mkdir(tree, { recursive: true })
    await writeFile(join(tree, 'yxspec.json'), '{}', 'utf8')

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    // A Session works below the root it was registered at as readily as at it, so the directory
    // the gate reads is a nested one.
    const workingDirectory = join(tree, 'project', 'inputs')
    ctx.provide('workingDirectory', { get: () => workingDirectory } as never)
    ctx.provide('workspaceRegistry', { list: () => [{ id: 'p1', roots: [project] }] } as never)
    await ctx.plugin(YxspecService, { workspaceRoot: deployment, stages: STAGES })
    const ledgerFiber = await ctx.plugin(YxspecArtifactLedger)
    cleanups.push(() => ledgerFiber.dispose())
    const projects = await ctx.plugin(YxspecProjects)
    cleanups.push(() => projects.dispose())
    ctx.tools.register(write)
    const fiber = await ctx.plugin(yxspecGate, {})
    cleanups.push(() => fiber.dispose())

    // The stage model travels from the deployment into the project's own services, so the
    // frozen check fires there even though the project's file declares no model.
    const agent = fakeAgent()
    const target = join(tree, FROZEN)
    const denied = await call(ctx, 'write', { file_path: target }, agent)
    expect(denied.isError).toBe(true)
    expect(denied.text).toContain('产物已冻结')
    // The same call with no agent reads the deployment's root, which cannot place that path
    // under itself — so it is judged by its written spelling and is not the frozen entry.
    expect((await call(ctx, 'write', { file_path: target })).isError).toBe(false)
    // The model the project's services enforce is the deployment's, not the built-in default:
    // a deployment that configured its own stages keeps them for every project it serves.
    const services = await ctx.yxspecProjects.forDirectory(workingDirectory)
    expect(services?.domain.stages()).toEqual(STAGES)
  })

  it('falls back to the deployment for a directory no declared project owns', async () => {
    // A Session can work outside every registered project — a scratch directory, another
    // checkout. It then has no project of its own, and the deployment's own pair is what
    // answers, which is what a single-project deployment relies on.
    const root = await mkdtemp(join(tmpdir(), 'dsh-yxspec-gate-unowned-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const elsewhere = await mkdtemp(join(tmpdir(), 'dsh-yxspec-gate-elsewhere-'))
    cleanups.push(() => rm(elsewhere, { recursive: true, force: true }))
    const sibling = await mkdtemp(join(tmpdir(), 'dsh-yxspec-gate-unowned-sib-'))
    cleanups.push(() => rm(sibling, { recursive: true, force: true }))

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    ctx.provide('workspaceRegistry', { list: () => [{ id: 'p1', roots: [sibling] }] } as never)
    await ctx.plugin(YxspecService, { workspaceRoot: root, stages: STAGES })
    const ledgerFiber = await ctx.plugin(YxspecArtifactLedger)
    cleanups.push(() => ledgerFiber.dispose())
    const projects = await ctx.plugin(YxspecProjects)
    cleanups.push(() => projects.dispose())

    expect(await ctx.yxspecProjects.forDirectory(elsewhere)).toBeUndefined()
    // The unowned directory must not silently redirect the guard: the deployment's own frozen
    // set is still the one enforced.
    ctx.tools.register(write)
    ctx.provide('workingDirectory', { get: () => elsewhere } as never)
    const fiber = await ctx.plugin(yxspecGate, {})
    cleanups.push(() => fiber.dispose())
    expect((await call(ctx, 'write', { file_path: FROZEN }, fakeAgent())).isError).toBe(true)
  })

  it('denies a write whose target is a frozen step output', async () => {
    const { ctx } = await harness()
    const { isError, text } = await call(ctx, 'write', { file_path: FROZEN })
    expect(isError).toBe(true)
    expect(text).toContain('产物已冻结')
    // The reason names the escape hatch rather than only the refusal.
    expect(text).toContain('CR')
  })

  it('denies an absolute path that resolves onto the frozen output', async () => {
    const { ctx, root } = await harness()
    expect((await call(ctx, 'write', { path: join(root, FROZEN) })).isError).toBe(true)
  })

  it('checks every argument name a writer may use', async () => {
    const { ctx } = await harness()
    for (const key of ['file_path', 'path', 'filePath', 'target']) {
      expect((await call(ctx, 'write', { [key]: FROZEN })).isError, `argument ${key}`).toBe(true)
    }
  })

  it('allows a write to a path no frozen step owns', async () => {
    const { ctx } = await harness()
    const { isError, result } = await call(ctx, 'write', { file_path: 'src/other.c' })
    expect(isError).toBe(false)
    expect(result.value).toBe('ran')
  })

  it('ignores a tool outside the configured write family', async () => {
    const { ctx } = await harness()
    // `probe` names a frozen path but is not a writer, so the check must not
    // fire; a gate that denied reads would stop the flow dead.
    expect((await call(ctx, 'probe', { file_path: FROZEN })).isError).toBe(false)
  })

  it('honours a deployment-supplied write-tool list', async () => {
    const { ctx } = await harness({ writeTools: ['probe'] })
    expect((await call(ctx, 'probe', { file_path: FROZEN })).isError).toBe(true)
    // The built-in family is replaced, not extended.
    expect((await call(ctx, 'write', { file_path: FROZEN })).isError).toBe(false)
  })

  it('ignores arguments that are absent, empty, or not paths', async () => {
    const { ctx } = await harness()
    for (const args of [{}, { file_path: '' }]) {
      expect((await call(ctx, 'write', args)).isError, JSON.stringify(args)).toBe(false)
    }
  })

  it('treats a target that resolves to the workspace root itself as empty', async () => {
    const { ctx } = await harness()
    // `relativize` answers '' for the root, which matches no frozen entry, so a
    // writer pointed at the root is allowed rather than denied.
    expect((await call(ctx, 'write', { file_path: '.' })).isError).toBe(false)
  })

  it('compares a target outside the workspace by its written spelling', async () => {
    // A target that resolves outside the root is normalized but not rewritten,
    // because the gate can only judge paths it can place under the root. A
    // relative escape therefore matches only a frozen entry spelled the same
    // way, which is what keeps this branch from denying unrelated writes.
    const { ctx } = await harness()
    const { isError } = await call(ctx, 'write', { file_path: '../outside.json' })
    expect(isError).toBe(false)
  })

  it('denies a frozen output spelled with Windows separators', async () => {
    const { ctx } = await harness()
    // The frozen set is normalized to POSIX, so an incoming spelling that only
    // differs by separator must still match rather than slip through.
    expect((await call(ctx, 'write', { file_path: FROZEN.replace(/\//g, '\\') })).isError).toBe(true)
  })
})

describe('input gate', () => {
  it('denies a call while the active step declares inputs that never landed', async () => {
    const { ctx } = await harness()
    const agent = fakeAgent()
    ctx.yxspec.setActiveStep(agent, 'swe-arch', 'docgen')
    const { isError, text } = await call(ctx, 'probe', {}, agent)
    expect(isError).toBe(true)
    expect(text).toContain(INPUT)
  })

  it('allows the same call once those inputs have landed', async () => {
    const { ctx } = await harness({}, [INPUT])
    const agent = fakeAgent()
    ctx.yxspec.setActiveStep(agent, 'swe-arch', 'docgen')
    expect((await call(ctx, 'probe', {}, agent)).isError).toBe(false)
  })

  it('exempts a call from an agent with no active step', async () => {
    const { ctx } = await harness()
    expect((await call(ctx, 'probe', {}, fakeAgent())).isError).toBe(false)
    // A call carrying no agent at all is likewise ungated.
    expect((await call(ctx, 'probe', {})).isError).toBe(false)
  })

  it('reports every missing input, not merely the first', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-yxspec-gate-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    // The hook reads the directory a guarded call works in; one project, one directory.
    ctx.provide('workingDirectory', { get: () => root } as never)
    await ctx.plugin(YxspecService, {
      workspaceRoot: root,
      stages: [{
        ...STAGES[0]!,
        steps: [{
          id: 'docgen', cell: '05.md', title: '架构文档生成', frozen: false,
          consumes: [
            { path: INPUT },
            { path: 'project/inputs/second.json' },
          ],
          produces: [],
        }],
      }],
    })
    const ledgerFiber = await ctx.plugin(YxspecArtifactLedger)
    cleanups.push(() => ledgerFiber.dispose())
    ctx.tools.register(probe)
    const fiber = await ctx.plugin(yxspecGate, {})
    cleanups.push(() => fiber.dispose())

    const agent = fakeAgent()
    ctx.yxspec.setActiveStep(agent, 'swe-arch', 'docgen')
    const { text } = await call(ctx, 'probe', {}, agent)
    expect(text).toContain(INPUT)
    expect(text).toContain('second.json')
  })
})

describe('gate scripts', () => {
  it('does not run a declared gate script unless the deployment enables it', async () => {
    const { ctx } = await harness({}, [FROZEN])
    const agent = fakeAgent()
    ctx.yxspec.setActiveStep(agent, 'swe-arch', 'freeze')
    // The script path does not exist; were it invoked, the spawn would fail and
    // the gate would deny. A pass proves the script was never run.
    expect((await call(ctx, 'probe', {}, agent)).isError).toBe(false)
  })

  it('denies when an enabled gate script exits nonzero', async () => {
    const { ctx } = await harness({ runGateScripts: true }, [FROZEN])
    const agent = fakeAgent()
    ctx.yxspec.setActiveStep(agent, 'swe-arch', 'freeze')
    const { isError, text } = await call(ctx, 'probe', {}, agent)
    expect(isError).toBe(true)
    // The script is absent, so the spawn fails and the gate reports rc=127.
    expect(text).toContain('gate.py')
  })

  it('lets a step with no gate script through once its inputs landed', async () => {
    const { ctx } = await harness({ runGateScripts: true }, [INPUT])
    const agent = fakeAgent()
    ctx.yxspec.setActiveStep(agent, 'swe-arch', 'docgen')
    expect((await call(ctx, 'probe', {}, agent)).isError).toBe(false)
  })

  it('denies when an enabled gate script exits nonzero rather than timing out', async () => {
    // A present script that exits 3 is the ordinary failure; the absent-script
    // case above covers the spawn error, so both `rc` routes are exercised.
    const root = await mkdtemp(join(tmpdir(), 'dsh-yxspec-gate-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    await mkdir(join(root, 'project', 'inputs', 'extracted', 'swe-arch'), { recursive: true })
    await writeFile(join(root, FROZEN), '{}', 'utf8')
    await mkdir(join(root, 'scripts'), { recursive: true })
    // Python may be absent on a Windows runner; the script exits nonzero either
    // way, which is the route under test.
    await writeFile(join(root, 'scripts', 'gate.py'), 'import sys\nsys.exit(3)\n', 'utf8')

    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    // The hook reads the directory a guarded call works in; one project, one directory.
    ctx.provide('workingDirectory', { get: () => root } as never)
    await ctx.plugin(YxspecService, { workspaceRoot: root, stages: STAGES })
    const ledgerFiber = await ctx.plugin(YxspecArtifactLedger)
    cleanups.push(() => ledgerFiber.dispose())
    ctx.tools.register(probe)
    const fiber = await ctx.plugin(yxspecGate, { runGateScripts: true })
    cleanups.push(() => fiber.dispose())

    const agent = fakeAgent()
    ctx.yxspec.setActiveStep(agent, 'swe-arch', 'freeze')
    const { isError, text } = await call(ctx, 'probe', {}, agent)
    expect(isError).toBe(true)
    expect(text).toContain('gate.py')
  })
})

describe('plugin wiring', () => {
  it('declares the seams its hook reads', () => {
    expect(yxspecGate.inject).toEqual(['tools', 'yxspec', 'yxspecArtifacts', 'workingDirectory'])
    expect(yxspecGate.name).toBe('yxspec-gate')
  })

  it('defaults the write family and the script flag through its schema', async () => {
    // The schema defaults are what keep the `??` reads at the hook honest: a
    // bare `z.array` resolves to `[]` and would silently disable the check, and
    // the two remaining fallbacks cover a deployment that configured neither.
    const { ctx } = await harness()
    expect(yxspecGate.Config).toBeDefined()
    expect((await call(ctx, 'write', { file_path: FROZEN })).isError).toBe(true)
    // `runGateScripts` and `gateTimeoutMs` both fall back: with no script route
    // enabled, an active step is decided by its input contract alone — and this
    // step's input never landed, so the input gate is what denies.
    const agent = fakeAgent()
    ctx.yxspec.setActiveStep(agent, 'swe-arch', 'freeze')
    const { isError, text } = await call(ctx, 'probe', {}, agent)
    expect(isError).toBe(true)
    expect(text).toContain(FROZEN)
  })

  it('falls back to its own defaults when called without a resolved config', async () => {
    // `apply` is exported, so a host may invoke it directly with no schemastery
    // pass behind it. Every `??` therefore has to carry a real default rather
    // than relying on the schema: this drives that path with `apply(ctx)`.
    const root = await mkdtemp(join(tmpdir(), 'dsh-yxspec-gate-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    // The hook reads the directory a guarded call works in; one project, one directory.
    ctx.provide('workingDirectory', { get: () => root } as never)
    await ctx.plugin(YxspecService, { workspaceRoot: root, stages: STAGES })
    const ledgerFiber = await ctx.plugin(YxspecArtifactLedger)
    cleanups.push(() => ledgerFiber.dispose())
    ctx.tools.register(write)
    yxspecGate.apply(ctx)

    // The built-in write family and the 30s budget are the values in force.
    expect((await call(ctx, 'write', { file_path: FROZEN })).isError).toBe(true)
  })
})
