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
    if (pty.provisional || pty.status === 'exited' || hidden.has(pty.sessionId) ||
        (pty.agent === 'codex' && !confirmed(pty.ptyId)) ||
        (pty.parkedJob && !meta?.messageCount) || meta?.codexSubagent || meta?.provisional) continue
    live.push({ ptyId: pty.ptyId, sessionId: pty.sessionId, agent: pty.agent,
      startedAt: Math.max(pty.startedAt, correctedAt.get(pty.ptyId) ?? 0), inputRequestedAt: pty.inputRequestedAt, meta })
  }
  return live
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
