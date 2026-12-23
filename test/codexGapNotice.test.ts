import { describe, expect, it } from 'vitest'
import { codexGapDetails, codexGapNotice, parseDismissedAt } from '../src/renderer/lib/codexGapNotice'

describe('codexGapNotice', () => {
  it('shows a gap nobody has dismissed', () => {
    expect(codexGapNotice(3, null)).toEqual({ show: true, dismissedAt: null })
  })

  it('stays hidden while the count is at or below the dismissed count, keeping the dismissal', () => {
    expect(codexGapNotice(3, 3)).toEqual({ show: false, dismissedAt: 3 })
    expect(codexGapNotice(2, 3)).toEqual({ show: false, dismissedAt: 3 })
  })

  it('shows again once the count rises above the dismissed count', () => {
    expect(codexGapNotice(4, 3)).toEqual({ show: true, dismissedAt: 3 })
  })

  it('forgets the dismissal once nothing is unreadable', () => {
    expect(codexGapNotice(0, 3)).toEqual({ show: false, dismissedAt: null })
  })
})

describe('parseDismissedAt', () => {
  it('reads a positive whole count and rejects anything else', () => {
    expect(parseDismissedAt('7')).toBe(7)
    expect([null, '', '0', '-2', '2.5', 'x'].map(parseDismissedAt)).toEqual([null, null, null, null, null, null])
  })
})

describe('codexGapDetails', () => {
  it('writes a self-contained message an agent can act on', () => {
    const gap = {
      count: 3,
      threads: [
        { id: '00000000-0000-4000-8000-000000000001', reason: 'no-rollout' as const },
        { id: '00000000-0000-4000-8000-000000000002', reason: 'no-rollout' as const },
        { id: '00000000-0000-4000-8000-000000000003', reason: 'partial-history' as const }
      ]
    }
    expect(codexGapDetails(gap, '1.2.3')).toBe(
      [
        "Switchboard reported: 3 Codex conversations couldn't be read.",
        '',
        'Switchboard is an open-source macOS app that browses and resumes Claude Code and Codex',
        'conversations by reading the files those agents write.',
        'Source and docs: https://github.com/adambgordon/switchboard',
        'Switchboard version: 1.2.3',
        '',
        "What it compared: Codex's own index of conversations (the `threads` table in",
        "~/.codex/state_*.sqlite: unarchived rows with a preview, no parent thread, source 'cli' or",
        "'vscode') against the rollout files it can read (~/.codex/sessions/**/rollout-*-<id>.jsonl or",
        'rollout-*-<id>.jsonl.zst).',
        '',
        'What it likely means: Codex may have changed how or where it stores conversations, or these',
        "conversations' rollout files are missing or unreadable.",
        '',
        'Affected conversations by Codex thread id (3):',
        '- 00000000-0000-4000-8000-000000000001: no readable rollout file',
        '- 00000000-0000-4000-8000-000000000002: no readable rollout file',
        '- 00000000-0000-4000-8000-000000000003: partial history: its rollout declares history_base, so its start is in another rollout',
        '',
        'To investigate: look up each id in the threads table (its rollout_path column), check whether that',
        'file, or the same path with .zst added, exists and is readable, and compare with how Switchboard',
        'reads rollouts (src/main/sessions/codexRollout.ts and codexCoverageGap in',
        'src/main/sessions/indexer.ts in the repository above).'
      ].join('\n')
    )
  })

  it('says how many it names when it names only some, in the singular too, and an unknown version', () => {
    const one = codexGapDetails({ count: 1, threads: [{ id: 'a', reason: 'no-rollout' }] }, null)
    expect(one).toContain("Switchboard reported: 1 Codex conversation couldn't be read.")
    expect(one).toContain('Switchboard version: unknown')
    const some = codexGapDetails({ count: 25, threads: [{ id: 'a', reason: 'no-rollout' }] }, '1.2.3')
    expect(some).toContain('Affected conversations by Codex thread id (1 of 25):')
  })
})
