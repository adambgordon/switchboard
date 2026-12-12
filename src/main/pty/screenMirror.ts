/**
 * Main-process client for the screen mirror: one headless terminal per PTY, held in a worker
 * thread, fed the PTY's output and asked what its screen shows. The main thread only posts the
 * output and keeps a count, so the parsing cost lands on the worker.
 *
 * Fails closed: a PTY whose mirror can no longer be trusted to hold everything the PTY wrote is
 * `lost`. Its reads answer `lost` and its writes are dropped until it is closed, because the bytes it
 * missed cannot be replayed. That happens to every open PTY when the worker errors, exits or is
 * stopped as stalled, and to one PTY when the backlog cap below sheds it.
 *
 * No Electron and no bundler imports: the caller passes in how to start the worker.
 */

import type { PtySnapshot } from '../../shared/types'
import type { ScreenRead, ScreenWorkerReply, ScreenWorkerRequest } from './screenMirrorProtocol'

/** The slice of `node:worker_threads` Worker this client uses, so a test can stand in for it. */
export interface ScreenWorkerLike {
  on(event: 'message', listener: (reply: ScreenWorkerReply) => void): unknown
  on(event: 'error' | 'exit', listener: () => void): unknown
  postMessage(request: ScreenWorkerRequest): void
  terminate(): Promise<unknown>
}

export interface MirrorClock {
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(handle: unknown): void
}

const realClock: MirrorClock = {
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
}

/** How long a read waits by default: long enough for a read queued behind a burst of output. */
export const MIRROR_READ_TIMEOUT_MS = 250

/**
 * The most PTY output, in UTF-16 code units, posted to the worker and not yet acknowledged, across
 * every PTY. A stalled worker would otherwise let its message queue grow without bound. Past the cap
 * the PTY with the largest backlog is shed (made `lost`), so one runaway stream costs only its own
 * mirror. It counts code units because that is what xterm's write buffer counts, and it must stay
 * well under the 50M at which xterm discards a terminal's pending writes and throws.
 */
export const MIRROR_MAX_BACKLOG_CHARS = 16 * 1024 * 1024

/**
 * The most PTY output the worker may be holding at once, counting what was posted for PTYs since shed
 * or closed. Their output stays in a stalled worker's queue, so it counts until the worker reports
 * their terminal drained. Past this the worker is taken as stalled and stopped.
 */
export const MIRROR_MAX_HELD_CHARS = 2 * MIRROR_MAX_BACKLOG_CHARS

/**
 * Why a read has no screen: it outlived its timeout, the PTY's mirror is `lost`, the PTY was closed
 * before the answer came, or the PTY was never opened.
 */
export type MirrorFailure = 'timeout' | 'lost' | 'closed' | 'unknown'

export type MirrorRead =
  | ({ ok: true } & Omit<ScreenRead, 'type' | 'token'>)
  | { ok: false; reason: MirrorFailure }

export type MirrorSnapshot =
  | { ok: true; seq: number; snapshot: PtySnapshot }
  | { ok: false; reason: MirrorFailure }

interface Pty {
  /** The id the worker knows this open by, unique per open so a reused PTY id never gets an old ack. */
  wid: string
  /** The last `seq` posted, counting resizes. */
  seq: number
  lost: boolean
  /** Writes posted and not yet acknowledged, oldest first. */
  unacked: Array<{ seq: number; chars: number }>
  backlog: number
}

/** A worker reply to a `read` or `snapshot`. */
type Answer = Exclude<ScreenWorkerReply, { type: 'ack' | 'drained' }>

interface PendingRead {
  pty: Pty
  settle: (answer: Answer | MirrorFailure) => void
  timer: unknown
}

export class ScreenMirror {
  private worker: ScreenWorkerLike | null = null
  private readonly ptys = new Map<string, Pty>()
  private readonly byWid = new Map<string, Pty>()
  private readonly pending = new Map<number, PendingRead>()
  private backlog = 0
  /** Unacked output of PTYs since shed or closed, by worker id, until the worker reports it drained. */
  private readonly retired = new Map<string, number>()
  private retiredChars = 0
  private opens = 0
  private tokens = 0

