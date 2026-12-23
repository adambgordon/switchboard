/**
 * The rail's notice about Codex conversations Switchboard could not read: when it shows, and the
 * details it copies. Pure, so it is importable under the node tsconfig; the localStorage half lives in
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
 */
export function codexGapNotice(
  count: number,
  dismissedAt: number | null
): { show: boolean; dismissedAt: number | null } {
  if (count <= 0) return { show: false, dismissedAt: null }
  return { show: dismissedAt === null || count > dismissedAt, dismissedAt }
}

/** The notice's own line, which the copied details also open with. */
export function codexGapSummary(count: number): string {
  return `${count} Codex ${count === 1 ? 'conversation' : 'conversations'} couldn't be read`
}

const REASONS: Record<CodexGap['threads'][number]['reason'], string> = {
  'no-rollout': 'no readable rollout file',
  'partial-history': 'partial history: its rollout declares history_base, so its start is in another rollout'
}

/**
 * The details the notice copies: a self-contained message an agent can act on with nothing else,
 * naming the app, what was compared, what a gap usually means, and the affected thread ids.
 */
export function codexGapDetails(gap: CodexGap, version: string | null): string {
  const listed = gap.threads.length < gap.count ? `${gap.threads.length} of ${gap.count}` : `${gap.count}`
  return [
    `Switchboard reported: ${codexGapSummary(gap.count)}.`,
    '',
    'Switchboard is an open-source macOS app that browses and resumes Claude Code and Codex',
    'conversations by reading the files those agents write.',
    'Source and docs: https://github.com/adambgordon/switchboard',
    `Switchboard version: ${version ?? 'unknown'}`,
    '',
    "What it compared: Codex's own index of conversations (the `threads` table in",
    "~/.codex/state_*.sqlite: unarchived rows with a preview, no parent thread, source 'cli' or",
    "'vscode') against the rollout files it can read (~/.codex/sessions/**/rollout-*-<id>.jsonl or",
    'rollout-*-<id>.jsonl.zst).',
    '',
    'What it likely means: Codex may have changed how or where it stores conversations, or these',
    "conversations' rollout files are missing or unreadable.",
    '',
    `Affected conversations by Codex thread id (${listed}):`,
    ...gap.threads.map((t) => `- ${t.id}: ${REASONS[t.reason]}`),
    '',
    "To investigate: look up each id in the threads table (its rollout_path column), check whether that",
    'file, or the same path with .zst added, exists and is readable, and compare with how Switchboard',
    'reads rollouts (src/main/sessions/codexRollout.ts and codexCoverageGap in',
    'src/main/sessions/indexer.ts in the repository above).'
  ].join('\n')
}
