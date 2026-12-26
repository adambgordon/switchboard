/**
 * When the rail's index progress bar shows, how full it is, and when it leaves. Pure, so it is
 * importable under the node tsconfig; IndexProgressBar binds it to the progress push and a timer.
 *
 * A run shows only once it has lasted SHOW_DELAY_MS, so a short one never flashes. When a shown run
 * ends, the bar fills and fades over FINISH_MS before it is removed.
 */

import type { IndexProgress } from '../../shared/types'

export const SHOW_DELAY_MS = 400
/** At least the fill plus the delayed fade of `.sb-index-bar.finishing` in rail.css. */
export const FINISH_MS = 400

export interface BarState {
  /** When the run in progress began, or null when there is none. */
  startedAt: number | null
  fraction: number
  shown: boolean
  /** When a shown run ended, or null while it runs. */
  endedAt: number | null
}

export const IDLE_BAR: BarState = { startedAt: null, fraction: 0, shown: false, endedAt: null }

export interface BarView {
  visible: boolean
  fraction: number
  finishing: boolean
}

/** Apply a progress push (null: the run ended) received at `now`. */
export function barOnProgress(state: BarState, progress: IndexProgress | null, now: number): BarState {
  if (!progress) {
    if (!state.shown) return IDLE_BAR
    return state.endedAt === null ? { ...state, endedAt: now } : state
  }
  const fraction = progress.total > 0 ? progress.done / progress.total : 0
  const running = state.startedAt !== null && state.endedAt === null
  return running ? { ...state, fraction } : { startedAt: now, fraction, shown: false, endedAt: null }
}

/**
 * Advance the clock to `now`: show a run that has lasted long enough, remove one done finishing. Each
 * deadline is the sum `barWakeAt` returns, because a tick at exactly that time must act, and
 * `now - start` can come out a hair under the delay in floating point.
 */
export function barOnTick(state: BarState, now: number): BarState {
  if (state.endedAt !== null) return now >= state.endedAt + FINISH_MS ? IDLE_BAR : state
  if (state.startedAt !== null && !state.shown && now >= state.startedAt + SHOW_DELAY_MS) return { ...state, shown: true }
  return state
}

/**
 * The timer set for `wakeAt` fired at `now`. A timer can fire a little before it is due, and a tick
 * before the deadline changes nothing, so no new timer would be set. The tick is therefore taken no
 * earlier than `wakeAt`.
 */
export function barOnWake(state: BarState, wakeAt: number, now: number): BarState {
  return barOnTick(state, Math.max(now, wakeAt))
}

/** When `barOnTick` next has something to do, or null when only a push can change the bar. */
export function barWakeAt(state: BarState): number | null {
  if (state.endedAt !== null) return state.endedAt + FINISH_MS
  if (state.startedAt !== null && !state.shown) return state.startedAt + SHOW_DELAY_MS
  return null
}

export function barView(state: BarState): BarView {
  const finishing = state.endedAt !== null
  return { visible: state.shown, fraction: finishing ? 1 : state.fraction, finishing }
}
