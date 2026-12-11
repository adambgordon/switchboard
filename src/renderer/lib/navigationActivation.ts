import { sameVisit, type NavigationCommand, type NavigationVisit } from '../../shared/navigation'
import type { TabOpenMode } from '../../shared/types'
import { NO_PICKS, type RailSelection } from './railSelection'
import { NO_SELECTION, type TabSelection } from './tabSelection'

/** A renderer reports what it shows. A new-window intent cancels older navigation just like a
 * local visit, but the conversation still on screen belongs to the existing history stop. A view
 * switch is a local intent too, yet re-reports the same conversation, which main collapses into the
 * current stop. */
export class WindowVisits {
  revision = 0
  private last: { visit: NavigationVisit | null; revision: number } | null = null

  begin(destination: 'new-window' | null): void {
    this.revision++
    if (destination === 'new-window' && this.last) this.last.revision = this.revision
  }

  acknowledge(visit: NavigationVisit | null): void {
    this.last = { visit, revision: this.revision }
  }

  report(visit: NavigationVisit | null, hidden: ReadonlySet<string>): boolean | undefined {
    const previous = this.last
    const sameIntent = previous?.revision === this.revision
    if (previous && sameIntent && sameVisit(previous.visit, visit)) return
    const cleanup = previous?.visit && hidden.has(previous.visit.sessionId) && sameIntent
    const record = !cleanup && (!sameIntent || previous?.visit?.sessionId !== visit?.sessionId)
    this.acknowledge(visit)
    return record
  }

  rekey(from: string, to: string): void {
    if (this.last?.visit?.sessionId === from) this.last.visit = { ...this.last.visit, sessionId: to }
  }
}

/** A notification click hands the keyboard to the conversation and commits a focused modal editor
 * through its regular blur handler before React removes the dialog. A replay closes Find first, so a
 * step never lands in Find's temporary Formatted override; it never sets a view, so the destination
 * shows its own remembered surface, as a row click does. */
export function activateNavigation(command: NavigationCommand, actions: {
  dismissDialogs(): void
  closeFind(): void
  openTab(sessionId: string, mode: TabOpenMode): void
  focus(sessionId: string): void
}): void {
  if (command.kind === 'notification') actions.dismissDialogs()
  if (command.kind === 'replay') actions.closeFind()
  actions.openTab(command.sessionId, command.mode)
  actions.focus(command.sessionId)
}

/** Return the conversation to mark read only when its banner has actually landed in a pane. */
export function finishNavigation(
  command: NavigationCommand,
  visit: NavigationVisit | null,
  acknowledge: () => void
): string | undefined {
  if (visit?.sessionId !== command.sessionId) return
  acknowledge()
  return command.kind === 'notification' ? command.sessionId : undefined
}

export function applyNotificationLanding(
  sessionId: string | undefined,
  setTabSelection: (selection: TabSelection) => void,
  setRailPicks: (selection: RailSelection) => void,
  markRead: (id: string) => void
): void {
  if (sessionId === undefined) return
  setTabSelection(NO_SELECTION)
  setRailPicks(NO_PICKS)
  markRead(sessionId)
}
