import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { remoteSha } from '../src/main/remoteSha'

/**
 * Runs the real spawn path against stub shells, because what the deadline must stop is a process the
 * shell started, which only a real process tree has.
 */
let dir = ''
const leftovers: number[] = []

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'remote-sha-'))
})

afterAll(() => {
  for (const pid of leftovers) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      /* already gone */
    }
  }
  rmSync(dir, { recursive: true, force: true })
})

function stubShell(name: string, body: string): string {
  const path = join(dir, name)
  writeFileSync(path, `#!/bin/sh\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function exitsWithin(pid: number, ms: number): Promise<boolean> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (!alive(pid)) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return !alive(pid)
}

describe('remoteSha', () => {
  it('runs ls-remote for the url and branch, and resolves the tip commit', async () => {
    const args = join(dir, 'args')
    const shell = stubShell('ok', `printf '%s' "$2" > '${args}'\nprintf 'abc1234def\\trefs/heads/main\\n'`)
    await expect(remoteSha(shell, 'https://example.invalid/r.git', 'trunk', 5000)).resolves.toBe('abc1234def')
    expect(readFileSync(args, 'utf8')).toBe('git ls-remote https://example.invalid/r.git trunk')
  })

  it("rejects with git's error when the lookup fails", async () => {
    const shell = stubShell('fail', `echo 'fatal: unable to access' >&2\nexit 128`)
    await expect(remoteSha(shell, 'u', 'b', 5000)).rejects.toThrow('fatal: unable to access')
  })

  it('at the deadline, rejects and stops the process the shell started', async () => {
    const pidFile = join(dir, 'child.pid')
    // The shell answers SIGTERM by holding its pipes open for 2 s, so the rejection can't wait for close.
    const shell = stubShell('hang', `trap 'sleep 2; exit 0' TERM\nsleep 30 &\necho $! > '${pidFile}'\nwait`)
    const started = Date.now()
    await expect(remoteSha(shell, 'u', 'b', 1000)).rejects.toThrow('timeout')
    expect(Date.now() - started).toBeLessThan(1800)
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    leftovers.push(pid)
    expect(await exitsWithin(pid, 2000)).toBe(true)
  })
})
