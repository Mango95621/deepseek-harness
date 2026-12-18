/**
 * The architecture gate: which dependency a written build script or source file may carry,
 * and the stop that lets an operator allow one that the standard refuses.
 *
 * These specs drive a real tool pipeline rather than the hook in isolation, as the sibling
 * gate's do: the plugin's own contribution is a `tools/pre-execute` listener, so mounting it
 * beside a real registry and executing a call is the only way to observe the decision the
 * way a session does. Two of the checks read the filesystem, so the workspace is real too.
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
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as archGate from '../src/index.ts'
import type { ArchLayer, ArchProfile } from '../src/index.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  cleanups.length = 0
})

/**
 * A车机 application standard: business apps on top, then the service centre, the shared
 * library, and the SDK the three of them build on.
 */
const APP_LAYERS: ArchLayer[] = [
  { name: 'app', rank: 1, paths: ['YX_LauncherApp', 'YX_SystemUIApp'] },
  { name: 'workcenter', rank: 2, paths: ['YX_WorkCenter'] },
  { name: 'common', rank: 3, paths: ['YX_CommonLib'] },
  { name: 'sdk', rank: 4, paths: ['YX_SDK'] },
]

/** A coprocessor standard whose bottom layer is nested inside the one above it. */
const MCU_LAYERS: ArchLayer[] = [
  { name: 'app', rank: 1, paths: ['source/app'] },
  { name: 'dal', rank: 2, paths: ['source/dal'] },
  { name: 'hal', rank: 3, paths: ['source/hal'] },
  { name: 'aclib', rank: 4, paths: ['source/hal/aclib'] },
]

/**
 * One standard, recognized by the markers a case creates in the workspace.
 * @param markers - workspace-relative paths that identify the project.
 * @param layers - the layers to enforce.
 * @param id - the profile's id, as a denial names it.
 * @returns the profile.
 */
function profileWith(markers: readonly string[], layers: readonly ArchLayer[], id = 'test-arch'): ArchProfile {
  return { id, detect: { markers: [...markers] }, layers: [...layers] }
}

/** The markers the application-matrix cases create: its common layer stands in the tree. */
const APP_MARKERS = ['YX_CommonLib']

/** The markers the MCU cases create: the architecture's own source directories. */
const MCU_MARKERS = ['source/app', 'source/dal', 'source/hal']

/** A writer whose call carries one file and its new text. */
const write = defineTool({
  name: 'write',
  description: 'write',
  parameters: { file_path: { type: 'string' }, path: { type: 'string' }, content: { type: 'string' } },
  output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
  async execute() {
    return 'ran'
  },
})

/** A writer that edits several files in one call, each entry naming its own path. */
const batch = defineTool({
  name: 'multi_edit',
  description: 'multi_edit',
  parameters: { edits: { type: 'array' }, content: { type: 'string' } },
  output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
  async execute() {
    return 'ran'
  },
})

/** A reader: it names a path but writes nothing, so no dependency can start with it. */
const reader = defineTool({
  name: 'read',
  description: 'read',
  parameters: { file_path: { type: 'string' } },
  output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
  async execute() {
    return 'ran'
  },
})

/** A deployment's own writer, which only the configuration knows how to gate. */
const custom = defineTool({
  name: 'custom_write',
  description: 'custom_write',
  parameters: { file_path: { type: 'string' }, content: { type: 'string' } },
  output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
  async execute() {
    return 'ran'
  },
})

let callSeq = 0
/** Distinct identities, so no per-agent state carries across cases. */
let agentSeq = 0

/**
 * An Agent as the pipeline hands one to a tool call. The gate reads only the identity, which
 * is where its per-agent grants hang, so a real one is built from its id.
 * @returns a fresh Agent identity.
 */
function fakeAgent(): Agent {
  return { id: brandString<Agent['id']>(`arch-agent-${agentSeq++}`) } as Agent
}

