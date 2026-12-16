/**
 * Shared git test scaffolding for the pure-node half of the fixtures: running
 * real `git` commands to build repositories.
 *
 * Repositories are real (temporary directories). This module imports nothing
 * from `src/host/`, so a Client-face spec may use it; the host's subprocess
 * stand-in and configured runner live in `git-fixture.host.ts`. Callers that
 * create fixtures under a temp dir still import `tmp-ceiling.ts` themselves —
 * this module starts no git process on import.
 */
import { spawn as nodeSpawn } from 'node:child_process'

/**
 * Run one git command in `cwd`; rejects with its stderr on a non-zero exit.
 *
 * A fixture repository pins `core.autocrlf=false` as soon as it is created: the
 * host git configuration may turn it on (the Windows runner here does), and a
 * checkout would then write CRLF bytes the fixture never wrote.
 */
export async function runGit (cwd: string, args: string[]): Promise<void> {
  await spawnGit(cwd, args)
  if (args[0] === 'init' && !args.includes('--bare') && initTargetsCwd(args)) {
    await spawnGit(cwd, ['config', 'core.autocrlf', 'false'])
  }
}

/** `git init <path>` creates the repository somewhere else, where `cwd` is not
 * inside a repository and the pinned default above cannot apply. */
function initTargetsCwd (args: string[]): boolean {
  const valueFlags = new Set(['-b', '--initial-branch', '--separate-git-dir', '--template', '--object-format', '--ref-format'])
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!
    if (valueFlags.has(arg)) { i++; continue }
    if (!arg.startsWith('-')) return false
  }
  return true
}

function spawnGit (cwd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const c = nodeSpawn('git', args, { cwd })
    let err = ''
    c.stderr?.on('data', (d: Buffer) => { err += d.toString('utf8') })
    c.on('close', code => (code === 0 ? resolve() : reject(new Error('git ' + args.join(' ') + ': ' + err))))
  })
}
