/**
 * The electron-backed half of install-core: where this copy runs relative to its install target, and
 * what it does about that at launch and at quit. The running bundle's own build-info.json is the one
 * identity source, read from Contents/Resources.
 *
 *   launch   runLaunchHealth (launchHealth.ts, the entry, before the app loads) counts launches of a
 *            freshly swapped build and rolls it back after two that never loaded a window. earlyLaunch
 *            then cleans up after the installed copy, or hands a copy running elsewhere off to it.
 *   quit     applyStagedAtQuit stops any background build, then swaps in the slot READY names.
 *
 * Relaunches go through LaunchServices once this process has exited, so the new process is
 * responsible for itself rather than a child of the old binary, which is about to be removed.
 */
import { app } from 'electron'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, renameSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import {
  bundleFromExecPath,
  confirmHealth,
  decideHandoff,
  installLayout,
  planQuitSwap,
  reconcileLaunch,
  relaunchArgs,
  slotExe,
  slotsSafeToDelete,
  type BuildInfo,
  type InstallLayout,
  type LaunchPlan
} from './install-core'
import {
  buildLockPath,
  buildRunning,
  exeSpellings,
  foreignTarget,
  inodeOf,
  installBundle,
  leftovers,
  listSlots,
  readBuildInfo,
  readBuildInfoFile,
  readLock,
  readReady,
  readState,
  removeLater,
  repairTarget,
  resolveInstallDir,
  rollbackContents,
  runningFrom,
  samePath,
  swapContents,
  writeState
} from './install-fs'
import type { UpdateRunState } from '../shared/types'

export interface InstallContext {
  packaged: boolean
  ownBundle: string | null
  layout: InstallLayout | null
  installed: boolean
  info: BuildInfo | null
  /** This process's executable, read at launch, before an install can move its bundle aside. */
  exeInode: number | null
}

/** Cleanup waits until launch has settled, so it never competes with first paint. */
const CLEANUP_DELAY_MS = 10_000

let context: InstallContext | null = null
let launchPlan: LaunchPlan | null = null
let exiting = false
let relaunchAfterQuit = false

export function installContext(): InstallContext {
  if (context) return context
  const packaged = app.isPackaged
  const ownBundle = packaged ? bundleFromExecPath(process.execPath) : null
  const info = packaged ? readBuildInfoFile(join(process.resourcesPath, 'build-info.json')) : null
  const exeInode = packaged ? inodeOf(process.execPath) : null
  if (!ownBundle || !info) {
    context = { packaged, ownBundle, layout: null, installed: false, info, exeInode }
    return context
  }
  const layout = installLayout(resolveInstallDir(info.productName), info.productName)
  // Electron reports the executable's resolved path, so a symlinked install folder still names this bundle.
  context = { packaged, ownBundle, layout, installed: samePath(ownBundle, layout.app), info, exeInode }
  return context
}

/**
 * Launch `appPath` once this process has exited. A detached shell waits for our pid to go (up to 20 s),
 * then opens the app through LaunchServices, falling back to its executable. Opening it while we are
 * still alive would only activate this exiting instance.
 */
export function launchViaLaunchServices(appPath: string, args: string[]): void {
  const name = appPath.slice(appPath.lastIndexOf('/') + 1).replace(/\.app$/, '')
  const exe = join(appPath, 'Contents', 'MacOS', name)
  const script = [
    'pid=$1; app=$2; exe=$3; shift 3; i=0',
    'while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 200 ]; do i=$((i + 1)); sleep 0.1; done',
    'if [ $# -gt 0 ]; then /usr/bin/open "$app" --args "$@" || exec "$exe" "$@"; else /usr/bin/open "$app" || exec "$exe"; fi'
  ].join('\n')
  spawn('/bin/sh', ['-c', script, 'relaunch', String(process.pid), appPath, exe, ...args], {
    detached: true,
    stdio: 'ignore'
  }).unref()
}

function exitInto(appPath: string): 'exiting' {
  launchViaLaunchServices(appPath, relaunchArgs(process.argv))
  exiting = true
  app.exit(0)
  return 'exiting'
}

/**
 * Run once at launch, before node-pty or any window loads, so a build that crashes while loading still
 * has its launch counted. Rolls back to the previous build when reconcileLaunch says so.
 */
export function runLaunchHealth(): 'continue' | 'exiting' {
  const c = installContext()
  if (!c.installed || !c.layout || !c.info) return 'continue'
  const l = c.layout
  try {
    const ready = readReady(l)
    const state = readState(l)
    const plan = reconcileLaunch({
      ownSha: c.info.sha,
      state,
      ready,
      readySlotExeExists: ready ? existsSync(slotExe(l, ready.dir)) : false,
      slots: listSlots(l),
      prevExists: existsSync(l.prev)
    })
    if (JSON.stringify(plan.state) !== JSON.stringify(state)) writeState(l, plan.state)
    if (plan.rollback) {
      if (rollbackContents(l).ok) return exitInto(l.app)
      // Nothing moved, so nothing was rejected; the kept health record retries at the next launch.
      writeState(l, state)
      return 'continue'
    }
    launchPlan = plan
  } catch {
    /* an unreadable update dir must never stop the app from launching */
  }
  return 'continue'
}

function isAncestor(cloneRoot: string, ancestor: string, descendant: string): boolean | null {
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', ancestor, descendant], { cwd: cloneRoot, stdio: 'ignore', timeout: 3000 })
    return true
  } catch (e) {
    return (e as { status?: number }).status === 1 ? false : null
  }
}

