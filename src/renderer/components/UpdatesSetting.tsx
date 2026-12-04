import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { UpdateCheck, UpdateInfo, UpdateRunReason } from '@shared/types'
import type { Updates } from '../lib/useUpdates'

// The documented manual update (README / AGENTS.md "Update Switchboard"), shown when this copy can't
// find the folder it was built from.
const MANUAL_CMD = 'git pull && npm run setup'

function statusText(check: UpdateCheck | null): string {
  if (!check) return 'Checking…'
  if (check.status === 'current') return 'Up to date'
  if (check.status === 'behind') return 'Update available'
  return check.reason === 'dev'
    ? 'Dev build — updates apply to the packaged app'
    : 'Couldn’t check for updates'
}

/** The status line and, when there is more to say, a note below it, for a failed or paused update. */
function runText(phase: 'failed' | 'blocked', reason: UpdateRunReason | undefined, info: UpdateInfo | null): { status: string; note: string | null } {
  if (phase === 'blocked') {
    switch (reason) {
      case 'dirty':
        return { status: 'Updates paused', note: 'The source folder has uncommitted changes.' }
      case 'off-main':
        return { status: 'Updates paused', note: 'The source folder isn’t on its main branch.' }
      case 'busy':
        return { status: 'Updates paused', note: 'Another build is running in the source folder.' }
      case 'clone-unavailable':
        return {
          status: 'Updates paused',
          note: 'The folder this app was built from isn’t available right now. Is its drive connected?'
        }
      default: {
        const path = info?.clone.kind === 'missing' ? info.clone.path : null
        return {
          status: 'Can’t update automatically',
          note: `Can’t find the folder this app was built from${path ? ` (${path})` : ''}. If you moved it, run this there:`
        }
      }
    }
  }
  switch (reason) {
    case 'network':
      return { status: 'Couldn’t download the update', note: 'It tries again at the next check.' }
    case 'git-busy':
      return { status: 'Couldn’t update the source folder', note: 'Another git command was using it. It tries again at the next check.' }
    case 'merge-blocked':
      return {
        status: 'Couldn’t update the source folder',
        note: 'Git couldn’t fast-forward it to main. The output below names the cause, often an untracked file in the way. Fix it, then use Try again.'
      }
    case 'diverged':
      return { status: 'Update failed', note: 'The source folder’s main has commits that aren’t on GitHub.' }
    case 'install':
      return { status: 'Couldn’t install the update', note: null }
    case 'swap-denied':
      return {
        status: 'Couldn’t install the update',
        note:
          'macOS blocked Switchboard from replacing itself. Allow it in System Settings → Privacy & Security → ' +
          'App Management, then use Try again. Or quit Switchboard and run “npm run setup” in Terminal.'
      }
    case 'rolled-back':
      return { status: 'Update rolled back', note: 'The new version didn’t start, so Switchboard went back to the previous one.' }
    default:
      return { status: 'Update failed', note: null }
  }
}

function useCyclingDots(active: boolean): string {
  const [dotCount, setDotCount] = useState(0)

  useEffect(() => {
    if (!active) {
      setDotCount(0)
      return
    }
    const id = window.setTimeout(() => setDotCount((n) => (n + 1) % 4), dotCount === 3 ? 450 : 150)
    return () => window.clearTimeout(id)
  }, [active, dotCount])

  return '.'.repeat(dotCount)
}

function ProgressStatus({ label, dots }: { label: string; dots: string }): ReactNode {
  return (
    <span className="sb-update-status sb-update-status-updating">
      <span>{label}</span>
      <span className="sb-update-dots">
        <span>{dots}</span>
        <span className="sb-update-dots-measure" aria-hidden="true">...</span>
      </span>
    </span>
  )
}

interface Props {
  /** The shared self-update state, consumed by App's useUpdates() so it survives this modal closing and so
   *  the launch check / attention dot can read it too. */
  updates: Updates
}

/**
 * The Updates control on the Preferences → Application page. A thin presenter over the App-owned
 * `useUpdates` state (so a launch-time check and the gear/nav attention dot share it). Single-button-
 * per-state: every state surfaces exactly ONE action (or none), never a row of choices. While a check
 * is in flight the action slot holds a disabled "Checking…" button. Updates download and build in the
 * background on their own; the only actions are checking, trying again after a failure, and relaunching
 * into a staged update. See useUpdates.ts and src/main/updateRunner.ts.
 */
