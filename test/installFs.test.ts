import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installLayout, slotExe, type InstallLayout, type Ready } from '../src/main/install-core'
import {
  buildRunning,
  exeSpellings,
  foreignTarget,
  inodeOf,
  installBundle,
  leftovers,
  readReady,
  readState,
  repairTarget,
  rollbackContents,
  samePath,
  stageBundle,
  swapContents,
  writeState
} from '../src/main/install-fs'

const C = 'cccccccccccccccccccccccccccccccccccccccc'
const D = 'dddddddddddddddddddddddddddddddddddddddd'
const NAME = 'Switchboard'

let root: string
let l: InstallLayout

/** A bundle of a few files: an executable, a marker naming the build, and build-info.json. */
function fakeBundle(at: string, marker: string, sha = C, cloneRoot = '/Users/example/src/switchboard'): string {
  mkdirSync(join(at, 'Contents', 'MacOS'), { recursive: true })
  mkdirSync(join(at, 'Contents', 'Resources'), { recursive: true })
  writeFileSync(join(at, 'Contents', 'MacOS', NAME), '#!/bin/sh\n')
  writeFileSync(join(at, 'Contents', 'Resources', 'marker'), marker)
  writeFileSync(
    join(at, 'Contents', 'Resources', 'build-info.json'),
    JSON.stringify({ schema: 1, sha, version: '1.0.0', appId: 'dev.example.app', productName: NAME, cloneRoot })
  )
  return at
}
const marker = (bundleOrSlot: string): string => readFileSync(join(bundleOrSlot, 'Contents', 'Resources', 'marker'), 'utf8')
const ready = (sha: string): Ready => ({ sha, version: '1.0.0', dir: `next-${sha}` })
const cp = (from: string, to: string): void => cpSync(from, to, { recursive: true })

/** Stage a complete slot for `sha` and point READY at it. */
function staged(sha: string, mark: string): void {
  stageBundle(fakeBundle(join(root, `src-${sha}`), mark, sha), l, cp)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'install-fs-'))
  l = installLayout(join(root, 'Applications'), NAME)
  mkdirSync(l.dir)
  fakeBundle(l.app, 'old')
})
afterEach(() => {
  // Tests that make a folder undeletable leave it so; restore write access so the cleanup can remove it.
  spawnSync('/bin/chmod', ['-R', 'u+w', root])
  rmSync(root, { recursive: true, force: true })
})

describe('swapContents', () => {
  it('moves the staged Contents in, the old one to prev, and leaves only Contents in the bundle', () => {
    staged(D, 'new')
    expect(swapContents(l, ready(D))).toEqual({ ok: true })
    expect(marker(l.app)).toBe('new')
    expect(readFileSync(join(l.prev, 'Resources', 'marker'), 'utf8')).toBe('old')
    expect(readdirSync(l.app)).toEqual(['Contents'])
    expect(existsSync(l.ready)).toBe(false)
  })

  it('puts the old Contents back when the second rename fails, and keeps READY for the next quit', () => {
    staged(D, 'new')
    let calls = 0
    const rename = (a: string, b: string): void => {
      calls += 1
      if (calls === 2) throw Object.assign(new Error('denied'), { code: 'EPERM' })
      renameSync(a, b)
    }
    expect(swapContents(l, ready(D), rename)).toEqual({ ok: false, code: 'EPERM', rolledBack: true })
    expect(marker(l.app)).toBe('old')
    expect(readReady(l)).toEqual(ready(D))
  })

  it('moves nothing when the first rename fails', () => {
    staged(D, 'new')
    const rename = (): void => {
      throw Object.assign(new Error('denied'), { code: 'EPERM' })
    }
    expect(swapContents(l, ready(D), rename)).toEqual({ ok: false, code: 'EPERM', rolledBack: false })
    expect(marker(l.app)).toBe('old')
    expect(marker(join(l.update, `next-${D}`))).toBe('new')
  })

  it('swaps from the slot READY names, not the newest slot on disk', () => {
    staged(C, 'build-c')
    const older = join(l.update, `next-${C}`)
    utimesSync(older, new Date(1000), new Date(1000))
    const newer = join(l.update, `next-${D}`)
    fakeBundle(newer, 'build-d', D)
    expect(readReady(l)?.dir).toBe(`next-${C}`)
    expect(swapContents(l, readReady(l)!)).toEqual({ ok: true })
    expect(marker(l.app)).toBe('build-c')
    expect(marker(newer)).toBe('build-d')
  })
})

