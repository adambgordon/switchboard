import { describe, expect, it } from 'vitest'
import { createCoalescer, MAX_BUFFERED_EVENTS } from '../src/main/chat/coalescer'
import type { ChatBatch, ChatEvent, ChatItem } from '../src/shared/chatEvents'

function harness() {
  let now = 0
  let nextHandle = 1
  const timers = new Map<number, { at: number; fn: () => void }>()
  const batches: ChatBatch[] = []
  const visible = new Set<string>()
  const coalescer = createCoalescer({
    clock: {
      setTimer: (fn, ms) => {
        const handle = nextHandle++
        timers.set(handle, { at: now + ms, fn })
        return handle
      },
      clearTimer: (handle) => {
        timers.delete(handle as number)
      }
    },
    emit: (batch) => batches.push(batch),
    isVisible: (sessionId) => visible.has(sessionId)
  })
  const advance = (ms: number): void => {
    const end = now + ms
    for (;;) {
      let due: [number, { at: number; fn: () => void }] | undefined
      for (const entry of timers) if (entry[1].at <= end && (!due || entry[1].at < due[1].at)) due = entry
      if (!due) break
      timers.delete(due[0])
      now = due[1].at
      due[1].fn()
    }
    now = end
  }
  const show = (sessionId: string): void => {
    visible.add(sessionId)
    coalescer.setVisible(sessionId, true)
  }
  const hide = (sessionId: string): void => {
    visible.delete(sessionId)
    coalescer.setVisible(sessionId, false)
  }
  return { coalescer, batches, advance, show, hide, pendingTimers: () => timers.size }
}

const item = (id: string, overrides: Partial<ChatItem> = {}): ChatItem => ({
  id, turnId: 't1', kind: 'assistant', status: 'streaming', author: 'agent', startedAt: 0, ...overrides
})
const started = (id: string): ChatEvent => ({ t: 'item.started', item: item(id) })
const completed = (id: string, text: string): ChatEvent => ({
  t: 'item.completed', item: item(id, { status: 'done', text })
})
const delta = (id: string, append: string, field: 'text' | 'toolInput' | 'output' = 'text'): ChatEvent => ({
  t: 'item.delta', id, field, append
})

