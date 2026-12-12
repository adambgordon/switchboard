import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { Worker } from 'node:worker_threads'
import { externalizeDepsPlugin } from 'electron-vite'
import { build } from 'vite'
import { describe, expect, it } from 'vitest'
import { createScreenEngine } from '../src/main/pty/screenEngine'
import {
  MIRROR_MAX_BACKLOG_CHARS,
  MIRROR_MAX_HELD_CHARS,
  ScreenMirror,
  type MirrorClock,
  type ScreenWorkerLike
} from '../src/main/pty/screenMirror'
import type { ScreenWorkerReply, ScreenWorkerRequest } from '../src/main/pty/screenMirrorProtocol'

const MiB = 1024 * 1024
const BIG = 'x'.repeat(10 * MiB)

/**
 * A stand-in worker that records what it is sent. With `engine`, it also runs the real screen
 * engine, delivering each message and each reply on a later turn, as a thread would. `stall()`
 * stops it answering; `die()` reports the thread gone.
 */
class FakeWorker extends EventEmitter implements ScreenWorkerLike {
  posted: ScreenWorkerRequest[] = []
  terminated = false
  private stalled = false
  private readonly engine: ((message: ScreenWorkerRequest) => void) | null

  constructor({ engine = false } = {}) {
    super()
    // Acks are left to the tests that need them, so the engine's ack timer never fires.
    const neverClock = { setTimer: () => 0, clearTimer: () => {} }
    this.engine = engine
      ? createScreenEngine((reply) => setImmediate(() => this.emit('message', reply)), neverClock)
      : null
  }
  postMessage(request: ScreenWorkerRequest): void {
    this.posted.push(request)
    const engine = this.engine
    if (engine && !this.stalled) setImmediate(() => engine(request))
  }
  terminate(): Promise<number> {
    this.terminated = true
    return Promise.resolve(1)
  }
  stall(): void {
    this.stalled = true
  }
  die(event: 'error' | 'exit'): void {
    this.emit(event, event === 'error' ? new Error('worker failed') : 1)
  }
  ack(id: string, seq: number): void {
    const reply: ScreenWorkerReply = { type: 'ack', id, seq }
    this.emit('message', reply)
  }
  drained(id: string): void {
    const reply: ScreenWorkerReply = { type: 'drained', id }
    this.emit('message', reply)
  }
  /** The worker-side id the client opened `n`th (0-based). */
  openedId(n: number): string {
    return this.posted.filter((m) => m.type === 'open')[n].id
  }
  closedIds(): string[] {
    return this.posted.flatMap((m) => (m.type === 'close' ? [m.id] : []))
  }
}

function fakeClock() {
  let now = 0
  let next = 1
  const timers = new Map<number, { due: number; fn: () => void }>()
  const clock: MirrorClock = {
    setTimer: (fn, ms) => {
      const handle = next++
      timers.set(handle, { due: now + ms, fn })
      return handle
    },
    clearTimer: (handle) => {
      timers.delete(handle as number)
    }
  }
  const advance = (ms: number): void => {
    now += ms
    for (const [handle, timer] of [...timers]) {
      if (timer.due > now) continue
      timers.delete(handle)
      timer.fn()
    }
  }
  return { clock, advance }
}

/** Whether a promise has settled once pending callbacks have run. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false
  void promise.then(() => (done = true))
  await new Promise((wake) => setImmediate(wake))
  return done
}

/** A mirror over workers made on demand; `workers` lists every one it spawned, in order. */
function setup(options: { engine?: boolean } = {}) {
  const workers: FakeWorker[] = []
  const { clock, advance } = fakeClock()
  const mirror = new ScreenMirror(() => {
    const worker = new FakeWorker(options)
    workers.push(worker)
    return worker
  }, clock)
  return { mirror, workers, advance }
}