export default function UpdatesSetting({ updates }: Props): ReactNode {
  const { info, check, checking, phase, reason, log, relaunchQueued, runCheck, runUpdate, relaunch } = updates
  const [copied, setCopied] = useState(false)
  const mounted = useRef(true)
  const logRef = useRef<HTMLPreElement>(null)
  const updatingDots = useCyclingDots(phase === 'building' || relaunchQueued)

  // Re-check when the page (re)opens, but never disturb an in-flight / finished run — a re-check only
  // touches `checking`/`check`, so the gear/nav dot stays put (runCheck keeps the last result). A
  // ready update is checked too, because a newer `main` builds again over it.
  useEffect(() => {
    mounted.current = true
    if ((phase === 'idle' || phase === 'ready') && !checking) void runCheck()
    return () => {
      mounted.current = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- run once on mount (page open), not on every tick
  }, [])

  // Keep the failure log pinned to its newest line.
  useEffect(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [log])

  const copyCmd = useCallback((): void => {
    void navigator.clipboard.writeText(MANUAL_CMD)
    setCopied(true)
    window.setTimeout(() => {
      if (mounted.current) setCopied(false)
    }, 1200)
  }, [])

  const text = phase === 'failed' || phase === 'blocked' ? runText(phase, reason, info) : null
  const manual = phase === 'blocked' && (reason === 'no-clone' || reason === 'clone-unavailable')
  // Only a failure keeps the log open, because its output carries the error.
  const showLog = phase === 'failed' && log.length > 0

  // Exactly one action per state (or none).
  const btn = (label: string, onClick: () => void, disabled = false): ReactNode => (
    <button type="button" className="sb-setting-btn" onClick={onClick} disabled={disabled}>
      {label}
    </button>
  )
  let button: ReactNode = null
  if (relaunchQueued) button = btn('Relaunching…', () => {}, true)
  else if (phase === 'ready') button = btn('Relaunch now', () => relaunch())
  else if (phase === 'failed')
    button = btn('Try again', () => (reason === 'swap-denied' ? relaunch() : void runUpdate()))
  else if (manual) button = btn(copied ? 'Copied' : 'Copy command', copyCmd)
  else if (phase === 'idle') {
    if (checking) button = btn('Checking…', () => {}, true)
    else if (check?.status === 'current') button = btn('Check again', () => void runCheck())
    else if (check?.status === 'unknown' && check.reason !== 'dev')
      button = btn('Try again', () => void runCheck())
    // 'behind' → no button: the build starts on its own. 'unknown' + dev → no button (status only).
  }
  // 'building' and the remaining 'blocked' pauses → no button.

  // The status line reflects the run over the last check result. While re-checking we keep the LAST
  // known status visible ("Up to date" stays put) so the version/status block doesn't change height and
  // shift — the disabled "Checking…" button already signals activity, and a non-empty status differs
  // from it so it never reads twice. On the first check there's no prior status (empty);
  // .sb-update-status reserves a line's height in CSS so it doesn't shift when it fills.
  // A queued relaunch is either running its own check of `main` or waiting on a newer build. Checks
  // pause while a build runs, so `checking` tells the two apart.
  const relaunchLabel = checking ? 'Checking for a newer version' : 'Finishing a newer update first'
  const displayStatus: ReactNode =
    relaunchQueued
      ? <ProgressStatus label={relaunchLabel} dots={updatingDots} />
      : phase === 'building'
        ? <ProgressStatus label="Updating" dots={updatingDots} />
        : phase === 'ready'
          ? 'Update ready, applies when you quit'
          : text
            ? text.status
            : checking
              ? check
                ? statusText(check)
                : ''
              : statusText(check)

  return (
    <div className="sb-setting">
      <div className="sb-setting-title sb-update-title">
        <span>Updates</span>
        <span className="sb-update-version">{info ? `v${info.version} · ${info.shaShort}` : ''}</span>
      </div>
      <div className="sb-update">
        <div className="sb-update-head">
          {button}
          <span className="sb-update-status">{displayStatus}</span>
        </div>

        {manual ? (
          <div className="sb-update-manual">
            <span className="sb-update-note">{text?.note}</span>
            <code className="sb-update-cmd mono">{MANUAL_CMD}</code>
          </div>
        ) : text?.note ? (
          <span className="sb-update-note">{text.note}</span>
        ) : null}

        {showLog ? (
          <pre className="sb-update-log mono" ref={logRef}>
            {log}
          </pre>
        ) : null}
      </div>
      <div className="sb-setting-desc">
        Switchboard updates itself in the background. A new version takes effect the next time you quit and
        reopen it.
      </div>
    </div>
  )
}
