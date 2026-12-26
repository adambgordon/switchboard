/**
 * Progress of the index runs that parse many session files: the first pass over an empty cache
 * (`cold`) and the background re-parse of files answered from an outdated cache (`refill`). Every
 * other pass answers from the cache and reports nothing, because the live poll runs one twice a second.
 *
 * Sends are coalesced: a run's first state, its full state and its end go out at once, and the states
 * between them at most once per interval, because a refill reports once per file.
 *
 * Pure Node — no Electron.
 */

import { AGENTS, type IndexProgress } from '../../shared/types'
import type { ListingObserver } from './indexer'

export type IndexPhase = IndexProgress['phase']

export interface ProgressTimers {
  now(): number
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const realTimers: ProgressTimers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
}

/** The shortest gap between two sends within a run. */
export const PROGRESS_INTERVAL_MS = 100

interface Run {
  phase: IndexPhase
  done: number
  total: number
  /** Listings still to report through `addTotal`. */
  unlisted: number
}

export class IndexProgressTracker {
  private run: Run | null = null
  /** When this run last sent, or null before its first send. */
  private sentAt: number | null = null
  private timer: unknown = null

  constructor(
    private readonly onChange: (progress: IndexProgress | null) => void,
    private readonly timers: ProgressTimers = realTimers,
    private readonly intervalMs = PROGRESS_INTERVAL_MS
  ) {}

  /**
   * The run in progress, or null. A run whose total still awaits a listing reads as null, so the
   * total never grows under a bar already drawn and the bar never moves backwards.
   */
  current(): IndexProgress | null {
    const run = this.run
    return run && run.unlisted === 0 ? { phase: run.phase, done: run.done, total: run.total } : null
  }

  /** Begin a run of `total` files, plus whatever `unlisted` later `addTotal` calls report. */
  start(phase: IndexPhase, total: number, unlisted = 0): void {
    this.cancelTimer()
    this.run = { phase, done: 0, total, unlisted }
    this.sentAt = null
    this.publish()
  }

  /** One listing's file count. */
  addTotal(count: number): void {
    if (!this.run) return
    this.run.total += count
    this.run.unlisted -= 1
    this.publish()
  }

  advance(count = 1): void {
    if (!this.run) return
    this.run.done += count
    this.publish()
  }

  /** How many files the run still owes. */
  setRemaining(remaining: number): void {
    if (!this.run) return
    this.run.done = this.run.total - remaining
    this.publish()
  }

  /** End the run, if one of `phase` is in progress. A run that never sent ends without a send. */
  finish(phase: IndexPhase): void {
    if (this.run?.phase !== phase) return
    this.cancelTimer()
    const sent = this.sentAt !== null
    this.run = null
    this.sentAt = null
    if (sent) this.onChange(null)
  }

  private publish(): void {
    const state = this.current()
    if (!state) return
    const now = this.timers.now()
    if (this.sentAt === null || state.done >= state.total || now - this.sentAt >= this.intervalMs) {
      this.send(state, now)
      return
    }
    this.timer ??= this.timers.setTimeout(() => {
      this.timer = null
      const latest = this.current()
      if (latest) this.send(latest, this.timers.now())
    }, this.sentAt + this.intervalMs - now)
  }

  private send(state: IndexProgress, now: number): void {
    this.cancelTimer()
    this.sentAt = now
    this.onChange(state)
  }

  private cancelTimer(): void {
    if (this.timer === null) return
    this.timers.clearTimeout(this.timer)
    this.timer = null
  }
}

/** What one index pass reports. */
export interface PassProgress {
  onListed?: ListingObserver
  /** Wraps one file's resolution, counting it when it settles. */
  track<T>(resolution: Promise<T>): Promise<T>
  /**
   * Called when the pass ends, with how many files are still owed a re-parse. Zero ends a refill,
   * because a re-parse can be dropped without its completion callback.
   */
  end(pendingCount: number): void
  /**
   * Called instead of `end` when the pass fails. A warm pass ends a refill as `end` does. A cold pass
   * ends its run, because the next cold pass may never come, and stops counting the files it is still
   * resolving, because they would land in the next cold pass's run.
   */
  fail(pendingCount: number): void
}

/**
 * The hooks for one index pass. A cold pass starts a run that each agent's listing adds to and each
 * resolved file advances. Any other pass reports nothing, except to end a refill that has nothing left.
 */
export function passProgress(tracker: IndexProgressTracker, cold: boolean): PassProgress {
  const end = (pendingCount: number): void => {
    if (pendingCount === 0) tracker.finish('refill')
  }
  if (!cold) return { track: (resolution) => resolution, end, fail: end }
  tracker.start('cold', 0, Object.keys(AGENTS).length)
  let failed = false
  return {
    onListed: (_agent, count) => {
      if (!failed) tracker.addTotal(count)
    },
    track: (resolution) =>
      resolution.then((value) => {
        if (!failed) tracker.advance()
        return value
      }),
    end,
    fail: () => {
      failed = true
      tracker.finish('cold')
    }
  }
}

const FAKE_TOTAL = 1200
const FAKE_STEP_MS = 30
const FAKE_RUN_MS = 6000
const FAKE_PAUSE_MS = 2000
/** A cold run's list lands a moment after its last parse, while the snapshot is built. */
const FAKE_COLD_HOLD_MS = 400

/**
 * Drive `tracker` through a simulated run of `phase` over and over, so the bar can be looked at.
 * Returns a function that stops it.
 */
export function simulateIndexProgress(
  tracker: IndexProgressTracker,
  phase: IndexPhase,
  timers: ProgressTimers = realTimers
): () => void {
  const perStep = Math.ceil(FAKE_TOTAL / (FAKE_RUN_MS / FAKE_STEP_MS))
  let handle: unknown = null
  const later = (fn: () => void, ms: number): void => {
    handle = timers.setTimeout(fn, ms)
  }
  const step = (): void => {
    const progress = tracker.current()
    if (progress && progress.done < progress.total) {
      tracker.advance(Math.min(perStep, progress.total - progress.done))
      later(step, FAKE_STEP_MS)
      return
    }
    later(() => {
      tracker.finish(phase)
      later(begin, FAKE_PAUSE_MS)
    }, phase === 'cold' ? FAKE_COLD_HOLD_MS : 0)
  }
  const begin = (): void => {
    if (phase === 'refill') {
      tracker.start('refill', FAKE_TOTAL)
      step()
      return
    }
    tracker.start('cold', 0, 2)
    tracker.addTotal(FAKE_TOTAL / 3)
    later(() => {
      tracker.addTotal(FAKE_TOTAL - FAKE_TOTAL / 3)
      step()
    }, 300)
  }
  begin()
  return () => timers.clearTimeout(handle)
}