/**
 * Execute one tool through the real pipeline and report the decision the gate reached. A
 * denied call settles as an error result whose message carries the gate's reason, which is
 * what a session sees.
 * @param ctx - the mounted deployment.
 * @param name - the tool to call.
 * @param args - the call's arguments.
 * @param agent - the calling agent, when the case needs one.
 * @returns whether the call failed, and its rendered content.
 */
async function call(ctx: Context, name: string, args: Record<string, unknown>, agent?: Agent) {
  const result = await executeToolFixture(ctx, {
    signal: new AbortController().signal,
    callId: brandString<ToolCallId>(`arch-${callSeq++}`),
    name,
    arguments: args,
    ...agent === undefined ? {} : { agent },
  })
  return { isError: result.isError === true, text: JSON.stringify(result.content) }
}

/**
 * Mount the tool pipeline, a real working directory, the approval seam, and the gate.
 *
 * `build` receives the workspace root so a case can declare profiles over it, and `answer`
 * scripts the approval seam: `'none'` composes no approval service at all, so the degraded
 * path is reachable beside the refused and granted ones. `seen` collects the questions the
 * hook put to the seam.
 * @param build - the configuration to mount, as a function of the workspace root.
 * @param files - files to create before mounting, keyed by workspace-relative path.
 * @param answer - what the approval seam answers, or `'none'` for no seam at all.
 * @param cwd - the directory the Session reports, a function of the workspace root: a case
 *   that works in a subdirectory of its project states that directory here.
 * @returns the mounted context, the root, and the questions the seam was asked.
 */
async function harness(
  build: (root: string) => Parameters<typeof archGate.apply>[1],
  files: Readonly<Record<string, string>> = {},
  answer: ApprovalOutcome | 'none' = 'rejected',
  cwd: (root: string) => string = root => root,
) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-yxspec-arch-gate-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(join(root, rel, '..'), { recursive: true })
    await writeFile(join(root, rel), body, 'utf8')
  }
  const config = build(root) ?? {}
  // A standard is recognized by the markers its project holds, so the workspace is made to
  // hold them: a case then states the tree it means, not the path on this machine.
  for (const profile of config.profiles ?? []) {
    for (const marker of profile.detect.markers) {
      await mkdir(join(root, marker), { recursive: true })
    }
  }

  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const seen: { reason?: string; displayReason?: { en: string } }[] = []
  if (answer !== 'none') {
    ctx.provide('approval', {
      request: async (request: { reason?: string; displayReason?: { en: string } }) => {
        seen.push(request)
        return answer
      },
    } as never)
  }
  // The hook reads the directory a guarded call works in; one workspace, one directory.
  const directory = cwd(root)
  await mkdir(directory, { recursive: true })
  ctx.provide('workingDirectory', { get: () => directory } as never)
  ctx.tools.register(write)
  ctx.tools.register(batch)
  ctx.tools.register(reader)
  ctx.tools.register(custom)
  const fiber = await ctx.plugin(archGate, config)
  cleanups.push(() => fiber.dispose())
  return { ctx, root, seen }
}

/** The application standard mounted over a fresh workspace. */
function appHarness(
  files: Readonly<Record<string, string>> = {},
  answer: ApprovalOutcome | 'none' = 'rejected',
) {
  return harness(() => ({ profiles: [profileWith(APP_MARKERS, APP_LAYERS)] }), files, answer)
}

/** One build script carrying the references a case is about. */
function buildScript(...references: readonly string[]): string {
  return `dependencies {\n${references.map(reference => `  implementation(${reference})`).join('\n')}\n}\n`
}