describe('rollbackContents', () => {
  beforeEach(() => {
    mkdirSync(l.update, { recursive: true })
    fakeBundle(join(l.update, 'prev-src'), 'previous')
    renameSync(join(l.update, 'prev-src', 'Contents'), l.prev)
  })
  const prevMarker = (): string => readFileSync(join(l.prev, 'Resources', 'marker'), 'utf8')

  it('makes prev the live Contents again and moves the rejected one aside', () => {
    expect(rollbackContents(l)).toEqual({ ok: true })
    expect(marker(l.app)).toBe('previous')
    expect(existsSync(l.prev)).toBe(false)
    const bad = readdirSync(l.update).filter((n) => n.startsWith('bad-'))
    expect(bad.map((n) => readFileSync(join(l.update, n, 'Resources', 'marker'), 'utf8'))).toEqual(['old'])
  })

  it('moves nothing when moving the rejected Contents aside fails', () => {
    const rename = (): void => {
      throw Object.assign(new Error('denied'), { code: 'EPERM' })
    }
    expect(rollbackContents(l, rename)).toEqual({ ok: false, code: 'EPERM', rolledBack: false })
    expect(marker(l.app)).toBe('old')
    expect(prevMarker()).toBe('previous')
  })

  it('puts the rejected Contents back when restoring prev fails, so the install still has one', () => {
    let calls = 0
    const rename = (a: string, b: string): void => {
      calls += 1
      if (calls === 2) throw Object.assign(new Error('denied'), { code: 'EPERM' })
      renameSync(a, b)
    }
    expect(rollbackContents(l, rename)).toEqual({ ok: false, code: 'EPERM', rolledBack: true })
    expect(marker(l.app)).toBe('old')
    expect(prevMarker()).toBe('previous')
  })
})

describe('stageBundle', () => {
  it('writes READY only after the copy completes', () => {
    const src = fakeBundle(join(root, 'src'), 'new', D)
    const failing = (): void => {
      throw new Error('disk full')
    }
    expect(() => stageBundle(src, l, failing)).toThrow('disk full')
    expect(existsSync(l.ready)).toBe(false)
  })

  it('a restage flips READY only once its slot is complete, and never deletes the slot READY named', () => {
    staged(C, 'build-c')
    const before = readFileSync(l.ready, 'utf8')
    const src = fakeBundle(join(root, 'src-d'), 'build-d', D)
    const halfCopy = (from: string, to: string): void => {
      mkdirSync(join(to, 'Contents', 'Resources'), { recursive: true })
      cpSync(join(from, 'Contents', 'Resources'), join(to, 'Contents', 'Resources'), { recursive: true })
      throw new Error('killed mid-copy')
    }
    expect(() => stageBundle(src, l, halfCopy)).toThrow('killed mid-copy')
    expect(readFileSync(l.ready, 'utf8')).toBe(before)
    expect(marker(join(l.update, `next-${C}`))).toBe('build-c')

    expect(stageBundle(src, l, cp)).toEqual(ready(D))
    expect(readReady(l)?.dir).toBe(`next-${D}`)
    expect(marker(join(l.update, `next-${D}`))).toBe('build-d')
    expect(marker(join(l.update, `next-${C}`))).toBe('build-c')
  })

  it('leaves a build already staged under READY untouched', () => {
    staged(C, 'build-c')
    const src = fakeBundle(join(root, 'again'), 'rebuilt-c', C)
    let copied = false
    expect(stageBundle(src, l, () => (copied = true))).toEqual(ready(C))
    expect(copied).toBe(false)
    expect(marker(join(l.update, `next-${C}`))).toBe('build-c')
  })

  it('replaces a staged build of the same commit made from another clone path', () => {
    staged(C, 'build-c')
    const moved = fakeBundle(join(root, 'moved'), 'moved-c', C, '/Users/example/elsewhere/switchboard')
    expect(stageBundle(moved, l, cp)).toEqual(ready(C))
    expect(marker(join(l.update, `next-${C}`))).toBe('moved-c')
    expect(readReady(l)).toEqual(ready(C))
  })

  it('an interrupted recopy into the slot READY names leaves nothing to apply', () => {
    staged(C, 'build-c')
    const moved = fakeBundle(join(root, 'moved'), 'moved-c', C, '/Users/example/elsewhere/switchboard')
    // The executable lands before the copy dies, so the slot looks complete.
    const halfCopy = (from: string, to: string): void => {
      mkdirSync(join(to, 'Contents', 'MacOS'), { recursive: true })
      cpSync(join(from, 'Contents', 'MacOS'), join(to, 'Contents', 'MacOS'), { recursive: true })
      throw new Error('killed mid-copy')
    }
    expect(() => stageBundle(moved, l, halfCopy)).toThrow('killed mid-copy')
    expect(readReady(l)).toBeNull()
  })
})

