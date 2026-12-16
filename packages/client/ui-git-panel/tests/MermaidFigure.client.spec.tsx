// @vitest-environment jsdom
/**
 * One mermaid diagram: the loading skeleton, the drawn SVG, and the code-block
 * fallback. The engine arrives through the package-local lazy chunk, so the
 * chunk itself is the seam under test — a resolved render, a rejected render
 * (a parse error), a chunk that cannot load at all, and the dark-theme flip
 * that re-renders the diagram.
 */
import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { ComponentType } from 'react'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.doUnmock('../src/client/mermaid-chunk.ts')
  document.body.removeAttribute('data-ds-dark-theme')
})

function t(key: GitKey, params?: Record<string, string | number>): string {
  let s: string = en[key] ?? key
  for (const [name, value] of Object.entries(params ?? {})) s = s.split(`{${name}}`).join(String(value))
  return s
}

type Figure = ComponentType<{ readonly source: string; readonly t: typeof t }>

/** Load the component against a chunk whose render is `renderMermaid`. */
async function withChunk(renderMermaid: (source: string, theme: 'default' | 'dark') => Promise<string>): Promise<Figure> {
  vi.resetModules()
  vi.doMock('../src/client/mermaid-chunk.ts', () => ({ renderMermaid }))
  const module = await import('../src/client/MermaidFigure.tsx')
  return module.MermaidFigure
}

/** Load the component against a chunk module that fails to load. */
async function withBrokenChunk(): Promise<Figure> {
  vi.resetModules()
  vi.doMock('../src/client/mermaid-chunk.ts', () => { throw new Error('chunk unavailable') })
  const module = await import('../src/client/MermaidFigure.tsx')
  return module.MermaidFigure
}

const SOURCE = 'graph TD; A-->B'

it('names the wait while the chunk is still rendering', async () => {
  const Figure = await withChunk(() => new Promise<string>(() => {}))
  const { container } = render(<Figure source={SOURCE} t={t} />)
  const skeleton = container.querySelector('.gp-mermaid--loading')
  expect(skeleton?.getAttribute('data-mermaid')).toBe('loading')
  expect(skeleton?.getAttribute('role')).toBe('status')
  expect(skeleton?.querySelector('.gp-mermaid__loading-text')?.textContent).toBe(en['files.mermaidLoading'])
  // The source is not shown as a code block while the engine is on its way.
  expect(container.querySelector('pre')).toBeNull()
})

it('draws the rendered markup once the chunk answers', async () => {
  const Figure = await withChunk(() => Promise.resolve('<svg class="drawn"><text>hi</text></svg>'))
  const { container } = render(<Figure source={SOURCE} t={t} />)
  await waitFor(() => { expect(container.querySelector('.gp-mermaid')).not.toBeNull() })
  const drawn = container.querySelector('.gp-mermaid')
  expect(drawn?.getAttribute('data-mermaid')).toBe('')
  expect(drawn?.querySelector('svg.drawn text')?.textContent).toBe('hi')
  expect(container.querySelector('.gp-mermaid--loading')).toBeNull()
})

it('falls back to the diagram source in a code block when the render fails', async () => {
  const Figure = await withChunk(() => Promise.reject(new Error('parse error')))
  const { container } = render(<Figure source={SOURCE} t={t} />)
  await waitFor(() => { expect(container.querySelector('pre')).not.toBeNull() })
  const fallback = container.querySelector('pre')
  expect(fallback?.getAttribute('data-mermaid-fallback')).toBe('')
  expect(fallback?.textContent).toBe(SOURCE)
})

it('falls back as well when the chunk itself cannot load', async () => {
  const Figure = await withBrokenChunk()
  const { container } = render(<Figure source={SOURCE} t={t} />)
  await waitFor(() => { expect(container.querySelector('pre')).not.toBeNull() })
  expect(container.querySelector('pre')?.textContent).toBe(SOURCE)
})

