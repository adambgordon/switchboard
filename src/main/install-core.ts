/**
 * Pure rules for installing, staging and swapping the packaged app. No electron and no fs, so the
 * installer CLI (out/main/installer.js), the running app and the tests all share one copy of them.
 *
 * Layout, for an install dir D and product name P:
 *   D/P.app                   the install target
 *   D/.P.update/next-<sha>/   a staged bundle, one slot per staged commit
 *   D/.P.update/READY         names the one complete slot to apply at quit
 *   D/.P.update/state.json    health, swap error, rollback and Dock-fix bookkeeping
 *   D/.P.update/prev/         the previous Contents/, kept until the new build proves healthy
 * Everything staged lives beside the install rather than inside it, because a rename across volumes
 * fails with EXDEV and because anything extra at the bundle's root breaks its code seal. Slot names
 * carry no `.app` suffix, so LaunchServices never registers them.
 */
import { join } from 'node:path'
import type { UpdateRunState } from '../shared/types'

export interface BuildInfo {
  schema: 1
  sha: string
  version: string
  appId: string
  productName: string
  cloneRoot: string
  /** The node that ran the build, which the app's updates run setup with. Absent from older builds. */
  nodePath?: string
}

export interface Ready {
  sha: string
  version: string
  /** Slot name, `next-<sha>`. */
  dir: string
}

export interface UpdateState {
  health?: { sha: string; attempts: number }
  swapError?: { code: string; sha: string }
  rejectedSha?: string
  /** The rollback notice for `rejectedSha` has been shown once. */
  rejectedNoticed?: boolean
  dockDone?: boolean
}

export interface InstallLayout {
  dir: string
  app: string
  exe: string
  update: string
  ready: string
  state: string
  prev: string
  incoming: string
  outgoing: string
}

const SHA = /^[0-9a-f]{7,40}$/
const SLOT = /^next-[0-9a-f]{7,40}$/

export function slotName(sha: string): string {
  return `next-${sha}`
}

export function isSlotName(name: string): boolean {
  return SLOT.test(name)
}

export function nextSlot(l: InstallLayout, sha: string): string {
  return join(l.update, slotName(sha))
}

/** The executable inside a staged slot. Its presence is what marks the slot's copy as complete. */
export function slotExe(l: InstallLayout, dir: string): string {
  return join(l.update, dir, 'Contents', 'MacOS', l.exe.slice(l.exe.lastIndexOf('/') + 1))
}

