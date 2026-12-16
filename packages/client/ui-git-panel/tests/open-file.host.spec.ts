/**
 * The platform argv that hands one file to the host's desktop.
 *
 * Only the running host's own arm is reachable through the panel, so every
 * platform is asked directly here: an opener that drifted (a shape the shell
 * would re-parse, or a missing arm) would otherwise only fail for users on the
 * platform this checkout does not run.
 */
import { expect, it } from 'vitest'

import { canOpenWithSystem, openerArgv } from '../src/host/open-file.ts'

it('each supported desktop gets its own opener argv', () => {
  // `start` is a cmd built-in and cannot be argv[0]; the rundll32 arm hands the
  // path to the registered handler without a shell ever seeing it.
  expect(openerArgv('darwin', '/tmp/page.html')).toEqual(['open', '/tmp/page.html'])
  expect(openerArgv('win32', 'C:\\tmp\\page.html')).toEqual(['rundll32', 'url.dll,FileProtocolHandler', 'C:\\tmp\\page.html'])
  expect(openerArgv('linux', '/tmp/page.html')).toEqual(['xdg-open', '/tmp/page.html'])
})

it('a platform with no registered opener yields no argv', () => {
  expect(openerArgv('freebsd', '/tmp/page.html')).toBe(null)
  expect(openerArgv('', '/tmp/page.html')).toBe(null)
})

it('canOpenWithSystem answers exactly when there is an argv to spawn', () => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    expect(canOpenWithSystem(platform), platform).toBe(true)
  }
  expect(canOpenWithSystem('freebsd')).toBe(false)
})