describe('the architecture gate', () => {
  it('lets a dependency onto a lower layer through', async () => {
    const { ctx } = await appHarness()
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'YX_LauncherApp/build.gradle.kts',
      content: buildScript('project(":YX_SDK:core")'),
    }, agent)
    expect(result.isError).toBe(false)
  })

  it('denies a dependency onto a higher layer', async () => {
    const { ctx } = await appHarness()
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'YX_CommonLib/build.gradle.kts',
      content: buildScript('project(":YX_LauncherApp")'),
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('架构分层拦截（test-arch）')
    expect(result.text).toContain('YX_CommonLib/build.gradle.kts（层 common#3）')
    expect(result.text).toContain('app#1 层的 :YX_LauncherApp')
  })

  it('resolves a type-safe accessor the same way it resolves a path', async () => {
    const { ctx } = await appHarness()
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'YX_SDK/build.gradle.kts',
      content: buildScript('api(projects.yxcommonlib)'),
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('common#3 层的 projects.yxcommonlib')
  })

  it('reports only the reference that runs upward', async () => {
    const { ctx } = await appHarness()
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'YX_WorkCenter/build.gradle.kts',
      content: buildScript('project(":YX_SDK:core")', 'project(":YX_LauncherApp")'),
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain(':YX_LauncherApp')
    expect(result.text).not.toContain(':YX_SDK:core')
  })

  it('leaves a reference that names no declared layer alone', async () => {
    const { ctx } = await appHarness()
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'YX_CommonLib/build.gradle.kts',
      content: buildScript('project(":build-logic:convention")'),
    }, agent)
    expect(result.isError).toBe(false)
  })

  it('denies an include of a header only an upper layer holds', async () => {
    const { ctx } = await harness(
      () => ({ profiles: [profileWith(MCU_MARKERS, MCU_LAYERS)] }),
      { 'source/app/include/app_main.h': '#pragma once\n', 'source/app/other.c': 'int one;\n' },
    )
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'source/hal/gpio.c',
      content: '#include "app_main.h"\n',
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('source/hal/gpio.c（层 hal#3）')
    expect(result.text).toContain('app#1 层的 app_main.h（source/app/include/app_main.h）')
  })

  it('reads a header name out of a quoted path', async () => {
    const { ctx } = await harness(
      () => ({ profiles: [profileWith(MCU_MARKERS, MCU_LAYERS)] }),
      { 'source/app/sub/hal.h': '#pragma once\n' },
    )
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'source/dal/gpio.c',
      content: '#include "sub/hal.h"\n',
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('sub/hal.h（source/app/sub/hal.h）')
  })

  it('lets an include of a header its own layer holds through', async () => {
    const { ctx } = await harness(
      () => ({ profiles: [profileWith(MCU_MARKERS, MCU_LAYERS)] }),
      { 'source/hal/include/hal_io.h': '#pragma once\n' },
    )
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'source/hal/gpio.c',
      content: '#include "hal_io.h"\n',
    }, agent)
    expect(result.isError).toBe(false)
  })

  it('lets an include no layer holds through', async () => {
    const { ctx } = await harness(() => ({ profiles: [profileWith(MCU_MARKERS, MCU_LAYERS)] }))
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'source/dal/gpio.c',
      content: '#include "nowhere.h"\n',
    }, agent)
    expect(result.isError).toBe(false)
  })

  it('leaves a directive that names no header alone', async () => {
    const { ctx } = await harness(() => ({ profiles: [profileWith(MCU_MARKERS, MCU_LAYERS)] }))
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'source/dal/gpio.c',
      content: '#include "include/"\n',
    }, agent)
    expect(result.isError).toBe(false)
  })

  it('reads a layer directory the checkout does not hold as holding no header', async () => {
    // The marker is the directory that stays, so the standard is still recognized and the
    // absent layer is the one the walk has to answer for.
    const { ctx, root } = await harness(() => ({
      profiles: [profileWith(['source/dal'], [
        { name: 'app', rank: 1, paths: ['source/app'] },
        { name: 'dal', rank: 2, paths: ['source/dal'] },
      ])],
    }))
    await rm(join(root, 'source/app'), { recursive: true, force: true })
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'source/dal/gpio.c',
      content: '#include "gone.h"\n',
    }, agent)
    // The header lived in that directory, so a checkout without it holds none: the walk
    // answers rather than fails, which is the posture a standard takes toward a directory
    // some checkouts of the project have and others do not.
    expect(result.isError).toBe(false)
  })

  it('denies an include whose resolution ran out of budget', async () => {
    const { ctx } = await harness(
      () => ({ profiles: [profileWith(MCU_MARKERS, MCU_LAYERS)], indexEntryBudget: 1 }),
      { 'source/app/a.h': '#pragma once\n', 'source/app/b.h': '#pragma once\n' },
    )
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'source/dal/gpio.c',
      content: '#include "never-reached.h"\n',
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('该依赖未能判定，按不通过处理')
  })

  it('reads the text a batch writer holds per entry', async () => {
    const { ctx } = await appHarness()
    const agent = fakeAgent()
    const result = await call(ctx, 'multi_edit', {
      edits: [
        { file_path: 'YX_LauncherApp/build.gradle.kts', new_string: buildScript('project(":YX_SDK:core")') },
        { file_path: 'YX_CommonLib/build.gradle.kts', new_string: buildScript('project(":YX_LauncherApp")') },
      ],
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('YX_CommonLib/build.gradle.kts')
  })

  it('keeps the deepest declared directory when a shallower one also holds the file', async () => {
    const { ctx } = await harness(() => ({
      profiles: [profileWith(['source/app'], [
        { name: 'inner', rank: 1, paths: ['source/app'] },
        { name: 'outer', rank: 2, paths: ['source'] },
        { name: 'scope', rank: 3, paths: [''] },
      ])],
    }))
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'source/app/app_main.c',
      content: '#include "app_main.h"\n',
    }, agent)
    expect(result.isError).toBe(false)
  })

  it('keeps the deepest declared directory a project reference names', async () => {
    const { ctx } = await harness(() => ({
      profiles: [profileWith(['YX_CommonLib'], [
        { name: 'core', rank: 1, paths: ['YX_SDK/core'] },
        { name: 'sdk', rank: 4, paths: ['YX_SDK'] },
        { name: 'common', rank: 3, paths: ['YX_CommonLib'] },
      ])],
    }))
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'YX_CommonLib/build.gradle.kts',
      content: buildScript('project(":YX_SDK:core")', 'project(":YX_SDK")'),
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('core#1 层的 :YX_SDK:core')
    // The shorter reference names the layer the written file already builds on, so only the
    // nested one is reported.
    expect(result.text).not.toContain('sdk#4')
  })

  it('passes over a layer declared over the whole root when a reference names it', async () => {
    const { ctx } = await harness(() => ({
      profiles: [profileWith(['YX_CommonLib'], [
        { name: 'scope', rank: 1, paths: [''] },
        { name: 'common', rank: 3, paths: ['YX_CommonLib'] },
      ])],
    }))
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'YX_CommonLib/build.gradle.kts',
      content: buildScript('project(":YX_LauncherApp")'),
    }, agent)
    expect(result.isError).toBe(false)
  })

  it('reads the text a batch writer holds beside its entries', async () => {
    const { ctx } = await appHarness()
    const agent = fakeAgent()
    const result = await call(ctx, 'multi_edit', {
      content: 'dependencies {\n  implementation(project(":YX_LauncherApp"))\n}\n',
      edits: [{ file_path: 'YX_CommonLib/build.gradle.kts' }],
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain(':YX_LauncherApp')
  })

  it('passes over a batch entry that carries no text', async () => {
    const { ctx } = await appHarness()
    const agent = fakeAgent()
    const result = await call(ctx, 'multi_edit', {
      edits: [
        { file_path: 'YX_CommonLib/build.gradle.kts', new_string: buildScript('project(":YX_LauncherApp")') },
        'notes.txt',
      ],
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain(':YX_LauncherApp')
  })

  it('lets a write outside every profile root through', async () => {
    const { ctx, root } = await appHarness()
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: join(root, '..', 'YX_CommonLib', 'build.gradle.kts'),
      content: buildScript('project(":YX_LauncherApp")'),
    }, agent)
    expect(result.isError).toBe(false)
  })

  it('lets a write onto the profile root itself through', async () => {
    const { ctx } = await appHarness()
    const agent = fakeAgent()
    const result = await call(ctx, 'write', { file_path: '.', content: buildScript('project(":YX_LauncherApp")') }, agent)
    expect(result.isError).toBe(false)
  })

  it('lets a file no layer declares through', async () => {
    const { ctx } = await appHarness()
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'docs/build.gradle.kts',
      content: buildScript('project(":YX_LauncherApp")'),
    }, agent)
    expect(result.isError).toBe(false)
  })

  it('lets a file whose kind carries no dependency through', async () => {
    const { ctx } = await appHarness()
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'YX_CommonLib/README.md',
      content: buildScript('project(":YX_LauncherApp")'),
    }, agent)
    expect(result.isError).toBe(false)
  })

  it('lets a write into the uppermost layer through without reading a layer', async () => {
    const { ctx } = await harness(
      () => ({ profiles: [profileWith(MCU_MARKERS, MCU_LAYERS)] }),
      { 'source/app/include/app_main.h': '#pragma once\n' },
    )
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'source/app/app_main.c',
      content: '#include "app_main.h"\n',
    }, agent)
    expect(result.isError).toBe(false)
  })

  it('lets a call whose tool writes nothing through', async () => {
    const { ctx } = await appHarness()
    const agent = fakeAgent()
    const result = await call(ctx, 'read', {
      file_path: 'YX_CommonLib/build.gradle.kts',
      content: buildScript('project(":YX_LauncherApp")'),
    }, agent)
    expect(result.isError).toBe(false)
  })

  it('lets a call with no agent through', async () => {
    const { ctx } = await appHarness()
    const result = await call(ctx, 'write', {
      file_path: 'YX_CommonLib/build.gradle.kts',
      content: buildScript('project(":YX_LauncherApp")'),
    })
    expect(result.isError).toBe(false)
  })

  it('gates the writer a deployment names', async () => {
    const { ctx } = await harness(() => ({
      profiles: [profileWith(APP_MARKERS, APP_LAYERS)],
      writeTools: ['custom_write'],
    }))
    const agent = fakeAgent()
    const result = await call(ctx, 'custom_write', {
      file_path: 'YX_CommonLib/build.gradle.kts',
      content: buildScript('project(":YX_LauncherApp")'),
    }, agent)
    expect(result.isError).toBe(true)
  })

  it('leaves a tree no standard recognizes alone', async () => {
    // The markers are what decides: this workspace holds none of them, so no shipped standard
    // reaches it and the write passes.
    const { ctx } = await harness(() => ({}))
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'YX_CommonLib/build.gradle.kts',
      content: buildScript('project(":YX_LauncherApp")'),
    }, agent)
    expect(result.isError).toBe(false)
  })

  it('recognizes the project from a subdirectory of it', async () => {
    // A Session may work deep inside its project, so the standard is recognized at the
    // nearest ancestor holding its markers, not only at the directory the Session reports.
    const { ctx } = await harness(
      () => ({ profiles: [profileWith(APP_MARKERS, APP_LAYERS)] }),
      {},
      'rejected',
      root => join(root, 'YX_CommonLib', 'src', 'main'),
    )
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'build.gradle.kts',
      content: buildScript('project(":YX_LauncherApp")'),
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('YX_CommonLib/src/main/build.gradle.kts')
    expect(result.text).toContain('common#3')
  })

  it('takes the first standard declared when two recognize the same tree', async () => {
    const { ctx } = await harness(() => ({
      profiles: [
        profileWith(APP_MARKERS, [
          { name: 'other', rank: 1, paths: ['YX_LauncherApp'] },
          { name: 'common', rank: 3, paths: ['YX_CommonLib'] },
        ], 'first'),
        profileWith(APP_MARKERS, APP_LAYERS, 'second'),
      ],
    }))
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'YX_CommonLib/build.gradle.kts',
      content: buildScript('project(":YX_LauncherApp")'),
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('架构分层拦截（first）')
    expect(result.text).not.toContain('second')
  })
})

