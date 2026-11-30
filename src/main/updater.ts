/**
 * Self-updater glue. The check resolves `main`'s tip commit via `git ls-remote` over HTTPS (in a login
 * shell) and compares it to the build's baked __GIT_SHA__. When it is behind, UpdateRunner starts a
 * background build in the source clone: fetch, fast-forward, then `node scripts/setup.mjs --stage`, at
 * background priority with its output in a log file. The staged build applies when the app quits
 * (selfInstall.ts). Everything goes through git over HTTPS — never SSH (which a GUI-spawned `git`
 * can't reliably reach), and never the GitHub REST API (unauthenticated, shared-IP
 * rate-limited — see remoteMainSha / docs/gotchas.md).
 *
 * Pure, unit-tested helpers (clone discovery and gating, exit codes, the dev fakes) live in updater-core.
 */
import { app } from 'electron'
import { execFile, spawn } from 'node:child_process'
import { closeSync, existsSync, openSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import type { CloneLocation, UpdateCheck, UpdateInfo } from '../shared/types'
import { MAX_UPDATE_LOG_CHARS } from '../shared/updateLog'
import { buildRunning, listSlots, readLock, removeLater } from './install-fs'
import { installContext, requestRelaunch } from './selfInstall'
import {
  backgroundBuildScript,
  classifyClone,
  findRepoRootFrom,
  interpretRemoteSha,
  locateClone,
  parseFakeUpdate,
  viaLoginShell,
  volumeRootOf,
  type CloneGate
} from './updater-core'

// Replaced at build time by electron.vite.config's `define`; 'dev' when the config couldn't read git.
declare const __GIT_SHA__: string

const OWNER = 'adambgordon'
const REPO = 'switchboard'
const BRANCH = 'main'
const REPO_HTTPS = `https://github.com/${OWNER}/${REPO}.git`

function buildSha(): string {
  return typeof __GIT_SHA__ === 'string' && __GIT_SHA__ ? __GIT_SHA__ : 'dev'
}

/**
 * The source clone: found by walking up from a copy inside it, else the clone recorded in this
 * bundle's build-info.json. Probes the filesystem only as far as each step needs.
 */
function cloneLocation(): CloneLocation {
  const walkedUp = findRepoRootFrom(app.getAppPath())
  const recorded = walkedUp ? null : (installContext().info?.cloneRoot ?? null)
  const recordedIsRepo = recorded !== null && findRepoRootFrom(recorded, 1) === recorded
  const volume = recorded && !recordedIsRepo ? volumeRootOf(recorded) : null
  return locateClone({ walkedUp, recorded, recordedIsRepo, volumeMounted: volume ? existsSync(volume) : true })
}

export function buildInfo(): UpdateInfo {
  const sha = buildSha()
  const clone = cloneLocation()
  const ctx = installContext()
  return {
    version: app.getVersion(),
    sha,
    shaShort: sha === 'dev' ? 'dev' : sha.slice(0, 7),
    repoRoot: clone.kind === 'found' ? clone.root : null,
    packaged: app.isPackaged,
    installed: ctx.installed,
    installPath: ctx.layout?.app ?? null,
    clone
  }
}

/**
 * Resolve `main`'s tip commit SHA via `git ls-remote` over HTTPS, in a LOGIN shell.
 *
 * NOT the GitHub REST API: that's `api.github.com`, unauthenticated-rate-limited to 60 req/hr PER IP —
 * so any user behind a shared egress IP has that pool drained by ambient traffic and the check 403s
 * unpredictably (a public app has no token to raise the limit). git's smart-HTTP transport
 * (`github.com`, not the REST API) isn't subject to that limit. A login shell gives git the PATH and
 * TLS configuration a GUI app lacks — the same reason the background build uses one, and why we avoid
 * hitting the API over node:https (Electron's BoringSSL trusts only its bundled CA set; see
 * docs/gotchas.md).
 */
function remoteMainSha(): Promise<string> {
  return new Promise((resolve, reject) => {
    const shell = process.env.SHELL || '/bin/zsh'
    const child = spawn(shell, ['-lc', `git ls-remote ${REPO_HTTPS} ${BRANCH}`], { env: process.env })
    let out = ''
    let err = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, 8000)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d: string) => (out += d))
    child.stderr.on('data', (d: string) => (err += d))
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (timedOut) {
        reject(new Error('timeout'))
        return
      }
      if (code !== 0) {
        reject(new Error(err.trim() || `git ls-remote exited ${code ?? '?'}`))
        return
      }
      const sha = out.split(/\s/)[0] // "<sha>\trefs/heads/main"
      if (/^[0-9a-f]{7,40}$/i.test(sha)) resolve(sha)
      else reject(new Error('no ref'))
    })
  })
}

