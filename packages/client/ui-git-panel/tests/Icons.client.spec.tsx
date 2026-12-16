// @vitest-environment jsdom
/**
 * The inline glyph set: each icon paints on the shared stroke grid, the
 * decorative ones stay hidden from assistive tech, the two stateful glyphs
 * flip on their flag, and the per-instance plugin gradient id never collides.
 */
import { cleanup, render } from '@testing-library/react'
import type { JSX } from 'react'
import { afterEach, expect, it } from 'vitest'
import * as Icons from '../src/client/icons.tsx'

afterEach(cleanup)

/** Every exported glyph that takes only IconProps. */
const DECORATIVE: readonly [string, (props: { size?: number; className?: string }) => JSX.Element][] = [
  ['CommitIcon', Icons.CommitIcon],
  ['DiffIcon', Icons.DiffIcon],
  ['ReviewFallbackIcon', Icons.ReviewFallbackIcon],
  ['BeforeIcon', Icons.BeforeIcon],
  ['AfterIcon', Icons.AfterIcon],
  ['BranchIcon', Icons.BranchIcon],
  ['MergeIcon', Icons.MergeIcon],
  ['CherryPickIcon', Icons.CherryPickIcon],
  ['WorktreeIcon', Icons.WorktreeIcon],
  ['TagIcon', Icons.TagIcon],
  ['CloseIcon', Icons.CloseIcon],
  ['CheckIcon', Icons.CheckIcon],
  ['CopyIcon', Icons.CopyIcon],
  ['FullscreenIcon', Icons.FullscreenIcon],
  ['ExitFullscreenIcon', Icons.ExitFullscreenIcon],
  ['ScreenIcon', Icons.ScreenIcon],
  ['ExpandAllIcon', Icons.ExpandAllIcon],
  ['WrapIcon', Icons.WrapIcon],
  ['ArrowLeftIcon', Icons.ArrowLeftIcon],
  ['SearchIcon', Icons.SearchIcon],
  ['FilterIcon', Icons.FilterIcon],
  ['ListIcon', Icons.ListIcon],
  ['TreeIcon', Icons.TreeIcon],
  ['StageAllIcon', Icons.StageAllIcon],
  ['StagePickedIcon', Icons.StagePickedIcon],
  ['UnstageAllIcon', Icons.UnstageAllIcon],
  ['EditIcon', Icons.EditIcon],
  ['HistoryIcon', Icons.HistoryIcon],
  ['QuoteIcon', Icons.QuoteIcon],
  ['RefreshIcon', Icons.RefreshIcon],
  ['SparkleIcon', Icons.SparkleIcon],
  ['SlidersIcon', Icons.SlidersIcon],
  ['FileIcon', Icons.FileIcon],
  ['FolderIcon', Icons.FolderIcon],
  ['StashIcon', Icons.StashIcon],
  ['TrashIcon', Icons.TrashIcon],
  ['TrashAllIcon', Icons.TrashAllIcon],
  ['RevertIcon', Icons.RevertIcon],
  ['ResetIcon', Icons.ResetIcon],
  ['FilesIcon', Icons.FilesIcon],
  ['RepoIcon', Icons.RepoIcon],
  ['GitHubIcon', Icons.GitHubIcon],
  ['DownloadIcon', Icons.DownloadIcon],
  ['UploadIcon', Icons.UploadIcon],
  ['LinkIcon', Icons.LinkIcon],
  ['SyncIcon', Icons.SyncIcon],
  ['InfoIcon', Icons.InfoIcon],
  ['StarIcon', Icons.StarIcon],
  ['BranchCurrentIcon', Icons.BranchCurrentIcon],
  ['BranchPrimaryIcon', Icons.BranchPrimaryIcon],
]