describe('a deployment that hands the hook no resolved config', () => {
  it('falls back to its own defaults when called without a resolved config', async () => {
    // `apply` is exported, so a host may invoke it directly with no schemastery pass behind
    // it. Every `??` therefore has to carry a real default rather than relying on the schema.
    const root = await mkdtemp(join(tmpdir(), 'dsh-yxspec-arch-gate-raw-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    ctx.provide('workingDirectory', { get: () => root } as never)
    ctx.tools.register(write)
    archGate.apply(ctx)

    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'YX_CommonLib/build.gradle.kts',
      content: buildScript('project(":YX_LauncherApp")'),
    }, agent)
    // The built-in write family is the value in force, and no profile means nothing to judge.
    expect(result.isError).toBe(false)
  })
})

describe('the operator answer', () => {
  it('lets a granted dependency through and stops asking for it', async () => {
    const { ctx, seen } = await appHarness({}, 'allowed-once')
    const agent = fakeAgent()
    const args = {
      file_path: 'YX_CommonLib/build.gradle.kts',
      content: buildScript('project(":YX_LauncherApp")'),
    }
    expect((await call(ctx, 'write', args, agent)).isError).toBe(false)
    expect(seen).toHaveLength(1)
    expect((await call(ctx, 'write', args, agent)).isError).toBe(false)
    expect(seen).toHaveLength(1)
    expect((await call(ctx, 'write', {
      file_path: 'YX_WorkCenter/build.gradle.kts',
      content: buildScript('project(":YX_SystemUIApp")'),
    }, agent)).isError).toBe(false)
    expect(seen).toHaveLength(2)
  })

  it('denies when the operator refuses', async () => {
    const { ctx, seen } = await appHarness({}, 'rejected')
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'YX_CommonLib/build.gradle.kts',
      content: buildScript('project(":YX_LauncherApp")'),
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('未获人工确认（rejected）')
    expect(seen[0]?.displayReason?.en).toContain('in 1 place')
  })

  it('denies when the deployment composes no approval service', async () => {
    const { ctx } = await appHarness({}, 'none')
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'YX_CommonLib/build.gradle.kts',
      content: buildScript('project(":YX_LauncherApp")'),
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('没有可用的授权通道')
    expect(result.text).not.toContain('未获人工确认')
  })

  it('counts several dependencies in one question', async () => {
    const { ctx, seen } = await appHarness({}, 'allowed-once')
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'YX_SDK/build.gradle.kts',
      content: buildScript('project(":YX_LauncherApp")', 'project(":YX_CommonLib")'),
    }, agent)
    expect(result.isError).toBe(false)
    expect(seen[0]?.displayReason?.en).toContain('in 2 places')
    expect(seen[0]?.reason).toContain('YX_SDK/build.gradle.kts')
  })

  it('keeps one agent out of another agent" grants', async () => {
    const { ctx, seen } = await appHarness({}, 'allowed-once')
    const first = fakeAgent()
    const second = fakeAgent()
    const args = {
      file_path: 'YX_CommonLib/build.gradle.kts',
      content: buildScript('project(":YX_LauncherApp")'),
    }
    expect((await call(ctx, 'write', args, first)).isError).toBe(false)
    expect((await call(ctx, 'write', args, second)).isError).toBe(false)
    expect(seen).toHaveLength(2)
  })
})

