/**
 * Release notes are a contract, not free prose. A stable release ships its body
 * in `docs/releases/<tag>.md` instead of retyping it on the release page, and a
 * pre-release keeps no change log at all. This test keeps the committed bodies
 * honest — one missing the English half, the verification section or the compare
 * link, or a pre-release file that crept into `docs/releases/`, is caught here
 * rather than on the release page.
 *
 * The upstream file also validated the format sources
 * (`.github/RELEASE_TEMPLATE.md` and `.github/PRERELEASE_BODY.md`); those belong
 * to the standalone repository's release workflow, not to this workspace.
 */
import { expect, it } from 'vitest'

import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const ROOT = new URL('../', import.meta.url)
const NOTES_DIR = fileURLToPath(new URL('docs/releases/', ROOT))

/** Headings every stable body must carry, in both languages. */
const REQUIRED_HEADINGS = ['## 主要变更', '## 安装', '## 验证', '## English', '## Install', '## Verification']

/** The compare link that closes each language half, with both tags spelled out. */
const COMPARE_LINK = /https:\/\/github\.com\/xbzbing\/dsh-git-panel\/compare\/v[0-9.]+\S*v[0-9.]+/

/** One `v…` tag inside a compare URL. */
const TAG_PATTERN = 'v\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?'

/** `<PREV>...<TAG>` with both tags captured. */
const COMPARE_TAGS = new RegExp(`https://github\\.com/xbzbing/dsh-git-panel/compare/(${TAG_PATTERN})\\.\\.\\.(${TAG_PATTERN})`)

/** `docs/releases/` records stable versions only — no `-prerelease` suffix. */
const NOTES_FILE = /^v\d+\.\d+\.\d+\.md$/

/** A pre-release tag carries a `-`: those are never published to npm. */
const PRERELEASE_TAG = /^v\d+\.\d+\.\d+-/

/** `dsh plugin --profile web add @xbzbing/dsh-git-panel@latest`. */
const NPM_INSTALL = /dsh plugin --profile web add @xbzbing\/dsh-git-panel@/

/** A GitHub Release asset URL, capturing the tag it points at. */
const ASSET_INSTALL = /releases\/download\/(v\S+?)\/xbzbing-dsh-git-panel-\S+\.tgz/

it('the body of the shipped version pins that exact version on npm', () => {
  const { version } = JSON.parse(readFileSync(fileURLToPath(new URL('package.json', ROOT)), 'utf8'))
  const body = new URL(`docs/releases/v${version}.md`, ROOT)
  // A pre-release has no body: its page is the notice, and its install is the
  // asset alone. A *stable* version without one would silently pass this check
  // (and only the release workflow would notice, after the gate), so the file is
  // required for it.
  if (/-/.test(version)) {
    expect(existsSync(body), `docs/releases/v${version}.md must not exist for a prerelease`).toBe(false)
    return
  }
  expect(existsSync(body), `docs/releases/v${version}.md is missing for the stable version ${version}`).toBe(true)
  const text = readFileSync(body, 'utf8')
  expect(text.includes(`@xbzbing/dsh-git-panel@${version}`), `docs/releases/v${version}.md must install @xbzbing/dsh-git-panel@${version}, not a floating tag`).toBeTruthy()
  expect(text, `docs/releases/v${version}.md must not install @latest`).not.toMatch(/@xbzbing\/dsh-git-panel@latest/)
})

it('every committed release body follows the template', () => {
  const files = existsSync(NOTES_DIR) ? readdirSync(NOTES_DIR).filter(name => name.endsWith('.md')) : []
  for (const name of files) {
    // A pre-release keeps no body: its page is the fixed notice, and its
    // changes are recorded once in the stable release that follows.
    expect(name, `docs/releases/${name} must be a stable version (pre-release bodies are not kept)`).toMatch(NOTES_FILE)
    const body = readFileSync(new URL(`docs/releases/${name}`, ROOT), 'utf8')
    for (const heading of REQUIRED_HEADINGS) {
      expect(body.includes(heading), `docs/releases/${name} is missing ${heading}`).toBeTruthy()
    }
    expect(body, `docs/releases/${name} must link the previous tag`).toMatch(COMPARE_LINK)
    const separator = body.indexOf('\n---\n')
    expect(separator > 0, `docs/releases/${name} must separate the Chinese and English halves with ---`).toBeTruthy()
    expect(body.indexOf('## English') > separator, `docs/releases/${name} must put English after the separator`).toBeTruthy()

    // The tag this body documents is its file name.
    const tag = name.replace(/\.md$/, '')

    // A stable release is on npm, and its asset URL points at its own tag.
    expect(body, `docs/releases/${name} must offer the npm install`).toMatch(NPM_INSTALL)
    const assets = [...body.matchAll(new RegExp(ASSET_INSTALL, 'g'))].map(m => m[1])
    expect(assets.length > 0, `docs/releases/${name} must offer the GitHub Release asset`).toBeTruthy()
    expect([...new Set(assets)], `docs/releases/${name} must link its own tag's asset`).toEqual([tag])
    expect(body, `docs/releases/${name} must record its changes`).toMatch(/^- \*\*/m)

    // Changelog baseline: compare against the previous *stable* tag, so the
    // notes cover everything since users' last stable version — never just the
    // delta from an rc / alpha of the same version.
    for (const match of body.matchAll(new RegExp(COMPARE_TAGS, 'g'))) {
      const [, prev, target] = match
      expect(target, `docs/releases/${name} must compare up to ${tag}`).toBe(tag)
      expect(prev, `docs/releases/${name} must compare against an earlier tag`).not.toBe(tag)
      expect(prev, `docs/releases/${name} is stable and must compare against the previous stable tag, not ${prev}`).not.toMatch(PRERELEASE_TAG)
    }
  }
})