it('paints every glyph on the 16px grid at the default size', () => {
  for (const [name, Icon] of DECORATIVE) {
    expect(typeof Icon, `${name} must be a component`).toBe('function')
    const { container, unmount } = render(<Icon />)
    const svg = container.querySelector('svg')
    expect(svg, `${name} must paint an svg`).not.toBeNull()
    expect(svg?.getAttribute('viewBox')).toBe('0 0 16 16')
    expect(svg?.getAttribute('width')).toBe('15')
    unmount()
  }
})

it('honours an explicit size and an owner class', () => {
  const { container } = render(<Icons.CommitIcon size={22} className="gp-row__icon" />)
  const svg = container.querySelector('svg')
  expect(svg?.getAttribute('width')).toBe('22')
  expect(svg?.getAttribute('class')).toBe('gp-row__icon')
})

it('marks the decorative glyphs hidden and leaves the labelled ones exposed', () => {
  const { container: decorative } = render(<Icons.CheckIcon />)
  expect(decorative.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true')
  cleanup()
  const { container: exposed } = render(<Icons.CommitIcon />)
  expect(exposed.querySelector('svg')?.getAttribute('aria-hidden')).toBeNull()
})

it('points the chevron down when open and right when closed', () => {
  const { container: closed } = render(<Icons.ChevronIcon />)
  expect(closed.querySelector('path')?.getAttribute('d')).toContain('M6 3')
  cleanup()
  const { container: open } = render(<Icons.ChevronIcon open size={10} />)
  expect(open.querySelector('path')?.getAttribute('d')).toContain('M3 6')
  expect(open.querySelector('svg')?.getAttribute('width')).toBe('10')
})

it('paints the star outline or solid on its filled flag', () => {
  const { container: outline } = render(<Icons.StarIcon />)
  expect(outline.querySelector('svg')?.getAttribute('fill')).toBe('none')
  cleanup()
  const { container: solid } = render(<Icons.StarIcon filled size={9} />)
  expect(solid.querySelector('svg')?.getAttribute('fill')).toBe('currentColor')
  expect(solid.querySelector('svg')?.getAttribute('width')).toBe('9')
})

it('exposes the sync direction of the branch arrow', () => {
  const { container: ahead } = render(<Icons.BranchSyncIcon direction="ahead" />)
  const svg = ahead.querySelector('svg')
  expect(svg?.getAttribute('data-direction')).toBe('ahead')
  expect(svg?.getAttribute('class')).toBe('gp-branch-row__sync-icon')
  expect(svg?.getAttribute('width')).toBe('15')
  cleanup()
  const { container: behind } = render(<Icons.BranchSyncIcon direction="behind" size={11} />)
  const bsvg = behind.querySelector('svg')
  expect(bsvg?.getAttribute('data-direction')).toBe('behind')
  expect(bsvg?.querySelector('path')?.getAttribute('d')).toBe('M11.5 4.5L4.5 11.5')
  expect(bsvg?.getAttribute('width')).toBe('11')
})

it('gives the plugin glyph its own gradient id so copies never collide', () => {
  const { container } = render(<>
    <Icons.PluginIcon />
    <Icons.PluginIcon size={24} className="gp-brand" />
  </>)
  const svgs = [...container.querySelectorAll('svg')]
  const ids = svgs.map(svg => svg.querySelector('linearGradient')?.getAttribute('id'))
  expect(ids[0]).toBeTruthy()
  expect(ids[1]).toBeTruthy()
  expect(ids[0]).not.toBe(ids[1])
  expect(svgs[0]?.getAttribute('aria-hidden')).toBe('true')
  expect(svgs[0]?.getAttribute('viewBox')).toBe('0 0 128 128')
  expect(svgs[1]?.getAttribute('class')).toBe('gp-brand')
  expect(svgs[1]?.getAttribute('width')).toBe('24')
})

it('keeps the plugin stroke reachable as a fallback paint', () => {
  const { container } = render(<Icons.PluginIcon />)
  expect(container.querySelector('g')?.getAttribute('stroke')).toMatch(/^url\("#.+"\) #4F7BFF$/)
})
