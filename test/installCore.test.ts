import { describe, expect, it } from 'vitest'
import {
  bundleFromExecPath,
  chooseInstallDir,
  confirmHealth,
  decideHandoff,
  decideInstall,
  healthAfterInstall,
  installLayout,
  isForeignBundle,
  isRunningFrom,
  parseBuildInfo,
  parseReady,
  parseState,
  planQuitSwap,
  reconcileLaunch,
  relaunchArgs,
  slotExe,
  slotsSafeToDelete,
  stableNodePath,
  type BuildInfo,
  type Ready,
  type UpdateState
} from '../src/main/install-core'

const OWN = 'a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1'
const OLD = 'b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2'
const NEW = 'c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3'
const C = 'cccccccccccccccccccccccccccccccccccccccc'
const D = 'dddddddddddddddddddddddddddddddddddddddd'

const info = (sha: string): BuildInfo => ({
  schema: 1,
  sha,
  version: '1.0.0',
  appId: 'dev.example.app',
  productName: 'Switchboard',
  cloneRoot: '/Users/example/src/switchboard'
})
const ready = (sha: string): Ready => ({ sha, version: '1.0.0', dir: `next-${sha}` })

describe('decideHandoff', () => {
  const base: Parameters<typeof decideHandoff>[0] = {
    ownSha: OWN,
    buildLockPresent: false,
    target: { exists: true, hasContents: true, prevExists: false, info: info(OLD), foreign: false },
    ready: null,
    targetIsAncestor: true,
    rejectedSha: null,
    targetRunning: () => false
  }

  it('never copies while the build lock is present', () => {
    const locked = { ...base, buildLockPresent: true }
    expect(decideHandoff({ ...locked, target: { exists: false, hasContents: false, prevExists: false, info: null, foreign: false } })).toBe('stay')
    expect(decideHandoff({ ...locked, target: { ...base.target, info: null } })).toBe('stay')
    expect(decideHandoff(locked)).toBe('launch')
  })

  it('hands off without copying when READY already stages this build', () => {
    expect(decideHandoff({ ...base, ready: ready(OWN) })).toBe('launch')
  })

  it('copies only over a strict ancestor', () => {
    expect(decideHandoff({ ...base, targetIsAncestor: true })).toBe('copy-then-launch')
    expect(decideHandoff({ ...base, targetIsAncestor: false })).toBe('launch')
    expect(decideHandoff({ ...base, targetIsAncestor: null })).toBe('launch')
  })

  it('launches a target that is already this build', () => {
    expect(decideHandoff({ ...base, target: { ...base.target, info: info(OWN) } })).toBe('launch')
  })

  it('repairs a target missing Contents when prev exists, and copies when it does not', () => {
    const broken = { exists: true, hasContents: false, info: null, foreign: false }
    expect(decideHandoff({ ...base, target: { ...broken, prevExists: true } })).toBe('repair-then-launch')
    expect(decideHandoff({ ...base, target: { ...broken, prevExists: false } })).toBe('copy-then-launch')
  })

  it('copies over a target that has no build-info.json', () => {
    expect(decideHandoff({ ...base, targetIsAncestor: null, target: { ...base.target, info: null } })).toBe('copy-then-launch')
  })

  it('never touches another app at the install path, and runs from where it is', () => {
    expect(decideHandoff({ ...base, targetIsAncestor: null, target: { ...base.target, info: null, foreign: true } })).toBe('stay')
    expect(decideHandoff({ ...base, target: { ...base.target, foreign: true } })).toBe('stay')
  })

  it('activates a running install instead of copying over it', () => {
    const running = { ...base, targetRunning: () => true }
    expect(decideHandoff(running)).toBe('launch')
    expect(decideHandoff({ ...running, targetIsAncestor: null, target: { ...base.target, info: null } })).toBe('launch')
    // The lock still wins: this copy may be half-written, so it neither copies nor hands off.
    expect(decideHandoff({ ...running, buildLockPresent: true, target: { ...base.target, info: null } })).toBe('stay')
  })

  it('asks whether the target runs on every path that copies over a bundle, and on no other', () => {
    const asked = (over: Partial<typeof base>): boolean => {
      let n = 0
      decideHandoff({ ...base, ...over, targetRunning: () => (n++, false) })
      return n > 0
    }
    expect(asked({})).toBe(true)
    expect(asked({ targetIsAncestor: null, target: { ...base.target, info: null } })).toBe(true)
    expect(asked({ targetIsAncestor: false })).toBe(false)
    expect(asked({ target: { ...base.target, info: info(OWN) } })).toBe(false)
    expect(asked({ ready: ready(OWN) })).toBe(false)
    expect(asked({ rejectedSha: OWN })).toBe(false)
    expect(asked({ target: { ...base.target, foreign: true } })).toBe(false)
    expect(asked({ buildLockPresent: true })).toBe(false)
  })

  it('a rolled-back build never copies itself over the restored install', () => {
    expect(decideHandoff({ ...base, rejectedSha: OWN })).toBe('launch')
    expect(decideHandoff({ ...base, rejectedSha: OWN, target: { ...base.target, info: null } })).toBe('launch')
    expect(decideHandoff({ ...base, rejectedSha: NEW })).toBe('copy-then-launch')
  })
})

