import { useCallback, useEffect, useState } from 'react'

export const PANE_LIMITS = { default: 320, max: 480 } as const

interface LayoutState {
  paneWidth: number
  paneCollapsed: boolean
}

const KEY = 'switchboard.layout'
const DEFAULTS: LayoutState = {
  paneWidth: PANE_LIMITS.default,
  paneCollapsed: false
}

// Store the chosen width even when the current toolbar needs more space.
function paneWidth(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.min(value, PANE_LIMITS.max)
    : DEFAULTS.paneWidth
}

function load(): LayoutState {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return DEFAULTS
    // Tolerate older shapes (sidebarWidth/railWidth/recentMode/sections/…): unknown fields are
    // ignored and missing ones fall back to DEFAULTS, so old layouts degrade cleanly.
    const o = JSON.parse(raw) as Partial<LayoutState>
    return {
      paneWidth: paneWidth(o.paneWidth),
      paneCollapsed: o.paneCollapsed === true
    }
  } catch {
    return DEFAULTS
  }
}

export interface Layout extends LayoutState {
  setPaneWidth: (w: number) => void
  togglePane: () => void
  resetPane: () => void
}

export interface LayoutOptions {
  /**
   * Start with the rail collapsed regardless of what is stored — a window opened to show one
   * conversation. Applied to the initial state only, so the sidebar button still works normally
   * afterwards.
   */
  collapseRail?: boolean
  /**
   * Whether to write changes back to localStorage. **False for a detached window**, and that is not a
   * nicety: localStorage is shared by every window of the app, so a window that opens with the rail
   * hidden would otherwise persist "collapsed" and hand it to the browser window on next launch.
   */
  persist?: boolean
}

/** Persisted, clamped layout: pane width + collapsed state. */
export function useLayout(opts?: LayoutOptions): Layout {
  const [state, setState] = useState<LayoutState>(() => {
    const loaded = load()
    return opts?.collapseRail ? { ...loaded, paneCollapsed: true } : loaded
  })
  const persist = opts?.persist !== false

  useEffect(() => {
    if (!persist) return
    try {
      localStorage.setItem(KEY, JSON.stringify(state))
    } catch {
      /* storage unavailable */
    }
  }, [state, persist])

  const setPaneWidth = useCallback((w: number) => {
    setState((s) => ({ ...s, paneWidth: paneWidth(w) }))
  }, [])
  const togglePane = useCallback(() => setState((s) => ({ ...s, paneCollapsed: !s.paneCollapsed })), [])
  const resetPane = useCallback(() => setState((s) => ({ ...s, paneWidth: PANE_LIMITS.default })), [])
  return { ...state, setPaneWidth, togglePane, resetPane }
}