  constructor(
    private readonly spawn: () => ScreenWorkerLike,
    private readonly clock: MirrorClock = realClock
  ) {}

  /** Starts mirroring a PTY at its geometry. Opening a PTY already open starts it afresh. */
  open(ptyId: string, cols: number, rows: number): void {
    this.close(ptyId)
    const pty: Pty = { wid: `${ptyId}:${++this.opens}`, seq: 0, lost: false, unacked: [], backlog: 0 }
    this.ptys.set(ptyId, pty)
    this.byWid.set(pty.wid, pty)
    const worker = this.worker ?? this.start()
    if (!worker) {
      pty.lost = true
      return
    }
    worker.postMessage({ type: 'open', id: pty.wid, cols, rows })
  }

  write(ptyId: string, data: string): void {
    const pty = this.live(ptyId)
    if (!pty) return
    const seq = ++pty.seq
    this.worker!.postMessage({ type: 'data', id: pty.wid, seq, s: data })
    pty.unacked.push({ seq, chars: data.length })
    pty.backlog += data.length
    this.backlog += data.length
    while (this.backlog > MIRROR_MAX_BACKLOG_CHARS) {
      if (!this.shedLargest()) break
    }
    this.stopIfStalled()
  }

  resize(ptyId: string, cols: number, rows: number): void {
    const pty = this.live(ptyId)
    if (!pty) return
    this.worker!.postMessage({ type: 'resize', id: pty.wid, seq: ++pty.seq, cols, rows })
  }

  close(ptyId: string): void {
    const pty = this.ptys.get(ptyId)
    if (!pty) return
    this.ptys.delete(ptyId)
    this.byWid.delete(pty.wid)
    this.settleAll(pty, 'closed')
    this.retire(pty)
    if (!pty.lost) this.worker?.postMessage({ type: 'close', id: pty.wid })
  }

  /**
   * The last `seq` written or resized for a PTY: a read whose `seq` is at least this reflects it.
   * Null for a PTY that is not open or is `lost`, whose writes are dropped without a `seq`.
   */
  latestSeq(ptyId: string): number | null {
    return this.live(ptyId)?.seq ?? null
  }

  /** The visible screen, once the worker has parsed everything posted for this PTY before the call. */
  async read(ptyId: string, { timeoutMs = MIRROR_READ_TIMEOUT_MS }: { timeoutMs?: number } = {}): Promise<MirrorRead> {
    const answer = await this.ask(ptyId, 'read', timeoutMs)
    if (typeof answer === 'string') return { ok: false, reason: answer }
    if (answer.type !== 'read') return { ok: false, reason: 'lost' }
    const { seq, lines, cursor, cols, rows } = answer
    return { ok: true, seq, lines, cursor, cols, rows }
  }

  /** The screen and its scrollback in the window-handoff format, under the same freshness rule as `read`. */
  async snapshot(ptyId: string, { timeoutMs = MIRROR_READ_TIMEOUT_MS }: { timeoutMs?: number } = {}): Promise<MirrorSnapshot> {
    const answer = await this.ask(ptyId, 'snapshot', timeoutMs)
    if (typeof answer === 'string') return { ok: false, reason: answer }
    if (answer.type !== 'snapshot') return { ok: false, reason: 'lost' }
    return { ok: true, seq: answer.seq, snapshot: answer.snapshot }
  }

  /** Stops the worker. Pending reads answer `closed`. Resolves once the worker thread has ended. */
  async dispose(): Promise<void> {
    for (const pty of this.ptys.values()) this.settleAll(pty, 'closed')
    this.ptys.clear()
    this.byWid.clear()
    this.backlog = 0
    this.forgetRetired()
    const worker = this.worker
    this.worker = null
    await worker?.terminate().catch(() => {})
  }

