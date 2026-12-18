/**
 * The shared read of a pending write call's arguments: which paths it would write and what
 * text it carries, read from an open object the tool's own schema narrows only at dispatch.
 * @module
 */

import { describe, expect, it } from 'vitest'
import { BATCH_KEYS, DEFAULT_WRITE_TOOLS, TARGET_KEYS, TEXT_KEYS, writeTargets, writtenValues } from '../src/write-args.ts'

describe('the write family', () => {
  it('names the shipped writers', () => {
    expect(DEFAULT_WRITE_TOOLS).toEqual(['write', 'edit', 'multi_edit', 'apply_patch', 'str_replace'])
  })

  it('names the keys each read uses', () => {
    expect(TARGET_KEYS).toEqual(['file_path', 'path', 'filePath', 'target'])
    expect(TEXT_KEYS).toEqual(['content', 'new_string', 'new_str', 'newText'])
    expect(BATCH_KEYS).toEqual(['edits', 'changes'])
  })
})

describe('writtenValues', () => {
  it('reads the values a call holds under the keys', () => {
    expect(writtenValues({ file_path: 'a.ts', path: 'b.ts' }, TARGET_KEYS)).toEqual(['a.ts', 'b.ts'])
  })

  it('passes over a key the call does not carry, and an empty value', () => {
    expect(writtenValues({ file_path: 'a.ts', content: '' }, TEXT_KEYS)).toEqual([])
    expect(writtenValues({ file_path: 'a.ts' }, TEXT_KEYS)).toEqual([])
  })

  it('passes over a value that is not a string', () => {
    expect(writtenValues({ file_path: 7, content: null }, TARGET_KEYS)).toEqual([])
  })

  it('reads each entry of a batch writer', () => {
    expect(writtenValues({
      edits: [{ file_path: 'a.ts' }, { path: 'b.ts' }, { content: 'ignored' }],
    }, TARGET_KEYS)).toEqual(['a.ts', 'b.ts'])
  })

  it('reads the entries a batch writer holds under its other key', () => {
    expect(writtenValues({ changes: [{ new_string: 'one' }, { new_str: 'two' }] }, TEXT_KEYS))
      .toEqual(['one', 'two'])
  })

  it('passes over an entry that is not an object, and a batch value that is not a list', () => {
    expect(writtenValues({ edits: ['a.ts', 7, null, { file_path: 'b.ts' }] }, TARGET_KEYS)).toEqual(['b.ts'])
    expect(writtenValues({ edits: 'a.ts' }, TARGET_KEYS)).toEqual([])
  })

  it('answers nothing for arguments that carry no properties', () => {
    expect(writtenValues(null, TARGET_KEYS)).toEqual([])
    expect(writtenValues('file_path: a.ts', TARGET_KEYS)).toEqual([])
    expect(writtenValues(undefined, TARGET_KEYS)).toEqual([])
  })
})

describe('writeTargets', () => {
  it('reads the paths a write-tool call names', () => {
    expect(writeTargets('write', { file_path: 'a.ts' }, DEFAULT_WRITE_TOOLS)).toEqual(['a.ts'])
  })

  it('answers nothing for a call whose tool does not write', () => {
    expect(writeTargets('read', { file_path: 'a.ts' }, DEFAULT_WRITE_TOOLS)).toEqual([])
  })

  it('reads the family the caller names', () => {
    expect(writeTargets('custom', { file_path: 'a.ts' }, ['custom'])).toEqual(['a.ts'])
    expect(writeTargets('write', { file_path: 'a.ts' }, ['custom'])).toEqual([])
  })
})