describe('isForeignBundle', () => {
  it('is foreign only when a bundle with Contents names another identifier, or none', () => {
    expect(isForeignBundle({ hasContents: true, bundleId: 'dev.example.app', appId: 'dev.example.app' })).toBe(false)
    expect(isForeignBundle({ hasContents: true, bundleId: 'com.other.switchboard', appId: 'dev.example.app' })).toBe(true)
    expect(isForeignBundle({ hasContents: true, bundleId: null, appId: 'dev.example.app' })).toBe(true)
    expect(isForeignBundle({ hasContents: false, bundleId: null, appId: 'dev.example.app' })).toBe(false)
  })
})

describe('decideInstall', () => {
  const base = { sha: NEW, stageRequested: false, targetExists: true, targetForeign: false, targetRunning: false, targetInfo: info(OLD) }

  it('stages for a running target that can apply it, and moves a running older one aside', () => {
    expect(decideInstall({ ...base, targetRunning: true })).toBe('stage')
    expect(decideInstall({ ...base, targetRunning: true, targetInfo: null })).toBe('replace-running')
  })

  it('honors --stage even when the target is not running', () => {
    expect(decideInstall({ ...base, stageRequested: true })).toBe('stage')
  })

  it('installs over a stopped target, and installs when there is no target to stage beside', () => {
    expect(decideInstall(base)).toBe('install')
    expect(decideInstall({ ...base, stageRequested: true, targetExists: false, targetInfo: null })).toBe('install')
  })

  it('refuses another app at the install path, running or not', () => {
    expect(decideInstall({ ...base, targetForeign: true })).toBe('foreign')
    expect(decideInstall({ ...base, targetForeign: true, targetRunning: true, targetInfo: null })).toBe('foreign')
  })

  it('reports a running target that is already this commit instead of staging it', () => {
    expect(decideInstall({ ...base, targetRunning: true, targetInfo: info(NEW) })).toBe('current')
    expect(decideInstall({ ...base, stageRequested: true, targetInfo: info(NEW) })).toBe('current')
    expect(decideInstall({ ...base, targetInfo: info(NEW) })).toBe('install')
  })
})

