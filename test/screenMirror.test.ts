import { Terminal } from '@xterm/headless'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { describe, expect, it } from 'vitest'
import { createScreenEngine, type EngineClock } from '../src/main/pty/screenEngine'
import type {
  ScreenRead,
  ScreenWorkerReply,
  ScreenWorkerRequest
} from '../src/main/pty/screenMirrorProtocol'
import { HANDOFF_SCROLLBACK_ROWS } from '../src/shared/terminalHistory'
import type { PtySnapshot } from '../src/shared/types'

// These tests drive the engine with a REAL terminal engine, as xtermScrollUp does, because what the
// mirror promises (the screen the agent drew, at the PTY's widths, in the order bytes and resizes
// arrived) is xterm's behavior, which a fake would only restate. Only the ack timer is faked.

function harness() {
  const posted: ScreenWorkerReply[] = []
  const waiters: Array<() => void> = []
  const timers = new Map<number, () => void>()
  let nextTimer = 1
  const clock: EngineClock = {
    setTimer: (fn) => {
      const handle = nextTimer++
      timers.set(handle, fn)
      return handle
    },
    clearTimer: (handle) => {
      timers.delete(handle as number)
    }
  }
  const send: (message: ScreenWorkerRequest) => void = createScreenEngine((reply) => {
    posted.push(reply)
    for (const wake of waiters.splice(0)) wake()
  }, clock)

  let lastToken = 0
  const replyTo = async (token: number): Promise<ScreenWorkerReply> => {
    for (;;) {
      const reply = posted.find((m) => 'token' in m && m.token === token)
      if (reply) return reply
      await new Promise<void>((wake) => waiters.push(wake))
    }
  }
  const read = async (id: string): Promise<ScreenRead> => {
    const token = ++lastToken
    send({ type: 'read', id, token })
    const reply = await replyTo(token)
    if (reply.type !== 'read') throw new Error(`expected a read, got ${reply.type}`)
    return reply
  }
  const snapshot = async (id: string): Promise<{ seq: number; snapshot: PtySnapshot }> => {
    const token = ++lastToken
    send({ type: 'snapshot', id, token })
    const reply = await replyTo(token)
    if (reply.type !== 'snapshot') throw new Error(`expected a snapshot, got ${reply.type}`)
    return reply
  }
  const fireTimers = (): void => {
    const due = [...timers.values()]
    timers.clear()
    for (const fn of due) fn()
  }
  return { send, posted, read, snapshot, replyTo, fireTimers, nextToken: () => ++lastToken }
}

function write(term: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => term.write(data, resolve))
}

function visible(term: Terminal): string[] {
  const buffer = term.buffer.active
  return Array.from(
    { length: term.rows },
    (_, y) => buffer.getLine(buffer.baseY + y)?.translateToString(true) ?? ''
  )
}