describe('ScreenMirror', () => {
  it("reads back the engine's lines and cursor, with the seq they reflect", async () => {
    const { mirror } = setup({ engine: true })
    mirror.open('p', 40, 6)
    mirror.write('p', '\x1b[31mhello\x1b[0m\r\nworld')

    expect(await mirror.read('p')).toEqual({
      ok: true,
      seq: 1,
      lines: ['hello', 'world', '', '', '', ''],
      cursor: { x: 5, y: 1 },
      cols: 40,
      rows: 6
    })
    const snapshot = await mirror.snapshot('p')
    expect(snapshot.ok && [snapshot.seq, snapshot.snapshot.cols, snapshot.snapshot.rows]).toEqual([1, 40, 6])
  })

  it('advances latestSeq per write and resize, and a read reflects every one', async () => {
    const { mirror } = setup({ engine: true })
    expect(mirror.latestSeq('p')).toBeNull()
    mirror.open('p', 10, 3)
    expect(mirror.latestSeq('p')).toBe(0)
    mirror.write('p', 'one')
    expect(mirror.latestSeq('p')).toBe(1)
    mirror.resize('p', 6, 4)
    expect(mirror.latestSeq('p')).toBe(2)
    const resized = await mirror.read('p')
    expect(resized.ok && [resized.seq, resized.cols, resized.rows]).toEqual([2, 6, 4])
    mirror.write('p', '\r\ntwo')
    expect(mirror.latestSeq('p')).toBe(3)

    const read = await mirror.read('p')
    expect(read.ok && [read.seq, read.cols, read.rows, read.lines]).toEqual([3, 6, 4, ['one', 'two', '', '']])
  })

  it('times a read out at its budget, 250 ms unless given one, when the worker stalls', async () => {
    const { mirror, workers, advance } = setup({ engine: true })
    mirror.open('p', 10, 3)
    workers[0].stall()

    const given = mirror.read('p', { timeoutMs: 100 })
    advance(99)
    expect(await settled(given)).toBe(false)
    advance(1)
    expect(await given).toEqual({ ok: false, reason: 'timeout' })
    // Its answer, arriving after the timeout, is dropped.
    const late = workers[0].posted.find((m) => m.type === 'read')
    const token = late?.type === 'read' ? late.token : -1
    expect(() => workers[0].emit('message', { type: 'missing', token })).not.toThrow()

    const readByDefault = mirror.read('p')
    advance(249)
    expect(await settled(readByDefault)).toBe(false)
    advance(1)
    expect(await readByDefault).toEqual({ ok: false, reason: 'timeout' })

    const snapshotGiven = mirror.snapshot('p', { timeoutMs: 500 })
    advance(499)
    expect(await settled(snapshotGiven)).toBe(false)
    advance(1)
    expect(await snapshotGiven).toEqual({ ok: false, reason: 'timeout' })

    const byDefault = mirror.snapshot('p')
    advance(249)
    expect(await settled(byDefault)).toBe(false)
    advance(1)
    expect(await byDefault).toEqual({ ok: false, reason: 'timeout' })
  })

  it.each(['exit', 'error'] as const)(
    'loses every open PTY when the worker reports %s, and a new open respawns',
    async (event) => {
      const { mirror, workers } = setup({ engine: true })
      mirror.open('a', 10, 3)
      mirror.open('b', 10, 3)
      workers[0].stall()
      const pending = mirror.read('a')

      workers[0].die(event)

      expect(await pending).toEqual({ ok: false, reason: 'lost' })
      expect(await mirror.read('b')).toEqual({ ok: false, reason: 'lost' })
      expect(workers[0].terminated).toBe(true)
      const before = workers[0].posted.length
      mirror.write('a', 'dropped')
      mirror.resize('b', 20, 3)
      expect(workers[0].posted.length).toBe(before)

      mirror.open('c', 10, 3)
      mirror.write('c', 'fresh')
      expect(workers).toHaveLength(2)
      // The ended thread's own exit, arriving after the new worker took over.
      workers[0].die('exit')
      const read = await mirror.read('c')
      expect(read.ok && read.lines).toEqual(['fresh', '', ''])
    }
  )

  it('keeps a lost PTY lost after the worker respawns, until it is opened again', async () => {
    const { mirror, workers } = setup({ engine: true })
    mirror.open('a', 10, 3)
    mirror.write('a', 'before')
    workers[0].die('exit')

    mirror.open('b', 10, 3)
    mirror.write('a', 'after')
    mirror.resize('a', 20, 3)

    expect(await mirror.read('a')).toEqual({ ok: false, reason: 'lost' })
    expect(await mirror.snapshot('a')).toEqual({ ok: false, reason: 'lost' })
    const bId = workers[1].openedId(0)
    expect(workers[1].posted.every((m) => !('id' in m) || m.id === bId)).toBe(true)

    mirror.open('a', 10, 3)
    mirror.write('a', 'again')
    const read = await mirror.read('a')
    expect(read.ok && read.lines).toEqual(['again', '', ''])
  })

  it('loses a PTY whose worker cannot be started, and tries again at the next open', async () => {
    let attempts = 0
    const worker = new FakeWorker({ engine: true })
    const mirror = new ScreenMirror(() => {
      if (++attempts === 1) throw new Error('no worker')
      return worker
    }, fakeClock().clock)

    mirror.open('a', 10, 3)
    expect(await mirror.read('a')).toEqual({ ok: false, reason: 'lost' })

    mirror.open('b', 10, 3)
    mirror.write('b', 'up')
    const read = await mirror.read('b')
    expect([attempts, read.ok && read.lines]).toEqual([2, ['up', '', '']])
  })

  it('sheds only the PTY with the largest backlog once the cap is passed', async () => {
    const { mirror, workers, advance } = setup()
    mirror.open('a', 10, 3)
    mirror.open('b', 10, 3)
    mirror.open('c', 10, 3)
    const [a, b, c] = [0, 1, 2].map((n) => workers[0].openedId(n))
    // Fully acked, one write at a time, so it holds nothing and is not the one shed.
    mirror.open('d', 10, 3)
    mirror.write('d', BIG.slice(0, 8 * MiB))
    mirror.write('d', BIG.slice(0, 2 * MiB))
    workers[0].ack(workers[0].openedId(3), 1)
    workers[0].ack(workers[0].openedId(3), 2)
    mirror.write('a', BIG.slice(0, 5 * MiB))
    mirror.write('b', BIG.slice(0, 8 * MiB))
    mirror.write('c', BIG.slice(0, 3 * MiB))
    // Exactly at the cap is not past it.
    expect(5 * MiB + 8 * MiB + 3 * MiB).toBe(MIRROR_MAX_BACKLOG_CHARS)
    expect(workers[0].closedIds()).toEqual([])

    // `c` passes the cap, `a` was opened first, and `b` holds the most.
    mirror.write('c', 'x')

    expect(workers[0].closedIds()).toEqual([b])
    expect(await mirror.read('b')).toEqual({ ok: false, reason: 'lost' })
    const posted = workers[0].posted.length
    mirror.write('b', 'dropped')
    expect(workers[0].posted.length).toBe(posted)

    mirror.write('a', 'more')
    const reads = [mirror.read('a'), mirror.read('c')]
    advance(250)
    expect(await Promise.all(reads)).toEqual([
      { ok: false, reason: 'timeout' },
      { ok: false, reason: 'timeout' }
    ])
    expect(workers[0].posted.filter((m) => m.type === 'read').map((m) => m.id)).toEqual([a, c])
  })

  it('shrinks the backlog by what each ack covers, so a steady stream never trips the cap', () => {
    const { mirror, workers } = setup()
    mirror.open('p', 10, 3)
    const id = workers[0].openedId(0)
    for (let seq = 1; seq <= 10; seq++) {
      mirror.write('p', BIG.slice(0, 4 * MiB))
      workers[0].ack(id, seq)
    }
    // 40 MiB written, all of it acked, so these two reach the cap without passing it.
    mirror.write('p', BIG.slice(0, 8 * MiB))
    mirror.write('p', BIG.slice(0, 8 * MiB))
    expect(workers[0].closedIds()).toEqual([])

    // Covers the first of the two only.
    workers[0].ack(id, 11)
    mirror.write('p', BIG.slice(0, 8 * MiB))
    expect(workers[0].closedIds()).toEqual([])

    mirror.write('p', 'x')
    expect(workers[0].closedIds()).toEqual([id])
  })

  it('never lets an ack for an earlier open of the same PTY id shrink the new one', () => {
    const { mirror, workers } = setup()
    mirror.open('a', 10, 3)
    const first = workers[0].openedId(0)
    mirror.write('a', BIG.slice(0, 2 * MiB))
    mirror.close('a')
    mirror.open('a', 10, 3)
    const second = workers[0].openedId(1)
    mirror.write('a', BIG.slice(0, 9 * MiB))

    // Sent by the first open's screen before it closed, delivered after the reopen.
    workers[0].ack(first, 1)
    mirror.open('b', 10, 3)
    mirror.write('b', BIG.slice(0, 7 * MiB))
    expect(workers[0].closedIds()).toEqual([first])

    mirror.write('b', 'x')
    expect(workers[0].closedIds()).toEqual([first, second])
  })

  it('releases a cumulative ack over many writes in one pass', () => {
    const { mirror, workers } = setup()
    mirror.open('p', 10, 3)
    const id = workers[0].openedId(0)
    const writes = 100_000
    for (let i = 0; i < writes; i++) mirror.write('p', 'x')

    const start = performance.now()
    workers[0].ack(id, writes)
    // Shifting entry by entry takes seconds here.
    expect(performance.now() - start).toBeLessThan(500)

    mirror.write('p', BIG.slice(0, 8 * MiB))
    mirror.write('p', BIG.slice(0, 8 * MiB))
    expect(workers[0].closedIds()).toEqual([])
  })

  it('returns no latestSeq for a lost PTY, so a read from before the loss is not taken as fresh', () => {
    const { mirror, workers } = setup()
    mirror.open('a', 10, 3)
    mirror.open('b', 10, 3)
    mirror.write('a', BIG)
    mirror.write('b', BIG.slice(0, 7 * MiB))
    expect(workers[0].closedIds()).toEqual([workers[0].openedId(0)])

    mirror.write('a', 'dropped')
    expect([mirror.latestSeq('a'), mirror.latestSeq('b')]).toEqual([null, 1])
  })

  it("stops a stalled worker once closed PTYs' queued output passes the held cap", async () => {
    const { mirror, workers } = setup()
    mirror.open('keep', 10, 3)
    for (let i = 0; i < 4; i++) {
      mirror.open('p', 10, 3)
      mirror.write('p', BIG.slice(0, 8 * MiB))
      mirror.close('p')
    }
    // 32 MiB held: at the cap, not past it.
    expect(4 * 8 * MiB).toBe(MIRROR_MAX_HELD_CHARS)
    expect(workers[0].terminated).toBe(false)

    mirror.write('keep', 'x')
    expect(workers[0].terminated).toBe(true)
    expect(await mirror.read('keep')).toEqual({ ok: false, reason: 'lost' })
    mirror.open('c', 10, 3)
    expect(workers).toHaveLength(2)
  })

  it("stops counting a closed PTY's output once the worker reports that terminal drained", () => {
    const { mirror, workers } = setup()
    mirror.open('keep', 10, 3)
    // A PTY closed with nothing unacked holds nothing, and is drained like any other.
    mirror.open('empty', 10, 3)
    mirror.close('empty')
    workers[0].drained(workers[0].openedId(1))
    mirror.open('p', 10, 3)
    mirror.write('p', BIG.slice(0, 8 * MiB))
    mirror.close('p')
    mirror.open('p', 10, 3)
    mirror.write('p', BIG.slice(0, 4 * MiB))
    mirror.close('p')
    // The later of the two only, so the earlier one's 8 MiB stays held.
    workers[0].drained(workers[0].openedId(3))
    for (let i = 0; i < 3; i++) {
      mirror.open('p', 10, 3)
      mirror.write('p', BIG.slice(0, 8 * MiB))
      mirror.close('p')
    }
    expect(workers[0].terminated).toBe(false)

    mirror.write('keep', 'x')
    expect(workers[0].terminated).toBe(true)
  })

  it('counts a shed PTY toward the held cap without stopping the worker for one runaway', () => {
    const { mirror, workers } = setup()
    mirror.open('a', 10, 3)
    mirror.write('a', BIG)
    mirror.write('a', BIG.slice(0, 6 * MiB))
    mirror.write('a', 'x')
    expect([workers[0].closedIds(), workers[0].terminated]).toEqual([[workers[0].openedId(0)], false])

    mirror.open('b', 10, 3)
    mirror.write('b', BIG)
    mirror.write('b', BIG.slice(0, 6 * MiB))
    expect(workers[0].terminated).toBe(true)
  })

  it('keeps a shed PTY held through its close, and releases it when it drains', () => {
    const { mirror, workers } = setup()
    mirror.open('a', 10, 3)
    mirror.write('a', BIG)
    mirror.write('a', BIG.slice(0, 6 * MiB))
    mirror.write('a', 'x')
    mirror.close('a')
    workers[0].drained(workers[0].openedId(0))

    mirror.open('b', 10, 3)
    mirror.write('b', BIG)
    mirror.write('b', BIG.slice(0, 6 * MiB))
    expect(workers[0].terminated).toBe(false)
  })

  it.each(['die', 'dispose'] as const)('starts a new worker with nothing held after %s', async (end) => {
    const { mirror, workers } = setup()
    // 16 MiB on two closed PTYs and 16 MiB unacked on two open ones: at both caps, past neither.
    for (let i = 0; i < 2; i++) {
      mirror.open('p', 10, 3)
      mirror.write('p', BIG.slice(0, 8 * MiB))
      mirror.close('p')
    }
    mirror.open('a', 10, 3)
    mirror.write('a', BIG.slice(0, 8 * MiB))
    mirror.open('b', 10, 3)
    mirror.write('b', BIG.slice(0, 8 * MiB))
    expect([workers[0].closedIds().length, workers[0].terminated]).toEqual([2, false])
    const ended = end === 'die' ? workers[0].die('exit') : mirror.dispose()
    // The old worker's last replies, sent before it stopped, for an open PTY and a closed one.
    workers[0].ack(workers[0].openedId(2), 1)
    workers[0].drained(workers[0].openedId(0))
    await ended

    mirror.open('q', 10, 3)
    mirror.write('q', BIG)
    mirror.write('q', BIG.slice(0, 6 * MiB))
    expect(workers[1].closedIds()).toEqual([])
    // Sheds `q`, leaving 16 MiB + 1 held.
    mirror.open('r', 10, 3)
    mirror.write('r', 'x')
    expect([workers[1].closedIds(), workers[1].terminated]).toEqual([[workers[1].openedId(0)], false])
    // Sheds `r` too, which passes the held cap.
    mirror.write('r', BIG)
    mirror.write('r', BIG.slice(0, 6 * MiB))
    expect(workers[1].terminated).toBe(true)
  })

  it('closes the open it replaces when a PTY still open is opened again', async () => {
    const { mirror, workers } = setup()
    mirror.open('p', 10, 3)
    const pending = mirror.read('p')
    mirror.open('p', 20, 4)

    expect(await pending).toEqual({ ok: false, reason: 'closed' })
    expect(workers[0].closedIds()).toEqual([workers[0].openedId(0)])
  })

  it('does not start the worker until the first open', async () => {
    const { mirror, workers } = setup()
    mirror.write('p', 'x')
    mirror.resize('p', 10, 3)
    mirror.close('p')
    expect(await mirror.read('p')).toEqual({ ok: false, reason: 'unknown' })
    expect(await mirror.snapshot('p')).toEqual({ ok: false, reason: 'unknown' })
    expect(workers).toHaveLength(0)

    mirror.open('p', 10, 3)
    mirror.open('q', 10, 3)
    expect(workers).toHaveLength(1)
  })

  it('answers a pending read closed when its PTY closes, and stops the worker on dispose', async () => {
    const { mirror, workers } = setup()
    mirror.open('a', 10, 3)
    mirror.open('b', 10, 3)
    const onClose = mirror.read('a')
    const onDispose = mirror.read('b')

    mirror.close('a')
    expect(await onClose).toEqual({ ok: false, reason: 'closed' })
    expect(await settled(onDispose)).toBe(false)

    await mirror.dispose()
    expect(await onDispose).toEqual({ ok: false, reason: 'closed' })
    expect([workers[0].terminated, mirror.latestSeq('b')]).toEqual([true, null])
  })

  // The worker entry is built as the main bundle builds it (dependencies left to Node's own loader)
  // and run in a real thread, because that is how the app loads it.
  it('reads through a real worker thread built from the worker entry, and ends it on dispose', async () => {
    const cache = resolve('node_modules/.cache')
    await mkdir(cache, { recursive: true })
    const outDir = await mkdtemp(join(cache, 'screen-worker-'))
    try {
      await build({
        configFile: false,
        logLevel: 'silent',
        plugins: [externalizeDepsPlugin()],
        build: { ssr: resolve('src/main/pty/screenWorker.ts'), outDir, emptyOutDir: false }
      })
      let exitCode: number | null = null
      const mirror = new ScreenMirror(() => {
        const worker = new Worker(join(outDir, 'screenWorker.js'))
        worker.once('exit', (code) => (exitCode = code))
        return worker as unknown as ScreenWorkerLike
      })
      mirror.open('p', 20, 3)
      mirror.write('p', 'threaded')

      const read = await mirror.read('p', { timeoutMs: 10_000 })
      expect(read.ok && [read.seq, read.lines]).toEqual([1, ['threaded', '', '']])

      await mirror.dispose()
      // Already ended when dispose resolves.
      expect(exitCode).toBe(1)
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  }, 20_000)
})
