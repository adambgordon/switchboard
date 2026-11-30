/**
 * The filesystem half of install-core: reading and writing READY and state, copying bundles, and the
 * two-rename Contents/ swap. No electron import, because the installer CLI runs it under plain node.
 *
 * Trees are copied with `ditto` and removed with `rm -rf` rather than node's fs. Inside Electron, fs
 * treats every `app.asar` it walks into as a directory, so a recursive fs walk over a bundle misreads
 * it. Renames and small JSON reads never touch an archive path and use fs directly.
 */
import { execFile, execFileSync } from 'node:child_process'
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'
import {
  chooseInstallDir,
  formatReady,
  healthAfterInstall,
  isForeignBundle,
  isRunningFrom,
  isSlotName,
  nextSlot,
  parseBuildInfo,
  parseReady,
  parseState,
  slotExe,
  slotName,
  type BuildInfo,
  type InstallLayout,
  type Ready,
  type UpdateState
} from './install-core'

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.tmp`
  writeFileSync(tmp, text)
  renameSync(tmp, path)
}

// rm's complaints travel in the thrown error rather than on this process's stderr.
function removeTree(path: string): void {
  execFileSync('/bin/rm', ['-rf', path], { stdio: ['ignore', 'ignore', 'pipe'] })
}

function ditto(from: string, to: string): void {
  execFileSync('/usr/bin/ditto', [from, to])
}

function errorCode(e: unknown): string {
  return (e as NodeJS.ErrnoException)?.code ?? 'EUNKNOWN'
}

function writable(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK)
    return true
  } catch {
    return false
  }
}

/** The install dir for a product: /Applications, or ~/Applications for a user who can't write there. */
export function resolveInstallDir(productName: string): string {
  const home = homedir()
  const appName = `${productName}.app`
  return chooseInstallDir({
    home,
    appsHasApp: existsSync(join('/Applications', appName)),
    userAppsHasApp: existsSync(join(home, 'Applications', appName)),
    appsWritable: writable('/Applications')
  })
}

/** The build lock a running `scripts/setup.mjs` holds in its clone. */
export function buildLockPath(cloneRoot: string): string {
  return join(cloneRoot, '.switchboard-build.json')
}

/** The pid holding the build lock and the commit it is building (null when not recorded). */
export function readLock(cloneRoot: string): { pid: number; sha: string | null } | null {
  try {
    const { pid, sha } = JSON.parse(readFileSync(buildLockPath(cloneRoot), 'utf8')) as { pid?: unknown; sha?: unknown }
    if (!Number.isInteger(pid)) return null
    return { pid: pid as number, sha: typeof sha === 'string' && sha ? sha : null }
  } catch {
    return null
  }
}

/**
 * Whether the build lock's pid is still a setup run. A lock left by a stopped build keeps its pid, and
 * the system can later hand that pid to an unrelated process, so a live pid alone proves nothing.
 * `ps` exits nonzero for a pid that is gone.
 */
export function buildRunning(pid: number): boolean {
  try {
    const command = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    })
    return command.includes('setup.mjs')
  } catch {
    return false
  }
}

export function readBuildInfoFile(path: string): BuildInfo | null {
  return parseBuildInfo(readText(path))
}

export function readBuildInfo(app: string): BuildInfo | null {
  return readBuildInfoFile(join(app, 'Contents', 'Resources', 'build-info.json'))
}

/** A bundle's CFBundleIdentifier, or null when its Info.plist can't be read. */
export function readBundleId(app: string): string | null {
  try {
    const out = execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', join(app, 'Contents', 'Info.plist')], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    })
    return out.trim() || null
  } catch {
    return null
  }
}

/** Whether the bundle at the install path is another app, by that bundle's own identifier. */
export function foreignTarget(l: InstallLayout, appId: string): boolean {
  const hasContents = existsSync(join(l.app, 'Contents'))
  return isForeignBundle({ hasContents, bundleId: hasContents ? readBundleId(l.app) : null, appId })
}

export function readReady(l: InstallLayout): Ready | null {
  return parseReady(readText(l.ready))
}

export function readState(l: InstallLayout): UpdateState {
  return parseState(readText(l.state))
}

export function writeState(l: InstallLayout, s: UpdateState): void {
  mkdirSync(l.update, { recursive: true })
  writeAtomic(l.state, JSON.stringify(s) + '\n')
}

// The native call also returns the on-disk letter case, which a case-insensitive volume ignores in a path.
function realpathOr(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    return path
  }
}

/** Whether two paths name the same file, either one possibly through a symlinked folder. */
export function samePath(a: string, b: string): boolean {
  return a === b || realpathOr(a) === realpathOr(b)
}

/** The install's executable as written and with symlinks resolved; a process can report either. */
export function exeSpellings(l: InstallLayout): string[] {
  const real = realpathOr(l.exe)
  return real === l.exe ? [l.exe] : [l.exe, real]
}

/** Every process's executable path, one per line. */
export function processList(): string {
  return execFileSync('/bin/ps', ['-axww', '-o', 'comm='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
}

export function targetRunning(l: InstallLayout): boolean {
  return isRunningFrom(processList(), exeSpellings(l))
}

/** The inode of a file, which stays with it when a folder above it is renamed. */
export function inodeOf(path: string): number | null {
  try {
    return statSync(path).ino
  } catch {
    return null
  }
}

export function listSlots(l: InstallLayout): string[] {
  try {
    return readdirSync(l.update).filter(isSlotName)
  } catch {
    return []
  }
}

/** Whether a process runs one of these executables. A process list that can't be read counts as running. */
export function runningFrom(exePaths: string[], processes: () => string = processList): boolean {
  try {
    return isRunningFrom(processes(), exePaths)
  } catch {
    return true
  }
}

/**
 * Copy a bundle to the target: a full copy beside it first, then a rename into place, so the target
 * is never half-written. The replaced bundle is kept when `keepOutgoing` says it is running, or when
 * the process list shows it running once the new one is in place, since the app can be opened during
 * the copy. A process keeps reporting the executable path it started from after its bundle is
 * renamed, so the check uses the replaced bundle's spellings, taken before the rename; a list that
 * can't be read counts as running. Once the new bundle is in place, the staged update it supersedes
 * is withdrawn and the launch count of a reinstalled build restarts before anything is removed, and
 * no removal can fail the install.
 */
export function installBundle(
  src: string,
  l: InstallLayout,
  o: { keepOutgoing: boolean },
  processes: () => string = processList
): void {
  mkdirSync(l.update, { recursive: true })
  removeTree(l.incoming)
  ditto(src, l.incoming)
  let replaced: string[] = []
  if (existsSync(l.app)) {
    replaced = exeSpellings(l)
    removeTree(l.outgoing)
    renameSync(l.app, l.outgoing)
  }
  try {
    renameSync(l.incoming, l.app)
  } catch (e) {
    // Moving a folder to another parent needs write access to it, so a read-only copy can't move in.
    if (replaced.length > 0) renameSync(l.outgoing, l.app)
    throw e
  }
  try {
    unlinkSync(l.ready)
  } catch {
    /* no READY */
  }
  const sha = readBuildInfo(l.app)?.sha
  const state = readState(l)
  const next = sha ? healthAfterInstall(state, sha) : state
  if (next !== state) writeState(l, next)
  const remove = listSlots(l).map((slot) => join(l.update, slot))
  if (!o.keepOutgoing && !runningFrom(replaced, processes)) remove.push(l.outgoing)
  for (const path of remove) {
    try {
      removeTree(path)
    } catch {
      /* launch cleanup removes leftovers and unreferenced slots */
    }
  }
}

/**
 * Stage a bundle into its own slot and point READY at it only once the copy is complete. It never
 * deletes another slot, because a quitting app may be swapping from the one READY named before. A
 * build already staged under READY is left as it is for the same reason, unless it was built from
 * another clone path.
 */
export function stageBundle(src: string, l: InstallLayout, copy: (from: string, to: string) => void = ditto): Ready {
  const info = readBuildInfo(src)
  if (!info) throw new Error(`no build-info.json in ${src}`)
  const ready: Ready = { sha: info.sha, version: info.version, dir: slotName(info.sha) }
  const current = readReady(l)
  const slot = nextSlot(l, info.sha)
  // The same commit built from a moved clone records a different cloneRoot, so it replaces the slot.
  const sameBuild = readBuildInfo(slot)?.cloneRoot === info.cloneRoot
  if (current?.dir === ready.dir && existsSync(slotExe(l, current.dir)) && sameBuild) return current
  mkdirSync(l.update, { recursive: true })
  // Recopying into the slot READY names: withdraw READY first, so an interrupted copy, whose
  // executable may already be in place, is never applied.
  if (current?.dir === ready.dir) unlinkSync(l.ready)
  removeTree(slot)
  copy(src, slot)
  writeAtomic(l.ready, formatReady(ready))
  return ready
}

export type SwapResult = { ok: true } | { ok: false; code: string; rolledBack: boolean }

/** Two renames of Contents/ on one volume: the live one out to prev, then the staged one in. */
export function swapContents(l: InstallLayout, ready: Ready, rename: (a: string, b: string) => void = renameSync): SwapResult {
  const live = join(l.app, 'Contents')
  const slot = join(l.update, ready.dir)
  try {
    rename(live, l.prev)
  } catch (e) {
    return { ok: false, code: errorCode(e), rolledBack: false }
  }
  try {
    rename(join(slot, 'Contents'), live)
  } catch (e) {
    const code = errorCode(e)
    try {
      rename(l.prev, live)
      return { ok: false, code, rolledBack: true }
    } catch {
      return { ok: false, code, rolledBack: false }
    }
  }
  try {
    unlinkSync(l.ready)
  } catch {
    /* already gone */
  }
  try {
    rmdirSync(slot)
  } catch {
    /* not empty or gone; launch cleanup removes it */
  }
  return { ok: true }
}

/** Put prev back as the live Contents/, moving the rejected one aside. */
export function rollbackContents(l: InstallLayout, rename: (a: string, b: string) => void = renameSync): SwapResult {
  const live = join(l.app, 'Contents')
  const bad = join(l.update, `bad-${Date.now()}`)
  try {
    rename(live, bad)
  } catch (e) {
    return { ok: false, code: errorCode(e), rolledBack: false }
  }
  try {
    rename(l.prev, live)
    return { ok: true }
  } catch (e) {
    const code = errorCode(e)
    try {
      rename(bad, live)
      return { ok: false, code, rolledBack: true }
    } catch {
      return { ok: false, code, rolledBack: false }
    }
  }
}

/** Recover a target left without Contents/ by a crash between the two swap renames. */
export function repairTarget(l: InstallLayout): boolean {
  if (existsSync(join(l.app, 'Contents')) || !existsSync(l.prev)) return false
  mkdirSync(l.app, { recursive: true })
  renameSync(l.prev, join(l.app, 'Contents'))
  return true
}

/**
 * Names in the update dir left over from earlier runs: trash, rejected builds, a replaced bundle. Two
 * are not, because an app can be opened during an install's copy: `incoming`, which that copy may
 * still be writing (installBundle clears it before each copy), and a replaced bundle holding the
 * executable this process started from (`ownExeInode`), where the install moved the app's bundle.
 */
export function leftovers(l: InstallLayout, ownExeInode: number | null): string[] {
  const ownOutgoing = inodeOf(join(l.outgoing, relative(l.app, l.exe))) === ownExeInode
  try {
    return readdirSync(l.update)
      .filter((n) => n.startsWith('trash-') || n.startsWith('bad-') || (n === 'outgoing' && !ownOutgoing))
      .map((n) => join(l.update, n))
  } catch {
    return []
  }
}

export function removeLater(paths: string[]): void {
  const present = paths.filter((p) => existsSync(p))
  if (present.length > 0) execFile('/bin/rm', ['-rf', ...present], () => {})
}
