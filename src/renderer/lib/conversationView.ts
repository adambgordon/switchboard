import type { ConversationView } from '../../shared/navigation'

/**
 * The surface a conversation lands on in a pane — the one rule for a row click, keyboard switching
 * and a Back/Forward step alike. The remembered view wins; a never-opened conversation defaults to
 * Terminal when live. Terminal shows only where this pane owns the terminal, so a remembered
 * Terminal falls back to Formatted without forgetting the choice.
 */
export function landingView(
  remembered: ConversationView | undefined,
  live: boolean,
  ownsTerminal: boolean
): ConversationView {
  const requested = remembered ?? (live ? 'terminal' : 'transcript')
  return requested === 'terminal' && ownsTerminal ? 'terminal' : 'transcript'
}
