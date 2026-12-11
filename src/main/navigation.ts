import type { TabOpenMode } from '../shared/types'
import type { NavigationAvailability, NavigationCommand, NavigationVisit } from '../shared/navigation'
import { currentStop, EMPTY_HISTORY, historyReducer, stepAvailability, type NavigationHistory } from './navigationHistory'

export interface NavigationHost {
  ownerOf(sessionId: string): number | undefined
  exists(windowId: number): boolean
  activate(windowId: number, command: NavigationCommand): void
  cancel(windowId: number, requestId: number): void
  focus(windowId: number): void
  /** Whether Back / Forward can go anywhere changed. Called only on a change. */
  changed(availability: NavigationAvailability): void
}

interface PendingNavigation {
  command: NavigationCommand
  requester: number
  target: number
  retried: boolean
  sent: boolean
  focusing: boolean
}

/** Main owns the cursor and native focus; window snapshots are routing data, not separate histories. */
export class NavigationCoordinator {
  private history: NavigationHistory = EMPTY_HISTORY
  // Rapid steps advance the shared cursor immediately. Keep the position the user actually
  // reached until a visit commits, even if a handoff is retried or superseded.
  private replayOrigin?: Pick<NavigationHistory, 'cursor' | 'away'>
  private readonly windows = new Map<number, NavigationVisit | null>()
  private readonly revisions = new Map<number, number>()
  private activeWindow: number | null = null
  private pending: PendingNavigation | null = null
  private nextRequest = 0
  private hiddenSessionIds: ReadonlySet<string> = new Set()
  /**
   * Ids that were once a legitimate destination and now name nothing: the placeholder of a new
   * agent terminal that was stopped before it ever proved which conversation it held. Distinct from
   * hidden sessions, which name a real conversation deliberately kept out of sight — but both are
   * unreachable, so both are stepped over rather than deleted from history. Process-lifetime, like
   * the hidden set; the population is one id per new terminal that never bound.
   */
  private readonly retiredSessionIds = new Set<string>()
  private published: NavigationAvailability = { back: false, forward: false }

  constructor(private readonly host: NavigationHost) {}

  get state(): NavigationHistory {
    return this.history
  }

  get availability(): NavigationAvailability {
    return this.published
  }

  /** Every history write lands here, so availability can't miss one. */
  private commit(next: NavigationHistory): void {
    this.history = next
    this.publish()
  }

  /** Availability depends on the history AND on which ids are unreachable; both changes call this. */
  private publish(): void {
    const next = stepAvailability(this.history, (sessionId) => this.unreachable(sessionId))
    if (next.back === this.published.back && next.forward === this.published.forward) return
    this.published = next
    this.host.changed(next)
  }

  /** A stop on this id can no longer be shown, whatever the reason. */
  private unreachable(sessionId: string): boolean {
    return this.hiddenSessionIds.has(sessionId) || this.retiredSessionIds.has(sessionId)
  }

  private forget(matches: (sessionId: string) => boolean): void {
    if (this.pending && matches(this.pending.command.sessionId)) this.interrupt()
    for (const [windowId, visit] of this.windows) {
      if (visit && matches(visit.sessionId)) this.windows.set(windowId, null)
    }
  }

  setHiddenSessions(ids: ReadonlySet<string>): void {
    this.hiddenSessionIds = ids
    this.forget((sessionId) => ids.has(sessionId))
    this.publish()
  }

  /**
   * A terminal was stopped without ever having been matched to a conversation, so its id is now a
   * dead end. History keeps the stop — deleting entries would shift the cursor under the user — and
   * Back/Forward step past it to the next reachable one.
   */
  retire(sessionId: string): void {
    this.retiredSessionIds.add(sessionId)
    this.forget((id) => id === sessionId)
    this.publish()
  }

  private record(visit: NavigationVisit | null): void {
    this.replayOrigin = undefined
    this.commit(historyReducer(this.history, visit ? { type: 'visit', visit } : { type: 'home' }))
  }

  report(windowId: number, visit: NavigationVisit | null, record: boolean, revision = 0): void {
    if (visit && this.unreachable(visit.sessionId)) return
    const first = !this.windows.has(windowId)
    this.windows.set(windowId, visit)
    this.revisions.set(windowId, revision)
    const pending = this.pending
    if (pending) {
      if (pending.target === windowId && !pending.sent) this.prepare(pending)
      return
    }
    if (this.activeWindow === windowId && (record || first)) this.record(visit)
  }

  focused(windowId: number): void {
    const pending = this.pending
    const changed = this.activeWindow !== windowId
    this.activeWindow = windowId
    if (pending?.focusing && pending.target === windowId) {
      this.pending = null
      return
    }
    // A booting destination has no alternative visit to record when its first window show focuses it.
    if (pending?.target === windowId && !this.windows.has(windowId)) return
    if (!changed) return
    this.interrupt()
    if (this.windows.has(windowId)) this.record(this.windows.get(windowId) ?? null)
  }

