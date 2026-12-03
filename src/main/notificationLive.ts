import type { ConversationMeta, PtySession } from '../shared/types'
import type { NotificationLiveSession } from './notificationTracker'

export function notificationLiveSessions(
  terminals: readonly PtySession[],
  index: ReadonlyMap<string, ConversationMeta>,
  hidden: ReadonlySet<string>,
  confirmed: (ptyId: string) => boolean,
  correctedAt: ReadonlyMap<string, number>
): NotificationLiveSession[] {
  const live: NotificationLiveSession[] = []
  for (const pty of terminals) {
    const meta = index.get(pty.sessionId)
    if (pty.status === 'exited' || hidden.has(pty.sessionId) || meta?.codexSubagent) continue
    // A pending PTY can already be on screen or explicitly read. Keep that baseline while neither
    // the requested session ID nor an unlisted transcript can support sending a notification.
    const awaitingIdentity = pty.provisional ? 'provisional' :
      !meta || meta.provisional || (pty.parkedJob && !meta.messageCount) ||
      (pty.agent === 'codex' && !confirmed(pty.ptyId)) ? 'unverified' : undefined
    live.push({ ptyId: pty.ptyId, sessionId: pty.sessionId, agent: pty.agent,
      startedAt: Math.max(pty.startedAt, correctedAt.get(pty.ptyId) ?? 0), inputRequestedAt: pty.inputRequestedAt,
      awaitingIdentity, meta })
  }
  return live
}

/** A renderer may still be reporting the placeholder while the initial bind is crossing IPC. */
export function namedNotificationIds(ids: ReadonlySet<string>, initial: ReadonlyMap<string, { from: string; to: string }>): ReadonlySet<string> {
  let named: Set<string> | undefined
  for (const { from, to } of initial.values()) {
    if (!ids.has(from)) continue
    named ??= new Set(ids)
    named.delete(from)
    named.add(to)
  }
  return named ?? ids
}

export function notificationDestination(
  sessionId: string | null, listed: boolean, hidden: ReadonlySet<string>, indexSettled: boolean
): 'wait' | 'drop' | 'reveal' {
  if (sessionId === null) return 'reveal'
  if (hidden.has(sessionId)) return 'drop'
  if (listed) return 'reveal'
  // The warm index can owe a file its first parse. Its absence only becomes conclusive afterwards.
  return indexSettled ? 'drop' : 'wait'
}

export function settleNotificationIndex(freshAtStart: boolean, stillPending: number, refresh: () => void): boolean {
  if (stillPending) return false
  // Removing a queued file can discard its last background parse without a completion callback.
  // This pass could still have used another stale answer, so take one complete pass before cleanup.
  if (!freshAtStart) refresh()
  return freshAtStart
}
