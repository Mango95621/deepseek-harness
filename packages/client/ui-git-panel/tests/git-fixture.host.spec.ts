/** The shared fixture must not silently turn a flat host output cap into Infinity. */
import { expect, it, onTestFinished, vi } from 'vitest'

// Fixture repositories are built by real git subprocesses, so one case can take
// far longer than the 5 s default. The upstream runner set no limit at all.
vi.setConfig({ testTimeout: 60_000 })

import childProcess from 'node:child_process'
import { getEventListeners, once } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import { createGitRunner } from '../src/host/index.ts'
import type { StandInSpawnInput } from './subprocess-double.ts'
import { subprocess } from './git-fixture.host.ts'

/** One stand-in spawn input; the spawn-failure case rewrites `argv`. */
interface FixtureSpawnInput extends StandInSpawnInput {
  argv: string[]
  cwd: string
  signal: AbortSignal
  graceMs: number
  stdio: { stdin: 'ignore'; stdout: { maxBytes: number }; stderr: { maxBytes: number } }
}

const specFor = (code: string, signal: AbortSignal): FixtureSpawnInput => ({
  argv: [process.execPath, '-e', code], cwd: process.cwd(), signal, graceMs: 25,
  stdio: { stdin: 'ignore', stdout: { maxBytes: 4 }, stderr: { maxBytes: 4 } },
})

// Observe the real child without adding a test-only hook to the subprocess face.
function observeSpawn(): childProcess.ChildProcess[] {
  const original = childProcess.spawn
  const children: childProcess.ChildProcess[] = []
  vi.spyOn(childProcess, 'spawn').mockImplementation((...args: Parameters<typeof childProcess.spawn>) => {
    const child = original(...args)
    children.push(child)
    return child
  })
  syncBuiltinESMExports()
  onTestFinished(() => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
    vi.restoreAllMocks()
    syncBuiltinESMExports()
  })
  return children
}

async function beforeDeadline<T>(promise: Promise<T>): Promise<T> {
  // Failure protection only: assertions inspect termination facts, not elapsed time.
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('child did not terminate after abort')), 1500) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

it('shared subprocess fixture retains bounded byte tails and flags both streams', async () => {
  const handle = subprocess.spawn({
    argv: [process.execPath, '-e', 'process.stdout.write("abcdefghijklmnop");process.stderr.write("abcdefghijklmnop")'],
    cwd: process.cwd(),
    stdio: { stdin: 'ignore', stdout: { maxBytes: 4 }, stderr: { maxBytes: 4 } },
  })
  expect((await handle.done).exitCode).toBe(0)
  expect(handle.collected.stdout!.readFrom(0)).toEqual({ text: 'mnop', lossy: true, nextOffset: 0 })
  expect(handle.collected.stderr!.readFrom(0)).toEqual({ text: 'mnop', lossy: true, nextOffset: 0 })
})

it('shared fixture refuses the obsolete collect wrapper before starting a process', () => {
  expect(() => subprocess.spawn({
    stdio: { stdout: { collect: { maxBytes: 4 } }, stderr: { maxBytes: 4 } },
  })).toThrow(/flat finite byte cap/)
})

it('shared fixture rejects a pre-aborted signal without starting a child', () => {
  const children = observeSpawn()
  const controller = new AbortController()
  controller.abort()
  expect(() => subprocess.spawn(specFor('process.exit(0)', controller.signal))).toThrow(expect.objectContaining({ name: 'AbortError' }))
  expect(children.length).toBe(0)
  expect(getEventListeners(controller.signal, 'abort').length).toBe(0)
})

it('shared fixture terminates after a running abort and removes its signal listener', { timeout: 5000 }, async () => {
  const children = observeSpawn()
  const controller = new AbortController()
  const handle = subprocess.spawn(specFor('process.stdout.write("ready");setInterval(() => {}, 60000)', controller.signal))
  await once(children[0]!.stdout!, 'data')
  const schedule = vi.spyOn(globalThis, 'setTimeout')
  const clear = vi.spyOn(globalThis, 'clearTimeout')
  controller.abort()
  const graceTimer = schedule.mock.results[0]!.value
  const outcome = await beforeDeadline(handle.done)
  expect(outcome.exitCode).toBe(null)
  expect(outcome.signal).toBe('SIGTERM')
  expect(getEventListeners(controller.signal, 'abort').length).toBe(0)
  expect(clear.mock.calls.some(args => args[0] === graceTimer), 'close clears the pending grace timer').toBeTruthy()
  expect(children[0]!.listenerCount('close')).toBe(0)
  expect(children[0]!.listenerCount('error')).toBe(0)
})