  /** A genuine local navigation supersedes playback even if its selected id stays unchanged. */
  interrupt(): void {
    const pending = this.pending
    this.pending = null
    if (pending) this.host.cancel(pending.target, pending.command.requestId)
  }

  intent(windowId: number, revision: number, opensWindow = false): void {
    this.revisions.set(windowId, revision)
    this.interrupt()
    if (opensWindow && this.replayOrigin) {
      const origin = this.replayOrigin
      this.replayOrigin = undefined
      this.commit({ ...this.history, ...origin })
    }
  }

  go(requester: number, direction: -1 | 1): void {
    let state = this.history
    const current = currentStop(state)
    for (let attempts = 0; attempts <= state.entries.length; attempts += 1) {
      const next = historyReducer(state, { type: 'step', direction })
      if (next === state) return
      const visit = next.entries[next.cursor]
      if (!this.unreachable(visit.sessionId) && visit.sessionId !== current) {
        this.replayOrigin ??= { cursor: this.history.cursor, away: this.history.away }
        this.commit(next)
        this.start(requester, visit.sessionId, 'preview', 'replay')
        return
      }
      state = next
    }
  }

  reveal(requester: number, sessionId: string, mode: TabOpenMode, kind: 'visit' | 'notification' = 'visit'): void {
    this.start(requester, sessionId, mode, kind)
  }

  private start(requester: number, sessionId: string, mode: TabOpenMode, kind: NavigationCommand['kind']): void {
    if (this.unreachable(sessionId)) return
    this.interrupt()
    const owner = this.host.ownerOf(sessionId)
    const target = owner != null && this.host.exists(owner) ? owner : requester
    if (!this.host.exists(target)) return
    const pending: PendingNavigation = {
      command: { requestId: ++this.nextRequest, targetRevision: this.revisions.get(target) ?? 0, sessionId, mode, kind },
      requester, target, retried: false, sent: false, focusing: false
    }
    this.pending = pending
    this.prepare(pending)
  }

  /**
   * Send the activation now, or as soon as a booting target first reports. Playback never moves a
   * terminal: the destination lands on its own remembered surface, exactly as a row click would.
   */
  private prepare(pending: PendingNavigation): void {
    if (this.pending !== pending || pending.sent || !this.windows.has(pending.target) ||
      !this.host.exists(pending.target)) return
    pending.sent = true
    pending.command = { ...pending.command, targetRevision: this.revisions.get(pending.target) ?? 0 }
    this.host.activate(pending.target, pending.command)
  }

  complete(windowId: number, requestId: number, visit: NavigationVisit | null): void {
    const pending = this.pending
    if (!pending || pending.focusing || pending.target !== windowId || pending.command.requestId !== requestId) return
    const owner = this.host.ownerOf(pending.command.sessionId)
    if (!visit || visit.sessionId !== pending.command.sessionId ||
      (owner != null && owner !== windowId && this.host.exists(owner))) {
      this.retry(pending)
      return
    }
    this.windows.set(windowId, visit)
    if (pending.command.kind === 'replay') this.replayOrigin = undefined
    else this.record(visit)
    pending.focusing = true
    if (this.activeWindow === windowId) this.pending = null
    this.host.focus(windowId)
  }

  private retry(pending: PendingNavigation): void {
    this.host.cancel(pending.target, pending.command.requestId)
    if (pending.retried) {
      this.pending = null
      return
    }
    const owner = this.host.ownerOf(pending.command.sessionId)
    const target = owner != null && this.host.exists(owner) ? owner : pending.requester
    if (!this.host.exists(target)) {
      this.pending = null
      return
    }
    this.pending = {
      ...pending,
      command: { ...pending.command, requestId: ++this.nextRequest },
      target, retried: true, sent: false, focusing: false
    }
    this.prepare(this.pending)
  }

  closed(windowId: number): void {
    this.windows.delete(windowId)
    this.revisions.delete(windowId)
    if (this.activeWindow === windowId) this.activeWindow = null
    if (this.pending?.target === windowId) this.retry(this.pending)
  }

  rekey(from: string, to: string): void {
    this.commit(historyReducer(this.history, { type: 'rekey', from, to }))
    for (const [windowId, visit] of this.windows) {
      if (visit?.sessionId === from) this.windows.set(windowId, { ...visit, sessionId: to })
    }
    // A sent command is acknowledged under the new id: the renderer renames its pending command too.
    if (this.pending?.command.sessionId === from) {
      this.pending.command = { ...this.pending.command, sessionId: to }
    }
  }

  retarget(windowId: number, from: string, to: string): void {
    const visit = this.windows.get(windowId)
    if (visit?.sessionId !== from) return
    this.windows.set(windowId, { ...visit, sessionId: to })
    if (this.activeWindow === windowId) {
      // Correct the displayed conversation while a different history stop is still opening.
      const displayed = this.replayOrigin ? { ...this.history, ...this.replayOrigin } : this.history
      const next = historyReducer(displayed, { type: 'retarget', from, to })
      if (next !== displayed) this.commit({ ...this.history, entries: next.entries })
    }
  }
}