describe('the standards this package ships', () => {
  it('governs the application matrix where its markers stand', async () => {
    // No configuration at all: the shipped standard is what decides, recognized by the tree.
    const { ctx, root } = await harness(() => ({}), {}, 'rejected')
    await mkdir(join(root, 'YX_CommonLib'), { recursive: true })
    await mkdir(join(root, 'YX_framework_libs'), { recursive: true })
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'YX_CommonLib/build.gradle.kts',
      content: buildScript('project(":YX_LauncherApp")'),
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('架构分层拦截（yx-os-app）')
    expect(result.text).toContain('common#3')
  })

  it('governs an MCU tree where the architecture\'s markers stand', async () => {
    // The architecture states its own directories, so a tree is governed wherever it sits:
    // any ancestor holding all three of them is one of its trees.
    const { ctx, root } = await harness(() => ({}), {
      'source/app/include/yx_config.h': '#pragma once\n',
    })
    for (const marker of ['source/app', 'source/dal', 'source/hal']) {
      await mkdir(join(root, marker), { recursive: true })
    }
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'source/hal/gpio.c',
      content: '#include "yx_config.h"\n',
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('架构分层拦截（yx-os-mcu）')
    expect(result.text).toContain('hal#3')
    expect(result.text).toContain('source/app/include/yx_config.h')
  })

  it('governs a second MCU tree of the same architecture at its own root', async () => {
    // The same architecture, a different tree: a Session working in the boot tree is
    // recognized at that tree's own root and judged with the same layers, so one
    // architecture is stated once for every tree that carries it.
    const { ctx, root } = await harness(
      () => ({}),
      { 'boot/source/app/include/yx_config.h': '#pragma once\n' },
      'rejected',
      root => join(root, 'boot', 'source', 'hal'),
    )
    for (const marker of ['source/app', 'source/dal', 'source/hal']) {
      await mkdir(join(root, 'boot', marker), { recursive: true })
    }
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'gpio.c',
      content: '#include "yx_config.h"\n',
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('架构分层拦截（yx-os-mcu）')
    expect(result.text).toContain('source/hal/gpio.c')
  })

  it('judges a layer the checkout does not hold like any other', async () => {
    // The AOSP tree vendors the application matrix without its SDK directory. The standard
    // declares that layer regardless, so a write there is judged like every other write.
    const { ctx, root } = await harness(() => ({}))
    await mkdir(join(root, 'YX_CommonLib'), { recursive: true })
    await mkdir(join(root, 'YX_framework_libs'), { recursive: true })
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'YX_SDK/build.gradle.kts',
      content: buildScript('project(":YX_LauncherApp")'),
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('sdk#4')
  })
})

