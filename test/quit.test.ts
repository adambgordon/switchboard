import { expect, it, vi } from 'vitest'
import { beforeQuit } from '../src/main/quit'

it('allows an ordinary quit synchronously without issuing a second quit', () => {
  const prepare = vi.fn(() => undefined)
  const quit = vi.fn()
  const event = { preventDefault: vi.fn() }
  beforeQuit(prepare, quit)(event)
  expect(prepare).toHaveBeenCalledOnce()
  expect(event.preventDefault).not.toHaveBeenCalled()
  expect(quit).not.toHaveBeenCalled()
})

it.each([false, true])('holds repeated quits during cleanup and lets the resumed quit through once (failure: %s)', async fail => {
  let finish!: () => void
  const pending = new Promise<void>((resolve, reject) => { finish = fail ? () => reject(Error('unavailable')) : resolve })
  const prepare = vi.fn(() => pending)
  const repeated = { preventDefault: vi.fn() }
  const resumed = { preventDefault: vi.fn() }
  const quit = vi.fn(() => handle(resumed))
  const handle = beforeQuit(prepare, quit)
  handle(repeated)
  handle(repeated)
  expect(repeated.preventDefault).toHaveBeenCalledTimes(2)
  expect(prepare).toHaveBeenCalledOnce()
  expect(quit).not.toHaveBeenCalled()
  finish()
  await pending.catch(() => {})
  expect(quit).toHaveBeenCalledOnce()
  expect(prepare).toHaveBeenCalledOnce()
  expect(resumed.preventDefault).not.toHaveBeenCalled()
})
