// @vitest-environment jsdom
/**
 * The two React contexts the panel publishes downward: its menu face (read by
 * the image panes, four components deep in the diff tree) and its root element
 * (read by dialogs that must dim the panel rather than the whole window). Both
 * default to "nothing published", which is what a panel mounting under a host
 * without the menu package, or a dialog outside a panel, must read.
 */
import { cleanup, render, screen } from '@testing-library/react'
import type { JSX } from 'react'
import { afterEach, expect, it } from 'vitest'
import { PanelMenuContext, usePanelMenu } from '../src/client/menu-context.ts'
import { PanelRootContext, usePanelRoot } from '../src/client/panel-root.ts'
import type { PanelMenu } from '../src/client/menu-bindings.ts'

afterEach(cleanup)

/** The narrowest stand-in for the panel's menu face: the consumers only read it. */
const FACE: PanelMenu = {
  row: () => ({}),
  image: () => ({}),
  bind: () => ({}),
}

it('a pane outside any provider reads no menu face', () => {
  function Probe(): JSX.Element {
    return <span>{usePanelMenu() === undefined ? 'none' : 'face'}</span>
  }
  render(<Probe />)
  expect(screen.getByText('none')).toBeTruthy()
})

it('a pane inside the provider reads the published menu face', () => {
  function Probe(): JSX.Element {
    return <span>{usePanelMenu() === FACE ? 'face' : 'other'}</span>
  }
  render(<PanelMenuContext.Provider value={FACE}><Probe /></PanelMenuContext.Provider>)
  expect(screen.getByText('face')).toBeTruthy()
})

it('a provider that publishes nothing is the same as no provider', () => {
  function Probe(): JSX.Element {
    return <span>{usePanelMenu() === undefined ? 'none' : 'face'}</span>
  }
  render(<PanelMenuContext.Provider value={undefined}><Probe /></PanelMenuContext.Provider>)
  expect(screen.getByText('none')).toBeTruthy()
})

it('a dialog outside the panel falls back to the viewport-level portal', () => {
  function Probe(): JSX.Element {
    const root = usePanelRoot()
    return <span>{root === null ? 'viewport' : root.className}</span>
  }
  render(<Probe />)
  expect(screen.getByText('viewport')).toBeTruthy()
})

it('a dialog inside the panel renders into the panel element', () => {
  const panel = document.createElement('div')
  panel.className = 'gp-panel'
  function Probe(): JSX.Element {
    const root = usePanelRoot()
    return <span>{root === null ? 'viewport' : root.className}</span>
  }
  render(<PanelRootContext.Provider value={panel}><Probe /></PanelRootContext.Provider>)
  expect(screen.getByText('gp-panel')).toBeTruthy()
})