describe('reconcileLaunch', () => {
  const base = { ownSha: OWN, state: {} as UpdateState, ready: null, readySlotExeExists: false, slots: [] as string[], prevExists: true }
  const health = (sha: string, attempts: number): UpdateState => ({ health: { sha, attempts } })

  it('counts unhealthy launches and rolls back on the third', () => {
    const first = reconcileLaunch({ ...base, state: health(OWN, 0) })
    expect(first.rollback).toBe(false)
    expect(first.state.health).toEqual({ sha: OWN, attempts: 1 })
    expect(first.deletePrev).toBe(false)
    const second = reconcileLaunch({ ...base, state: health(OWN, 1) })
    expect(second.rollback).toBe(false)
    expect(second.state.health).toEqual({ sha: OWN, attempts: 2 })
    const third = reconcileLaunch({ ...base, state: health(OWN, 2) })
    expect(third.rollback).toBe(true)
    expect(third.state.rejectedSha).toBe(OWN)
  })

  it('keeps health through a rollback, so one that never happened is retried and a done one is dropped', () => {
    const plan = reconcileLaunch({ ...base, state: health(OWN, 2) })
    expect(plan.rollback).toBe(true)
    expect(reconcileLaunch({ ...base, state: plan.state }).rollback).toBe(true)
    const restored = reconcileLaunch({ ...base, ownSha: OLD, prevExists: false, state: plan.state })
    expect(restored.state.health).toBeUndefined()
    expect(restored.initialRun).toEqual({ phase: 'failed', reason: 'rolled-back', log: '' })
  })

  it('does not roll back without a previous build to return to', () => {
    const plan = reconcileLaunch({ ...base, prevExists: false, state: health(OWN, 2) })
    expect(plan.rollback).toBe(false)
    expect(plan.state.health).toEqual({ sha: OWN, attempts: 3 })
  })

  it('drops health recorded for another build instead of bumping it', () => {
    const plan = reconcileLaunch({ ...base, state: health(OLD, 5) })
    expect(plan.rollback).toBe(false)
    expect(plan.state.health).toBeUndefined()
    expect(plan.deletePrev).toBe(true)
  })

  it('keeps prev while health is pending and releases it once confirmed', () => {
    const pending = reconcileLaunch({ ...base, state: health(OWN, 0) })
    expect(pending.deletePrev).toBe(false)
    const confirmed = confirmHealth(pending.state, OWN)
    expect(confirmed.health).toBeUndefined()
    expect(reconcileLaunch({ ...base, state: confirmed }).deletePrev).toBe(true)
  })

  it('a direct reinstall of the counted build starts its count again and keeps the record', () => {
    expect(healthAfterInstall({ ...health(OWN, 2), rejectedSha: OLD }, OWN)).toEqual({ ...health(OWN, 0), rejectedSha: OLD })
    expect(reconcileLaunch({ ...base, state: healthAfterInstall(health(OWN, 2), OWN) }).rollback).toBe(false)
    expect(healthAfterInstall(health(OLD, 2), OWN)).toEqual(health(OLD, 2))
  })

  it('confirmHealth leaves health for another build alone', () => {
    expect(confirmHealth(health(OLD, 1), OWN)).toEqual(health(OLD, 1))
  })

  it('clears a READY for this build, keeps one for another build, and clears one whose slot is incomplete', () => {
    const own = reconcileLaunch({ ...base, ready: ready(OWN), readySlotExeExists: true })
    expect(own.clearReady).toBe(true)
    expect(own.initialRun).toEqual({ phase: 'idle', log: '' })
    const other = reconcileLaunch({ ...base, ready: ready(NEW), readySlotExeExists: true })
    expect(other.clearReady).toBe(false)
    expect(other.initialRun).toEqual({ phase: 'ready', log: '', readySha: NEW })
    const partial = reconcileLaunch({ ...base, ready: ready(NEW), readySlotExeExists: false })
    expect(partial.clearReady).toBe(true)
    expect(partial.initialRun.phase).toBe('idle')
  })

  it('reports a denied swap and keeps READY so the next quit retries', () => {
    const plan = reconcileLaunch({
      ...base,
      state: { swapError: { code: 'EPERM', sha: NEW } },
      ready: ready(NEW),
      readySlotExeExists: true,
      slots: [`next-${NEW}`]
    })
    expect(plan.clearReady).toBe(false)
    expect(plan.deleteSlots).toEqual([])
    expect(plan.initialRun).toEqual({ phase: 'failed', reason: 'swap-denied', log: '', readySha: NEW })
    expect(plan.state.swapError).toEqual({ code: 'EPERM', sha: NEW })
  })

  it('drops a swap error once there is no READY left to retry', () => {
    const plan = reconcileLaunch({ ...base, state: { swapError: { code: 'EPERM', sha: NEW } } })
    expect(plan.state.swapError).toBeUndefined()
    expect(plan.initialRun.phase).toBe('idle')
  })

  it('deletes every slot but the one a kept READY names', () => {
    const slots = [`next-${C}`, `next-${D}`]
    const kept = reconcileLaunch({ ...base, slots, ready: ready(C), readySlotExeExists: true })
    expect(kept.clearReady).toBe(false)
    expect(kept.deleteSlots).toEqual([`next-${D}`])
    const cleared = reconcileLaunch({ ...base, ownSha: C, slots, ready: ready(C), readySlotExeExists: true })
    expect(cleared.clearReady).toBe(true)
    expect(cleared.deleteSlots).toEqual(slots)
    expect(reconcileLaunch({ ...base, slots }).deleteSlots).toEqual(slots)
  })

  it('shows a rollback once and keeps the rejected build recorded', () => {
    const first = reconcileLaunch({ ...base, ownSha: OLD, state: { rejectedSha: OWN } })
    expect(first.initialRun).toEqual({ phase: 'failed', reason: 'rolled-back', log: '' })
    expect(first.state.rejectedSha).toBe(OWN)
    const second = reconcileLaunch({ ...base, ownSha: OLD, state: first.state })
    expect(second.initialRun.phase).toBe('idle')
    expect(second.state.rejectedSha).toBe(OWN)
  })
})

describe('slotsSafeToDelete', () => {
  const slots = [`next-${C}`, `next-${D}`]

  it('keeps only the slot a live build is copying into', () => {
    expect(slotsSafeToDelete(slots, { sha: D })).toEqual([`next-${C}`])
  })

  it('deletes every slot with no live build, and none when a live build names no commit', () => {
    expect(slotsSafeToDelete(slots, null)).toEqual(slots)
    expect(slotsSafeToDelete(slots, { sha: null })).toEqual([])
  })
})

