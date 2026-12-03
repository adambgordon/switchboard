import type { ConversationView, NavigationCommand, NavigationVisit } from '../../shared/navigation'
import type { TabOpenMode } from '../../shared/types'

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