describe('installBundle', () => {
  // A stand-in for the process list: no process at all, or one running the replaced bundle.
  const nobody = (): string => ''
  const runningFrom = (exe: string) => (): string => `/sbin/launchd\n${exe}\n`

  it('keeps the replaced bundle aside while it may still be running, and removes it otherwise', () => {
    const src = fakeBundle(join(root, 'src'), 'new', D)
    installBundle(src, l, { keepOutgoing: true }, nobody)
    expect(marker(l.app)).toBe('new')
    expect(marker(l.outgoing)).toBe('old')

    installBundle(fakeBundle(join(root, 'src2'), 'newer', D), l, { keepOutgoing: false }, nobody)
    expect(marker(l.app)).toBe('newer')
    expect(existsSync(l.outgoing)).toBe(false)
  })

  it('a reinstall of the build being counted starts its count again', () => {
    writeState(l, { health: { sha: D, attempts: 2 }, rejectedSha: C })
    installBundle(fakeBundle(join(root, 'src'), 'rebuilt', D), l, { keepOutgoing: false }, nobody)
    expect(readState(l)).toEqual({ health: { sha: D, attempts: 0 }, rejectedSha: C })
  })

  // A directory whose entries can't be deleted makes removing the tree that holds it fail.
  it('clears the superseded stage even when the replaced bundle can\'t be removed', () => {
    staged(C, 'build-c')
    writeState(l, { health: { sha: D, attempts: 2 } })
    chmodSync(join(l.app, 'Contents', 'Resources'), 0o555)
    installBundle(fakeBundle(join(root, 'src'), 'new', D), l, { keepOutgoing: false }, nobody)
    expect(marker(l.app)).toBe('new')
    expect(existsSync(l.ready)).toBe(false)
    expect(existsSync(join(l.update, `next-${C}`))).toBe(false)
    expect(readState(l)).toEqual({ health: { sha: D, attempts: 0 } })
  })

  it('withdraws READY and restarts the launch count before removing anything', () => {
    staged(C, 'build-c')
    mkdirSync(l.prev, { recursive: true })
    writeState(l, { health: { sha: D, attempts: 2 } })
    chmodSync(join(l.update, `next-${C}`, 'Contents', 'Resources'), 0o555)
    // The process list is read just before the removals, so it sees what an interrupted removal leaves.
    let atRemoval: unknown = null
    const observe = (): string => {
      atRemoval = { ready: existsSync(l.ready), state: readState(l), slot: existsSync(slotExe(l, `next-${C}`)) }
      return ''
    }
    installBundle(fakeBundle(join(root, 'src'), 'new', D), l, { keepOutgoing: false }, observe)
    expect(atRemoval).toEqual({ ready: false, state: { health: { sha: D, attempts: 0 } }, slot: true })
    expect(marker(l.app)).toBe('new')
    expect(existsSync(l.ready)).toBe(false)
    expect(readState(l)).toEqual({ health: { sha: D, attempts: 0 } })
    expect(existsSync(l.outgoing)).toBe(false)
  })

  it('keeps the replaced bundle when the app was opened during the copy', () => {
    installBundle(fakeBundle(join(root, 'src'), 'new', D), l, { keepOutgoing: false }, runningFrom(l.exe))
    expect(marker(l.app)).toBe('new')
    expect(marker(l.outgoing)).toBe('old')
  })

  it('keeps the replaced bundle when the process list can\'t be read', () => {
    const unreadable = (): string => {
      throw new Error('ps failed')
    }
    installBundle(fakeBundle(join(root, 'src'), 'new', D), l, { keepOutgoing: false }, unreadable)
    expect(marker(l.outgoing)).toBe('old')
  })

  // A process reports the letter case on disk, which the new bundle's rename replaces.
  it.runIf(existsSync(tmpdir().toUpperCase()))('finds the app running under the replaced bundle\'s letter case', () => {
    renameSync(l.app, join(l.dir, `${NAME.toLowerCase()}.APP`))
    const onDisk = realpathSync.native(l.exe)
    expect(onDisk).toContain(`${NAME.toLowerCase()}.APP`)
    installBundle(fakeBundle(join(root, 'src'), 'new', D), l, { keepOutgoing: false }, runningFrom(onDisk))
    expect(marker(l.app)).toBe('new')
    expect(marker(l.outgoing)).toBe('old')
  })

  it('installs into an empty folder', () => {
    rmSync(l.app, { recursive: true })
    installBundle(fakeBundle(join(root, 'src'), 'new', D), l, { keepOutgoing: false }, nobody)
    expect(marker(l.app)).toBe('new')
    expect(existsSync(l.outgoing)).toBe(false)
  })

  // Moving a folder to another parent needs write access to it, so a read-only copy can't move in.
  it('puts the replaced app back when the new bundle can\'t be moved into place', () => {
    const src = fakeBundle(join(root, 'src'), 'new', D)
    chmodSync(src, 0o555)
    expect(() => installBundle(src, l, { keepOutgoing: false }, nobody)).toThrow(expect.objectContaining({ code: 'EACCES' }))
    expect(marker(l.app)).toBe('old')
    expect(existsSync(l.outgoing)).toBe(false)
    // With no app to put back, the failure is the copy's own.
    rmSync(l.app, { recursive: true })
    chmodSync(l.incoming, 0o755)
    expect(() => installBundle(src, l, { keepOutgoing: false }, nobody)).toThrow(expect.objectContaining({ code: 'EACCES' }))
    expect(existsSync(l.app)).toBe(false)
  })

  it('clears a staged update, which the fresh install supersedes', () => {
    staged(C, 'build-c')
    installBundle(fakeBundle(join(root, 'src'), 'new', D), l, { keepOutgoing: false }, nobody)
    expect(existsSync(l.ready)).toBe(false)
    expect(existsSync(join(l.update, `next-${C}`))).toBe(false)
  })
})

