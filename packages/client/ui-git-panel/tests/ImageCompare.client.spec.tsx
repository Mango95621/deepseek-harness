// @vitest-environment jsdom
/**
 * The old/new image panes: which sides exist per diff mode, the placeholder
 * for a side that does not exist, and the platform image menu each pane
 * binds — including the revision-tagged download name of the old side.
 */
import { cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ImageCompare } from '../src/client/ImageCompare.tsx'
import { PanelMenuContext } from '../src/client/menu-context.ts'
import type { PanelMenu } from '../src/client/menu-bindings.ts'
import type { MenuTriggerHandlers } from '../src/client/menu-types.ts'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'

afterEach(cleanup)

function t(key: GitKey, params?: Record<string, string | number>): string {
  let s: string = en[key] ?? key
  for (const [name, value] of Object.entries(params ?? {})) s = s.split(`{${name}}`).join(String(value))
  return s
}

const OLD_URL = 'data:image/png;base64,AAAA'
const NEW_URL = 'data:image/png;base64,BBBB'

function menuWith(binder: PanelMenu['image']): PanelMenu {
  return { row: () => ({}), image: binder, bind: () => ({}) }
}

it('shows both panes side by side in split mode', () => {
  const { container } = render(<ImageCompare mode="split" oldUrl={OLD_URL} newUrl={NEW_URL} t={t} />)
  const panes = container.querySelectorAll('.gp-imgcmp__pane')
  expect(panes.length).toBe(2)
  const images = [...container.querySelectorAll('img')]
  expect(images.map(i => i.getAttribute('src'))).toEqual([OLD_URL, NEW_URL])
  expect(images.map(i => i.getAttribute('alt'))).toEqual([en['diff.before'], en['diff.after']])
})

it('shows only the old pane in before mode', () => {
  const { container } = render(<ImageCompare mode="before" oldUrl={OLD_URL} newUrl={NEW_URL} t={t} />)
  const images = [...container.querySelectorAll('img')]
  expect(images.length).toBe(1)
  expect(images[0]?.getAttribute('src')).toBe(OLD_URL)
})

it('shows only the new pane in after mode', () => {
  const { container } = render(<ImageCompare mode="after" oldUrl={OLD_URL} newUrl={NEW_URL} t={t} />)
  const images = [...container.querySelectorAll('img')]
  expect(images.length).toBe(1)
  expect(images[0]?.getAttribute('src')).toBe(NEW_URL)
})

it('replaces a missing side with the placeholder instead of a broken image', () => {
  const { container } = render(<ImageCompare mode="split" newUrl={NEW_URL} t={t} />)
  const missing = container.querySelectorAll('.gp-imgcmp__missing')
  expect(missing.length).toBe(1)
  expect(missing[0]?.textContent).toBe(en['diff.imageMissing'])
  expect(container.querySelectorAll('img').length).toBe(1)
})

it('binds the image menu per pane, naming the old side by its revision', () => {
  const image = vi.fn((_image: { readonly url: string; readonly name?: string }, handlers?: MenuTriggerHandlers) => ({ 'data-menu': 'bound', ...handlers }))
  const { container } = render(<PanelMenuContext.Provider value={menuWith(image)}>
    <ImageCompare mode="split" oldUrl={OLD_URL} newUrl={NEW_URL} t={t} path="assets/logo.svg" oldLabel="abc1234" />
  </PanelMenuContext.Provider>)
  expect(image).toHaveBeenCalledTimes(2)
  expect(image.mock.calls[0]?.[0]).toEqual({ url: OLD_URL, name: 'logo@abc1234.svg' })
  expect(image.mock.calls[1]?.[0]).toEqual({ url: NEW_URL, name: 'logo.svg' })
  expect(image.mock.calls[0]?.[1]).toEqual({ tabIndex: -1 })
  const images = [...container.querySelectorAll('img')]
  expect(images.map(i => i.getAttribute('data-menu'))).toEqual(['bound', 'bound'])
  expect(images.map(i => i.getAttribute('tabindex'))).toEqual(['-1', '-1'])
})

it('keeps the plain file name when the side has no revision label', () => {
  const image = vi.fn((_image: unknown, handlers?: object) => handlers ?? {})
  render(<PanelMenuContext.Provider value={menuWith(image)}>
    <ImageCompare mode="before" oldUrl={OLD_URL} t={t} path="assets/logo.svg" />
  </PanelMenuContext.Provider>)
  expect(image.mock.calls[0]?.[0]).toEqual({ url: OLD_URL, name: 'logo.svg' })
})

it('omits the download name when the pane has no workspace path', () => {
  const image = vi.fn((_image: unknown, handlers?: object) => handlers ?? {})
  render(<PanelMenuContext.Provider value={menuWith(image)}>
    <ImageCompare mode="after" newUrl={NEW_URL} t={t} />
  </PanelMenuContext.Provider>)
  expect(image.mock.calls[0]?.[0]).toEqual({ url: NEW_URL })
})

it('binds no menu for a side that is absent, nor outside a menu-capable panel', () => {
  const image = vi.fn((_image: unknown, handlers?: object) => handlers ?? {})
  const { container: partial } = render(<PanelMenuContext.Provider value={menuWith(image)}>
    <ImageCompare mode="split" oldUrl={OLD_URL} t={t} path="a/b.png" />
  </PanelMenuContext.Provider>)
  expect(image).toHaveBeenCalledTimes(1)
  expect(partial.querySelectorAll('img').length).toBe(1)
  cleanup()
  const { container: bare } = render(<ImageCompare mode="before" oldUrl={OLD_URL} t={t} path="a/b.png" />)
  expect(bare.querySelector('img')?.getAttribute('data-menu')).toBeNull()
})