function handOff(c: InstallContext & { layout: InstallLayout; info: BuildInfo; ownBundle: string }): 'continue' | 'exiting' {
  const l = c.layout
  const own = c.info.sha
  const buildLockPresent = existsSync(buildLockPath(c.info.cloneRoot))
  const targetInfo = readBuildInfo(l.app)
  const ready = readReady(l)
  const rejected = readState(l).rejectedSha ?? null
  const hasContents = existsSync(join(l.app, 'Contents'))
  const foreign = foreignTarget(l, c.info.appId)
  const needsAncestry =
    targetInfo !== null && targetInfo.sha !== own && ready?.sha !== own && !buildLockPresent && !foreign && rejected !== own
  const action = decideHandoff({
    ownSha: own,
    buildLockPresent,
    target: {
      exists: existsSync(l.app),
      hasContents,
      prevExists: existsSync(l.prev),
      info: targetInfo,
      foreign
    },
    ready,
    targetIsAncestor: targetInfo && needsAncestry ? isAncestor(c.info.cloneRoot, targetInfo.sha, own) : null,
    rejectedSha: rejected,
    // Unknown counts as running, so a failed probe never lets a copy overwrite the install.
    targetRunning: () => runningFrom(exeSpellings(l))
  })
  try {
    if (action === 'stay') return 'continue'
    if (action === 'repair-then-launch') repairTarget(l)
    if (action === 'copy-then-launch') installBundle(c.ownBundle, l, { keepOutgoing: false })
  } catch {
    return 'continue'
  }
  return exitInto(l.app)
}

/** Delete what the launch plan released, later and in the background. */
function scheduleCleanup(c: InstallContext & { layout: InstallLayout; info: BuildInfo }, plan: LaunchPlan): void {
  const l = c.layout
  if (plan.clearReady) {
    try {
      unlinkSync(l.ready)
    } catch {
      /* already gone */
    }
  }
  setTimeout(() => {
    const lock = readLock(c.info.cloneRoot)
    const liveBuild = lock && buildRunning(lock.pid) ? lock : null
    const paths = slotsSafeToDelete(plan.deleteSlots, liveBuild).map((s) => join(l.update, s))
    if (plan.deletePrev) paths.push(l.prev)
    if (plan.deleteLeftovers) paths.push(...leftovers(l, c.exeInode))
    removeLater(paths)
  }, CLEANUP_DELAY_MS).unref()
}

/** Before whenReady: hand off to the installed copy, or clean up as the installed copy. */
export function earlyLaunch(): 'continue' | 'exiting' {
  if (exiting) return 'exiting'
  const c = installContext()
  if (!c.packaged || !c.layout || !c.info || !c.ownBundle) return 'continue'
  const known = { ...c, layout: c.layout, info: c.info, ownBundle: c.ownBundle }
  if (!c.installed) return handOff(known)
  if (launchPlan) scheduleCleanup(known, launchPlan)
  return 'continue'
}

/** The first window rendered the app, so this build is healthy and the previous one can go. */
export function confirmHealthy(): void {
  const c = installContext()
  if (!c.installed || !c.layout || !c.info) return
  const l = c.layout
  try {
    const state = readState(l)
    if (state.health?.sha !== c.info.sha) return
    writeState(l, confirmHealth(state, c.info.sha))
    setTimeout(() => removeLater([l.prev]), CLEANUP_DELAY_MS).unref()
  } catch {
    /* health stays pending; the next launch counts it */
  }
}

/**
 * At will-quit: stop any background build first, so READY can't change under the swap, then apply the
 * slot READY names. The health record is written before the renames, so a crash between them still
 * leaves the next launch knowing what it was trying to do.
 */
export function applyStagedAtQuit(kill: () => void): void {
  kill()
  const c = installContext()
  const l = c.layout
  try {
    const ready = l ? readReady(l) : null
    if (c.installed && l && c.info && ready) {
      const state = readState(l)
      const plan = planQuitSwap({
        ownSha: c.info.sha,
        ready,
        readySlotExeExists: existsSync(slotExe(l, ready.dir)),
        prevExists: existsSync(l.prev),
        ownHealthPending: state.health?.sha === c.info.sha
      })
      if (plan.swap) {
        if (plan.movePrevToTrash) renameSync(l.prev, join(l.update, `trash-${Date.now()}`))
        delete state.swapError
        writeState(l, { ...state, health: { sha: ready.sha, attempts: 0 } })
        const result = swapContents(l, ready)
        if (!result.ok) writeState(l, { ...state, swapError: { code: result.code, sha: ready.sha } })
      }
    }
  } catch {
    /* quitting must never fail; READY stays, so the next quit tries again */
  }
  if (!relaunchAfterQuit) return
  const target = l && existsSync(l.app) ? l.app : c.ownBundle
  if (target) launchViaLaunchServices(target, relaunchArgs(process.argv))
  else app.relaunch()
}

/** Relaunch now: quit (which applies the staged update), then launch again. */
export function requestRelaunch(): void {
  relaunchAfterQuit = true
  app.quit()
}

export function initialRunState(): UpdateRunState {
  return launchPlan?.initialRun ?? { phase: 'idle', log: '' }
}

export function rejectedSha(): string | undefined {
  return launchPlan?.state.rejectedSha
}
