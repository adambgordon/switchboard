import { EventEmitter } from 'node:events'
import { expect, it, vi } from 'vitest'
import { beforeQuit } from '../src/main/quit'

it('allows an ordinary quit synchronously without issuing a second quit', () => {
  const withdraw = vi.fn(() => undefined)
  const teardown = vi.fn()
  const quit = vi.fn()
  const event = { preventDefault: vi.fn() }
  const handle = beforeQuit(withdraw, teardown, quit)
  handle(event)
  expect(teardown).toHaveBeenCalledOnce()
  handle(event)
  expect(withdraw).toHaveBeenCalledOnce()
  expect(teardown).toHaveBeenCalledOnce()
  expect(event.preventDefault).not.toHaveBeenCalled()
  expect(quit).not.toHaveBeenCalled()
})

it.each([false, true])('keeps the app live during a withdrawal and tears down on the resumed quit (failure: %s)', async fail => {
  let finish!: () => void
  const pending = new Promise<void>((resolve, reject) => { finish = fail ? () => reject(Error('unavailable')) : resolve })
  const withdraw = vi.fn(() => pending)
  const teardown = vi.fn()
  const repeated = { preventDefault: vi.fn() }
  const resumed = { preventDefault: vi.fn() }
  const quit = vi.fn()
  const handle = beforeQuit(withdraw, teardown, quit)
  handle(repeated)
  handle(repeated)
  expect(repeated.preventDefault).toHaveBeenCalledTimes(2)
  expect(withdraw).toHaveBeenCalledOnce()
  expect(teardown).not.toHaveBeenCalled()
  expect(quit).not.toHaveBeenCalled()
  finish()
  await pending.catch(() => {})
  expect(quit).toHaveBeenCalledOnce()
  expect(teardown).not.toHaveBeenCalled()
  handle(resumed)
  expect(teardown).toHaveBeenCalledOnce()
  handle(resumed)
  expect(teardown).toHaveBeenCalledOnce()
  expect(withdraw).toHaveBeenCalledOnce()
  expect(resumed.preventDefault).not.toHaveBeenCalled()
})

it('continues to normal teardown if a withdrawal cannot start', () => {
  const teardown = vi.fn()
  const quit = vi.fn()
  const preventDefault = vi.fn()
  beforeQuit(() => { throw Error('unavailable') }, teardown, quit)({ preventDefault })
  expect(teardown).toHaveBeenCalledOnce()
  expect(quit).not.toHaveBeenCalled()
  expect(preventDefault).not.toHaveBeenCalled()
})

it('wires workspace persistence and IPC teardown to the quit that proceeds to window closure', async () => {
  const events = new EventEmitter()
  const calls: string[] = []
  let workspace = 'initial'
  let acknowledge!: () => void
  const withdrawal = new Promise<void>(resolve => { acknowledge = resolve })
  const first = { preventDefault: vi.fn() }
  const resumed = { preventDefault: vi.fn() }
  vi.doMock('electron', () => ({
    app: {
      on: events.on.bind(events),
      setName: () => {},
      whenReady: () => new Promise<void>(() => {}),
      quit: () => events.emit('before-quit', resumed)
    }
  }))
  vi.doMock('../src/main/ipc', () => ({
    stopNotifications: (graceMs: number) => {
      calls.push('withdraw')
      if (graceMs <= 0) return
      return withdrawal
    },
    flushTabWorkspace: () => calls.push('save ' + workspace),
    flushMetaStore: () => calls.push('save metadata'),
    disposeIpc: () => calls.push('dispose IPC'),
    killUpdateBuild: () => {},
    beginUpdateQuit: () => calls.push('begin update quit')
  }))
  vi.doMock('../src/main/selfInstall', () => ({
    earlyLaunch: () => 'continue',
    applyStagedAtQuit: () => calls.push('apply update')
  }))
  try {
    await import('../src/main/index')
    events.emit('before-quit', first)
    expect(first.preventDefault).toHaveBeenCalledOnce()
    // Updates stop acting before the withdrawal can hold the quit.
    expect(calls).toEqual(['begin update quit', 'withdraw'])
    workspace = 'last tab change'
    acknowledge()
    await withdrawal
    expect(resumed.preventDefault).not.toHaveBeenCalled()
    expect(calls).toEqual([
      'begin update quit', 'withdraw', 'begin update quit', 'save last tab change', 'save metadata', 'dispose IPC'
    ])
    events.emit('will-quit')
    expect(calls.at(-1)).toBe('apply update')
  } finally {
    vi.doUnmock('electron')
    vi.doUnmock('../src/main/ipc')
    vi.doUnmock('../src/main/selfInstall')
    vi.resetModules()
  }
})
