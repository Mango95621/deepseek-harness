/**
 * Editor helpers: language and indent inference, the LF editor buffer, the
 * pre-save JSON / XML / YAML checks, and the edit button state. The YAML cases
 * mirror the `yaml` 2.9.1 probe recorded in the design (custom tags are
 * warnings, real syntax problems are errors with a line and column).
 */
import { expect, it } from 'vitest'

import {
  editorLanguageFor, isJsoncName, isCodeWorkspacePath, checkedLanguageFor, toEditBuffer, inferIndentUnit, lineColumnAt,
  checkJson, checkXml, editAvailability, editBlockKey, validateYaml,
  registerEditMount, hasUnsavedEdit, hasStashedUnsavedEdit, discardUnsavedEdit,
  stashDraft, takeStashedDraft, restoreStashedDraft, resetEditStore,
} from '../src/client/testkit.ts'
import type { EditDraft } from '../src/client/edit-store.ts'
import type { FileState } from '../src/client/files-preview.tsx'
import type { GitPanelRemote } from '../src/client/rpc.ts'

/** The edit button reads a preview state; these cases hand it the state the panel
 * would, so a fixture carries the fields the button does not read. */
const availability = (file: FileState) => editAvailability(file)

/** A text preview state; the cases vary what the edit button reads off it. */
const textState = (over: Partial<Extract<FileState, { kind: 'text' }>> = {}): FileState => ({
  kind: 'text', path: 'a.md', content: '', lines: 0, ...over,
})

/** The draft's remote face; nothing in these cases reaches the host through it. */
function unusedRemote (): GitPanelRemote {
  const unused = async (): Promise<never> => { throw new Error('the edit store never reaches the host') }
  return { snapshot: unused, run: unused, query: unused, suggest: unused, version: unused, openFile: unused, writeFile: unused }
}

/** A node the parser reports; `checkXml` reads its namespace and its message. */
interface ParserErrorNode {
  readonly namespaceURI: string | null
  readonly textContent: string | null
}

/** The document double's only read member. */
interface ParserDocument {
  getElementsByTagName (name: string): ArrayLike<ParserErrorNode>
}

/** A `DOMParser` stand-in: the check asks it for the parsererror elements. */
function parser (...nodes: ParserErrorNode[]): { parseFromString(text: string, type: 'application/xml'): Document } {
  const parsed: ParserDocument = { getElementsByTagName: () => nodes }
  return { parseFromString: () => parsed as Document }
}

it('editor language per allow-listed file', () => {
  expect(editorLanguageFor('a/b.JSON')).toBe('json')
  expect(editorLanguageFor('hub/lab.code-workspace'), 'the VS Code workspace file is JSON').toBe('json')
  expect(editorLanguageFor('pom.xml')).toBe('xml')
  expect(editorLanguageFor('README.md')).toBe('markdown')
  expect(editorLanguageFor('notes.markdown')).toBe('markdown')
  expect(editorLanguageFor('ci.yml')).toBe('yaml')
  expect(editorLanguageFor('Cargo.toml')).toBe('toml')
  for (const name of ['app.properties', 'setup.cfg', 'php.ini', '.editorconfig', 'sub/.env', '.env.local', '.env.production']) expect(editorLanguageFor(name), name).toBe('properties')
  for (const name of ['a.txt', 'nginx.conf', '.gitignore', '.gitattributes']) expect(editorLanguageFor(name), name).toBe('text')
  expect(editorLanguageFor('.env.json'), 'a variant naming its own format keeps it').toBe('json')
})

it('JSONC names skip the JSON check; XML and YAML are checked', () => {
  for (const name of ['tsconfig.json', 'tsconfig.build.json', 'jsconfig.json', '.vscode/settings.json', 'x/.devcontainer.json', 'devcontainer.json', '.eslintrc.json', 'pkg/babel.config.json', 'deno.json']) {
    expect(isJsoncName(name), name).toBe(true)
    expect(checkedLanguageFor(name), name).toBe(null)
  }
  // A `.code-workspace` file is not on the JSONC list: it is validated as
  // plain JSON before a save (comments and trailing commas are reported, with
  // "save anyway" still available).
  expect(isJsoncName('hub/lab.code-workspace')).toBe(false)
  expect(isJsoncName('team.CODE-WORKSPACE')).toBe(false)
  expect(checkedLanguageFor('hub/lab.code-workspace')).toBe('json')
  expect(isJsoncName('.code-workspace'), 'a file literally named .code-workspace is not a workspace file').toBe(false)
  expect(isCodeWorkspacePath('hub/lab.code-workspace')).toBe(true)
  expect(isCodeWorkspacePath('a/b/TEAM.CODE-WORKSPACE')).toBe(true)
  expect(isCodeWorkspacePath('.code-workspace'), 'no stem, no extension').toBe(false)
  expect(isCodeWorkspacePath('lab.code-workspace.json')).toBe(false)
  expect(checkedLanguageFor('package.json')).toBe('json')
  expect(checkedLanguageFor('a.xml')).toBe('xml')
  expect(checkedLanguageFor('a.yaml')).toBe('yaml')
  expect(checkedLanguageFor('a.toml')).toBe(null)
})

