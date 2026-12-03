import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import type { NavigationAvailability, NavigationCommand, NavigationVisit } from '@shared/navigation'
import { startSnapshotSync } from './snapshotSync'
import { finishNavigation, WindowVisits } from './navigationActivation'

/** Renderer adapter: local actions paint immediately; only tagged remote activation needs an ack. */
export function useAppNavigation(
  apply: RefObject<((command: NavigationCommand) => void) | null>,
  hidden: ReadonlySet<string>
) {
  const hiddenRef = useRef(hidden)
  hiddenRef.current = hidden
  const pending = useRef<NavigationCommand | null>(null)
  const latestRequest = useRef(0)
  // Intent rejects queued activations; generation also invalidates asynchronous work on replay/blur.
  const [visits] = useState(() => new WindowVisits())
  const generation = useRef(0)
  const [, render] = useState(0)
  const [availability, setAvailability] = useState<NavigationAvailability>({ back: false, forward: false })

  useEffect(
    () => startSnapshotSync(window.api.onNavigationState, window.api.getNavigationState, setAvailability),
    []
  )

  useLayoutEffect(() => {
    const offActivate = window.api.onTabActivate((command) => {
      if (command.requestId <= latestRequest.current) return
      latestRequest.current = command.requestId
      if (command.targetRevision !== visits.revision || hiddenRef.current.has(command.sessionId)) {
        window.api.completeNavigation(command.requestId, null)
        return
      }
      generation.current += 1
      visits.chosen = null
      pending.current = command
      apply.current?.(command)
      // An already-active tab still needs a committed acknowledgment.
      render((n) => n + 1)
    })
    const offCancel = window.api.onNavigationCanceled((requestId) => {
      latestRequest.current = Math.max(latestRequest.current, requestId)
      if (pending.current?.requestId === requestId) pending.current = null
    })
    const offFocus = window.api.onWindowFocusChanged((focused) => {
      if (!focused) generation.current += 1
    })
    return () => { offActivate(); offCancel(); offFocus() }
  }, [apply, visits])

  useLayoutEffect(() => {
    if (pending.current && hidden.has(pending.current.sessionId)) {
      pending.current = null
      generation.current += 1
    }
  }, [hidden])

  const beginVisit = useCallback((destination: NavigationVisit | null | 'new-window' = null) => {
    pending.current = null
    visits.begin(destination)
    const started = ++generation.current
    window.api.interruptNavigation(visits.revision, destination === 'new-window')
    render((n) => n + 1)
    return () => generation.current === started
  }, [visits])

  const isInitialVisit = useCallback(() => generation.current === 0, [])

  const go = useCallback((direction: -1 | 1) => {
    generation.current += 1
    visits.chosen = null
    window.api.stepNavigation(direction)
  }, [visits])

  const rekey = useCallback((from: string, to: string) => {
    if (pending.current?.sessionId === from) pending.current = { ...pending.current, sessionId: to }
    visits.rekey(from, to)
  }, [visits])

  const report = useCallback((visit: NavigationVisit | null, terminalAvailable: boolean) => {
    const command = pending.current
    if (command) {
      return finishNavigation(command, visit, terminalAvailable, () => {
        pending.current = null
        visits.acknowledge(visit)
        window.api.completeNavigation(command.requestId, visit)
      })
    }
    const record = visits.report(visit, hiddenRef.current)
    if (record !== undefined) window.api.reportNavigation(visit, record, visits.revision)
  }, [visits])

  return { availability, beginVisit, isInitialVisit, go, rekey, report }
}
