import { describe, expect, it } from 'vitest'
import type { IndexProgress } from '../src/shared/types'
import {
  IndexProgressTracker,
  passProgress,
  type ProgressTimers
} from '../src/main/sessions/indexProgress'

/** A manual clock: timers fire only when `advance` passes their due time. */
function manualTimers() {
  let now = 0
  let nextId = 1
  const due: { at: number; id: number; fn: () => void }[] = []
  const timers: ProgressTimers = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = nextId++
      due.push({ at: now + ms, id, fn })
      return id
    },
    clearTimeout: (id) => {
      const i = due.findIndex((t) => t.id === id)
      if (i >= 0) due.splice(i, 1)
    }
  }
  const advance = (ms: number): void => {
    const target = now + ms
    for (;;) {
      due.sort((a, b) => a.at - b.at)
      const next = due[0]
      if (!next || next.at > target) break
      due.shift()
      now = next.at
      next.fn()
    }
    now = target
  }
  return { timers, advance }
}

function tracked() {
  const clock = manualTimers()
  const sent: (IndexProgress | null)[] = []
  const tracker = new IndexProgressTracker((p) => sent.push(p), clock.timers, 100)
  return { tracker, sent, advance: clock.advance }
}

describe('IndexProgressTracker', () => {
  it("sends a run's first state at once and coalesces the states after it to one per interval", () => {
    const { tracker, sent, advance } = tracked()
    tracker.start('refill', 10)
    expect(sent).toEqual([{ phase: 'refill', done: 0, total: 10 }])
    tracker.setRemaining(9)
    advance(10)
    tracker.setRemaining(8)
    advance(40)
    tracker.setRemaining(7)
    expect(sent).toHaveLength(1)
    advance(50)
    expect(sent).toEqual([
      { phase: 'refill', done: 0, total: 10 },
      { phase: 'refill', done: 3, total: 10 }
    ])
    advance(500)
    expect(sent).toHaveLength(2)
  })

  it('sends the full state and the end at once, even inside an interval', () => {
    const { tracker, sent, advance } = tracked()
    tracker.start('refill', 3)
    tracker.setRemaining(2)
    tracker.setRemaining(0)
    tracker.finish('refill')
    expect(sent).toEqual([
      { phase: 'refill', done: 0, total: 3 },
      { phase: 'refill', done: 3, total: 3 },
      null
    ])
    advance(500)
    expect(sent).toHaveLength(3)
  })

  it('publishes a cold run only once every listing is in, then with their sum', () => {
    const { tracker, sent } = tracked()
    tracker.start('cold', 0, 2)
    tracker.advance()
    tracker.advance()
    tracker.advance()
    tracker.addTotal(5)
    expect(sent).toEqual([])
    expect(tracker.current()).toBeNull()
    tracker.addTotal(7)
    expect(sent).toEqual([{ phase: 'cold', done: 3, total: 12 }])
  })

  it('counts a refill as its total less what remains', () => {
    const { tracker } = tracked()
    tracker.start('refill', 10)
    tracker.setRemaining(6)
    expect(tracker.current()).toEqual({ phase: 'refill', done: 4, total: 10 })
  })

  it('ends only a run of the phase named', () => {
    const { tracker, sent, advance } = tracked()
    tracker.start('cold', 4)
    tracker.finish('refill')
    advance(100)
    tracker.advance()
    expect(sent).toEqual([
      { phase: 'cold', done: 0, total: 4 },
      { phase: 'cold', done: 1, total: 4 }
    ])
    tracker.finish('cold')
    expect(sent.at(-1)).toBeNull()
    expect(tracker.current()).toBeNull()
  })

  it('ends a run that never sent without sending', () => {
    const { tracker, sent } = tracked()
    tracker.start('cold', 0, 2)
    tracker.addTotal(3)
    tracker.finish('cold')
    expect(sent).toEqual([])
  })
})

describe('passProgress', () => {
  it('reports nothing from a warm pass, however many files it resolves, even during a refill', async () => {
    const { tracker, sent, advance } = tracked()
    tracker.start('refill', 10)
    const pass = passProgress(tracker, false)
    expect(pass.onListed).toBeUndefined()
    for (let i = 0; i < 5; i++) await pass.track(Promise.resolve(i))
    pass.end(3)
    advance(500)
    expect(sent).toEqual([{ phase: 'refill', done: 0, total: 10 }])
  })

  it('ends a refill at a pass that finds nothing left to re-parse', () => {
    const { tracker, sent } = tracked()
    tracker.start('refill', 10)
    passProgress(tracker, false).end(0)
    expect(sent.at(-1)).toBeNull()
    expect(tracker.current()).toBeNull()
  })

  it('counts every listing and resolved file of a cold pass, and leaves its end to the caller', async () => {
    const { tracker, sent } = tracked()
    const pass = passProgress(tracker, true)
    pass.onListed?.('claude', 2)
    await Promise.all([pass.track(Promise.resolve('a')), pass.track(Promise.resolve('b'))])
    pass.onListed?.('codex', 3)
    expect(await pass.track(Promise.resolve('c'))).toBe('c')
    pass.end(0)
    expect(tracker.current()).toEqual({ phase: 'cold', done: 3, total: 5 })
    expect(sent).toEqual([{ phase: 'cold', done: 2, total: 5 }])
  })
})
