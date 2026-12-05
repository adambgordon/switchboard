import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UpdateRunner, type RunnerDeps } from '../src/main/updateRunner'
import type { Ready } from '../src/main/install-core'
import type { UpdateRunState } from '../src/shared/types'

const C = 'cccccccccccccccccccccccccccccccccccccccc'
const D = 'dddddddddddddddddddddddddddddddddddddddd'
const E = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
const flush = () => vi.advanceTimersByTimeAsync(0)
const behind = (sha: string) => ({ status: 'behind' as const, sha })
const ready = (sha: string): Ready => ({ sha, version: '1.0.0', dir: `next-${sha}` })

type Gate = Awaited<ReturnType<RunnerDeps['preflight']>>

function harness(initial: UpdateRunState = { phase: 'idle', log: '' }, opts: { rejectedSha?: string; canBuild?: boolean } = {}) {
  const builds: Array<{ exit: (code: number | null, signal?: string | null) => Promise<void> }> = []
  const paused: Array<'pause' | 'resume' | 'resume now'> = []
  const removed: string[] = []
  const published: UpdateRunState[] = []
  let gate: Gate = { ok: true }
  let preflight: () => Promise<Gate> = async () => gate
  let staged: Ready | null = null
  let relaunches = 0
  const forces: boolean[] = []
  let checksStopped = 0
  let checkNow: () => Promise<unknown> = async () => {}
  const deps: RunnerDeps = {
    preflight: () => preflight(),
    start: () => {
      let resolve: (v: { code: number | null; signal: string | null }) => void = () => {}
      const exited = new Promise<{ code: number | null; signal: string | null }>((r) => (resolve = r))
      builds.push({
        exit: async (code, signal = null) => {
          resolve({ code, signal })
          await flush()
        }
      })
      return { pid: 4200 + builds.length, exited }
    },
    readReady: () => staged,
    removeSlotsExcept: (dir) => removed.push(dir),
    readLogTail: async () => 'npm ERR! build failed\n',
    pauseChecks: (p, dueNow) => paused.push(p ? 'pause' : dueNow ? 'resume now' : 'resume'),
    check: (force) => {
      forces.push(force)
      return checkNow()
    },
    stopChecks: () => checksStopped++,
    relaunch: () => relaunches++,
    publish: (s) => published.push(s)
  }
  const runner = new UpdateRunner(deps, initial, opts)
  return {
    runner,
    builds,
    paused,
    removed,
    published,
    setGate: (g: Gate) => (gate = g),
    setPreflight: (fn: () => Promise<Gate>) => (preflight = fn),
    stage: (r: Ready | null) => (staged = r),
    relaunches: () => relaunches,
    forces,
    checksStopped: () => checksStopped,
    onCheckNow: (fn: () => Promise<unknown>) => (checkNow = fn),
    check: async (sha: string) => {
      runner.onCheck(behind(sha))
      await flush()
    }
  }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('UpdateRunner', () => {
  it('starts one build on behind, shows building, and pauses checks', async () => {
    const h = harness()
    await h.check(D)
    expect(h.builds).toHaveLength(1)
    expect(h.runner.state).toEqual({ phase: 'building', log: '' })
    expect(h.runner.building).toBe(true)
    expect(h.paused).toEqual(['pause'])
  })

  it('does not start a second build while one is in flight', async () => {
    const h = harness()
    await h.check(D)
    await h.check(E)
    expect(h.builds).toHaveLength(1)
  })

  it('a successful stage becomes ready, checks again at once, and removes superseded slots', async () => {
    const h = harness()
    await h.check(D)
    h.stage(ready(D))
    await h.builds[0].exit(0)
    expect(h.runner.state).toEqual({ phase: 'ready', log: '', readySha: D })
    expect(h.paused).toEqual(['pause', 'resume now'])
    expect(h.removed).toEqual([`next-${D}`])
    expect(h.runner.building).toBe(false)
    // The finished build's process group id may belong to something else by now.
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true)
    h.runner.kill()
    expect(kill).not.toHaveBeenCalled()
  })

  it('a failed build or rebuild resumes checks a full interval later', async () => {
    const first = harness()
    await first.check(D)
    await first.builds[0].exit(20)
    expect(first.paused).toEqual(['pause', 'resume'])

    const rebuild = harness({ phase: 'ready', log: '', readySha: C })
    await rebuild.check(D)
    await rebuild.builds[0].exit(20)
    expect(rebuild.paused).toEqual(['pause', 'resume'])
  })

  it('a stage whose commit is unknown resumes checks a full interval later', async () => {
    const h = harness()
    await h.runner.retry()
    await flush()
    await h.builds[0].exit(0)
    expect(h.runner.state).toEqual({ phase: 'ready', log: '' })
    expect(h.paused).toEqual(['pause', 'resume'])
  })

  it('a stale check of the commit a stage started from does not rebuild, but a newer one does', async () => {
    const h = harness()
    await h.check(D)
    // The build's own fetch found a newer main than the check that started it.
    h.stage(ready(E))
    await h.builds[0].exit(0)
    expect(h.runner.state).toEqual({ phase: 'ready', log: '', readySha: E })
    await h.check(D)
    expect(h.builds).toHaveLength(1)
    await h.check(C)
    expect(h.builds).toHaveLength(2)
  })

  it('once a quit begins, checks stop, and neither a check nor Try again starts a build', async () => {
    const h = harness({ phase: 'ready', log: '', readySha: C })
    h.runner.beginQuit()
    expect(h.checksStopped()).toBe(1)
    await h.check(D)
    await h.runner.retry()
    await flush()
    expect(h.builds).toHaveLength(0)
  })

  it('while ready, rebuilds only a commit newer than the staged one, and stays ready during it', async () => {
    const h = harness({ phase: 'ready', log: '', readySha: C })
    await h.check(C)
    expect(h.builds).toHaveLength(0)
    await h.check(D)
    expect(h.builds).toHaveLength(1)
    expect(h.runner.state).toEqual({ phase: 'ready', log: '', readySha: C })
    expect(h.published).toEqual([])
  })

  it('a denied swap stays visible through a newer commit that is paused or fails to build', async () => {
    const denied: UpdateRunState = { phase: 'failed', reason: 'swap-denied', log: '', readySha: C }
    const h = harness(denied)
    h.stage(ready(C))
    h.setGate({ ok: false, reason: 'dirty' })
    await h.check(D)
    expect(h.runner.state).toEqual(denied)
    h.setGate({ ok: true })
    await h.check(E)
    expect(h.runner.state).toEqual(denied)
    await h.builds[0].exit(30)
    expect(h.runner.state).toEqual(denied)
    expect(h.published).toEqual([])
  })

  it('adopts an update staged outside the runner instead of rebuilding it or prescribing setup', async () => {
    const h = harness({ phase: 'blocked', reason: 'no-clone', log: '' })
    h.setGate({ ok: false, reason: 'no-clone' })
    h.stage(ready(D))
    await h.check(D)
    expect(h.runner.state).toEqual({ phase: 'ready', log: '', readySha: D })
    expect(h.builds).toHaveLength(0)
    await h.check(E)
    expect(h.runner.state).toEqual({ phase: 'ready', log: '', readySha: D })
  })

  it('a successful rebuild moves readySha to the new commit', async () => {
    const h = harness({ phase: 'ready', log: '', readySha: C })
    await h.check(D)
    h.stage(ready(D))
    await h.builds[0].exit(0)
    expect(h.runner.state).toEqual({ phase: 'ready', log: '', readySha: D })
  })

  it('a failed rebuild stays ready with the old commit and is not retried for that commit', async () => {
    const h = harness({ phase: 'ready', log: '', readySha: C })
    await h.check(D)
    await h.builds[0].exit(30)
    expect(h.runner.state).toEqual({ phase: 'ready', log: '', readySha: C })
    await h.check(D)
    expect(h.builds).toHaveLength(1)
    await h.check(E)
    expect(h.builds).toHaveLength(2)
  })

  it('a build failure shows the log and suppresses that commit until main moves or Try again', async () => {
    const h = harness()
    await h.check(D)
    await h.builds[0].exit(30)
    expect(h.runner.state).toEqual({ phase: 'failed', reason: 'build', log: 'npm ERR! build failed\n' })
    await h.check(D)
    expect(h.builds).toHaveLength(1)
    await h.check(E)
    expect(h.builds).toHaveLength(2)
    await h.builds[1].exit(30)
    await h.runner.retry()
    await flush()
    expect(h.builds).toHaveLength(3)
  })

  it('Try again lifts the suppression even when the clone is paused at the time', async () => {
    const h = harness()
    await h.check(D)
    await h.builds[0].exit(30)
    h.setGate({ ok: false, reason: 'dirty' })
    await h.runner.retry()
    await flush()
    expect(h.runner.state).toMatchObject({ phase: 'blocked', reason: 'dirty' })
    h.setGate({ ok: true })
    await h.check(D)
    expect(h.builds).toHaveLength(2)
  })

  it('two Try again clicks before the clone check answers start one build', async () => {
    const h = harness()
    await h.check(D)
    await h.builds[0].exit(30)
    void h.runner.retry()
    void h.runner.retry()
    await flush()
    expect(h.builds).toHaveLength(2)
  })

  it('a network failure retries the same commit at the next check', async () => {
    const h = harness()
    await h.check(D)
    await h.builds[0].exit(20)
    expect(h.runner.state).toMatchObject({ phase: 'failed', reason: 'network' })
    await h.check(D)
    expect(h.builds).toHaveLength(2)
  })

  it('a runner that cannot build ignores checks and Try again', async () => {
    const h = harness({ phase: 'idle', log: '' }, { canBuild: false })
    h.stage(ready(C))
    await h.check(D)
    await h.runner.retry()
    await flush()
    expect(h.builds).toHaveLength(0)
    expect(h.published).toEqual([])
  })

  it('a fast-forward blocked by the clone is not retried automatically, but Try again builds', async () => {
    const h = harness()
    await h.check(D)
    await h.builds[0].exit(23)
    expect(h.runner.state).toMatchObject({ phase: 'failed', reason: 'merge-blocked' })
    await h.check(D)
    expect(h.builds).toHaveLength(1)
    await h.runner.retry()
    await flush()
    expect(h.builds).toHaveLength(2)
  })

  it('a divergence is not retried automatically, a held index lock is', async () => {
    const diverged = harness()
    await diverged.check(D)
    await diverged.builds[0].exit(21)
    expect(diverged.runner.state).toMatchObject({ phase: 'failed', reason: 'diverged' })
    await diverged.check(D)
    expect(diverged.builds).toHaveLength(1)

    const busy = harness()
    await busy.check(D)
    await busy.builds[0].exit(22)
    expect(busy.runner.state).toMatchObject({ phase: 'failed', reason: 'git-busy' })
    await busy.check(D)
    expect(busy.builds).toHaveLength(2)

    const whileReady = harness({ phase: 'ready', log: '', readySha: C })
    await whileReady.check(D)
    await whileReady.builds[0].exit(22)
    expect(whileReady.runner.state).toEqual({ phase: 'ready', log: '', readySha: C })
  })

  it('a dirty clone blocks without building, and a later clean check builds', async () => {
    const h = harness()
    h.setGate({ ok: false, reason: 'dirty' })
    await h.check(D)
    expect(h.builds).toHaveLength(0)
    expect(h.runner.state).toEqual({ phase: 'blocked', reason: 'dirty', log: '' })
    h.setGate({ ok: true })
    await h.check(D)
    expect(h.builds).toHaveLength(1)
  })

  it('a pause clears on a later unknown check once the gate is ok, without building', async () => {
    const h = harness()
    h.setGate({ ok: false, reason: 'dirty' })
    await h.check(D)
    h.setGate({ ok: true })
    h.runner.onCheck({ status: 'unknown', reason: 'offline' })
    await flush()
    expect(h.runner.state).toEqual({ phase: 'idle', log: '' })
    expect(h.builds).toHaveLength(0)
  })

  it('a pause stays while the gate still fails, and a current check clears it regardless', async () => {
    const h = harness()
    h.setGate({ ok: false, reason: 'dirty' })
    await h.check(D)
    h.runner.onCheck({ status: 'unknown', reason: 'offline' })
    await flush()
    expect(h.runner.state).toEqual({ phase: 'blocked', reason: 'dirty', log: '' })
    h.runner.onCheck({ status: 'current' })
    await flush()
    expect(h.runner.state).toEqual({ phase: 'idle', log: '' })
    expect(h.builds).toHaveLength(0)
  })

  it('kill() signals the whole process group, and a killed rebuild leaves the staged update ready', async () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true)
    const h = harness({ phase: 'ready', log: '', readySha: C })
    await h.check(D)
    h.runner.kill()
    expect(kill).toHaveBeenCalledWith(-4201, 'SIGTERM')
    await h.builds[0].exit(null, 'SIGTERM')
    expect(h.runner.state).toEqual({ phase: 'ready', log: '', readySha: C })
  })

  it('a killed first build returns to idle', async () => {
    vi.spyOn(process, 'kill').mockImplementation(() => true)
    const h = harness()
    await h.check(D)
    h.runner.kill()
    await h.builds[0].exit(null, 'SIGTERM')
    expect(h.runner.state).toEqual({ phase: 'idle', log: '' })
  })

  describe('Relaunch now', () => {
    const readyC: UpdateRunState = { phase: 'ready', log: '', readySha: C }

    it('relaunches at once when the check finds nothing newer', async () => {
      const h = harness(readyC)
      h.onCheckNow(async () => h.runner.onCheck(behind(C)))
      await h.runner.relaunchWhenCurrent()
      expect(h.forces).toEqual([true])
      expect(h.builds).toHaveLength(0)
      expect(h.relaunches()).toBe(1)
    })

    it('shows the queued relaunch before the check answers', async () => {
      const h = harness(readyC)
      let answer: () => void = () => {}
      h.onCheckNow(() => new Promise<void>((r) => (answer = r)))
      const done = h.runner.relaunchWhenCurrent()
      expect(h.published).toEqual([{ ...readyC, relaunchQueued: true }])
      expect(h.relaunches()).toBe(0)
      answer()
      await done
      expect(h.relaunches()).toBe(1)
    })

    it('waits for a newer build the check starts, then relaunches into it', async () => {
      const h = harness(readyC)
      h.onCheckNow(async () => h.runner.onCheck(behind(D)))
      await h.runner.relaunchWhenCurrent()
      await flush()
      expect(h.builds).toHaveLength(1)
      expect(h.relaunches()).toBe(0)
      expect(h.runner.state).toEqual({ ...readyC, relaunchQueued: true })
      h.stage(ready(D))
      await h.builds[0].exit(0)
      expect(h.runner.state).toEqual({ phase: 'ready', log: '', readySha: D, relaunchQueued: true })
      expect(h.relaunches()).toBe(1)
    })

    it('relaunches into the older stage when the newer build fails', async () => {
      const h = harness(readyC)
      h.onCheckNow(async () => h.runner.onCheck(behind(D)))
      await h.runner.relaunchWhenCurrent()
      await flush()
      await h.builds[0].exit(30)
      expect(h.runner.state).toEqual({ ...readyC, relaunchQueued: true })
      expect(h.relaunches()).toBe(1)
    })

    it('relaunches into the older stage when the clone refuses the newer build', async () => {
      const h = harness(readyC)
      h.setGate({ ok: false, reason: 'dirty' })
      h.onCheckNow(async () => h.runner.onCheck(behind(D)))
      await h.runner.relaunchWhenCurrent()
      await flush()
      expect(h.builds).toHaveLength(0)
      expect(h.relaunches()).toBe(1)
    })

    it('relaunches when the check itself fails', async () => {
      const h = harness(readyC)
      h.onCheckNow(async () => {
        throw new Error('offline')
      })
      await h.runner.relaunchWhenCurrent()
      expect(h.relaunches()).toBe(1)
    })

    it('waits for a build that was already running', async () => {
      const h = harness(readyC)
      await h.check(D)
      await h.runner.relaunchWhenCurrent()
      expect(h.relaunches()).toBe(0)
      h.stage(ready(D))
      await h.builds[0].exit(0)
      expect(h.relaunches()).toBe(1)
    })

    it('relaunches once when a build ends while the check is still answering', async () => {
      const h = harness(readyC)
      let relaunchesDuringCheck = -1
      h.onCheckNow(async () => {
        h.runner.onCheck(behind(D))
        await flush()
        await h.builds[0].exit(30)
        relaunchesDuringCheck = h.relaunches()
      })
      await h.runner.relaunchWhenCurrent()
      await flush()
      expect(relaunchesDuringCheck).toBe(0)
      expect(h.relaunches()).toBe(1)
    })

    it('a second click, while queued or after the relaunch is sent, does not relaunch twice', async () => {
      const h = harness(readyC)
      let checks = 0
      h.onCheckNow(async () => {
        checks++
        h.runner.onCheck(behind(C))
      })
      await Promise.all([h.runner.relaunchWhenCurrent(), h.runner.relaunchWhenCurrent()])
      await h.runner.relaunchWhenCurrent()
      expect(checks).toBe(1)
      expect(h.relaunches()).toBe(1)
    })

    it('a request after a quit has begun neither builds nor relaunches', async () => {
      const h = harness(readyC)
      h.onCheckNow(async () => h.runner.onCheck(behind(D)))
      h.runner.beginQuit()
      await h.runner.relaunchWhenCurrent()
      await flush()
      expect(h.builds).toHaveLength(0)
      expect(h.relaunches()).toBe(0)
    })

    it('a build that stages after a quit has begun does not relaunch', async () => {
      const h = harness(readyC)
      await h.check(D)
      await h.runner.relaunchWhenCurrent()
      h.runner.beginQuit()
      h.stage(ready(D))
      await h.builds[0].exit(0)
      expect(h.relaunches()).toBe(0)
    })

    it('a check that answers after a quit has begun does not relaunch', async () => {
      const h = harness(readyC)
      let answer: () => void = () => {}
      h.onCheckNow(() => new Promise<void>((r) => (answer = r)))
      const done = h.runner.relaunchWhenCurrent()
      h.runner.beginQuit()
      answer()
      await done
      expect(h.relaunches()).toBe(0)
    })

    it('a preflight that finishes after a quit has begun starts no build', async () => {
      const h = harness(readyC)
      let pass: () => void = () => {}
      h.setPreflight(() => new Promise((r) => (pass = () => r({ ok: true }))))
      h.onCheckNow(async () => h.runner.onCheck(behind(D)))
      const done = h.runner.relaunchWhenCurrent()
      await flush()
      h.runner.beginQuit()
      pass()
      await done
      await flush()
      expect(h.builds).toHaveLength(0)
      expect(h.runner.building).toBe(false)
      expect(h.relaunches()).toBe(0)
    })
  })

  it('does not auto-build a commit a rollback rejected', async () => {
    const h = harness({ phase: 'failed', reason: 'rolled-back', log: '' }, { rejectedSha: D })
    await h.check(D)
    expect(h.builds).toHaveLength(0)
    await h.check(E)
    expect(h.builds).toHaveLength(1)
  })
})
