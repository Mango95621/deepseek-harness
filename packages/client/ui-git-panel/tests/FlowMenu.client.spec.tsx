// @vitest-environment jsdom
/**
 * The branch list's Git Flow entry: one trigger on the branch row that opens the
 * grouped operation menu, and the dialog request each entry raises. Asserted on
 * the rendered row labels, the enabled state the facts produce, and the exact
 * `FlowDialog` value the panel receives.
 */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { FlowMenu } from '../src/client/flow-menu.tsx'
import { en } from '../src/client/locales.ts'
import type { GitKey } from '../src/client/locales.ts'

afterEach(cleanup)

type OpenDialog = Parameters<typeof FlowMenu>[0]['onOpen']

/** The real English dictionary, so the pinned labels are the ones a user reads. */
function translate(key: GitKey, params?: Record<string, string | number>): string {
  const template = en[key]
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (whole, name: string) =>
    params[name] === undefined ? whole : String(params[name]))
}

function open(props: Partial<Parameters<typeof FlowMenu>[0]> = {}): { onOpen: ReturnType<typeof vi.fn<OpenDialog>>; trigger: HTMLElement } {
  const onOpen = vi.fn<OpenDialog>()
  render(<FlowMenu current={null} local={['main', 'develop']} defaultBranch={null} busy={false} onOpen={onOpen} t={translate} {...props} />)
  return { onOpen, trigger: screen.getByRole('button', { name: /Git Flow/ }) }
}

/** The portaled list; the trigger carries the same label, so scope to the menu. */
function menu(): HTMLElement {
  return screen.getByRole('menu')
}

function row(label: string): HTMLButtonElement {
  return within(menu()).getByRole('menuitem', { name: label }) as HTMLButtonElement
}

it('labels the trigger with the flow name and reports the list as closed', () => {
  const { trigger } = open()
  expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByRole('menu')).toBeNull()
})

it('opens the grouped menu and closes it again on a second press', () => {
  const { trigger } = open()
  fireEvent.click(trigger)
  expect(trigger.getAttribute('aria-expanded')).toBe('true')
  expect(within(menu()).getByText('Start Feature')).toBeTruthy()
  fireEvent.click(trigger)
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByRole('menu')).toBeNull()
})

it('groups the entries Feature / Hotfix / Release and fences the explanation off', () => {
  const { trigger } = open()
  fireEvent.click(trigger)
  const list = menu()
  const labels = within(list).getAllByRole('menuitem').map(node => node.textContent)
  expect(labels).toEqual([
    'Start Feature', 'Integrate develop', 'Finish Feature',
    'Start Hotfix', 'Finish Hotfix',
    'Start Release', 'Finish Release',
    'What is Git Flow',
  ])
  // A hairline where the group changes (Feature → Hotfix → Release) plus the
  // fence above the explanation; the first group draws none.
  expect(within(list).getAllByRole('separator')).toHaveLength(3)
  expect(list.querySelectorAll('[role="separator"]')[2]?.nextElementSibling?.textContent).toBe('What is Git Flow')
})

it('disables every write entry while a pane write is in flight, and keeps the explanation readable', () => {
  const { trigger } = open({ busy: true, current: 'feature/login' })
  fireEvent.click(trigger)
  for (const label of ['Start Feature', 'Integrate develop', 'Finish Feature', 'Start Hotfix', 'Finish Hotfix', 'Start Release', 'Finish Release']) {
    expect(row(label).disabled, `${label} is held while busy`).toBe(true)
  }
  // The explanation is read-only, so it survives the write gate.
  expect(row('What is Git Flow').disabled).toBe(false)
})

it('raises the start requests for each flow and closes the list', () => {
  const { onOpen, trigger } = open()
  fireEvent.click(trigger)
  fireEvent.click(row('Start Feature'))
  expect(onOpen).toHaveBeenLastCalledWith({ type: 'start', flow: 'feature' })
  expect(screen.queryByRole('menu')).toBeNull()

  for (const [label, flow] of [['Start Hotfix', 'hotfix'], ['Start Release', 'release']] as const) {
    fireEvent.click(trigger)
    fireEvent.click(row(label))
    expect(onOpen).toHaveBeenLastCalledWith({ type: 'start', flow })
  }
})

it('raises a finish request naming the branch HEAD sits on', () => {
  const cases = [
    ['Feature', 'feature/login'],
    ['Hotfix', 'hotfix/1.2.1'],
    ['Release', 'release/1.2.0'],
  ] as const
  for (const [suffix, branch] of cases) {
    const { onOpen, trigger } = open({ current: branch })
    fireEvent.click(trigger)
    fireEvent.click(row(`Finish ${suffix}`))
    expect(onOpen).toHaveBeenLastCalledWith({ type: 'finish', flow: suffix.toLowerCase(), branch })
    cleanup()
  }
})

it('offers Integrate develop only while HEAD is on a feature branch', () => {
  const onFeature = open({ current: 'feature/login' })
  fireEvent.click(onFeature.trigger)
  fireEvent.click(row('Integrate develop'))
  expect(onFeature.onOpen).toHaveBeenLastCalledWith({ type: 'integrate' })
  cleanup()

  const onDevelop = open({ current: 'develop' })
  fireEvent.click(onDevelop.trigger)
  expect(row('Integrate develop').disabled).toBe(true)
})

it('raises the explanation request', () => {
  const { onOpen, trigger } = open()
  fireEvent.click(trigger)
  fireEvent.click(row('What is Git Flow'))
  expect(onOpen).toHaveBeenLastCalledWith({ type: 'about' })
})

it('dismisses the list on Escape without raising a request', () => {
  const { onOpen, trigger } = open()
  fireEvent.click(trigger)
  expect(screen.queryByRole('menu')).not.toBeNull()
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('menu')).toBeNull()
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  expect(onOpen).not.toHaveBeenCalled()
})

it('raises nothing from a disabled entry', () => {
  const { onOpen, trigger } = open({ current: null })
  fireEvent.click(trigger)
  const disabled = row('Finish Feature')
  expect(disabled.disabled).toBe(true)
  fireEvent.click(disabled)
  disabled.click()
  expect(onOpen).not.toHaveBeenCalled()
})

it('offers no start entry without a base to branch from', () => {
  const { trigger } = open({ local: [], defaultBranch: null })
  fireEvent.click(trigger)
  expect(row('Start Feature').disabled).toBe(true)
  expect(row('Start Hotfix').disabled).toBe(true)
  expect(row('Start Release').disabled).toBe(true)
  // The read-only entry stays available.
  expect(row('What is Git Flow').disabled).toBe(false)
})
