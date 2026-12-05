import { useCallback, useEffect, useState } from 'react'
import type { UpdateCheck, UpdateCheckState, UpdateInfo, UpdateRunPhase, UpdateRunReason, UpdateRunState } from '@shared/types'
import { startSnapshotSync } from './snapshotSync'
import { updateAttention, type UpdateAttention } from './updateAttention'

export type UpdatePhase = UpdateRunPhase

export interface Updates {
  /** Build identity (version + sha + where its source clone is). One-shot, fetched on mount. */
  info: UpdateInfo | null
  /** The latest check result; null until the first check resolves. Kept across re-checks (see runCheck). */
  check: UpdateCheck | null
  /** True while a check is in flight — drives the "Checking…" affordance without blanking `check`. */
  checking: boolean
  /** The background update's lifecycle, owned by main. */
  phase: UpdatePhase
  reason: UpdateRunReason | undefined
  /** Tail of a failed build's log. */
  log: string
  /** Relaunch now waits on a check, or on a newer build to finish staging. */
  relaunchQueued: boolean
  /** This copy can rebuild itself (its source clone is findable). */
  canSelfUpdate: boolean
  attention: UpdateAttention
  /** Drives the attention dot on the gear + the Application nav row. */
  needsAttention: boolean
  runCheck: () => Promise<void>
  /** Try again: start the background build now. */
  runUpdate: () => Promise<void>
  /** Relaunch now: quit, apply the staged update, reopen. */
  relaunch: () => void
}

/**
 * Each window consumes main's shared check and update-run state. Keeping the subscription above
 * Preferences lets the attention dot update while the modal is closed.
 */
export function useUpdates(): Updates {
  const fakeUpdating = window.fakeUpdating
  const [info, setInfo] = useState<UpdateInfo | null>(null)
  const [{ check, checking }, setCheckState] = useState<UpdateCheckState>({
    check: null, checking: !fakeUpdating
  })
  const [run, setRun] = useState<UpdateRunState>({
    phase: 'idle',
    log: ''
  })

  const runCheck = useCallback(async (): Promise<void> => {
    await window.api.checkForUpdates(true)
  }, [])

  useEffect(() => {
    void window.api.getUpdateInfo().then(setInfo)
  }, [])

  useEffect(() => {
    if (fakeUpdating) return
    return startSnapshotSync(window.api.onUpdateCheckState, window.api.getUpdateCheckState, setCheckState)
  }, [fakeUpdating])

  useEffect(() => startSnapshotSync(window.api.onUpdateRunState, window.api.getUpdateRunState, setRun), [])

  const runUpdate = useCallback(async (): Promise<void> => {
    await window.api.runUpdate()
  }, [])

  const relaunch = useCallback(() => window.api.relaunchForUpdate(), [])

  const canSelfUpdate = info?.clone.kind === 'found'
  const attention = updateAttention(run.phase, run.reason, check)

  return {
    info,
    check,
    checking,
    phase: run.phase,
    reason: run.reason,
    log: run.log,
    relaunchQueued: run.relaunchQueued === true,
    canSelfUpdate,
    attention,
    needsAttention: attention !== null,
    runCheck,
    runUpdate,
    relaunch
  }
}