it('editor buffer drops the BOM and folds CRLF / CR to LF', () => {
  expect(toEditBuffer('\uFEFFa\r\nb\rc\n')).toBe('a\nb\nc\n')
  expect(toEditBuffer('plain')).toBe('plain')
})

it('indent unit follows the file', () => {
  expect(inferIndentUnit('a:\n\tb: 1\n')).toBe('\t')
  expect(inferIndentUnit('{\n    "a": {\n        "b": 1\n    }\n}\n')).toBe('    ')
  expect(inferIndentUnit('a:\n  b:\n    c: 1\n')).toBe('  ')
  expect(inferIndentUnit('no indent\n')).toBe('  ')
})

it('JSON check reports a 1-based line and column', () => {
  expect(checkJson('{"a": 1}')).toBe(null)
  const issue = checkJson('{\n  "a": 1,\n  "b": \n}')
  expect(issue !== null).toBeTruthy()
  expect(issue!.line).toBe(4)
  expect(issue!.column).toBe(1)
  expect(issue!.count).toBe(1)
  expect(issue!.message).toMatch(/unexpected "}"/)
  expect(lineColumnAt('ab\ncd', 4)).toEqual({ line: 2, column: 2 })
  // A character that prints as nothing is named by its code point.
  expect(checkJson('\uFEFF{}')!.message).toMatch(/U\+FEFF/)
  const cases: [string, number, number][] = [
    ['{"a": 1,}', 1, 9], ['[1, 2', 1, 6], ['{"a" 1}', 1, 6], ['"a\\u12"', 1, 3], ['{"a": tru}', 1, 7],
    ['{"a": 01}', 1, 8], ['{"a": 1}\nx', 2, 1], ['{"a": "x\ny"}', 1, 9],
  ]
  for (const [text, line, column] of cases) {
    const found = checkJson(text)
    expect(found !== null, text).toBeTruthy()
    expect([found!.line, found!.column], text).toEqual([line, column])
  }
})

it('XML check reads the parser error location, ignoring a document element named parsererror', () => {
  expect(checkXml('<a/>', parser())).toBe(null)
  const chromium = parser({ namespaceURI: 'http://www.w3.org/1999/xhtml', textContent: 'This page contains the following errors:error on line 3 at column 5: Opening and ending tag mismatch' })
  const issue = checkXml('<a>\n<b>\n</a>', chromium)
  expect(issue!.line).toBe(3)
  expect(issue!.column).toBe(5)
  const firefox = parser({ namespaceURI: 'http://www.mozilla.org/newlayout/xml/parsererror.xml', textContent: 'XML Parsing Error: mismatched tag\nLine Number 2, Column 3:' })
  expect(checkXml('x', firefox)!.line).toBe(2)
  expect(checkXml('<r><parsererror/></r>', parser({ namespaceURI: null, textContent: '' }))).toBe(null)
})

it('YAML check: custom tags pass, real errors carry their position', () => {
  expect(validateYaml('Resources:\n  Bucket:\n    Name: !Ref Name\n    Arn: !GetAtt Bucket.Arn\n')).toBe(null)
  expect(validateYaml('test:\n  script:\n    - !reference [.setup, script]\n')).toBe(null)
  expect(validateYaml('a: 1\nb:\n  - x\n')).toBe(null)
  const duplicate = validateYaml('a: 1\na: 2\n')
  expect([duplicate!.line, duplicate!.column]).toEqual([2, 1])
  const tab = validateYaml('a:\n\tb: 1\n')
  expect([tab!.line, tab!.column]).toEqual([2, 1])
  const quote = validateYaml('a: "open\nb: 2\n')
  expect(quote !== null && quote.line >= 1).toBeTruthy()
  // An error in the second document of a multi-document stream is still found.
  const second = validateYaml('a: 1\n---\nb: [1, 2\nc: 3\n')
  expect(second !== null && second.line >= 3, JSON.stringify(second)).toBeTruthy()
})

