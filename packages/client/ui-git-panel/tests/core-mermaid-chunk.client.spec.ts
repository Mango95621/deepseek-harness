// @vitest-environment jsdom
/**
 * The lazy mermaid chunk: the one place mermaid exists in the shipped tree.
 *
 * Every call has to hand mermaid three things the rest of the panel relies on:
 * the strict security level (a diagram source must not carry scripts or click
 * handlers into the SVG), a per-figure deterministic id (identical sources in
 * one document still get distinct internal ids, and each figure's own render
 * stays reproducible), and a measurable but invisible host — without one,
 * mermaid draws into an in-flow div on `<body>` and the whole app reflows for
 * the length of the draw.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/** What the mocked mermaid was asked to do, in call order. */
interface MermaidCalls {
  readonly initialize: unknown[]
  readonly renders: Array<{ id: string; source: string; host: HTMLElement; attached: boolean }>
  fail: Error | null
}

const calls = vi.hoisted((): MermaidCalls => ({ initialize: [], renders: [], fail: null }))

vi.mock('mermaid', () => ({
  default: {
    initialize: (config: unknown) => { calls.initialize.push(config) },
    render: async (id: string, source: string, host: HTMLElement) => {
      calls.renders.push({ id, source, host, attached: host.parentElement === document.body })
      if (calls.fail !== null) throw calls.fail
      return { svg: `<svg data-for="${id}"/>` }
    },
  },
}))

const { renderMermaid } = await import('../src/client/mermaid-chunk.ts')

beforeEach(() => {
  calls.initialize.length = 0
  calls.renders.length = 0
  calls.fail = null
  document.body.innerHTML = ''
})

afterEach(() => { document.body.innerHTML = '' })

describe('renderMermaid', () => {
  it('returns the SVG mermaid drew for the source', async () => {
    const svg = await renderMermaid('graph TD; A-->B', 'default')
    expect(svg).toMatch(/^<svg /)
    expect(calls.renders).toHaveLength(1)
    expect(calls.renders[0]?.source).toBe('graph TD; A-->B')
  })

  it('pins the theme, the strict security level and deterministic ids', async () => {
    await renderMermaid('graph TD; A-->B', 'dark')
    expect(calls.initialize).toEqual([{
      startOnLoad: false,
      securityLevel: 'strict',
      theme: 'dark',
      deterministicIds: true,
      deterministicIDSeed: calls.renders[0]?.id,
    }])
    expect(calls.renders[0]?.id).toMatch(/^gp-mermaid-\d+$/)
  })

  it('gives every figure its own id, so identical sources do not collide', async () => {
    await renderMermaid('graph TD; A-->B', 'default')
    await renderMermaid('graph TD; A-->B', 'default')
    const [first, second] = calls.renders
    expect(first?.id).not.toBe(second?.id)
    expect(calls.initialize).toHaveLength(2)
  })

  it('measures inside an off-screen host it adds and takes away again', async () => {
    await renderMermaid('graph TD; A-->B', 'default')
    const render = calls.renders[0]
    expect(render?.host, 'mermaid is given a host to draw into').toBeTruthy()
    expect(render?.host?.getAttribute('aria-hidden')).toBe('true')
    expect(render?.host?.style.position).toBe('fixed')
    expect(render?.host?.style.left).toBe('-10000px')
    expect(render?.host?.style.visibility).toBe('hidden')
    expect(render?.host?.style.pointerEvents).toBe('none')
    expect(render?.attached, 'the host is in the document while it draws').toBe(true)
    expect(document.body.querySelector('div'), 'and gone once the draw is over').toBe(null)
  })

  it('takes the host away even when the draw fails', async () => {
    calls.fail = new Error('bad diagram')
    await expect(renderMermaid('not a diagram', 'default')).rejects.toThrow('bad diagram')
    expect(document.body.querySelector('div'), 'a failed draw must not leave the host behind').toBe(null)
  })

  it('draws one figure at a time in the order it was asked', async () => {
    await Promise.all([
      renderMermaid('graph TD; A-->B', 'default'),
      renderMermaid('graph TD; C-->D', 'default'),
    ])
    expect(calls.renders.map(render => render.source)).toEqual(['graph TD; A-->B', 'graph TD; C-->D'])
  })
})
