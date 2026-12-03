import { sameVisit, type ConversationView, type NavigationCommand, type NavigationVisit } from '../../shared/navigation'
import type { TabOpenMode } from '../../shared/types'
import { NO_PICKS, type RailSelection } from './railSelection'
import { NO_SELECTION, type TabSelection } from './tabSelection'

/** A renderer reports what it shows. A new-window intent cancels older navigation just like a
 * local visit, but the conversation still on screen belongs to the existing history stop. */
export class WindowVisits {
  revision = 0
  chosen: NavigationVisit | null = null
  private last: { visit: NavigationVisit | null; revision: number } | null = null

  begin(destination: NavigationVisit | null | 'new-window'): void {
    this.revision++
    if (destination === 'new-window') {
      this.chosen = null
      if (this.last) this.last.revision = this.revision
    } else {
      this.chosen = destination
    }
  }

  acknowledge(visit: NavigationVisit | null): void {
    this.last = { visit, revision: this.revision }
  }

  report(visit: NavigationVisit | null, hidden: ReadonlySet<string>): boolean | undefined {
    const previous = this.last
    const sameIntent = previous?.revision === this.revision
    if (previous && sameIntent && sameVisit(previous.visit, visit)) return
    const choiceArrived = this.chosen !== null && sameVisit(this.chosen, visit)
    if (choiceArrived) this.chosen = null
    const cleanup = previous?.visit && hidden.has(previous.visit.sessionId) && sameIntent
    const record = !cleanup && (!sameIntent || previous?.visit?.sessionId !== visit?.sessionId || choiceArrived)
    this.acknowledge(visit)
    return record
  }

  rekey(from: string, to: string): void {
    if (this.last?.visit?.sessionId === from) this.last.visit = { ...this.last.visit, sessionId: to }
    if (this.chosen?.sessionId === from) this.chosen = { ...this.chosen, sessionId: to }
  }
}

/** A notification click hands the keyboard to the conversation and commits a focused modal editor
 * through its regular blur handler before React removes the dialog. */
export function activateNavigation(command: NavigationCommand, actions: {
  dismissDialogs(): void
  closeFind(): void
  openTab(sessionId: string, mode: TabOpenMode): void
  setView(sessionId: string, view: ConversationView): void
  focus(sessionId: string): void
}): void {
  if (command.kind === 'notification') actions.dismissDialogs()
  if (command.kind === 'replay') actions.closeFind()
  actions.openTab(command.sessionId, command.mode)
  if (command.view !== null) actions.setView(command.sessionId, command.view)
  actions.focus(command.sessionId)
}

/** Return the conversation to mark read only when its banner has actually landed in a pane. */
export function finishNavigation(
  command: NavigationCommand,
  visit: NavigationVisit | null,
  terminalAvailable: boolean,
  acknowledge: () => void
): string | undefined {
  if (visit?.sessionId !== command.sessionId) return
  if (command.view !== null && visit.view !== command.view &&
      !(command.view === 'terminal' && !terminalAvailable)) return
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
