import type { TabOpenMode } from './types'

export type ConversationView = 'transcript' | 'terminal'

/** A history stop is a conversation. Which surface it shows is the destination window's to decide. */
export interface NavigationVisit {
  sessionId: string
}

export interface NavigationCommand {
  requestId: number
  /** The target renderer must not have accepted a newer local navigation since dispatch. */
  targetRevision: number
  sessionId: string
  mode: TabOpenMode
  kind: 'visit' | 'replay' | 'notification'
}

/** Whether Back / Forward would land anywhere. App-wide, like the history it describes. */
export interface NavigationAvailability {
  back: boolean
  forward: boolean
}

export function sameVisit(a: NavigationVisit | null, b: NavigationVisit | null): boolean {
  return a === b || (!!a && !!b && a.sessionId === b.sessionId)
}