describe('a standard that names nothing', () => {
  it('judges nothing, rather than failing the load', async () => {
    // A standard whose layers are empty owns no file, and one whose layer declares no
    // directory owns nothing under it: neither has anything to refuse, so the deployment
    // keeps running and the standard simply never matches.
    const { ctx, root } = await harness(() => ({
      profiles: [{ id: 'no-layers', detect: { markers: ['YX_CommonLib'] }, layers: [] }],
    }))
    await mkdir(join(root, 'YX_CommonLib'), { recursive: true })
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'YX_CommonLib/build.gradle.kts',
      content: buildScript('project(":YX_LauncherApp")'),
    }, agent)
    expect(result.isError).toBe(false)
  })
})

describe('the tiers a standard holds', () => {
  /** A standard whose board layer is controlled and whose SDK beneath it is replaced whole. */
  const TIERED: ArchLayer[] = [
    { name: 'app', rank: 1, paths: ['source/app'] },
    { name: 'board', rank: 2, paths: ['source/board'], freeze: 'review' },
    { name: 'sdk', rank: 3, paths: ['source/sdk'], freeze: 'closed' },
  ]

  it('stops a write into a controlled tier, naming it', async () => {
    const { ctx } = await harness(() => ({ profiles: [profileWith(['source/app'], TIERED)] }))
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'source/board/driver.c',
      content: 'int one;\n',
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('受控冻结层')
    expect(result.text).toContain('source/board/driver.c')
  })

  it('stops a write into a closed tier, naming it', async () => {
    const { ctx } = await harness(() => ({ profiles: [profileWith(['source/app'], TIERED)] }))
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'source/sdk/device.c',
      content: 'int one;\n',
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('整体替换的冻结层')
  })

  it('lets ordinary development territory through', async () => {
    const { ctx } = await harness(() => ({ profiles: [profileWith(['source/app'], TIERED)] }))
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'source/app/task.c',
      content: '#include "driver.h"\n',
    }, agent)
    expect(result.isError).toBe(false)
  })

  it('holds one grant per frozen file', async () => {
    const { ctx, seen } = await harness(() => ({ profiles: [profileWith(['source/app'], TIERED)] }), {}, 'allowed-once')
    const agent = fakeAgent()
    const board = { file_path: 'source/board/driver.c', content: 'int one;\n' }
    expect((await call(ctx, 'write', board, agent)).isError).toBe(false)
    expect(seen).toHaveLength(1)
    expect((await call(ctx, 'write', board, agent)).isError).toBe(false)
    expect(seen).toHaveLength(1)
    expect((await call(ctx, 'write', { file_path: 'source/board/other.c', content: 'int two;\n' }, agent)).isError).toBe(false)
    expect(seen).toHaveLength(2)
  })
})

