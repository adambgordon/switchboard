/**
 * The rail's notice about Codex conversations Switchboard could not read: when it shows, and what it
 * says. Pure, so it is importable under the node tsconfig; the localStorage half lives in
 * useCodexGapNotice.
 */

import type { CodexGap } from '../../shared/types'

/** localStorage key: the count the notice was last dismissed at. */
export const CODEX_GAP_DISMISSED_KEY = 'switchboard.codexGapDismissed'

/** A stored dismissal, or null when there is none or it is not a positive whole count. */
export function parseDismissedAt(raw: string | null): number | null {
  const n = raw === null ? NaN : Number(raw)
  return Number.isInteger(n) && n > 0 ? n : null
}

/**
 * Whether the notice shows for `count`, and the dismissal to keep. A dismissal holds while the count
 * stays at or below the count it was made at, so the notice returns only when more conversations
 * become unreadable. It is forgotten once nothing is unreadable, so a later gap is announced afresh.
 * A null count is unknown: nothing shows and the dismissal is kept.
 */
export function codexGapNotice(
  count: number | null,
  dismissedAt: number | null
): { show: boolean; dismissedAt: number | null } {
  if (count === null) return { show: false, dismissedAt }
  if (count <= 0) return { show: false, dismissedAt: null }
  return { show: dismissedAt === null || count > dismissedAt, dismissedAt }
}

/**
 * The count the notice decides on. Null, which keeps the dismissal, until the index has run, because
 * an empty snapshot before then would read as no gap, and while Codex's index can't be read.
 */
export function codexGapCount(gap: CodexGap | 'unknown' | null, indexed: boolean): number | null {
  if (!indexed || gap === 'unknown') return null
  return gap ? gap.missing + gap.partial : 0
}

/**
 * The notice's two lines. The first says what happened. The second says what was compared, so the
 * text alone, selected and pasted into an agent's conversation, is enough for the agent to look into
 * it. Plain sentences only, because the copied text is all an agent sees.
 */
export function codexGapMessage(gap: CodexGap): [string, string] {
  const count = gap.missing + gap.partial
  const one = count === 1
  const summary = `${count} Codex ${one ? 'conversation' : 'conversations'} couldn't be read`
  const lists = `Codex's index (~/.codex/state_*.sqlite) lists ${one ? 'it' : 'them'}, but Switchboard found`
  const detail =
    gap.partial === 0
      ? `${lists} no readable rollout file for ${one ? 'it' : 'them'} in ~/.codex/sessions.`
      : gap.missing === 0
        ? `${lists} only part of ${one ? 'its' : 'their'} history in ~/.codex/sessions (history_base).`
        : `${lists} no readable rollout file in ~/.codex/sessions for ${gap.missing} of them, or found ` +
          `only part of the history (history_base) for ${gap.partial}.`
  return [summary, detail]
}
