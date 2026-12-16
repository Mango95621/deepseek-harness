/**
 * The `dbGitPanel` dictionaries: every locale DSH ships carries the full key set
 * of the zh source (the base dictionary the other seven translate from, per
 * AGENTS.md), with the same `{placeholders}` and no empty text. The platform
 * falls back to English per key, so a gap would not show a raw key — but it
 * would silently mix languages, which only this test catches.
 */
import { expect, it } from 'vitest'

import { DICTIONARIES } from '../src/client/testkit.ts'

const placeholders = (text: string): string => (text.match(/\{\w+\}/g) ?? []).sort().join(',')

/** Every dictionary as the flat key→text view these parity checks compare. */
const dictionaries: Record<string, Record<string, string>> = DICTIONARIES

/** The zh source dictionary the other seven translate from. */
const zh = dictionaries.zh
if (zh === undefined) throw new Error('the zh source dictionary is not registered')

it('the namespace registers every language DSH ships', () => {
  expect(Object.keys(DICTIONARIES)).toEqual(['zh', 'en', 'ja', 'es', 'fr', 'de', 'ru', 'pt'])
})

it('every dictionary carries exactly the Chinese key set', () => {
  const keys = Object.keys(zh)
  for (const [id, dict] of Object.entries(dictionaries)) {
    expect(Object.keys(dict).filter(k => !(k in zh)), `${id}: no extra keys`).toEqual([])
    expect(keys.filter(k => !(k in dict)), `${id}: no missing keys`).toEqual([])
  }
})

it('every translation keeps the placeholders and says something', () => {
  for (const [id, dict] of Object.entries(dictionaries)) {
    for (const [key, source] of Object.entries(zh)) {
      const text = dict[key]
      if (text === undefined) throw new Error(`${id}: ${key} is missing`)
      expect(placeholders(text), `${id} ${key}: placeholders`).toBe(placeholders(source))
      if (source !== '') expect(text.trim(), `${id} ${key}: empty text`).not.toBe('')
    }
  }
})

it('an inline-code template closes every identifier it opens', () => {
  // A sentence may mark identifiers with backticks (the start form renders each
  // as its own chip). An odd count in one dictionary would paint the rest of the
  // sentence as code, so every translation has to match the Chinese template.
  for (const [key, source] of Object.entries(zh)) {
    const ticks = (source.match(/`/g) ?? []).length
    if (ticks === 0) continue
    for (const [id, dict] of Object.entries(dictionaries)) {
      const text = dict[key]
      if (text === undefined) throw new Error(`${id}: ${key} is missing`)
      const count = (text.match(/`/g) ?? []).length
      expect(count % 2, `${id} ${key}: unbalanced backticks`).toBe(0)
      expect(count, `${id} ${key}: same number of identifiers as the source`).toBe(ticks)
    }
  }
})
