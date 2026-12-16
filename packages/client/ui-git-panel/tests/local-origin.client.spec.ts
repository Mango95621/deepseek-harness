/**
 * local-origin: decides whether "open in the system browser" is meaningful.
 *
 * The panel may only offer it when the file is on the reader's own disk. The
 * one fact the client can check is the origin of the page it runs in, so this
 * locks the loopback spellings a browser can report and the conservative
 * fallback for everything else.
 */
import { expect, it } from 'vitest'

import { isLoopbackHostname, canOpenLocally } from '../src/client/testkit.ts'

it('loopback hostnames are recognised in every spelling a browser reports', () => {
  for (const host of ['127.0.0.1', 'localhost', 'LOCALHOST', '::1', '[::1]', '127.0.0.53', ' 127.0.0.1 ']) {
    expect(isLoopbackHostname(host), host).toBe(true)
  }
})

it('anything else is treated as a remote instance', () => {
  for (const host of ['', 'example.com', 'dsh.crazydb.com', 'db.baidu-dev.com', '10.0.0.4', '192.168.1.9',
    // A non-loopback address inside an IPv6 literal, and a lookalike host name.
    '[2001:db8::1]', 'localhost.example.com', '127.0.0.1.example.com']) {
    expect(isLoopbackHostname(host), host).toBe(false)
  }
})

it('local open needs both a loopback GUI and a host that can open files', () => {
  expect(canOpenLocally('127.0.0.1')).toBe(true)
  expect(canOpenLocally('127.0.0.1', false), 'an unsupported host never offers it').toBe(false)
  expect(canOpenLocally('dsh.crazydb.com'), 'a remote instance cannot open a local path').toBe(false)
})
