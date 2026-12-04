/**
 * Drives background updates from check results: a `behind` check starts one build (fetch, fast-forward,
 * setup), whose exit decides the next phase. All side effects come in through RunnerDeps, so the
 * lifecycle is unit-tested with fakes (test/updateRunner.test.ts), as UpdateChecks is.
 *
 * Checks keep running while an update is ready, and a newer `main` builds again. That rebuild keeps the
 * visible state (`ready`, or a failed swap) with the old readySha until it succeeds, because a quit or Relaunch now at any
 * point applies the complete slot READY names, and READY moves only once the new slot is complete.
 */
import type { Ready } from './install-core'
import { classifyRunExit, shouldAutoBuild, type CloneGate } from './updater-core'
import type { UpdateCheck, UpdateRunState } from '../shared/types'

export interface RunnerDeps {
  preflight(): Promise<CloneGate | { ok: false; reason: 'no-clone' | 'clone-unavailable' }>
  start(): { pid: number; exited: Promise<{ code: number | null; signal: string | null }> }
  readReady(): Ready | null
  /** Deferred removal of every staged slot but `dir`, after a successful stage. */
  removeSlotsExcept(dir: string): void
  readLogTail(): Promise<string>
  /** Checks pause only while a build is in flight. `dueNow` resumes them with an immediate check. */
  pauseChecks(paused: boolean, dueNow?: boolean): void
  /** A fresh check, whose result reaches onCheck before it resolves. */
  checkNow(): Promise<unknown>
  /** Quit, apply READY's slot, and launch again. */
  relaunch(): void
  publish(s: UpdateRunState): void
}

export class UpdateRunner {
  private run: UpdateRunState
  private inFlight = false
  private regating = false
  private pid: number | null = null
  /** Relaunch now's progress: its check, then any build, then sent. It is sent at most once. */
  private relaunchStep: 'none' | 'checking' | 'waiting' | 'sent' = 'none'
  private lastBehindSha: string | null = null
  private lastFailedSha: string | null
  private readonly rejectedSha: string | null
  private readonly canBuild: boolean

  /**
   * `canBuild: false` (dev, or a forced preview state) leaves the state as it is and never starts a
   * build, because a build here installs the app.
   */
  constructor(
    private readonly deps: RunnerDeps,
    initial: UpdateRunState,
    opts: { lastFailedSha?: string; rejectedSha?: string; canBuild?: boolean } = {}
  ) {
    this.run = initial
    this.lastFailedSha = opts.lastFailedSha ?? null
    this.rejectedSha = opts.rejectedSha ?? null
    this.canBuild = opts.canBuild ?? true
  }

  get state(): UpdateRunState {
    return this.run
  }

  get building(): boolean {
    return this.inFlight
  }

  onCheck(check: UpdateCheck): void {
    if (!this.canBuild) return
    if (check.status === 'behind' && check.sha) this.lastBehindSha = check.sha
    // A build staged outside this runner (setup run by hand) applies at quit just the same.
    if (this.run.readySha === undefined) {
      const staged = this.deps.readReady()
      if (staged) this.set({ phase: 'ready', log: '', readySha: staged.sha })
    }
    const go = shouldAutoBuild({
      check,
      building: this.inFlight,
      readySha: this.run.readySha ?? null,
      lastFailedSha: this.lastFailedSha,
      rejectedSha: this.rejectedSha
    })
    if (go) void this.build(this.lastBehindSha)
    else if (this.run.phase === 'blocked' && !this.inFlight) void this.regate(check)
  }

  /**
   * A pause clears once its cause does, whatever the check found: `current` leaves nothing to build,
   * and otherwise the gate is evaluated again. Without this a pause outlives a clean tree for as long
   * as checks fail or find nothing new.
   */
  private async regate(check: UpdateCheck): Promise<void> {
    if (check.status === 'current') {
      this.set({ phase: 'idle', log: '' })
      return
    }
    if (this.regating) return
    this.regating = true
    let gate: Awaited<ReturnType<RunnerDeps['preflight']>>
    try {
      gate = await this.deps.preflight()
    } catch {
      gate = { ok: false, reason: 'clone-unavailable' }
    } finally {
      this.regating = false
    }
    if (this.run.phase !== 'blocked' || this.inFlight) return
    if (gate.ok) this.set({ phase: 'idle', log: '' })
    else if (gate.reason !== this.run.reason) this.set({ phase: 'blocked', reason: gate.reason, log: '' })
  }

