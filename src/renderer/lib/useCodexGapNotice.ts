import { useCallback, useEffect, useState } from 'react'
import { CODEX_GAP_DISMISSED_KEY, codexGapNotice, parseDismissedAt } from './codexGapNotice'
import { useStorageSync } from './useStorageSync'

function load(): number | null {
  try {
    return parseDismissedAt(localStorage.getItem(CODEX_GAP_DISMISSED_KEY))
  } catch {
    return null
  }
}

function save(value: number | null): void {
  try {
    if (value === null) localStorage.removeItem(CODEX_GAP_DISMISSED_KEY)
    else localStorage.setItem(CODEX_GAP_DISMISSED_KEY, String(value))
  } catch {
    /* storage unavailable: the dismissal lasts only this run */
  }
}

/**
 * Whether the unreadable-Codex notice shows for `count`, and how to dismiss it (see codexGapNotice).
 * Call only with a count from a finished index, because a count of 0 forgets the dismissal. A null
 * count is unknown and keeps it.
 */
export function useCodexGapNotice(count: number | null): { show: boolean; dismiss: () => void } {
  const [dismissedAt, setDismissedAt] = useState<number | null>(load)
  useStorageSync(CODEX_GAP_DISMISSED_KEY, load, setDismissedAt)
  const next = codexGapNotice(count, dismissedAt)
  useEffect(() => {
    if (next.dismissedAt === dismissedAt) return
    save(next.dismissedAt)
    setDismissedAt(next.dismissedAt)
  }, [next.dismissedAt, dismissedAt])
  const dismiss = useCallback(() => {
    save(count)
    setDismissedAt(count)
  }, [count])
  return { show: next.show, dismiss }
}