describe('planQuitSwap', () => {
  const base = { ownSha: OWN, ready: ready(NEW), readySlotExeExists: true, prevExists: false, ownHealthPending: false }

  it('never swaps onto itself or from an incomplete slot', () => {
    expect(planQuitSwap({ ...base, ready: ready(OWN) })).toEqual({ swap: false })
    expect(planQuitSwap({ ...base, readySlotExeExists: false })).toEqual({ swap: false })
    expect(planQuitSwap({ ...base, ready: null })).toEqual({ swap: false })
  })

  it('swaps from the slot READY names and moves an old prev out of the way', () => {
    expect(planQuitSwap({ ...base, ready: ready(C), prevExists: true })).toEqual({
      swap: true,
      fromSlot: `next-${C}`,
      movePrevToTrash: true
    })
    expect(planQuitSwap(base)).toEqual({ swap: true, fromSlot: `next-${NEW}`, movePrevToTrash: false })
  })

  it('waits while this build is unconfirmed, so prev stays the last build known to work', () => {
    expect(planQuitSwap({ ...base, prevExists: true, ownHealthPending: true })).toEqual({ swap: false })
    expect(planQuitSwap({ ...base, ownHealthPending: true })).toEqual({ swap: true, fromSlot: `next-${NEW}`, movePrevToTrash: false })
  })
})

describe('chooseInstallDir', () => {
  const home = '/Users/example'

  it('prefers an existing install over writability', () => {
    expect(chooseInstallDir({ home, appsHasApp: false, userAppsHasApp: true, appsWritable: true })).toBe('/Users/example/Applications')
    expect(chooseInstallDir({ home, appsHasApp: true, userAppsHasApp: true, appsWritable: false })).toBe('/Applications')
  })

  it('falls back to ~/Applications when /Applications is not writable', () => {
    expect(chooseInstallDir({ home, appsHasApp: false, userAppsHasApp: false, appsWritable: true })).toBe('/Applications')
    expect(chooseInstallDir({ home, appsHasApp: false, userAppsHasApp: false, appsWritable: false })).toBe('/Users/example/Applications')
  })
})

describe('parsing', () => {
  it('parseReady rejects a slot that is not next-<hex>', () => {
    expect(parseReady(JSON.stringify({ sha: C, version: '1', dir: '../Applications' }))).toBeNull()
    expect(parseReady(JSON.stringify({ sha: C, version: '1', dir: 'next' }))).toBeNull()
    expect(parseReady(JSON.stringify({ sha: C, version: '1' }))).toBeNull()
    expect(parseReady(JSON.stringify({ sha: C, version: '1.0.0', dir: `next-${C}` }))).toEqual(ready(C))
  })

  it('parseReady / parseBuildInfo / parseState reject junk and partial JSON', () => {
    expect(parseReady('not json')).toBeNull()
    expect(parseReady(JSON.stringify({ version: '1', dir: `next-${C}` }))).toBeNull()
    expect(parseBuildInfo(null)).toBeNull()
    expect(parseBuildInfo(JSON.stringify({ ...info(C), schema: 2 }))).toBeNull()
    expect(parseBuildInfo(JSON.stringify({ ...info(C), sha: undefined }))).toBeNull()
    expect(parseBuildInfo(JSON.stringify({ ...info(C), sha: 'dev' }))).toBeNull()
    expect(parseBuildInfo(JSON.stringify(info(C)))).toEqual(info(C))
    expect(parseState('[1,2]')).toEqual({})
    expect(parseState(JSON.stringify({ health: { sha: C, attempts: 'x' }, dockDone: 'yes' }))).toEqual({})
    expect(parseState(JSON.stringify({ health: { sha: C, attempts: 1 }, rejectedSha: D, dockDone: true }))).toEqual({
      health: { sha: C, attempts: 1 },
      rejectedSha: D,
      dockDone: true
    })
  })

  it('parseBuildInfo keeps a recorded node path and parses a build without one', () => {
    const node = '/Users/example/Node Versions/26.1.0/bin/node'
    expect(parseBuildInfo(JSON.stringify({ ...info(C), nodePath: node }))).toEqual({ ...info(C), nodePath: node })
    expect(parseBuildInfo(JSON.stringify(info(C)))).not.toHaveProperty('nodePath')
    // A value that isn't a path is dropped rather than failing the whole file.
    expect(parseBuildInfo(JSON.stringify({ ...info(C), nodePath: 26 }))).toEqual(info(C))
    expect(parseBuildInfo(JSON.stringify({ ...info(C), nodePath: '' }))).toEqual(info(C))
  })
})