function parseObject(text: string | null): Record<string, unknown> | null {
  if (!text) return null
  try {
    const v: unknown = JSON.parse(text)
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0

export function parseBuildInfo(text: string | null): BuildInfo | null {
  const o = parseObject(text)
  if (!o || o.schema !== 1) return null
  const { sha, version, appId, productName, cloneRoot, nodePath } = o
  if (!isText(sha) || !SHA.test(sha)) return null
  if (!isText(version) || !isText(appId) || !isText(productName) || !isText(cloneRoot)) return null
  const info: BuildInfo = { schema: 1, sha, version, appId, productName, cloneRoot }
  if (isText(nodePath)) info.nodePath = nodePath
  return info
}

/**
 * The node path a build records. Homebrew runs a formula's node from a versioned Cellar folder, which
 * the formula's next upgrade deletes, so that node is recorded by the formula's opt link instead, which
 * follows upgrades. Only while the link still resolves to the running binary; any other path is kept,
 * including when the link is missing (`realpath` throws, as `realpathSync` does).
 */
export function stableNodePath(execPath: string, realpath: (path: string) => string): string {
  const m = /^(.+)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(execPath)
  if (!m) return execPath
  const opt = `${m[1]}/opt/${m[2]}/bin/node`
  try {
    return realpath(opt) === execPath ? opt : execPath
  } catch {
    return execPath
  }
}

export function parseReady(text: string | null): Ready | null {
  const o = parseObject(text)
  if (!o) return null
  const { sha, version, dir } = o
  if (!isText(sha) || !SHA.test(sha) || !isText(version) || !isText(dir) || !SLOT.test(dir)) return null
  return { sha, version, dir }
}

export function formatReady(r: Ready): string {
  return JSON.stringify({ sha: r.sha, version: r.version, dir: r.dir }) + '\n'
}

export function parseState(text: string | null): UpdateState {
  const o = parseObject(text)
  if (!o) return {}
  const s: UpdateState = {}
  const h = o.health as { sha?: unknown; attempts?: unknown } | undefined
  if (h && isText(h.sha) && typeof h.attempts === 'number' && Number.isInteger(h.attempts) && h.attempts >= 0) {
    s.health = { sha: h.sha, attempts: h.attempts }
  }
  const e = o.swapError as { code?: unknown; sha?: unknown } | undefined
  if (e && isText(e.code) && isText(e.sha)) s.swapError = { code: e.code, sha: e.sha }
  if (isText(o.rejectedSha)) s.rejectedSha = o.rejectedSha
  if (o.rejectedNoticed === true) s.rejectedNoticed = true
  if (o.dockDone === true) s.dockDone = true
  return s
}

/**
 * `/x/P.app` for an executable at `/x/P.app/Contents/MacOS/P`, else null (an unpackaged run). The
 * suffix matches in any letter case, because the path reports the bundle's name as it is on disk.
 */
export function bundleFromExecPath(execPath: string): string | null {
  const m = /^(.+?\.app)\/Contents\/MacOS\/[^/]+$/i.exec(execPath)
  return m ? m[1] : null
}

export function installLayout(dir: string, productName: string): InstallLayout {
  const app = join(dir, `${productName}.app`)
  const update = join(dir, `.${productName}.update`)
  return {
    dir,
    app,
    exe: join(app, 'Contents', 'MacOS', productName),
    update,
    ready: join(update, 'READY'),
    state: join(update, 'state.json'),
    prev: join(update, 'prev'),
    incoming: join(update, 'incoming'),
    outgoing: join(update, 'outgoing')
  }
}

/** An existing install wins over writability, so an install never moves between the two dirs. */
export function chooseInstallDir(i: {
  home: string
  appsHasApp: boolean
  userAppsHasApp: boolean
  appsWritable: boolean
}): string {
  const userApps = join(i.home, 'Applications')
  if (i.appsHasApp) return '/Applications'
  if (i.userAppsHasApp) return userApps
  return i.appsWritable ? '/Applications' : userApps
}

/**
 * A bundle at the install path that belongs to another app: it has Contents/ but its
 * CFBundleIdentifier is not ours (or can't be read). Nothing ever replaces it.
 */
export function isForeignBundle(i: { hasContents: boolean; bundleId: string | null; appId: string }): boolean {
  return i.hasContents && i.bundleId !== i.appId
}

/** `foreign`: another app holds the path. `current`: the running target is already this commit. */
export type InstallMode = 'install' | 'stage' | 'replace-running' | 'foreign' | 'current'

/**
 * A running target is never overwritten in place: a build that can apply a staged update at quit gets
 * one, and a running build without build-info.json is moved aside instead. A stage of the commit the
 * target already runs would be discarded at its next launch, so it is reported instead of staged.
 */
export function decideInstall(i: {
  sha: string
  stageRequested: boolean
  targetExists: boolean
  targetForeign: boolean
  targetRunning: boolean
  targetInfo: BuildInfo | null
}): InstallMode {
  if (!i.targetExists) return 'install'
  if (i.targetForeign) return 'foreign'
  const stage = i.stageRequested || (i.targetRunning && i.targetInfo !== null)
  if (stage) return i.targetInfo?.sha === i.sha ? 'current' : 'stage'
  return i.targetRunning ? 'replace-running' : 'install'
}

/**
 * `psComm` is `ps -axww -o comm=` output: one executable path per line. `exePaths` holds every spelling
 * of one executable's path, because a process started through a symlinked folder can report either.
 */
export function isRunningFrom(psComm: string, exePaths: string[]): boolean {
  return psComm.split('\n').some((line) => exePaths.includes(line.trim()))
}

export type Handoff = 'stay' | 'launch' | 'copy-then-launch' | 'repair-then-launch'

/**
 * What a packaged copy running from outside the install dir does at launch. It copies itself over the
 * target only when the target is missing, has no build-info.json, or is a strict git ancestor of
 * this build. A build lock means this copy's bundle may be half-written, so it never copies then. It
 * stays put beside another app's bundle, and a build that was rolled back never replaces the install.
 * A running target is activated, never overwritten in place. `targetRunning` lists every process, so
 * it is asked only when its answer decides a copy over an existing bundle, and answers true when it
 * can't tell.
 */
export function decideHandoff(i: {
  ownSha: string
  buildLockPresent: boolean
  target: {
    exists: boolean
    hasContents: boolean
    prevExists: boolean
    info: BuildInfo | null
    foreign: boolean
  }
  ready: Ready | null
  targetIsAncestor: boolean | null
  rejectedSha: string | null
  targetRunning: () => boolean
}): Handoff {
  const t = i.target
  const copyUnlessLocked: Handoff = i.buildLockPresent ? 'stay' : 'copy-then-launch'
  if (!t.exists || !t.hasContents) return t.prevExists ? 'repair-then-launch' : copyUnlessLocked
  if (t.foreign) return 'stay'
  if (i.rejectedSha === i.ownSha) return 'launch'
  const replace = (): Handoff => (i.buildLockPresent ? 'stay' : i.targetRunning() ? 'launch' : 'copy-then-launch')
  if (!t.info) return replace()
  if (t.info.sha === i.ownSha) return 'launch'
  if (i.ready?.sha === i.ownSha) return 'launch'
  if (i.buildLockPresent) return 'launch'
  return i.targetIsAncestor === true ? replace() : 'launch'
}

export interface LaunchPlan {
  rollback: boolean
  /** State to write back: attempts bumped, stale fields dropped. */
  state: UpdateState
  clearReady: boolean
  /** Slot names to delete: every slot except the one a kept READY names. */
  deleteSlots: string[]
  deletePrev: boolean
  deleteLeftovers: boolean
  initialRun: UpdateRunState
}

/** A build that starts this many times without loading a window is rolled back. */
const MAX_UNHEALTHY_LAUNCHES = 2

export function reconcileLaunch(i: {
  ownSha: string
  state: UpdateState
  ready: Ready | null
  readySlotExeExists: boolean
  slots: string[]
  prevExists: boolean
}): LaunchPlan {
  const state: UpdateState = { ...i.state }
  let healthPending = false
  if (state.health) {
    if (state.health.sha !== i.ownSha) {
      delete state.health
    } else if (state.health.attempts >= MAX_UNHEALTHY_LAUNCHES && i.prevExists) {
      // health stays: if the rollback never happens, the next launch of this build tries it again.
      // Once it does, the restored build drops it as another build's.
      state.rejectedSha = i.ownSha
      delete state.rejectedNoticed
      return {
        rollback: true,
        state,
        clearReady: false,
        deleteSlots: [],
        deletePrev: false,
        deleteLeftovers: false,
        initialRun: { phase: 'idle', log: '' }
      }
    } else {
      state.health = { sha: i.ownSha, attempts: state.health.attempts + 1 }
      healthPending = true
    }
  }

  const keepReady = i.ready !== null && i.ready.sha !== i.ownSha && i.readySlotExeExists
  const ready = keepReady ? i.ready : null
  const deleteSlots = i.slots.filter((s) => s !== ready?.dir)

  let initialRun: UpdateRunState = { phase: 'idle', log: '' }
  if (state.swapError && ready) {
    const reason = classifySwapError(state.swapError.code) === 'denied' ? 'swap-denied' : 'install'
    initialRun = { phase: 'failed', reason, log: '', readySha: ready.sha }
  } else {
    delete state.swapError
    if (ready) {
      initialRun = { phase: 'ready', log: '', readySha: ready.sha }
    } else if (state.rejectedSha && !state.rejectedNoticed) {
      initialRun = { phase: 'failed', reason: 'rolled-back', log: '' }
      state.rejectedNoticed = true
    }
  }

  return {
    rollback: false,
    state,
    clearReady: i.ready !== null && !keepReady,
    deleteSlots,
    deletePrev: !healthPending,
    deleteLeftovers: true,
    initialRun
  }
}

/**
 * Slots launch cleanup may delete. A live build copies into the slot for the commit it builds, so that
 * slot stays and the rest go. A live build whose commit is unknown could be copying into any of them.
 */
export function slotsSafeToDelete(slots: string[], liveBuild: { sha: string | null } | null): string[] {
  if (!liveBuild) return slots
  const { sha } = liveBuild
  return sha ? slots.filter((s) => s !== slotName(sha)) : []
}

/**
 * After a direct install of `sha`, its launch count starts again: the files are new, so launches of
 * the copy they replaced say nothing about them. The record stays, and prev with it, so the reinstall
 * can still roll back.
 */
export function healthAfterInstall(state: UpdateState, sha: string): UpdateState {
  if (state.health?.sha !== sha || state.health.attempts === 0) return state
  return { ...state, health: { sha, attempts: 0 } }
}

export function confirmHealth(state: UpdateState, ownSha: string): UpdateState {
  if (state.health?.sha !== ownSha) return state
  const next = { ...state }
  delete next.health
  return next
}

/**
 * While this build's own health is still pending, prev is the last build known to work, so a swap that
 * would replace it waits: the staged update applies once this build is confirmed or rolled back.
 */
export function planQuitSwap(i: {
  ownSha: string
  ready: Ready | null
  readySlotExeExists: boolean
  prevExists: boolean
  ownHealthPending: boolean
}): { swap: false } | { swap: true; fromSlot: string; movePrevToTrash: boolean } {
  if (!i.ready || i.ready.sha === i.ownSha || !i.readySlotExeExists) return { swap: false }
  if (i.ownHealthPending && i.prevExists) return { swap: false }
  return { swap: true, fromSlot: i.ready.dir, movePrevToTrash: i.prevExists }
}

export function classifySwapError(code: string | undefined): 'denied' | 'failed' {
  return code === 'EPERM' || code === 'EACCES' ? 'denied' : 'failed'
}

/** Command-line switches to carry into a relaunch. macOS adds `-psn_*` itself. */
export function relaunchArgs(argv: string[]): string[] {
  return argv.slice(1).filter((a) => !a.startsWith('-psn_'))
}