describe('screen engine', () => {
  it('reads only the visible width of a narrowed alternate screen', async () => {
    const h = harness()
    h.send({ type: 'open', id: 'p', cols: 16, rows: 3 })
    h.send({ type: 'data', id: 'p', seq: 1, s: '\x1b[?1049hLeft RIGHT\r\nSecondrow' })
    // The alternate screen does not reflow, so its rows keep the cells past the new width.
    h.send({ type: 'resize', id: 'p', seq: 2, cols: 4, rows: 3 })

    expect((await h.read('p')).lines).toEqual(['Left', 'Seco', ''])
  })

  it('counts an emoji as two cells, as Unicode 11 does', async () => {
    const h = harness()
    h.send({ type: 'open', id: 'p', cols: 20, rows: 3 })
    h.send({ type: 'data', id: 'p', seq: 1, s: '✅a' })

    const read = await h.read('p')
    expect(read.lines[0]).toBe('✅a')
    expect(read.cursor.x).toBe(3)

    // The contrast: xterm's default width table counts the same emoji as one cell, so this fixture
    // tells an active Unicode 11 provider from a missing one.
    const plain = new Terminal({ cols: 20, rows: 3, allowProposedApi: true })
    await write(plain, '✅a')
    expect(plain.buffer.active.cursorX).toBe(2)
    plain.dispose()
  })

  it('applies a resize after the data sent before it and before the data sent after it', async () => {
    const h = harness()
    h.send({ type: 'open', id: 'p', cols: 10, rows: 3 })
    // A cursor move to column 15 clamps to the last column at width 10, so where X lands shows the
    // width it was parsed at: column 10 in order, column 15 if the resize jumped the queue.
    h.send({ type: 'data', id: 'p', seq: 1, s: '\x1b[1;15HX' })
    h.send({ type: 'resize', id: 'p', seq: 2, cols: 20, rows: 3 })
    h.send({ type: 'data', id: 'p', seq: 3, s: '\x1b[2;15HY' })

    const read = await h.read('p')

    expect(read.lines).toEqual(['         X', '              Y', ''])
    expect([read.cols, read.rows, read.seq]).toEqual([20, 3, 3])
  })

  it('answers a read posted right after a large write only once all of it is parsed', async () => {
    const h = harness()
    h.send({ type: 'open', id: 'p', cols: 80, rows: 24 })
    // About 1 MB, which xterm parses across several timer turns, never during the write call.
    const big = Array.from({ length: 100_000 }, (_, i) => `row-${i}`).join('\r\n')
    h.send({ type: 'data', id: 'p', seq: 7, s: big })

    const pending = h.read('p')
    // Queued behind the read, so the read must not claim it.
    h.send({ type: 'data', id: 'p', seq: 8, s: '\r\nlater' })
    const read = await pending

    expect(read.lines[0]).toBe('row-99976')
    expect(read.lines[23]).toBe('row-99999')
    expect(read.seq).toBe(7)
  })

  it('takes a snapshot that restores the same screen and cursor at the captured geometry', async () => {
    const h = harness()
    h.send({ type: 'open', id: 'p', cols: 30, rows: 8 })
    h.send({ type: 'data', id: 'p', seq: 1, s: 'one\r\n\x1b[1;32mtwo\x1b[0m\r\nthree ✅' })
    h.send({ type: 'resize', id: 'p', seq: 2, cols: 40, rows: 6 })
    h.send({ type: 'data', id: 'p', seq: 3, s: '\x1b[5;9Hfour\x1b[2;3H' })

    const source = await h.read('p')
    const { seq, snapshot } = await h.snapshot('p')
    expect(seq).toBe(3)
    expect([snapshot.cols, snapshot.rows, snapshot.viewportFromBottom]).toEqual([40, 6, 0])

    const restored = new Terminal({
      cols: snapshot.cols,
      rows: snapshot.rows,
      scrollback: HANDOFF_SCROLLBACK_ROWS,
      allowProposedApi: true
    })
    restored.loadAddon(new Unicode11Addon())
    restored.unicode.activeVersion = '11'
    await write(restored, snapshot.data)

    expect(source.lines.slice(0, 5)).toEqual(['one', 'two', 'three ✅', '', '        four'])
    expect(visible(restored)).toEqual(source.lines)
    expect({ x: restored.buffer.active.cursorX, y: restored.buffer.active.cursorY }).toEqual(
      source.cursor
    )
    restored.dispose()
  })

  it('keeps at most HANDOFF_SCROLLBACK_ROWS of scrollback', async () => {
    const h = harness()
    h.send({ type: 'open', id: 'p', cols: 20, rows: 4 })
    const lines = Array.from({ length: 1500 }, (_, i) => `l${i}`).join('\r\n')
    h.send({ type: 'data', id: 'p', seq: 1, s: lines })

    const { snapshot } = await h.snapshot('p')
    // Restored with room for more than the cap, so only the snapshot can be what trims it.
    const restored = new Terminal({ cols: 20, rows: 4, scrollback: 5000, allowProposedApi: true })
    await write(restored, snapshot.data)

    expect(restored.buffer.active.baseY).toBe(HANDOFF_SCROLLBACK_ROWS)
    expect(restored.buffer.active.getLine(0)?.translateToString(true)).toBe('l496')
    restored.dispose()
  })

  it('keeps the rows a top-anchored scroll-up displaces, as the renderer does', async () => {
    const h = harness()
    h.send({ type: 'open', id: 'p', cols: 20, rows: 6 })
    // An inline view above a two-row composer: each round scrolls rows 1-4 up and writes into the
    // freed row 4. Stock xterm deletes the displaced row; the renderer's shim sends it to scrollback.
    const rounds = Array.from(
      { length: 8 },
      (_, i) => `\x1b[1;4r\x1b[4;1H\x1b[S\x1b[4;1Hline-${i}\x1b[r`
    ).join('')
    h.send({ type: 'data', id: 'p', seq: 1, s: `\x1b[5;1Hcomposer\x1b[6;1H> ${rounds}` })

    const { snapshot } = await h.snapshot('p')
    const restored = new Terminal({ cols: 20, rows: 6, scrollback: 100, allowProposedApi: true })
    await write(restored, snapshot.data)
    const buffer = restored.buffer.active
    const all = Array.from(
      { length: buffer.length },
      (_, y) => buffer.getLine(y)?.translateToString(true) ?? ''
    )

    expect(all.filter((line) => line.startsWith('line-'))).toEqual(
      Array.from({ length: 8 }, (_, i) => `line-${i}`)
    )
    restored.dispose()
  })

  it('never answers device queries: nothing goes out but the read and the ack', async () => {
    const h = harness()
    h.send({ type: 'open', id: 'p', cols: 20, rows: 3 })
    h.send({ type: 'data', id: 'p', seq: 1, s: '\x1b[6n\x1b[c' })

    const read = await h.read('p')
    h.fireTimers()

    expect(h.posted).toEqual([read, { type: 'ack', id: 'p', seq: 1 }])

    // The contrast: a headless terminal does answer both queries, so the stream above is one the
    // mirror would reply to if it listened.
    const plain = new Terminal({ cols: 20, rows: 3, allowProposedApi: true })
    const replies: string[] = []
    plain.onData((d) => replies.push(d))
    await write(plain, '\x1b[6n\x1b[c')
    expect(replies).toHaveLength(2)
    plain.dispose()
  })

  it('acks at most once per interval, with the latest seq, and only after progress', async () => {
    const h = harness()
    h.send({ type: 'open', id: 'p', cols: 20, rows: 3 })
    h.send({ type: 'data', id: 'p', seq: 1, s: 'a' })
    h.send({ type: 'data', id: 'p', seq: 2, s: 'b' })
    h.send({ type: 'resize', id: 'p', seq: 3, cols: 30, rows: 3 })
    const first = await h.read('p')
    expect(h.posted).toEqual([first])

    h.fireTimers()
    h.fireTimers()
    expect(h.posted).toEqual([first, { type: 'ack', id: 'p', seq: 3 }])

    h.send({ type: 'data', id: 'p', seq: 4, s: 'c' })
    const second = await h.read('p')
    h.fireTimers()
    expect(h.posted).toEqual([
      first,
      { type: 'ack', id: 'p', seq: 3 },
      second,
      { type: 'ack', id: 'p', seq: 4 }
    ])
  })

  it('acks each PTY on its own, so one with an ack due never holds back another', async () => {
    const h = harness()
    h.send({ type: 'open', id: 'a', cols: 20, rows: 3 })
    h.send({ type: 'open', id: 'b', cols: 20, rows: 3 })
    h.send({ type: 'data', id: 'a', seq: 4, s: 'a' })
    h.send({ type: 'data', id: 'b', seq: 9, s: 'b' })
    await h.read('a')
    await h.read('b')

    h.fireTimers()
    expect(h.posted.filter((m) => m.type === 'ack')).toEqual([
      { type: 'ack', id: 'a', seq: 4 },
      { type: 'ack', id: 'b', seq: 9 }
    ])
  })

  it('answers missing once a PTY is closed, including a read already waiting', async () => {
    const h = harness()
    h.send({ type: 'open', id: 'p', cols: 20, rows: 3 })
    h.send({ type: 'data', id: 'p', seq: 1, s: 'old' })
    await h.read('p')
    const waiting = h.nextToken()
    h.send({ type: 'read', id: 'p', token: waiting })
    h.send({ type: 'close', id: 'p' })
    // Output and a resize still in flight when the PTY closed are dropped, not applied to nothing.
    h.send({ type: 'data', id: 'p', seq: 2, s: 'late' })
    h.send({ type: 'resize', id: 'p', seq: 3, cols: 30, rows: 3 })
    const later = h.nextToken()
    h.send({ type: 'read', id: 'p', token: later })

    expect(await h.replyTo(waiting)).toEqual({ type: 'missing', token: waiting })
    expect(await h.replyTo(later)).toEqual({ type: 'missing', token: later })
    // The ack for seq 1 was due when the PTY closed, and a closed PTY sends nothing more.
    h.fireTimers()
    expect(h.posted.filter((m) => m.type === 'ack')).toEqual([])
  })

  it('reports a closed PTY drained once the output queued before its close is parsed', async () => {
    const h = harness()
    h.send({ type: 'open', id: 'p', cols: 20, rows: 3 })
    h.send({ type: 'data', id: 'p', seq: 1, s: 'x'.repeat(1 << 20) })
    h.send({ type: 'close', id: 'p' })
    // xterm parses on a later timer turn, so a report made at the close would come before the parse.
    expect(h.posted).toEqual([])

    for (let i = 0; i < 100 && !h.posted.length; i++) await new Promise((resolve) => setTimeout(resolve, 10))
    expect(h.posted).toEqual([{ type: 'drained', id: 'p' }])
  })

  it('opens a fresh screen under a reused id, untouched by the screen it replaces', async () => {
    const h = harness()
    h.send({ type: 'open', id: 'p', cols: 20, rows: 3 })
    h.send({ type: 'data', id: 'p', seq: 5, s: 'old' })
    h.send({ type: 'close', id: 'p' })
    h.send({ type: 'open', id: 'p', cols: 20, rows: 3 })

    const afterClose = await h.read('p')
    // xterm parses on a later timer turn and still runs a closed screen's callbacks, so wait them out.
    await new Promise((resolve) => setTimeout(resolve, 50))
    h.fireTimers()
    expect(afterClose.lines).toEqual(['', '', ''])
    expect(afterClose.seq).toBe(0)

    // Opened again without a close, while an ack is due: the old screen goes, and its ack with it.
    h.send({ type: 'data', id: 'p', seq: 1, s: 'new' })
    expect((await h.read('p')).lines[0]).toBe('new')
    const queued = h.nextToken()
    h.send({ type: 'read', id: 'p', token: queued })
    h.send({ type: 'open', id: 'p', cols: 20, rows: 3 })
    // Answered after the reopen, so the id alone would credit the old screen's text to the new one.
    expect(await h.replyTo(queued)).toEqual({ type: 'missing', token: queued })
    const reopened = await h.read('p')
    h.fireTimers()
    expect(reopened.lines).toEqual(['', '', ''])
    expect(reopened.seq).toBe(0)

    expect(h.posted.filter((m) => m.type === 'ack')).toEqual([])
  })
})
