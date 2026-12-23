import { describe, expect, it } from 'vitest'
import { codexGapCount, codexGapMessage, codexGapNotice, parseDismissedAt } from '../src/renderer/lib/codexGapNotice'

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

  it('shows nothing and keeps the dismissal while the count is unknown', () => {
    expect(codexGapNotice(null, 3)).toEqual({ show: false, dismissedAt: 3 })
    expect(codexGapNotice(null, null)).toEqual({ show: false, dismissedAt: null })
  })
})

describe('codexGapCount', () => {
  it('has no count until the index has run, or while the index is unknown', () => {
    expect(codexGapCount(null, false)).toBeNull()
    expect(codexGapCount({ missing: 2, partial: 1 }, false)).toBeNull()
    expect(codexGapCount('unknown', true)).toBeNull()
  })

  it('counts every unreadable conversation once indexed, and none as 0', () => {
    expect(codexGapCount({ missing: 2, partial: 1 }, true)).toBe(3)
    expect(codexGapCount(null, true)).toBe(0)
  })
})

describe('parseDismissedAt', () => {
  it('reads a positive whole count and rejects anything else', () => {
    expect(parseDismissedAt('7')).toBe(7)
    expect([null, '', '0', '-2', '2.5', 'x'].map(parseDismissedAt)).toEqual([null, null, null, null, null, null])
  })
})

describe('codexGapMessage', () => {
  it('says the conversations have no rollout file when none is partial', () => {
    expect(codexGapMessage({ missing: 3, partial: 0 })).toEqual([
      "3 Codex conversations couldn't be read",
      "Codex's index (~/.codex/state_*.sqlite) lists them, but Switchboard found no readable rollout file for them in ~/.codex/sessions."
    ])
  })

  it('says only part of the history was found when every one is partial', () => {
    expect(codexGapMessage({ missing: 0, partial: 2 })).toEqual([
      "2 Codex conversations couldn't be read",
      "Codex's index (~/.codex/state_*.sqlite) lists them, but Switchboard found only part of their history in ~/.codex/sessions (history_base)."
    ])
  })

  it('gives both counts when some are missing and some partial', () => {
    expect(codexGapMessage({ missing: 2, partial: 1 })).toEqual([
      "3 Codex conversations couldn't be read",
      "Codex's index (~/.codex/state_*.sqlite) lists them, but Switchboard found no readable rollout file in ~/.codex/sessions for 2 of them, or found only part of the history (history_base) for 1."
    ])
  })

  it('speaks of one conversation in the singular', () => {
    expect(codexGapMessage({ missing: 1, partial: 0 })).toEqual([
      "1 Codex conversation couldn't be read",
      "Codex's index (~/.codex/state_*.sqlite) lists it, but Switchboard found no readable rollout file for it in ~/.codex/sessions."
    ])
    expect(codexGapMessage({ missing: 0, partial: 1 })[1]).toBe(
      "Codex's index (~/.codex/state_*.sqlite) lists it, but Switchboard found only part of its history in ~/.codex/sessions (history_base)."
    )
  })
})
