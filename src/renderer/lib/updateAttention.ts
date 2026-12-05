import type { UpdateCheck, UpdateRunPhase, UpdateRunReason } from '../../shared/types'

/** Why the gear carries a dot: an update is ready to apply, or an update needs the user to act. */
export type UpdateAttention = 'ready' | 'action' | null

/**
 * A dot means "go relaunch" or "something needs you". Failures that retry on their own (offline, a
 * busy git) and pauses that are the user's own doing (uncommitted changes, another branch, an
 * unplugged drive) carry none. A moved clone never fixes itself, so it does once an update exists.
 */
export function updateAttention(
  phase: UpdateRunPhase,
  reason: UpdateRunReason | undefined,
  check: UpdateCheck | null
): UpdateAttention {
  if (phase === 'ready') return 'ready'
  if (phase === 'failed' && reason !== 'network' && reason !== 'git-busy') return 'action'
  if (phase === 'blocked' && reason === 'no-clone' && check?.status === 'behind') return 'action'
  return null
}

/**
 * Opening the Updates page checks again unless a check is running or the run is busy or stuck. A
 * ready update is checked too, because a newer `main` builds again over it.
 */
export function checksOnOpen(phase: UpdateRunPhase, checking: boolean): boolean {
  return (phase === 'idle' || phase === 'ready') && !checking
}