it('retries the chunk for the next figure after a failed load', async () => {
  const Figure = await withBrokenChunk()
  const { container } = render(<>
    <Figure source="graph TD; A-->B" t={t} />
    <Figure source="graph TD; C-->D" t={t} />
  </>)
  await waitFor(() => { expect(container.querySelectorAll('pre').length).toBe(2) })
  const sources = [...container.querySelectorAll('pre')].map(node => node.textContent)
  expect(sources).toEqual(['graph TD; A-->B', 'graph TD; C-->D'])
})

it('renders under the theme the shell currently has on the body', async () => {
  const renderMermaid = vi.fn((_source: string, theme: 'default' | 'dark') => Promise.resolve(`<svg data-theme="${theme}"/>`))
  const Figure = await withChunk(renderMermaid)
  document.body.setAttribute('data-ds-dark-theme', '')
  const { container } = render(<Figure source={SOURCE} t={t} />)
  await waitFor(() => { expect(container.querySelector('svg')).not.toBeNull() })
  expect(renderMermaid.mock.calls[0]?.[1]).toBe('dark')
  expect(container.querySelector('svg')?.getAttribute('data-theme')).toBe('dark')
})

it('re-renders the diagram when the shell flips the theme attribute', async () => {
  const renderMermaid = vi.fn((_source: string, theme: 'default' | 'dark') => Promise.resolve(`<svg data-theme="${theme}"/>`))
  const Figure = await withChunk(renderMermaid)
  const { container } = render(<Figure source={SOURCE} t={t} />)
  await waitFor(() => { expect(container.querySelector('svg')?.getAttribute('data-theme')).toBe('default') })
  document.body.setAttribute('data-ds-dark-theme', '')
  await waitFor(() => { expect(container.querySelector('svg')?.getAttribute('data-theme')).toBe('dark') })
  expect(renderMermaid.mock.calls.map(call => call[1])).toEqual(['default', 'dark'])
  document.body.removeAttribute('data-ds-dark-theme')
  await waitFor(() => { expect(container.querySelector('svg')?.getAttribute('data-theme')).toBe('default') })
})

it('ignores an answer that arrives after the figure left the page', async () => {
  const pending: { resolve: (markup: string) => void; reject: (error: Error) => void }[] = []
  const Figure = await withChunk(() => new Promise<string>((resolve, reject) => { pending.push({ resolve, reject }) }))
  const drawn = render(<Figure source="graph TD; A-->B" t={t} />)
  const failed = render(<Figure source="graph TD; C-->D" t={t} />)
  // The chunk loads on a microtask, so the renders are still in flight here.
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(pending.length).toBe(2)
  drawn.unmount()
  failed.unmount()
  pending[0]?.resolve('<svg/>')
  pending[1]?.reject(new Error('late parse error'))
  await new Promise(resolve => setTimeout(resolve, 0))
  // Neither answer reaches a page that no longer shows the diagram.
  expect(drawn.container.innerHTML).toBe('')
  expect(failed.container.innerHTML).toBe('')
})

it('keeps the theme it started with where the shell cannot report a flip', async () => {
  const renderMermaid = vi.fn((_source: string, theme: 'default' | 'dark') => Promise.resolve(`<svg data-theme="${theme}"/>`))
  const Figure = await withChunk(renderMermaid)
  document.body.setAttribute('data-ds-dark-theme', '')
  // Only the mount has to see no observer: this React release flushes the
  // effect during render, and waitFor needs the real constructor back.
  vi.stubGlobal('MutationObserver', undefined)
  const { container } = render(<Figure source={SOURCE} t={t} />)
  vi.unstubAllGlobals()
  await waitFor(() => { expect(container.querySelector('svg')).not.toBeNull() })
  document.body.removeAttribute('data-ds-dark-theme')
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(renderMermaid.mock.calls.map(call => call[1])).toEqual(['dark'])
  expect(container.querySelector('svg')?.getAttribute('data-theme')).toBe('dark')
})
