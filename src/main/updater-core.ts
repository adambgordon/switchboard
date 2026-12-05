/**
 * Pure helpers for the self-updater, kept free of any `electron` import so they're unit-testable under
 * the node tsconfig (the electron-backed glue lives in updater.ts). See updater.ts for the wiring.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { CloneLocation, UpdateCheck, UpdateRunPhase, UpdateRunReason, UpdateRunState } from '../shared/types'

/**
 * Walk up from `startDir` looking for this build's SOURCE repo: a `.git` entry alongside a
 * package.json named "switchboard". Returns the repo root, or null if not found within `maxDepth`
 * levels — which is the signal that this copy can't rebuild itself (e.g. the packaged .app was dragged
 * out of its `dist/` folder into /Applications). Pure fs, no electron, so it's unit-testable.
 *
 * In the packaged app, `startDir` is `…/Switchboard.app/Contents/Resources/app.asar`, and the repo is
 * `…/<repo>/dist/mac-arm64/Switchboard.app/…` — six levels up — so the default depth is generous.
 */
export function findRepoRootFrom(startDir: string, maxDepth = 12): string | null {
  let dir = startDir
  for (let i = 0; i < maxDepth; i++) {
    try {
      if (existsSync(join(dir, '.git')) && existsSync(join(dir, 'package.json'))) {
        const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name?: string }
        if (pkg?.name === 'switchboard') return dir
      }
    } catch {
      /* unreadable package.json / permission — keep walking up */
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

/**
 * Compare the build's baked commit to `main`'s tip SHA (from `git ls-remote`) → an UpdateCheck.
 * Equal ⇒ current; different ⇒ behind (an update exists). git smart-HTTP gives only the tip SHA, not a
 * commit count, so the result is binary — no "N commits behind". SHAs are compared by prefix so a short
 * build SHA still matches the full remote one (both are full today, but it's cheap insurance).
 */
export function interpretRemoteSha(buildSha: string, remoteSha: string): UpdateCheck {
  if (!remoteSha) return { status: 'unknown', reason: 'no remote sha' }
  const a = buildSha.toLowerCase()
  const b = remoteSha.toLowerCase()
  return a.startsWith(b) || b.startsWith(a) ? { status: 'current' } : { status: 'behind', sha: b }
}

/** The mount point of a path under /Volumes, else null. */
export function volumeRootOf(path: string): string | null {
  const m = /^\/Volumes\/[^/]+/.exec(path)
  return m ? m[0] : null
}

/**
 * Find the source clone. A copy inside the clone (dev, or dist/) finds it by walking up. An installed
 * copy has only the path recorded in its build-info.json, which may have moved or sit on a volume that
 * isn't mounted. The two are told apart, because an unmounted volume comes back on its own.
 */
export function locateClone(i: {
  walkedUp: string | null
  recorded: string | null
  recordedIsRepo: boolean
  volumeMounted: boolean
}): CloneLocation {
  if (i.walkedUp) return { kind: 'found', root: i.walkedUp }
  if (!i.recorded) return { kind: 'missing', path: null }
  if (i.recordedIsRepo) return { kind: 'found', root: i.recorded }
  if (volumeRootOf(i.recorded) && !i.volumeMounted) return { kind: 'unavailable', path: i.recorded }
  return { kind: 'missing', path: i.recorded }
}

export type CloneGate = { ok: true } | { ok: false; reason: 'dirty' | 'off-main' | 'busy' }

/**
 * Whether a background build may run in the clone. `branch` is `git symbolic-ref --short -q HEAD`
 * (empty when detached) and `porcelain` is `git status --porcelain --untracked-files=no`. A fast-forward
 * on any branch but `main` would silently move that branch to `main`'s tip, so it pauses instead.
 */
export function classifyClone(i: { branch: string; porcelain: string; lockPid: number | null; lockAlive: boolean }): CloneGate {
  if (i.lockPid !== null && i.lockAlive) return { ok: false, reason: 'busy' }
  if (i.branch.trim() !== 'main') return { ok: false, reason: 'off-main' }
  if (i.porcelain.trim()) return { ok: false, reason: 'dirty' }
  return { ok: true }
}

export interface RunExit {
  phase: UpdateRunPhase
  reason?: UpdateRunReason
  /** Don't rebuild the same commit automatically after this failure. */
  suppress: boolean
}

/**
 * The background build, a POSIX sh script run in the clone (see viaLoginShell). A fast-forward that git refused because it
 * couldn't take the index lock lost a race with another git command, which a later check retries (22).
 * git's message is what says so: the other command usually releases the lock within milliseconds, so
 * the lock file is gone by the time anything could look for it. Any other failed fast-forward, such as
 * an untracked file the update would overwrite, stays failed until the user acts (23), and git's own
 * message in the log names the cause.
 *
 * Setup runs with the node named by `SWITCHBOARD_NODE` while that file is still executable, with that
 * node's directory leading PATH so npm and npx match it, and with the login shell's `node` otherwise
 * (unset, or uninstalled since the build). The path travels in the environment for the same reason
 * the script does (see viaLoginShell), and may contain spaces.
 */
export function backgroundBuildScript(o: { remote: string; branch: string; stage: boolean }): string {
  const args = `scripts/setup.mjs${o.stage ? ' --stage' : ''}`
  return [
    `echo "» Fetching ${o.branch}…"`,
    `git fetch -q ${o.remote} ${o.branch} || exit 20`,
    'git merge-base --is-ancestor HEAD FETCH_HEAD || exit 21',
    'out=$(git merge --ff-only --no-overwrite-ignore -q FETCH_HEAD 2>&1) || { printf \'%s\\n\' "$out"; case "$out" in *index.lock*) exit 22;; esac; exit 23; }',
    `if [ -x "$SWITCHBOARD_NODE" ]; then PATH="\${SWITCHBOARD_NODE%/*}:$PATH"; export PATH; exec "$SWITCHBOARD_NODE" ${args}; fi`,
    `exec node ${args}`
  ].join('\n')
}

/**
 * Run a POSIX sh script once a login shell has set up PATH and the rest of the environment. The script
 * runs under /bin/sh rather than the login shell, which may be one, such as fish, that doesn't parse
 * POSIX syntax. It travels in an environment variable, because a quoted variable is spelled the same
 * in every shell, while positional parameters are not.
 */
export function viaLoginShell(shell: string, script: string): { args: string[]; env: Record<string, string> } {
  return {
    args: [shell, '-lc', 'exec /bin/sh -c "$SWITCHBOARD_BUILD_SCRIPT"'],
    env: { SWITCHBOARD_BUILD_SCRIPT: script }
  }
}

/**
 * Map the background build's exit to a phase. The build script (backgroundBuildScript) exits 20 when
 * the fetch fails, 21 when local `main` has commits upstream lacks, 22 when the fast-forward meets
 * another git command's index lock, 23 when it fails for any other reason, 30-32 for the install,
 * rebuild and package steps, 40 for the installer and 50 when another build holds the lock. Only
 * failures a retry can't fix suppress.
 */
export function classifyRunExit(code: number | null, signal: string | null): RunExit {
  if (signal) return { phase: 'idle', suppress: false }
  switch (code) {
    case 0:
      return { phase: 'ready', suppress: false }
    case 20:
      return { phase: 'failed', reason: 'network', suppress: false }
    case 21:
      return { phase: 'failed', reason: 'diverged', suppress: true }
    case 22:
      return { phase: 'failed', reason: 'git-busy', suppress: false }
    case 23:
      return { phase: 'failed', reason: 'merge-blocked', suppress: true }
    case 40:
      return { phase: 'failed', reason: 'install', suppress: true }
    case 50:
      return { phase: 'blocked', reason: 'busy', suppress: false }
    default:
      return { phase: 'failed', reason: 'build', suppress: true }
  }
}

/**
 * Whether a check result should start a background build. A staged build that is already `main`'s
 * tip still reads as `behind` (the running build is older), so it is compared with `readySha` too.
 */
export function shouldAutoBuild(i: {
  check: UpdateCheck
  building: boolean
  readySha: string | null
  lastFailedSha: string | null
  rejectedSha: string | null
}): boolean {
  if (i.building || i.check.status !== 'behind' || !i.check.sha) return false
  const sha = i.check.sha
  return sha !== i.lastFailedSha && sha !== i.rejectedSha && sha !== i.readySha
}

const RUN_REASONS: readonly UpdateRunReason[] = [
  'dirty', 'off-main', 'busy', 'no-clone', 'clone-unavailable', 'network', 'diverged', 'git-busy', 'merge-blocked', 'build',
  'install', 'swap-denied', 'rolled-back'
]
const asReason = (v: string | undefined): UpdateRunReason | null =>
  RUN_REASONS.includes(v as UpdateRunReason) ? (v as UpdateRunReason) : null

/**
 * Dev/QA override for the update-run state, read from `SWITCHBOARD_FAKE_UPDATE_RUN`: `building`,
 * `ready[:relaunching]`, `failed[:reason]` or `blocked:<reason>`. Returns null when unset or unrecognized.
 */
export function parseFakeRun(value: string | undefined): UpdateRunState | null {
  if (!value) return null
  const [phase, raw] = value.trim().split(':')
  if (phase === 'building' && raw === undefined) return { phase: 'building', log: '' }
  if (phase === 'ready' && raw === undefined) return { phase: 'ready', log: '', readySha: '0000000' }
  if (phase === 'ready' && raw === 'relaunching') {
    return { phase: 'ready', log: '', readySha: '0000000', relaunchQueued: true }
  }
  if (phase === 'failed') {
    const reason = raw === undefined ? 'build' : asReason(raw)
    return reason ? { phase: 'failed', reason, log: '» Previewing a failed update…\n' } : null
  }
  if (phase === 'blocked') {
    const reason = asReason(raw)
    return reason ? { phase: 'blocked', reason, log: '' } : null
  }
  return null
}

/**
 * Dev/QA override so every UI state is reachable in `npm run dev`, where the real check can't run (the
 * build commit isn't pushed to the remote). Reads `SWITCHBOARD_FAKE_UPDATE`: 'current' | 'behind' |
 * 'unknown[:reason]'. Returns null when unset/unrecognized (→ the real check runs). Inert in the
 * packaged app unless the env var is explicitly set.
 */
export function parseFakeUpdate(value: string | undefined): UpdateCheck | null {
  if (!value) return null
  const v = value.trim()
  if (v === 'current') return { status: 'current' }
  if (v.startsWith('behind')) return { status: 'behind' }
  if (v.startsWith('unknown')) return { status: 'unknown', reason: v.split(':')[1] || 'forced' }
  return null
}