describe('coalescer merge rules', () => {
  it('merges deltas per item and field', () => {
    const h = harness()
    for (const e of [
      started('A'), started('B'),
      delta('A', 'Hel'), delta('B', 'Wo'), delta('A', 'o1', 'output'),
      delta('A', 'lo'), delta('B', 'rld'), delta('A', 'o2', 'output')
    ]) h.coalescer.push('s', 1, e)
    h.coalescer.flush('s')
    expect(h.batches).toEqual([{
      sessionId: 's', generation: 1, seq: 0, events: [
        started('A'), started('B'), delta('A', 'Hello'), delta('B', 'World'), delta('A', 'o1o2', 'output')
      ]
    }])
  })

  it('does not merge deltas across a started event for the same item', () => {
    const h = harness()
    for (const e of [delta('A', 'one'), delta('B', 'x'), started('A'), delta('A', 'two'), delta('B', 'y')]) {
      h.coalescer.push('s', 1, e)
    }
    h.coalescer.flush('s')
    expect(h.batches).toEqual([{
      sessionId: 's', generation: 1, seq: 0,
      events: [delta('A', 'one'), delta('B', 'xy'), started('A'), delta('A', 'two')]
    }])
  })

  it('does not merge deltas across a completion for the same item', () => {
    const h = harness()
    for (const e of [started('A'), delta('A', 'one'), completed('A', 'one'), delta('A', 'two'), delta('A', '!')]) {
      h.coalescer.push('s', 1, e)
    }
    h.coalescer.flush('s')
    expect(h.batches).toEqual([{
      sessionId: 's', generation: 1, seq: 0, events: [completed('A', 'one'), delta('A', 'two!')]
    }])
  })

  it('a completion drops its deltas and takes its earliest slot, keeping first-appearance order', () => {
    const h = harness()
    const turn: ChatEvent = { t: 'turn.started', turnId: 't1', at: 5 }
    for (const e of [
      turn, started('A'), started('B'), delta('A', 'a'), delta('B', 'b'),
      completed('B', 'b'), completed('A', 'a'), completed('C', 'c'), completed('A', 'final')
    ]) h.coalescer.push('s', 1, e)
    h.coalescer.flush('s')
    expect(h.batches).toEqual([{
      sessionId: 's', generation: 1, seq: 0,
      events: [turn, completed('A', 'final'), completed('B', 'b'), completed('C', 'c')]
    }])
  })

  it('a completion also drops a later started event for its item', () => {
    const h = harness()
    for (const e of [completed('A', 'one'), started('B'), started('A'), completed('A', 'two')]) {
      h.coalescer.push('s', 1, e)
    }
    h.coalescer.flush('s')
    expect(h.batches).toEqual([{
      sessionId: 's', generation: 1, seq: 0, events: [completed('A', 'two'), started('B')]
    }])
  })

  it('keeps completions in arrival order once one replaces a provisional item', () => {
    const h = harness()
    const replacing: ChatEvent = { t: 'item.completed', item: item('U', { status: 'done' }), replaces: 'live:1' }
    const events = [
      completed('U', 'early'), started('live:1'), delta('live:1', '{}', 'toolInput'), replacing, completed('U', 'result')
    ]
    for (const e of events) h.coalescer.push('s', 1, e)
    h.coalescer.flush('s')
    expect(h.batches).toEqual([{ sessionId: 's', generation: 1, seq: 0, events }])
  })

  it('keeps only the latest status, background and session info, and the latest todos per turn', () => {
    const h = harness()
    const turn: ChatEvent = { t: 'turn.started', turnId: 't2', at: 1 }
    const status1: ChatEvent = { t: 'status', status: { phase: 'starting' } }
    const status2: ChatEvent = { t: 'status', status: { phase: 'ready', busy: true } }
    const jobs1: ChatEvent = { t: 'background', jobs: [{ id: 'j1', label: 'npm test', kind: 'shell' }], unknown: false }
    const jobs2: ChatEvent = { t: 'background', jobs: [], unknown: false }
    const info1: ChatEvent = { t: 'session.info', info: { model: 'm1', effort: 'high' } }
    const info2: ChatEvent = { t: 'session.info', info: { model: 'm2' } }
    const todos1a: ChatEvent = { t: 'todos', turnId: 't1', list: { items: [{ text: 'a', status: 'pending' }] } }
    const todos2: ChatEvent = { t: 'todos', turnId: 't2', list: { items: [{ text: 'x', status: 'active' }] } }
    const todos1b: ChatEvent = { t: 'todos', turnId: 't1', list: { items: [{ text: 'a', status: 'done' }] } }
    for (const e of [status1, jobs1, info1, todos1a, jobs2, todos2, turn, status2, todos1b, info2]) {
      h.coalescer.push('s', 1, e)
    }
    h.coalescer.flush('s')
    // The next batch starts its own latest-wins bookkeeping.
    h.coalescer.push('s', 1, status1)
    h.coalescer.flush('s')
    expect(h.batches).toEqual([
      { sessionId: 's', generation: 1, seq: 0, events: [jobs2, todos2, turn, status2, todos1b, info2] },
      { sessionId: 's', generation: 1, seq: 1, events: [status1] }
    ])
  })

  it('keeps turn, request and rebound events in order, never merged or dropped', () => {
    const h = harness()
    const events: ChatEvent[] = [
      { t: 'turn.pending', at: 1 },
      { t: 'turn.pending', at: 1 },
      { t: 'turn.started', turnId: 't1', at: 2 },
      { t: 'request.opened', request: {
        kind: 'terminal-only', id: 'r1', label: 'Pick',
        handle: { sessionId: 's', generation: 1, turnId: 't1', nonce: 'n1' }
      } },
      { t: 'request.resolved', id: 'r1' },
      { t: 'request.resolved', id: 'r1' },
      { t: 'session.rebound', from: 's', to: 's2', reason: 'clear' },
      { t: 'turn.completed', turnId: 't1', outcome: 'interrupted' }
    ]
    for (const e of events) h.coalescer.push('s', 1, e)
    h.coalescer.flush('s')
    expect(h.batches).toEqual([{ sessionId: 's', generation: 1, seq: 0, events }])
  })
})