it('shared fixture escalates a TERM-resistant child after grace', { timeout: 5000 }, async () => {
  const children = observeSpawn()
  const controller = new AbortController()
  const handle = subprocess.spawn(specFor('process.on("SIGTERM", () => {});process.stdout.write("ready");setInterval(() => {}, 60000)', controller.signal))
  await once(children[0]!.stdout!, 'data')
  controller.abort()
  const outcome = await beforeDeadline(handle.done)
  expect(outcome.exitCode).toBe(null)
  expect(outcome.signal).toBe(process.platform === 'win32' ? 'SIGTERM' : 'SIGKILL')
  expect(getEventListeners(controller.signal, 'abort').length).toBe(0)
})

it('shared fixture timeout terminates a child that overflows then keeps running', { timeout: 5000 }, async () => {
  const children = observeSpawn()
  const schedule = vi.spyOn(globalThis, 'setTimeout')
  const clear = vi.spyOn(globalThis, 'clearTimeout')
  const runner = createGitRunner(subprocess, 60000, 4)
  const running = runner.run([process.execPath, '-e', 'process.stdout.write("abcdefghijklmnop");setInterval(() => {}, 60000)'], { cwd: process.cwd() })
  const [onTimeout, timeoutMs] = schedule.mock.calls[0]!
  const runnerTimer = schedule.mock.results[0]!.value
  expect(timeoutMs).toBe(60000)
  await once(children[0]!.stdout!, 'data')
  // Fire the observed deadline only after the overflow handshake, not during startup.
  onTimeout()
  const result = await beforeDeadline(running)
  expect(result.exitCode).toBe(null)
  expect(result.timedOut).toBe(true)
  expect(result.cancelled).toBe(false)
  expect(result.stdout).toBe('mnop')
  expect(result.stdoutLossy).toBe(true)
  expect(children[0]!.signalCode, 'child actually exited, not just a timeout flag').not.toBe(null)
  expect(clear.mock.calls.some(args => args[0] === runnerTimer), 'runner finally clears its real deadline timer').toBeTruthy()
})

it('shared fixture caller cancellation retains output and is not timeout', { timeout: 5000 }, async () => {
  const children = observeSpawn()
  const controller = new AbortController()
  const runner = createGitRunner(subprocess, 5000, 4)
  const running = runner.run([process.execPath, '-e', 'process.stdout.write("abcdefghijklmnop");setInterval(() => {}, 60000)'], { cwd: process.cwd(), signal: controller.signal })
  await once(children[0]!.stdout!, 'data')
  controller.abort()
  const result = await beforeDeadline(running)
  expect(result.exitCode).toBe(null)
  expect(result.cancelled).toBe(true)
  expect(result.timedOut).toBe(false)
  expect(result.stdout).toBe('mnop')
  expect(result.stdoutLossy).toBe(true)
})

it('shared fixture normal exit retains UTF-8 byte tails and cleans signal listeners', async () => {
  observeSpawn()
  const controller = new AbortController()
  const handle = subprocess.spawn(specFor('process.stdout.write("中中");process.stderr.write("中中")', controller.signal))
  expect((await handle.done).exitCode).toBe(0)
  expect(handle.collected.stdout!.readFrom(0)).toEqual({ text: '�中', lossy: true, nextOffset: 0 })
  expect(handle.collected.stderr!.readFrom(0)).toEqual({ text: '�中', lossy: true, nextOffset: 0 })
  expect(getEventListeners(controller.signal, 'abort').length).toBe(0)
  controller.abort()
})

it('shared fixture spawn failure rejects and cleans its signal listener', async () => {
  const children = observeSpawn()
  const controller = new AbortController()
  const spec = specFor('', controller.signal)
  spec.argv = ['git-panel-intentionally-missing-executable']
  const handle = subprocess.spawn(spec)
  const schedule = vi.spyOn(globalThis, 'setTimeout')
  const clear = vi.spyOn(globalThis, 'clearTimeout')
  controller.abort()
  const graceTimer = schedule.mock.results[0]!.value
  await expect(handle.done).rejects.toMatchObject({ code: 'ENOENT' })
  expect(getEventListeners(controller.signal, 'abort').length).toBe(0)
  expect(clear.mock.calls.some(args => args[0] === graceTimer), 'error clears the pending grace timer').toBeTruthy()
  expect(children[0]!.listenerCount('close')).toBe(0)
  expect(children[0]!.listenerCount('error')).toBe(0)
})
