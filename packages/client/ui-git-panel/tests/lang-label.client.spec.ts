/**
 * langLabel: display spelling for the platform's shiki-style language ids.
 * The properties dialog's type row shows this verbatim, so the conventional
 * branding (TypeScript, not Typescript) is a user-facing contract.
 */
import { expect, it } from 'vitest'

import { langLabel } from '../src/client/testkit.ts'

it('langLabel uses conventional branding for known ids', () => {
  expect(langLabel('typescript')).toBe('TypeScript')
  expect(langLabel('javascript')).toBe('JavaScript')
  expect(langLabel('jsx')).toBe('JSX')
  expect(langLabel('tsx')).toBe('TSX')
  expect(langLabel('cpp')).toBe('C++')
  expect(langLabel('csharp')).toBe('C#')
  expect(langLabel('css')).toBe('CSS')
  expect(langLabel('html')).toBe('HTML')
})

it('langLabel falls back to first-letter capitalization', () => {
  expect(langLabel('abap')).toBe('Abap')
  expect(langLabel('zig')).toBe('Zig')
})
