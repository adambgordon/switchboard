import { useCallback, useState } from 'react'
import { useStorageSync } from './useStorageSync'
import { DEFAULT_CHAT_ENABLED, parseChatEnabled } from './chatPreference'

/**
 * The Chat mode preference, persisted in localStorage. Off by default.
 *
 * Owned once per window in App, like the other preference hooks, and pushed to main, which picks a
 * conversation's launch path from it. Open windows synchronize through the storage event.
 */
const KEY = 'switchboard.chatMode'

function load(): boolean {
  try {
    return parseChatEnabled(localStorage.getItem(KEY))
  } catch {
    return DEFAULT_CHAT_ENABLED
  }
}

export interface ChatEnabled {
  enabled: boolean
  setEnabled: (value: boolean) => void
}

/** Persisted Chat mode preference (default off). */
export function useChatEnabled(): ChatEnabled {
  const [enabled, setEnabledState] = useState<boolean>(load)

  // Another window's change arrives here, not through `setEnabled`, so it updates this copy without
  // writing: the window that made the change already stored it.
  useStorageSync(KEY, load, setEnabledState)

  // The store is written here and nowhere else. Writing from an effect keyed on `enabled` would also
  // fire on mount, stamping an explicit value into every profile that merely opened the app and
  // erasing the difference between "never chose" and "chose off". See DEFAULT_CHAT_ENABLED.
  const setEnabled = useCallback((v: boolean) => {
    setEnabledState(v)
    try {
      localStorage.setItem(KEY, JSON.stringify({ enabled: v }))
    } catch {
      /* storage unavailable */
    }
  }, [])

  return { enabled, setEnabled }
}