describe('foreignTarget', () => {
  const plist = (id: string): string =>
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string></dict></plist>\n`

  it('reads the identifier of the bundle at the install path', () => {
    writeFileSync(join(l.app, 'Contents', 'Info.plist'), plist('com.example.other'))
    expect(foreignTarget(l, 'dev.example.app')).toBe(true)
    writeFileSync(join(l.app, 'Contents', 'Info.plist'), plist('dev.example.app'))
    expect(foreignTarget(l, 'dev.example.app')).toBe(false)
  })

  it('treats a bundle without Contents as nobody\'s', () => {
    rmSync(join(l.app, 'Contents'), { recursive: true })
    expect(foreignTarget(l, 'dev.example.app')).toBe(false)
  })
})

describe('leftovers', () => {
  it('leaves out a replaced bundle that holds the executable this process started from', () => {
    const own = inodeOf(l.exe)
    installBundle(fakeBundle(join(root, 'src'), 'new', D), l, { keepOutgoing: true }, () => '')
    mkdirSync(join(l.update, 'trash-1'))
    const trash = join(l.update, 'trash-1')
    expect(leftovers(l, own).sort()).toEqual([trash])
    expect(leftovers(l, inodeOf(l.exe)).sort()).toEqual([l.outgoing, trash])
    expect(leftovers(l, null).sort()).toEqual([l.outgoing, trash])
  })

  it('never offers a copy that may still be in progress', () => {
    mkdirSync(l.incoming, { recursive: true })
    expect(leftovers(l, null)).toEqual([])
  })
})

describe('a symlinked install folder', () => {
  let linked: InstallLayout

  beforeEach(() => {
    symlinkSync(l.dir, join(root, 'Linked'))
    linked = installLayout(join(root, 'Linked'), NAME)
  })

  it('names the same bundle through the link and directly', () => {
    expect(samePath(l.app, linked.app)).toBe(true)
    fakeBundle(join(root, 'Other.app'), 'other')
    expect(samePath(join(root, 'Other.app'), linked.app)).toBe(false)
  })

  // A case-insensitive volume finds the bundle under any letter case, and a process reports the case on disk.
  it.runIf(existsSync(tmpdir().toUpperCase()))('names the same bundle when only the letter case differs', () => {
    expect(samePath(join(l.dir, `${NAME.toLowerCase()}.app`), l.app)).toBe(true)
  })

  it('offers both spellings of the executable for the running check', () => {
    expect(exeSpellings(linked)).toEqual([linked.exe, realpathSync(l.exe)])
  })
})

describe('repairTarget', () => {
  it('restores Contents from prev after a crash between the renames', () => {
    mkdirSync(l.update, { recursive: true })
    renameSync(join(l.app, 'Contents'), l.prev)
    expect(repairTarget(l)).toBe(true)
    expect(marker(l.app)).toBe('old')
    expect(existsSync(l.prev)).toBe(false)
  })

  it('leaves a bundle that still has Contents alone', () => {
    mkdirSync(l.update, { recursive: true })
    fakeBundle(join(l.update, 'prev-src'), 'stale')
    renameSync(join(l.update, 'prev-src', 'Contents'), l.prev)
    expect(repairTarget(l)).toBe(false)
    expect(marker(l.app)).toBe('old')
    expect(existsSync(l.prev)).toBe(true)
  })
})

describe('the build lock holder', () => {
  let child: ChildProcess | null = null
  // A process that idles under a script named like the real one.
  const fakeSetup = (): ChildProcess => {
    mkdirSync(join(root, 'scripts'), { recursive: true })
    writeFileSync(join(root, 'scripts', 'setup.mjs'), 'setInterval(() => {}, 1000)\n')
    child = spawn(process.execPath, [join(root, 'scripts', 'setup.mjs')], { stdio: 'ignore' })
    return child
  }
  afterEach(() => {
    child?.kill()
    child = null
  })

  it('counts a live setup run and nothing else that holds its pid', () => {
    expect(buildRunning(fakeSetup().pid!)).toBe(true)
    // This test's own process is alive, but it is not a setup run.
    expect(buildRunning(process.pid)).toBe(false)
  })

  it('does not count a pid that has exited', async () => {
    const c = fakeSetup()
    const pid = c.pid!
    await new Promise((resolve) => {
      c.on('exit', resolve)
      c.kill()
    })
    expect(buildRunning(pid)).toBe(false)
  })

  // The real script, copied into a folder that isn't a clone: past the lock check it stops with exit 1.
  // Its .nvmrc comes along, because setup checks the Node version before the lock.
  const hasTools = spawnSync('xcode-select', ['-p']).status === 0
  const runSetup = (lockPid: number): number | null => {
    const project = join(root, 'project')
    mkdirSync(join(project, 'scripts'), { recursive: true })
    cpSync(fileURLToPath(new URL('../scripts/setup.mjs', import.meta.url)), join(project, 'scripts', 'setup.mjs'))
    cpSync(fileURLToPath(new URL('../.nvmrc', import.meta.url)), join(project, '.nvmrc'))
    writeFileSync(join(project, '.switchboard-build.json'), JSON.stringify({ pid: lockPid, sha: C }))
    return spawnSync(process.execPath, [join(project, 'scripts', 'setup.mjs')], { stdio: 'ignore' }).status
  }

  it.runIf(hasTools)('setup waits for a live setup run, and ignores a lock whose pid now runs something else', () => {
    expect(runSetup(fakeSetup().pid!)).toBe(50)
    expect(runSetup(process.pid)).toBe(1)
  })
})

describe("setup's Node check", () => {
  // The real script in a folder that isn't a clone, so a run that gets past the check stops soon after.
  const runSetup = (nvmrc: string) => {
    const project = join(root, 'project')
    mkdirSync(join(project, 'scripts'), { recursive: true })
    cpSync(fileURLToPath(new URL('../scripts/setup.mjs', import.meta.url)), join(project, 'scripts', 'setup.mjs'))
    writeFileSync(join(project, '.nvmrc'), nvmrc)
    return spawnSync(process.execPath, [join(project, 'scripts', 'setup.mjs')], { encoding: 'utf8' })
  }
  const major = Number(process.versions.node.split('.')[0])

  it.each([
    ['newer', major - 1],
    ['older', major + 1]
  ])('stops when this Node is %s than the major .nvmrc names', (_how, pinned) => {
    const r = runSetup(`${pinned}\n`)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain(`Switchboard needs Node ${pinned}; this is Node ${process.versions.node}.`)
    // It stops there: the later checks also exit 1, so the status alone can't tell.
    expect(r.stderr).not.toMatch(/Command Line Tools are required|must run in a git clone/)
  })

  it('accepts any release of the pinned major, and goes on to the next check', () => {
    // The next check to stop it is the Command Line Tools, or, with them installed, the missing clone.
    expect(runSetup(`v${major}.0.0\n`).stderr).toMatch(/Command Line Tools are required|must run in a git clone/)
  })
})

describe("setup's agent check", () => {
  // The real script with a PATH holding only the given agents' CLIs. Its .nvmrc names another major, so
  // the Node check stops it right after the agent check.
  const runSetup = (agents: string[]) => {
    const project = join(root, 'project')
    const bin = join(root, 'bin')
    mkdirSync(join(project, 'scripts'), { recursive: true })
    mkdirSync(bin, { recursive: true })
    cpSync(fileURLToPath(new URL('../scripts/setup.mjs', import.meta.url)), join(project, 'scripts', 'setup.mjs'))
    writeFileSync(join(project, '.nvmrc'), `${Number(process.versions.node.split('.')[0]) + 1}\n`)
    for (const agent of agents) {
      writeFileSync(join(bin, agent), '#!/bin/sh\n')
      chmodSync(join(bin, agent), 0o755)
    }
    return spawnSync(process.execPath, [join(project, 'scripts', 'setup.mjs')], {
      encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` }
    }).stderr
  }
  const warning = 'Neither `claude` (Claude Code) nor `codex` (Codex) is on your PATH.'

  it('warns when neither agent is on PATH', () => {
    expect(runSetup([])).toContain(warning)
  })

  it.each([['claude'], ['codex']])('does not warn when only %s is on PATH', (agent) => {
    const stderr = runSetup([agent])
    expect(stderr).toContain('Switchboard needs Node')
    expect(stderr).not.toContain(warning)
  })
})