describe('stableNodePath', () => {
  // Opt links as Homebrew lays them out, under a prefix that isn't the default one.
  const links: Record<string, string> = {
    '/Users/example/brew home/opt/node@26/bin/node': '/Users/example/brew home/Cellar/node@26/26.1.0_1/bin/node',
    '/Users/example/brew home/opt/node/bin/node': '/Users/example/brew home/Cellar/node/27.0.0/bin/node'
  }
  // Like realpathSync, which throws for a missing link.
  const realpath = (p: string): string => {
    const target = links[p]
    if (target === undefined) throw new Error(`ENOENT: no such file or directory, realpath '${p}'`)
    return target
  }

  it("records a Homebrew node by its formula's opt link, which follows upgrades", () => {
    expect(stableNodePath('/Users/example/brew home/Cellar/node@26/26.1.0_1/bin/node', realpath)).toBe(
      '/Users/example/brew home/opt/node@26/bin/node'
    )
    expect(stableNodePath('/Users/example/brew home/Cellar/node/27.0.0/bin/node', realpath)).toBe(
      '/Users/example/brew home/opt/node/bin/node'
    )
  })

  it('keeps the Cellar path when the opt link names another version or is missing', () => {
    // The link already moved to Node 27, so it isn't the node that ran this build.
    expect(stableNodePath('/Users/example/brew home/Cellar/node/26.4.0/bin/node', realpath)).toBe(
      '/Users/example/brew home/Cellar/node/26.4.0/bin/node'
    )
    expect(stableNodePath('/Users/example/brew home/Cellar/node@25/25.0.0/bin/node', realpath)).toBe(
      '/Users/example/brew home/Cellar/node@25/25.0.0/bin/node'
    )
  })

  it('keeps any other node as it is', () => {
    const nvm = '/Users/example/.nvm/versions/node/v26.1.0/bin/node'
    expect(stableNodePath(nvm, () => nvm)).toBe(nvm)
  })
})

describe('paths and arguments', () => {
  it('bundleFromExecPath handles a product name with spaces', () => {
    expect(bundleFromExecPath('/Applications/Switchboard Beta.app/Contents/MacOS/Switchboard Beta')).toBe(
      '/Applications/Switchboard Beta.app'
    )
    expect(bundleFromExecPath('/Users/example/src/switchboard/node_modules/electron/dist/Electron')).toBeNull()
  })

  it('bundleFromExecPath accepts the suffix in any letter case, as a case-insensitive volume reports it', () => {
    expect(bundleFromExecPath('/Applications/Switchboard.APP/Contents/MacOS/Switchboard')).toBe('/Applications/Switchboard.APP')
  })

  it('installLayout keeps staging beside the bundle, and slotExe finds the staged executable', () => {
    const l = installLayout('/Applications', 'Switchboard Beta')
    expect(l.app).toBe('/Applications/Switchboard Beta.app')
    expect(l.exe).toBe('/Applications/Switchboard Beta.app/Contents/MacOS/Switchboard Beta')
    expect(l.update).toBe('/Applications/.Switchboard Beta.update')
    expect(l.prev).toBe('/Applications/.Switchboard Beta.update/prev')
    expect(slotExe(l, `next-${C}`)).toBe(`/Applications/.Switchboard Beta.update/next-${C}/Contents/MacOS/Switchboard Beta`)
  })

  it('relaunchArgs drops the process serial number and keeps switches', () => {
    expect(relaunchArgs(['/x/Switchboard', '-psn_0_123', '--user-data-dir=x'])).toEqual(['--user-data-dir=x'])
  })

  it('isRunningFrom matches a whole executable path only', () => {
    const exe = '/Applications/Switchboard.app/Contents/MacOS/Switchboard'
    const ps = `/sbin/launchd\n${exe}\n${exe} Helper (Renderer)\n`
    expect(isRunningFrom(ps, [exe])).toBe(true)
    expect(isRunningFrom(`/sbin/launchd\n${exe} Helper\n`, [exe])).toBe(false)
  })

  it('isRunningFrom matches any spelling of the executable', () => {
    const linked = '/Users/example/Applications/Switchboard.app/Contents/MacOS/Switchboard'
    const real = '/Users/example/Shared/Apps/Switchboard.app/Contents/MacOS/Switchboard'
    expect(isRunningFrom(`/sbin/launchd\n${real}\n`, [linked, real])).toBe(true)
    expect(isRunningFrom(`/sbin/launchd\n${linked}\n`, [linked, real])).toBe(true)
  })
})