it('edit button: hidden without host edit facts, disabled with a reason, ready otherwise', () => {
  expect(availability(textState({ path: 'a.js' }))).toEqual({ state: 'hidden' })
  expect(availability({ kind: 'binary', path: 'a.bin' })).toEqual({ state: 'hidden' })
  expect(availability(textState({ sha256: 'x', edit: { ok: true, eol: 'lf', bom: false } }))).toEqual({ state: 'ready' })
  expect(availability(textState({ edit: { ok: false, reason: 'encoding' } }))).toEqual({ state: 'disabled', reason: 'files.editBlockedEncoding' })
  expect(availability({ kind: 'tooLarge', path: 'a.json', edit: { ok: false, reason: 'too-large' } })).toEqual({ state: 'disabled', reason: 'files.editBlockedTooLarge' })
  expect(availability(textState({ path: 'a.json', edit: { ok: false, reason: 'read-only' } }))).toEqual({ state: 'disabled', reason: 'files.editBlockedReadOnly' })
  expect(editBlockKey('mixed-eol')).toBe('files.editBlockedMixedEol')
})

const draft = (dirty: boolean, path = 'a.md'): EditDraft => ({
  id: 1, path, dirty, remote: unusedRemote(), text: '', baseline: '', baseSha256: 'x', eol: 'lf', bom: false, rootKey: '', rootPath: null,
})

it('edit store: a session is unsaved while any of its mounts or its stash is', () => {
  resetEditStore()
  const a = registerEditMount('s1', () => undefined)
  const b = registerEditMount('s1', () => undefined)
  a.setDirty(true)
  // A second panel of the same session mounting clean does not clear the first.
  b.setDirty(false)
  expect(hasUnsavedEdit('s1')).toBe(true)
  expect(hasUnsavedEdit('s2')).toBe(false)
  a.setDirty(false)
  expect(hasUnsavedEdit('s1')).toBe(false)
  // The unmount parks the draft; it still counts until a mount takes it.
  a.release()
  stashDraft('s1', draft(true))
  expect(hasUnsavedEdit('s1')).toBe(true)
  expect(hasStashedUnsavedEdit('s1')).toBe(true)
  // A clean draft from the other panel never replaces a parked unsaved one.
  b.release()
  stashDraft('s1', null)
  stashDraft('s1', draft(false))
  expect(takeStashedDraft('s1')!.dirty).toBe(true)
  expect(takeStashedDraft('s1'), 'taken once').toBe(null)
  expect(hasUnsavedEdit('s1')).toBe(false)
})

it('edit store: restoring keeps a dirty draft whose selection moved; only a clean mismatch is dropped', () => {
  resetEditStore()
  // The other panel of the session left a different selection in the shared
  // browser cache, so this mount restores onto another file than the parked
  // draft was made on.
  stashDraft('s1', draft(true))
  expect(restoreStashedDraft('s1', 'other.md'), 'a mismatched selection restores nothing').toBe(null)
  expect(hasStashedUnsavedEdit('s1'), 'the unsaved draft stays parked and keeps the unload prompt').toBe(true)
  expect(hasUnsavedEdit('s1'), 'and still counts as unsaved').toBe(true)
  expect(restoreStashedDraft('s1', 'a.md')?.dirty, 'the mount on its file still gets it').toBe(true)
  expect(takeStashedDraft('s1'), 'taken once for real').toBe(null)
  // A clean draft that matches nothing is expired browser state: dropped.
  stashDraft('s1', draft(false, 'clean.md'))
  expect(restoreStashedDraft('s1', 'gone.md')).toBe(null)
  expect(takeStashedDraft('s1'), 'nothing left parked').toBe(null)
  expect(hasUnsavedEdit('s1')).toBe(false)
  resetEditStore()
})

it('edit store: a discard reaches every mount of the session and the stash', () => {
  resetEditStore()
  const dropped: string[] = []
  const a = registerEditMount('s1', () => dropped.push('a'))
  registerEditMount('s1', () => dropped.push('b'))
  registerEditMount('s2', () => dropped.push('c'))
  a.setDirty(true)
  stashDraft('s1', draft(true))
  discardUnsavedEdit('s1')
  expect(dropped.sort()).toEqual(['a', 'b'])
  expect(takeStashedDraft('s1'), 'a discarded draft cannot come back from the stash').toBe(null)
  expect(hasUnsavedEdit('s1')).toBe(false)
  resetEditStore()
})