  /** Try again: builds the latest known commit even when an automatic build was suppressed. */
  async retry(): Promise<void> {
    if (!this.canBuild || this.inFlight) return
    // Asking again lifts the suppression for good, so a retry that can't start yet isn't undone by it.
    this.lastFailedSha = null
    void this.build(this.lastBehindSha)
  }

  /**
   * Relaunch now. `main` is checked first, and when that starts a newer build, or one is already
   * running, the relaunch waits for it to end, so it applies the newest stage. A build that fails or
   * can't start leaves the older stage in READY, and the relaunch applies that one.
   */
  async relaunchWhenCurrent(): Promise<void> {
    if (this.relaunchStep !== 'none') return
    this.relaunchStep = 'checking'
    this.set(this.run)
    try {
      await this.deps.checkNow()
    } catch {
      /* a failed check starts no build, so the relaunch goes ahead */
    }
    if (this.relaunchStep === 'checking') this.relaunchStep = 'waiting'
    this.relaunchIfSettled()
  }

  private relaunchIfSettled(): void {
    if (this.relaunchStep !== 'waiting' || this.inFlight) return
    this.relaunchStep = 'sent'
    this.deps.relaunch()
  }

  /**
   * Stop an in-flight build. The child leads its own process group, so the whole tree goes. Only a quit
   * kills a build, and the quit already decided whether to relaunch, so a queued relaunch is dropped.
   */
  kill(): void {
    this.relaunchStep = 'none'
    if (this.pid === null) return
    try {
      process.kill(-this.pid, 'SIGTERM')
    } catch {
      /* already exited */
    }
  }

  private set(next: UpdateRunState): void {
    this.run = this.relaunchStep === 'none' ? next : { ...next, relaunchQueued: true }
    this.deps.publish(this.run)
  }

  private async build(sha: string | null): Promise<void> {
    try {
      await this.runBuild(sha)
    } finally {
      this.relaunchIfSettled()
    }
  }

  private async runBuild(sha: string | null): Promise<void> {
    this.inFlight = true
    // Anything already staged (ready, or a swap that failed) keeps showing while a newer build runs.
    const restage = this.run.readySha !== undefined
    let gate: Awaited<ReturnType<RunnerDeps['preflight']>>
    try {
      gate = await this.deps.preflight()
    } catch {
      gate = { ok: false, reason: 'clone-unavailable' }
    }
    if (!gate.ok) {
      this.inFlight = false
      if (!restage) this.set({ phase: 'blocked', reason: gate.reason, log: '' })
      return
    }

    let exited: Promise<{ code: number | null; signal: string | null }>
    try {
      const child = this.deps.start()
      this.pid = child.pid
      exited = child.exited
    } catch {
      exited = Promise.resolve({ code: 30, signal: null })
    }
    this.deps.pauseChecks(true)
    if (!restage) this.set({ phase: 'building', log: '' })
    const { code, signal } = await exited
    this.pid = null
    this.inFlight = false

    const result = classifyRunExit(code, signal)
    if (result.phase === 'ready') {
      const ready = this.deps.readReady()
      const readySha = ready?.sha ?? sha ?? undefined
      // `main` may have moved while this built, so check at once rather than a full interval later.
      // Only after a stage with a known commit, because a check that finds the same commit again
      // must not start the same build again.
      this.deps.pauseChecks(false, readySha !== undefined)
      this.set({ phase: 'ready', log: '', readySha })
      if (ready) this.deps.removeSlotsExcept(ready.dir)
      return
    }
    this.deps.pauseChecks(false)
    if (result.suppress && sha) this.lastFailedSha = sha
    // A failed rebuild keeps the staged update, which still applies at quit, so it shows no failure.
    if (restage) return
    if (result.phase === 'failed') {
      const log = await this.deps.readLogTail()
      this.set({ phase: 'failed', reason: result.reason, log })
      return
    }
    this.set({ phase: result.phase, reason: result.reason, log: '' })
  }
}