  private start(): ScreenWorkerLike | null {
    let worker: ScreenWorkerLike
    try {
      worker = this.spawn()
    } catch {
      return null
    }
    this.worker = worker
    worker.on('message', (reply: ScreenWorkerReply) => this.receive(reply))
    worker.on('error', () => this.workerDied(worker))
    worker.on('exit', () => this.workerDied(worker))
    return worker
  }

  /** An open PTY whose mirror still holds everything written to it. Only these are on the worker. */
  private live(ptyId: string): Pty | null {
    const pty = this.ptys.get(ptyId)
    return pty && !pty.lost ? pty : null
  }

  private ask(ptyId: string, type: 'read' | 'snapshot', timeoutMs: number): Promise<Answer | MirrorFailure> {
    const pty = this.ptys.get(ptyId)
    if (!pty) return Promise.resolve('unknown')
    if (pty.lost) return Promise.resolve('lost')
    const token = ++this.tokens
    return new Promise((settle) => {
      const timer = this.clock.setTimer(() => {
        this.pending.delete(token)
        settle('timeout')
      }, timeoutMs)
      this.pending.set(token, { pty, timer, settle })
      this.worker!.postMessage({ type, id: pty.wid, token })
    })
  }

  private receive(reply: ScreenWorkerReply): void {
    if (reply.type === 'ack') {
      const pty = this.byWid.get(reply.id)
      if (!pty || pty.lost) return
      // One splice, not a shift per entry: shifting a long array is quadratic, and one ack can cover
      // tens of thousands of writes after the worker lags.
      let n = 0
      while (n < pty.unacked.length && pty.unacked[n].seq <= reply.seq) {
        const { chars } = pty.unacked[n++]
        pty.backlog -= chars
        this.backlog -= chars
      }
      pty.unacked.splice(0, n)
      return
    }
    if (reply.type === 'drained') {
      this.retiredChars -= this.retired.get(reply.id) ?? 0
      this.retired.delete(reply.id)
      return
    }
    const pending = this.pending.get(reply.token)
    if (!pending) return
    this.pending.delete(reply.token)
    this.clock.clearTimer(pending.timer)
    pending.settle(reply)
  }

  private settleAll(pty: Pty, reason: MirrorFailure): void {
    for (const [token, pending] of this.pending) {
      if (pending.pty !== pty) continue
      this.pending.delete(token)
      this.clock.clearTimer(pending.timer)
      pending.settle(reason)
    }
  }

  private lose(pty: Pty): void {
    pty.lost = true
    this.retire(pty)
    pty.unacked = []
    this.settleAll(pty, 'lost')
  }

  /** Moves a PTY's unacked output from its backlog to `retired`: it is still queued for the worker. */
  private retire(pty: Pty): void {
    this.backlog -= pty.backlog
    if (pty.backlog > 0) {
      this.retired.set(pty.wid, pty.backlog)
      this.retiredChars += pty.backlog
    }
    pty.backlog = 0
  }

  private forgetRetired(): void {
    this.retired.clear()
    this.retiredChars = 0
  }

  /**
   * Only a write adds to what the worker holds; shedding and closing move it to `retired`. Stopping
   * the worker drops its queue, so every PTY becomes `lost` and the count starts over.
   */
  private stopIfStalled(): void {
    if (this.worker && this.backlog + this.retiredChars > MIRROR_MAX_HELD_CHARS) this.workerDied(this.worker)
  }

  private shedLargest(): boolean {
    let largest: Pty | null = null
    for (const pty of this.ptys.values()) {
      if (!pty.lost && (!largest || pty.backlog > largest.backlog)) largest = pty
    }
    if (!largest) return false
    this.lose(largest)
    // The worker drops the terminal. xterm still parses the output already queued for it, then frees it.
    this.worker?.postMessage({ type: 'close', id: largest.wid })
    return true
  }

  private workerDied(worker: ScreenWorkerLike): void {
    if (this.worker !== worker) return
    this.worker = null
    void worker.terminate().catch(() => {})
    for (const pty of this.ptys.values()) if (!pty.lost) this.lose(pty)
    this.forgetRetired()
  }
}
