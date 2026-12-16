/**
 * `isCommitShortcut` / `ownsTypedText`: what the split commit button's
 * accelerator accepts (issue #152). Ctrl or ⌘ plus Alt plus K fires; Shift does
 * not, and three inputs must never turn into a write.
 *
 * The evidence that matters:
 *   - macOS: Option+K types "˚", so the chord is matched by `code`, not by the
 *     character;
 *   - a held key auto-repeats, and by then the box is empty — a second write
 *     would report "the message is empty" right after a successful commit;
 *   - AltGr is Ctrl+Alt on Windows, so AltGr+K on a layout that types with it
 *     would otherwise commit;
 *   - the Amend checkbox is an `input` but not a text field: swallowing the
 *     chord there left the accelerator dead while the main button was enabled.
 */
import { expect, it } from 'vitest'

import { isCommitShortcut, isTextInputType, ownsTypedText } from '../src/client/testkit.ts'
import type { CommitShortcutKeys } from '../src/client/commit-shortcut.ts'

const chord = (overrides: Partial<CommitShortcutKeys> = {}): CommitShortcutKeys => ({
  ctrlKey: false, metaKey: false, altKey: false, shiftKey: false,
  code: 'KeyK', key: 'k', repeat: false, altGraph: false, ...overrides,
})

it('Ctrl or ⌘ plus Alt plus K is the accelerator', () => {
  expect(isCommitShortcut(chord({ ctrlKey: true, altKey: true }))).toBe(true)
  expect(isCommitShortcut(chord({ metaKey: true, altKey: true }))).toBe(true)
  expect(isCommitShortcut(chord({ ctrlKey: true, metaKey: true, altKey: true }))).toBe(true)
})

it('the chord is matched by code, so macOS Option+K still fires', () => {
  expect(isCommitShortcut(chord({ metaKey: true, altKey: true, key: '˚' })), 'Option+K types "˚", not "k"').toBe(true)
  expect(isCommitShortcut(chord({ ctrlKey: true, altKey: true, code: '', key: 'k' })), 'a host without code falls back to the character').toBe(true)
  expect(isCommitShortcut(chord({ ctrlKey: true, altKey: true, code: '', key: 'K' })), 'the character is case-insensitive').toBe(true)
})

it('a held key never fires a second write', () => {
  expect(isCommitShortcut(chord({ ctrlKey: true, altKey: true, repeat: true }))).toBe(false)
  expect(isCommitShortcut(chord({ metaKey: true, altKey: true, repeat: true }))).toBe(false)
})

it('AltGr is never the accelerator', () => {
  // Windows reports AltGr as Ctrl+Alt; a layout that types a character with
  // AltGr+K would otherwise commit while the user is typing.
  expect(isCommitShortcut(chord({ ctrlKey: true, altKey: true, altGraph: true }))).toBe(false)
  expect(isCommitShortcut(chord({ metaKey: true, altKey: true, altGraph: true }))).toBe(false)
})

it('near misses never fire', () => {
  const cases: readonly (readonly [string, CommitShortcutKeys])[] = [
    ['Shift makes it a different chord', chord({ ctrlKey: true, altKey: true, shiftKey: true })],
    ['Alt alone', chord({ altKey: true })],
    ['Ctrl alone', chord({ ctrlKey: true })],
    ['Ctrl+Alt+J', chord({ ctrlKey: true, altKey: true, code: 'KeyJ', key: 'j' })],
    ['plain K', chord()],
  ]
  for (const [label, keys] of cases) {
    expect(isCommitShortcut(keys), label).toBe(false)
  }
})

it('only text-entry input types own typed characters', () => {
  for (const type of ['text', 'search', 'url', 'tel', 'email', 'password', 'number', 'date', 'time', 'TEXT']) {
    expect(isTextInputType(type), `${type} takes typed text`).toBe(true)
  }
  expect(isTextInputType(null), 'an INPUT without a type attribute is a text field').toBe(true)
  expect(isTextInputType('')).toBe(true)
  for (const type of ['checkbox', 'radio', 'button', 'submit', 'reset', 'file', 'range', 'color', 'hidden']) {
    expect(isTextInputType(type), `${type} takes no typed text`).toBe(false)
  }
})

/** The three DOM facts `ownsTypedText` reads. These cases run without a document,
 * so the rule is driven with a duck-typed element. */
interface TypedTextElement {
  readonly tagName: string
  getAttribute (name: string): string | null
  closest (selector: string): object | null
}

/** The rule reads only those members, so the stand-in is handed to it as one. */
const asElement = (el: TypedTextElement): Element => el as Element

/** The three DOM facts `ownsTypedText` reads, without a document. */
const fake = (
  tagName: string,
  { type = null, contenteditable = null }: { type?: string | null; contenteditable?: string | null } = {},
): Element => asElement({
  tagName,
  getAttribute: name => (name === 'type' ? type : contenteditable),
  // Mirrors `[contenteditable]:not([contenteditable="false"])`.
  closest: () => (contenteditable !== null && contenteditable !== 'false' ? { contenteditable } : null),
})

it('a text field owns its keystrokes; the Amend checkbox does not', () => {
  expect(ownsTypedText(fake('TEXTAREA')), 'the review comment box').toBe(true)
  expect(ownsTypedText(fake('INPUT', { type: 'search' })), 'the diff find field').toBe(true)
  expect(ownsTypedText(fake('INPUT', { type: null })), 'an untyped input is text').toBe(true)
  expect(ownsTypedText(fake('DIV', { contenteditable: 'true' })), 'a contenteditable editor').toBe(true)
  expect(ownsTypedText(fake('INPUT', { type: 'checkbox' })), 'the Amend checkbox keeps the accelerator alive').toBe(false)
  expect(ownsTypedText(fake('INPUT', { type: 'radio' }))).toBe(false)
  expect(ownsTypedText(fake('BUTTON')), 'a toolbar button').toBe(false)
  expect(ownsTypedText(fake('DIV', { contenteditable: 'false' })), 'contenteditable="false" is not an editor').toBe(false)
})