describe('the callers one layer accepts', () => {
  /** A standard whose adaptation layer accepts two of the three layers above it. */
  const RESTRICTED: ArchLayer[] = [
    { name: 'app', rank: 1, paths: ['app'] },
    { name: 'features', rank: 2, paths: ['features'] },
    { name: 'common', rank: 3, paths: ['common'] },
    { name: 'adapters', rank: 4, paths: ['adapters'], onlyFrom: ['app', 'common'] },
  ]

  it('denies a reference from a layer the target does not accept', async () => {
    const { ctx } = await harness(() => ({ profiles: [profileWith(['common'], RESTRICTED)] }))
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'features/build.gradle.kts',
      content: buildScript('project(":adapters")'),
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('该层只允许 app、common 引用')
    expect(result.text).toContain('adapters#4')
  })

  it('lets an accepted caller reach the layer', async () => {
    const { ctx } = await harness(() => ({ profiles: [profileWith(['common'], RESTRICTED)] }))
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'common/build.gradle.kts',
      content: buildScript('project(":adapters")'),
    }, agent)
    expect(result.isError).toBe(false)
  })

  it('lets a file reach its own layer', async () => {
    const { ctx } = await harness(() => ({ profiles: [profileWith(['common'], RESTRICTED)] }))
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'adapters/build.gradle.kts',
      content: buildScript('project(":adapters:inner")'),
    }, agent)
    expect(result.isError).toBe(false)
  })

  it('denies an include into a layer that accepts other callers only', async () => {
    // The exclusive rule reaches downward, so the written file's own layer is not enough to
    // decide: the walk has to reach the layers that state their callers.
    const { ctx } = await harness(
      () => ({ profiles: [profileWith(['common'], RESTRICTED)] }),
      { 'adapters/include/adapter.h': '#pragma once\n' },
    )
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'features/task.c',
      content: '#include "adapter.h"\n',
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('adapters#4 层的 adapter.h')
    expect(result.text).toContain('adapters/include/adapter.h')
  })
})

