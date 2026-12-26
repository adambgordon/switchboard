import { describe, expect, it } from 'vitest'
import {
  barOnProgress,
  barOnTick,
  barOnWake,
  barView,
  barWakeAt,
  IDLE_BAR,
  type BarState
} from '../src/renderer/lib/indexProgressBar'

const refill = (done: number, total: number) => ({ phase: 'refill' as const, done, total })

/** A run that began at 0 and has been on screen since 400, at 3 of 12. */
function shownRun(): BarState {
  const state = barOnTick(barOnProgress(IDLE_BAR, refill(3, 12), 0), 400)
  expect(barView(state)).toEqual({ visible: true, fraction: 0.25, finishing: false })
  return state
}

describe('indexProgressBar', () => {
  it('never shows a run that ends within the delay', () => {
    let state = barOnProgress(IDLE_BAR, refill(0, 10), 0)
    state = barOnTick(state, 399)
    expect(barView(state).visible).toBe(false)
    state = barOnProgress(state, null, 399)
    expect(state).toEqual(IDLE_BAR)
    expect(barWakeAt(state)).toBeNull()
  })

  it("shows a run once it has lasted the delay, counted from the run's first push", () => {
    let state = barOnProgress(IDLE_BAR, refill(0, 10), 0)
    state = barOnProgress(state, refill(5, 10), 300)
    expect(barWakeAt(state)).toBe(400)
    expect(barView(barOnTick(state, 399)).visible).toBe(false)
    expect(barView(barOnTick(state, 400))).toEqual({ visible: true, fraction: 0.5, finishing: false })
  })

  it('fills and fades a shown run that ends before removing it, however many ends arrive', () => {
    let state = barOnProgress(shownRun(), null, 1000)
    expect(barView(state)).toEqual({ visible: true, fraction: 1, finishing: true })
    state = barOnProgress(state, null, 1200)
    expect(barWakeAt(state)).toBe(1400)
    expect(barView(barOnTick(state, 1399)).visible).toBe(true)
    expect(barOnTick(state, 1400)).toEqual(IDLE_BAR)
  })

  it('starts a new delay for a run that begins after the last one left', () => {
    const left = barOnTick(barOnProgress(shownRun(), null, 1000), 1400)
    const next = barOnProgress(left, refill(1, 4), 5000)
    expect(barView(next).visible).toBe(false)
    expect(barWakeAt(next)).toBe(5400)
  })

  it('starts a new delay for a run that begins while the last one fades', () => {
    const fading = barOnProgress(shownRun(), null, 1000)
    const next = barOnProgress(fading, refill(1, 4), 1100)
    expect(barView(next)).toEqual({ visible: false, fraction: 0.25, finishing: false })
    expect(barWakeAt(next)).toBe(1500)
  })

  it('acts on a tick at exactly the time barWakeAt names', () => {
    // Adding the delay to this start and subtracting it again comes out under the delay.
    const start = 112.30000000000001
    const running = barOnProgress(IDLE_BAR, refill(1, 4), start)
    const shown = barOnTick(running, barWakeAt(running)!)
    expect(barView(shown).visible).toBe(true)
    const ending = barOnProgress(shown, null, start)
    expect(barOnTick(ending, barWakeAt(ending)!)).toEqual(IDLE_BAR)
  })

  it('acts on a timer that fires a little before it is due', () => {
    const running = barOnProgress(IDLE_BAR, refill(1, 4), 0)
    expect(barView(barOnWake(running, 400, 399.8)).visible).toBe(true)
    const ending = barOnProgress(shownRun(), null, 1000)
    expect(barOnWake(ending, 1400, 1399.8)).toEqual(IDLE_BAR)
  })

  it('reads a run with no files as empty', () => {
    const state = barOnTick(barOnProgress(IDLE_BAR, refill(0, 0), 0), 400)
    expect(barView(state)).toEqual({ visible: true, fraction: 0, finishing: false })
  })
})