export async function checkForUpdates(): Promise<UpdateCheck> {
  // Dev/QA: SWITCHBOARD_FAKE_UPDATE forces a result (see updater-core).
  const fake = parseFakeUpdate(process.env.SWITCHBOARD_FAKE_UPDATE)
  if (fake) return fake
  // The real check needs a packaged build whose commit is on the remote; `npm run dev` builds from an
  // unpushed working tree, so report it plainly rather than comparing against a SHA it can't match.
  if (!app.isPackaged) return { status: 'unknown', reason: 'dev' }
  if (buildSha() === 'dev') return { status: 'unknown', reason: 'no build commit' }
  try {
    return interpretRemoteSha(buildSha(), await remoteMainSha())
  } catch (e) {
    return { status: 'unknown', reason: e instanceof Error ? e.message : 'check failed' }
  }
}

/** Whether a background build may run now: the clone is found, clean, on `main`, and not building. */
export function preflightClone(): Promise<CloneGate | { ok: false; reason: 'no-clone' | 'clone-unavailable' }> {
  const clone = cloneLocation()
  if (clone.kind === 'missing') return Promise.resolve({ ok: false, reason: 'no-clone' })
  if (clone.kind === 'unavailable') return Promise.resolve({ ok: false, reason: 'clone-unavailable' })
  const shell = process.env.SHELL || '/bin/zsh'
  const script = 'git symbolic-ref --short -q HEAD; echo; git status --porcelain --untracked-files=no'
  return new Promise((resolve) => {
    execFile(shell, ['-lc', script], { cwd: clone.root, timeout: 8000, env: process.env }, (err, stdout) => {
      if (err) {
        resolve({ ok: false, reason: 'clone-unavailable' })
        return
      }
      const [branch = '', ...rest] = stdout.split('\n')
      const pid = readLock(clone.root)?.pid ?? null
      resolve(classifyClone({ branch, porcelain: rest.join('\n'), lockPid: pid, lockAlive: pid !== null && buildRunning(pid) }))
    })
  })
}

function updateLogPath(): string {
  return join(app.getPath('userData'), 'update.log')
}

/**
 * Start the background build in the clone. It runs at background priority (`taskpolicy -b`) in its own
 * process group, so a quit can stop the whole tree. Output goes to a file rather than a pipe, because a
 * pipe whose reader has quit fails the build's next write with EPIPE. `stage` builds beside a running
 * install, and the build installs directly otherwise.
 */
export function startBackgroundBuild(stage: boolean): {
  pid: number
  exited: Promise<{ code: number | null; signal: string | null }>
} {
  const clone = cloneLocation()
  if (clone.kind !== 'found') throw new Error('no clone')
  const shell = process.env.SHELL || '/bin/zsh'
  const run = viaLoginShell(shell, backgroundBuildScript({ remote: REPO_HTTPS, branch: BRANCH, stage }))
  // The node that built this copy, while it is still installed; the login shell's node otherwise.
  const node = installContext().info?.nodePath
  const nodeEnv = node && existsSync(node) ? { SWITCHBOARD_NODE: node } : {}
  const fd = openSync(updateLogPath(), 'w')
  try {
    const child = spawn('/usr/sbin/taskpolicy', ['-b', ...run.args], {
      cwd: clone.root,
      env: { ...process.env, ...run.env, ...nodeEnv },
      detached: true,
      stdio: ['ignore', fd, fd]
    })
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
      child.on('error', () => resolve({ code: 30, signal: null }))
      child.on('exit', (code, signal) => resolve({ code, signal }))
    })
    if (child.pid === undefined) throw new Error('build did not start')
    return { pid: child.pid, exited }
  } finally {
    closeSync(fd)
  }
}

/** The last part of the build log, read once when a build fails. */
export async function readLogTail(): Promise<string> {
  try {
    const file = await open(updateLogPath(), 'r')
    try {
      const { size } = await file.stat()
      const length = Math.min(size, MAX_UPDATE_LOG_CHARS)
      const buf = Buffer.alloc(length)
      await file.read(buf, 0, length, size - length)
      return buf.toString('utf8')
    } finally {
      await file.close()
    }
  } catch {
    return ''
  }
}

/** Deferred removal of every staged slot but `dir`, once a newer stage has replaced them. */
export function removeSlotsExcept(dir: string): void {
  const l = installContext().layout
  if (!l) return
  setTimeout(() => removeLater(listSlots(l).filter((s) => s !== dir).map((s) => join(l.update, s))), 10_000).unref()
}

/** Relaunch now: quit, apply the staged update at will-quit, and launch the installed app again. */
export function relaunchForUpdate(): void {
  requestRelaunch()
}