describe('the firmware standard', () => {
  it('governs the firmware tree where its markers stand', async () => {
    const { ctx, root } = await harness(() => ({}), { 'al/c/include/adapter.h': '#pragma once\n' })
    for (const marker of ['osdrv', 'al/api', 'al/c']) await mkdir(join(root, marker), { recursive: true })
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'features/mod/task.c',
      content: '#include "adapter.h"\n',
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('架构分层拦截（yx-os-app-src）')
    expect(result.text).toContain('该层只允许 app、common、al/api 引用')
  })

  it('holds the firmware SDK closed', async () => {
    const { ctx, root } = await harness(() => ({}))
    for (const marker of ['osdrv', 'al/api', 'al/c']) await mkdir(join(root, marker), { recursive: true })
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'osdrv/device.c',
      content: 'int one;\n',
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('整体替换的冻结层')
  })

  it('governs the MCU tree, whose tiers and callers its standard states', async () => {
    const { ctx, root } = await harness(() => ({}), { 'source/app/include/yx_config.h': '#pragma once\n' })
    for (const marker of ['source/app', 'source/dal', 'source/hal']) await mkdir(join(root, marker), { recursive: true })
    const agent = fakeAgent()
    const result = await call(ctx, 'write', {
      file_path: 'source/dal/device/io.c',
      content: '#include "yx_config.h"\n',
    }, agent)
    expect(result.isError).toBe(true)
    expect(result.text).toContain('架构分层拦截（yx-os-mcu）')
    expect(result.text).toContain('受控冻结层')
    expect(result.text).toContain('dal#2')
  })
})