describe('coalescer cadence', () => {
  it('flushes a visible conversation 40 ms after its first buffered event', () => {
    const h = harness()
    h.show('s')
    h.coalescer.push('s', 1, delta('A', 'a'))
    h.advance(30)
    h.coalescer.push('s', 1, delta('A', 'b'))
    h.advance(9)
    expect(h.batches).toEqual([])
    h.advance(1)
    expect(h.batches).toEqual([{ sessionId: 's', generation: 1, seq: 0, events: [delta('A', 'ab')] }])
  })

  it('flushes a hidden conversation 750 ms after its first buffered event', () => {
    const h = harness()
    h.coalescer.push('s', 1, delta('A', 'a'))
    h.hide('s')
    h.advance(749)
    expect(h.batches).toEqual([])
    h.advance(1)
    expect(h.batches).toEqual([{ sessionId: 's', generation: 1, seq: 0, events: [delta('A', 'a')] }])
  })

  it('becoming visible pulls a pending hidden flush forward to 40 ms from then', () => {
    const h = harness()
    h.coalescer.push('s', 1, delta('A', 'a'))
    h.advance(100)
    h.show('s')
    h.advance(39)
    expect(h.batches).toEqual([])
    h.advance(1)
    expect(h.batches).toEqual([{ sessionId: 's', generation: 1, seq: 0, events: [delta('A', 'a')] }])
    expect(h.pendingTimers()).toBe(0)
  })

  it('becoming hidden, or visible again, never moves a visible flush', () => {
    const h = harness()
    h.show('s')
    h.coalescer.push('s', 1, delta('A', 'a'))
    h.advance(10)
    h.hide('s')
    h.advance(10)
    h.show('s')
    h.advance(19)
    expect(h.batches).toEqual([])
    h.advance(1)
    expect(h.batches).toEqual([{ sessionId: 's', generation: 1, seq: 0, events: [delta('A', 'a')] }])
  })

  it('flushes at once when the buffer reaches its cap, counting slots rather than surviving events', () => {
    const h = harness()
    const events: ChatEvent[] = Array.from({ length: MAX_BUFFERED_EVENTS }, (_, i) => i % 2 === 0
      ? { t: 'status', status: { phase: 'reconnecting', since: i } }
      : { t: 'background', jobs: [], unknown: i % 4 === 1 })
    for (const e of events.slice(0, -1)) h.coalescer.push('s', 1, e)
    expect(h.batches).toEqual([])
    h.coalescer.push('s', 1, events[events.length - 1])
    expect(h.batches).toEqual([{ sessionId: 's', generation: 1, seq: 0, events: events.slice(-2) }])
    expect(h.pendingTimers()).toBe(0)
  })

  it('dispose cancels the pending flush', () => {
    const h = harness()
    h.coalescer.push('s', 1, delta('A', 'a'))
    h.coalescer.dispose('s')
    expect(h.pendingTimers()).toBe(0)
    h.coalescer.dispose('s')
    h.coalescer.flush('s')
    h.advance(1000)
    expect(h.batches).toEqual([])
  })
})

describe('coalescer generations and seq', () => {
  it('numbers batches contiguously from 0 across three flushes', () => {
    const h = harness()
    h.coalescer.push('s', 1, delta('A', 'a'))
    h.advance(750)
    h.coalescer.push('s', 1, delta('A', 'b'))
    h.coalescer.flush('s')
    h.coalescer.flush('s')
    h.coalescer.push('s', 1, delta('A', 'c'))
    h.advance(750)
    expect(h.batches).toEqual([
      { sessionId: 's', generation: 1, seq: 0, events: [delta('A', 'a')] },
      { sessionId: 's', generation: 1, seq: 1, events: [delta('A', 'b')] },
      { sessionId: 's', generation: 1, seq: 2, events: [delta('A', 'c')] }
    ])
  })

  it('a newer generation flushes the old buffer first, then restarts seq at 0', () => {
    const h = harness()
    const rebound: ChatEvent = { t: 'session.rebound', from: 's', to: 's2', reason: 'clear' }
    h.coalescer.push('s', 1, delta('A', 'a'))
    h.coalescer.flush('s')
    h.coalescer.push('s', 1, delta('A', 'b'))
    h.coalescer.push('s', 1, rebound)
    h.coalescer.push('s', 2, delta('A', 'c'))
    expect(h.batches).toEqual([
      { sessionId: 's', generation: 1, seq: 0, events: [delta('A', 'a')] },
      { sessionId: 's', generation: 1, seq: 1, events: [delta('A', 'b'), rebound] }
    ])
    h.advance(750)
    expect(h.batches[2]).toEqual({ sessionId: 's', generation: 2, seq: 0, events: [delta('A', 'c')] })
    expect(h.batches).toHaveLength(3)
  })

  it('ignores events from an older generation, buffered or not', () => {
    const h = harness()
    h.coalescer.push('s', 2, delta('A', 'a'))
    h.coalescer.push('s', 1, delta('A', 'stale'))
    h.advance(750)
    h.coalescer.push('s', 1, delta('B', 'stale'))
    h.advance(750)
    expect(h.batches).toEqual([{ sessionId: 's', generation: 2, seq: 0, events: [delta('A', 'a')] }])
    expect(h.pendingTimers()).toBe(0)
  })

  it('keeps each conversation in its own buffer', () => {
    const h = harness()
    h.show('s')
    h.coalescer.push('s', 3, delta('A', 'a'))
    h.coalescer.push('other', 1, delta('A', 'b'))
    h.advance(40)
    expect(h.batches).toEqual([{ sessionId: 's', generation: 3, seq: 0, events: [delta('A', 'a')] }])
    h.advance(710)
    expect(h.batches[1]).toEqual({ sessionId: 'other', generation: 1, seq: 0, events: [delta('A', 'b')] })
  })
})
