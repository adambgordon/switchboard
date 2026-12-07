import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DesktopNotifications } from '../src/main/desktopNotifications'
import { NotificationTracker } from '../src/main/notificationTracker'
import { extractCodexMetaFromText } from '../src/main/sessions/codexParser'
import { extractTurnState } from '../src/main/sessions/parser'
import { notificationDestination, notificationLiveSessions } from '../src/main/notificationLive'
import type { SenderRequest } from '../src/main/notificationSender'
import type { NotificationPermission } from '../src/shared/notifications'
import type { ConversationMeta, PtySession } from '../src/shared/types'

const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve))
const noop = (): void => {}
let dir: string
let file: string
// Notifications are on for a first run. Most suites exercise opting in, so they start from a saved
// opt-out; the first-run suite removes it.
const OPTED_OUT = { needsInput: false, turnFinished: false, detail: 'title' }
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'notification-test-'))
  file = join(dir, 'settings.json')
  writeFileSync(file, JSON.stringify({ version: 1, preferences: OPTED_OUT, delivered: [], remove: [] }))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function pendingPermission() {
  let resolve!: (permission: NotificationPermission) => void
  let reject!: (error: Error) => void
  const promise = new Promise<NotificationPermission>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function desktop(send?: (request: SenderRequest) => Promise<NotificationPermission>) {
  const requests: SenderRequest[] = []
  const changed = vi.fn()
  const service = new DesktopNotifications(file, async (request, handoff) => {
    handoff?.take()
    requests.push(request)
    return send ? send(request) : 'authorized'
  }, changed, noop)
  const posts = () => requests.filter((r): r is Extract<SenderRequest, { op: 'post' }> => r.op === 'post')
  return { service, requests, posts, changed }
}

function trackerFor(service: DesktopNotifications, owns: () => boolean | Promise<boolean> = () => true) {
  return new NotificationTracker({
    owns,
    post: (id, kind, title, body, evidence) => service.post(id, kind, title, body, evidence),
    matchedQuestion: (id, event) => service.matchedQuestion(id, event),
    clear: id => service.clear([id]), preview: async () => null
  })
}

describe('desktop notification delivery', () => {
  it('leaves the native sender untouched until opt-in and shares concurrent permission checks', async () => {
    const saved = readFileSync(file, 'utf8')
    const { service, requests } = desktop()
    expect((await service.settings()).preferences).toEqual(OPTED_OUT)
    await service.test()
    await service.update({ turnFinished: 'true', detail: 'anything' })
    await service.requestAccess()
    expect(requests).toEqual([])
    expect(readFileSync(file, 'utf8')).toBe(saved)
    await service.update({ needsInput: true })
    await service.update({ turnFinished: true })
    await Promise.all([service.settings(), service.settings()])
    expect(requests).toEqual([{ op: 'authorize' }, { op: 'status' }])
  })

  it('leaves the previous preference in force and reports an unsaved opt-in', async () => {
    const { service, requests, changed } = desktop()
    const accepted = (await service.update({ detail: 'generic' })).preferences
    mkdirSync(file + '.tmp')
    const result = await service.update({ needsInput: true, detail: 'preview' })
    expect(result.preferences).toEqual(accepted)
    expect(result.error).toMatch(/save/)
    expect((await service.settings(true)).error).toMatch(/save/)
    rmSync(file + '.tmp', { recursive: true })
    const recovered = await service.settings(true)
    expect(recovered.error).toBeNull()
    expect(recovered.preferences).toEqual(accepted)
    expect(changed).toHaveBeenLastCalledWith(recovered)
    expect(JSON.parse(readFileSync(file, 'utf8')).preferences).toEqual(accepted)
    expect(requests).toEqual([])
  })

  it.each(['check', 'edit'])('keeps a rejected opt-out visible through a successful withdrawal until an explicit %s', async (recovery) => {
    const { service, posts, requests, changed } = desktop(async request => {
      // Only the preference write fails. The cleanup that follows it can write to disk.
      if (request.op === 'remove') rmSync(file + '.tmp', { recursive: true })
      return 'authorized'
    })
    const accepted = (await service.update({ needsInput: true, detail: 'preview' })).preferences
    service.post('one', 'needs-input', 'Question', 'Current preview')
    await settle()
    mkdirSync(file + '.tmp')
    changed.mockClear()
    const rejected = await service.update({ needsInput: false })
    expect(requests.at(-1)).toEqual({ op: 'remove', ids: [posts()[0].id] })
    expect(rejected.preferences).toEqual(accepted)
    expect(rejected.error).toMatch(/couldn’t save.*change/i)
    expect((await service.settings()).error).toBe(rejected.error)
    expect((await service.update({ needsInput: true })).error).toBe(rejected.error)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ preferences: accepted, delivered: [], remove: [] })
    expect(changed.mock.calls.map(([state]) => state.error)).toEqual([rejected.error])
    const next = recovery === 'edit'
      ? await service.update({ detail: 'generic' })
      : await service.settings(true)
    expect(next.error).toBeNull()
    expect(next.preferences).toEqual({ ...accepted, detail: recovery === 'edit' ? 'generic' : 'preview' })
  })

  it('clears a delivery-only storage error on the next successful delivery write', async () => {
    const { service } = desktop()
    await service.update({ needsInput: true })
    mkdirSync(file + '.tmp')
    service.post('one', 'needs-input', 'Question', '')
    expect(service.state.error).toMatch(/save.*delivery state/i)
    rmSync(file + '.tmp', { recursive: true })
    service.post('two', 'needs-input', 'Question', '')
    await settle()
    expect(service.state.error).toBeNull()
  })

  it('keeps an outstanding withdrawal error after a rejected edit recovers', async () => {
    const { service, changed } = desktop(async request => {
      if (request.op === 'remove') throw new Error('Sender unavailable')
      return 'authorized'
    })
    await service.update({ turnFinished: true })
    service.post('one', 'turn-finished', 'Finished', '')
    await settle()
    mkdirSync(file + '.tmp')
    expect((await service.update({ turnFinished: false })).error).toMatch(/save.*change/i)
    rmSync(file + '.tmp', { recursive: true })
    changed.mockClear()
    const recovered = await service.settings(true)
    expect(recovered.preferences.turnFinished).toBe(true)
    expect(recovered.error).toMatch(/clear a banner/)
    expect(changed.mock.calls.map(([state]) => state.error)).toEqual([recovered.error])
  })

  it('gives another window the saved choices while a pending preview can still be withdrawn', async () => {
    let connect!: () => void
    const connecting = new Promise<void>(resolve => { connect = resolve })
    const received: string[] = []
    const service = new DesktopNotifications(file, async (op, handoff) => {
      if (op.op === 'post') {
        await connecting
        if (handoff!.take()) received.push(op.body)
      }
      return 'authorized'
    }, noop, noop)
    await service.update({ needsInput: true, detail: 'preview' })
    service.post('one', 'needs-input', 'Question', 'private excerpt')
    await settle()
    const initial = vi.fn()
    const checked = vi.fn()
    const requests: Promise<unknown>[] = [service.settings().then(initial), service.settings(true).then(checked)]
    try {
      await settle()
      expect(initial).toHaveBeenCalledWith(expect.objectContaining({
        preferences: { needsInput: true, turnFinished: false, detail: 'preview' }
      }))
      expect(checked).not.toHaveBeenCalled()
      requests.push(service.update({ detail: 'generic' }), service.update({ needsInput: false }))
      const otherWindow = vi.fn()
      requests.push(service.settings().then(otherWindow))
      await settle()
      expect(otherWindow).toHaveBeenCalledWith(expect.objectContaining({
        preferences: { needsInput: false, turnFinished: false, detail: 'generic' }
      }))
      expect(checked).not.toHaveBeenCalled()
    } finally {
      connect()
      await Promise.all(requests)
    }
    expect(checked).toHaveBeenCalledWith(service.state)
    expect(received).toEqual([])
  })

  it('saves no banner text and consumes a surviving click exactly once across restarts', async () => {
    const first = desktop()
    await first.service.update({ turnFinished: true, detail: 'preview' })
    first.service.post('session-one', 'turn-finished', 'private title', 'secret reply')
    await settle()
    const { id } = first.posts()[0]
    expect(readFileSync(file, 'utf8')).not.toMatch(/private title|secret reply/)
    first.service.dispose()
    const second = desktop()
    expect(second.service.claim('arbitrary')).toBeNull()
    expect(second.service.claim(id)).toMatchObject({ sessionId: 'session-one', kind: 'turn-finished' })
    expect(second.service.claim(id)).toBeNull()
    await settle()
    expect(desktop().service.claim(id)).toBeNull()
    expect(second.requests).toEqual([{ op: 'remove', ids: [id] }])
  })

  it('drops superseded unsent text, saves replacements, and clears a restored preview on privacy change', async () => {
    const first = desktop()
    await first.service.update({ needsInput: true, turnFinished: true, detail: 'preview' })
    first.service.post('session', 'turn-finished', 'old', 'expired')
    first.service.post('session', 'needs-input', 'question', 'current')
    await settle()
    expect(first.posts().map(p => p.title)).toEqual(['question'])
    const id = first.posts()[0].id
    first.service.dispose()
    const second = desktop()
    await second.service.update({ detail: 'generic' })
    expect(second.service.claim(id)).toBeNull()
    expect(second.requests).toEqual([{ op: 'remove', ids: [id] }])
  })

  it('serializes a withdrawal after an already dispatched post, without dispatching stale queued posts', async () => {
    let finish!: (permission: NotificationPermission) => void
    const { service, requests, posts } = desktop(r => r.op === 'post'
      ? new Promise(resolve => { finish = resolve }) : Promise.resolve('authorized'))
    await service.update({ needsInput: true })
    service.post('one', 'needs-input', 'first', '')
    await settle()
    service.post('two', 'needs-input', 'second', '')
    const disabled = service.update({ needsInput: false })
    expect(requests.map(r => r.op)).toEqual(['authorize', 'post'])
    finish('authorized')
    await disabled
    expect(posts()).toHaveLength(1)
    expect(requests.at(-1)).toEqual({ op: 'remove', ids: [posts()[0].id] })
    expect(service.claim(posts()[0].id)).toBeNull()
  })

  it('recovers an uncertain withdrawal on next launch, including after opt-out', async () => {
    const first = desktop(async r => {
      if (r.op === 'remove') throw new Error('sender unavailable')
      return 'authorized'
    })
    await first.service.update({ needsInput: true })
    first.service.post('one', 'needs-input', 'question', '')
    await settle()
    const id = first.posts()[0].id
    expect((await first.service.update({ needsInput: false })).error).toMatch(/sender/)
    first.service.dispose()
    const second = desktop()
    await settle()
    expect(second.requests).toEqual([{ op: 'remove', ids: [id] }])
    expect(second.service.claim(id)).toBeNull()
  })

  it('quits immediately with no withdrawals and drops only the still-queued posts', async () => {
    let finish!: (permission: NotificationPermission) => void
    const { service, requests, posts } = desktop(r => r.op === 'status'
      ? new Promise(resolve => { finish = resolve }) : Promise.resolve('authorized'))
    await service.update({ needsInput: true })
    service.post('survives', 'needs-input', 'first', '')
    await settle()
    void service.settings()
    await settle()
    service.post('unsent', 'needs-input', 'second', '')
    expect(service.dispose(1500)).toBeUndefined()
    finish('authorized')
    await settle()
    expect(requests.map(r => r.op)).toEqual(['authorize', 'post', 'status'])
    expect(JSON.parse(readFileSync(file, 'utf8')).delivered).toEqual([expect.objectContaining({ sessionId: 'survives' })])
    const restored = desktop()
    expect(restored.service.claim(posts()[0].id)?.sessionId).toBe('survives')
    await settle()
    expect(restored.requests).toEqual([{ op: 'remove', ids: [posts()[0].id] }])
  })

  it('withdraws a committed privacy change at quit even while an unrelated status check stays blocked', async () => {
    let releaseStatus!: (permission: NotificationPermission) => void
    const { service, requests, posts } = desktop(r => r.op === 'status'
      ? new Promise(resolve => { releaseStatus = resolve }) : Promise.resolve('authorized'))
    await service.update({ needsInput: true, detail: 'preview' })
    service.post('delivered', 'needs-input', 'first', 'private')
    await settle()
    const id = posts()[0].id
    void service.settings()
    await settle()
    const edit = service.update({ detail: 'generic' })
    service.post('unrelated', 'needs-input', 'second', '')
    const quit = service.dispose(1500)
    expect(quit).toBeInstanceOf(Promise)
    expect(service.dispose(1500)).toBe(quit)
    try {
      await quit
      expect(requests).toEqual([{ op: 'authorize' }, { op: 'post', id, title: 'first', body: 'private' },
        { op: 'status' }, { op: 'remove', ids: [id] }])
      expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ preferences: { detail: 'generic' }, delivered: [], remove: [] })
    } finally {
      releaseStatus('authorized')
      await edit
    }
  })

  it('withdraws a handed-off post only after the outstanding post has finished', async () => {
    let respond!: (permission: NotificationPermission) => void
    const { service, posts, requests } = desktop(r => r.op === 'post'
      ? new Promise(resolve => { respond = resolve }) : Promise.resolve('authorized'))
    await service.update({ needsInput: true })
    service.post('one', 'needs-input', 'first', '')
    await settle()
    service.clear(['one'])
    const quit = service.dispose(1500)
    await settle()
    expect(requests.map(r => r.op)).toEqual(['authorize', 'post'])
    respond('authorized')
    await quit
    expect(requests.at(-1)).toEqual({ op: 'remove', ids: [posts()[0].id] })
    const restored = desktop()
    await settle()
    expect(restored.requests).toEqual([])
  })

  it.each(['live', 'quit'] as const)('withdraws a delivered preview before an unrelated post acknowledges (%s)', async mode => {
    const held = pendingPermission()
    const { service, posts, requests } = desktop(r => r.op === 'post' && r.title === 'B'
      ? held.promise : Promise.resolve('authorized'))
    await service.update({ needsInput: true, turnFinished: true, detail: 'preview' })
    service.post('A', 'needs-input', 'A', 'sensitive')
    service.post('B', 'turn-finished', 'B', '')
    await settle()
    const [a, b] = posts().map(p => p.id)
    const edit = service.update({ needsInput: false })
    const quit = mode === 'quit' ? service.dispose(1500) : undefined
    const ready = vi.fn()
    void Promise.all([edit, quit]).then(ready)
    try {
      await settle()
      expect(ready).toHaveBeenCalledOnce()
      expect(requests.filter(r => r.op === 'remove')).toEqual([{ op: 'remove', ids: [a] }])
      expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ remove: [], delivered: [{ id: b }] })
    } finally {
      held.resolve('authorized')
      await Promise.all([edit, quit])
    }
    await settle()
    expect(requests.map(r => r.op)).toEqual(['authorize', 'post', 'post', 'remove'])
    service.dispose()
    expect(desktop().service.claim(b)?.sessionId).toBe('B')
    await settle()
  })

  it('wakes a batch blocked on one posted ID, then retries only that ID after the quit deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const held = pendingPermission()
    try {
      const { service, posts, requests } = desktop(r => r.op === 'post' && r.title === 'B'
        ? held.promise : Promise.resolve('authorized'))
      await service.update({ needsInput: true, turnFinished: true })
      service.post('A', 'needs-input', 'A', '')
      service.post('C', 'needs-input', 'C', '')
      service.post('B', 'turn-finished', 'B', '')
      await settle()
      const [a, c, b] = posts().map(p => p.id)
      service.clear(['B'])
      await settle()
      expect(requests.filter(r => r.op === 'remove')).toEqual([])
      service.clear(['A', 'C'])
      await settle()
      expect(requests.filter(r => r.op === 'remove')).toEqual([{ op: 'remove', ids: [a, c] }])
      expect(JSON.parse(readFileSync(file, 'utf8')).remove).toEqual([b])
      const quit = service.dispose(25)
      await vi.advanceTimersByTimeAsync(25)
      await quit
      const restored = desktop()
      await settle()
      expect(restored.requests).toEqual([{ op: 'remove', ids: [b] }])
      restored.service.post('new', 'needs-input', 'New', '')
      await settle()
      const saved = readFileSync(file, 'utf8')
      held.resolve('authorized')
      await settle()
      expect(requests.filter(r => r.op === 'remove')).toEqual([{ op: 'remove', ids: [a, c] }])
      expect(readFileSync(file, 'utf8')).toBe(saved)
    } finally {
      held.resolve('authorized')
      vi.useRealTimers()
    }
  })

  it('holds the latest replacement behind a failed removal until a single successful retry', async () => {
    const first = pendingPermission()
    const retry = pendingPermission()
    let attempts = 0
    const { service, posts, requests } = desktop(r => r.op === 'remove'
      ? (++attempts === 1 ? first : retry).promise : Promise.resolve('authorized'))
    await service.update({ needsInput: true })
    service.post('same', 'needs-input', 'Old', '')
    await settle()
    const old = posts()[0].id
    service.post('same', 'needs-input', 'Superseded', '')
    await settle()
    service.post('same', 'needs-input', 'Latest', '')
    await settle()
    expect(posts().map(p => p.title)).toEqual(['Old'])
    first.reject(Error('offline'))
    await settle()
    expect(service.state.error).toMatch(/clear a banner/)
    expect(attempts).toBe(1)
    expect(JSON.parse(readFileSync(file, 'utf8')).remove).toEqual([old])
    const checks = Promise.all([service.settings(true), service.settings(true)])
    await settle()
    expect(attempts).toBe(2)
    expect(posts().map(p => p.title)).toEqual(['Old'])
    retry.resolve('authorized')
    await checks
    await settle()
    expect(posts().map(p => p.title)).toEqual(['Old', 'Latest'])
    expect(requests.filter(r => r.op === 'remove')).toEqual([{ op: 'remove', ids: [old] }, { op: 'remove', ids: [old] }])
    expect(service.state.error).toBeNull()
  })

  it.each(['pending', 'retry in flight', 'retry failed', 'superseded', 'read', 'disabled'] as const)(
    'uses the current withdrawal result when a queued approval gets past a held status check (%s)', async mode => {
      const status = pendingPermission()
      const first = pendingPermission()
      const retry = pendingPermission()
      let attempts = 0
      const { service, posts, requests } = desktop(r => {
        if (r.op === 'status') return status.promise
        if (r.op === 'remove') return (++attempts === 1 ? first : retry).promise
        return Promise.resolve('authorized')
      })
      await service.update({ needsInput: true })
      service.post('one', 'needs-input', 'Old', '')
      await settle()
      const old = posts()[0].id
      service.clear(['one'])
      await settle()
      await service.settings()
      service.post('one', 'needs-input', 'New', '')
      first.reject(Error('offline'))
      await settle()
      expect(service.state.error).toMatch(/clear a banner/)
      expect(requests.map(r => r.op)).toEqual(['authorize', 'post', 'remove', 'status'])

      const check = service.settings(true)
      await settle()
      expect(requests.filter(r => r.op === 'remove')).toEqual([{ op: 'remove', ids: [old] }, { op: 'remove', ids: [old] }])
      if (mode === 'retry failed') retry.reject(Error('still offline'))
      else if (mode !== 'retry in flight') retry.resolve('authorized')
      await settle()
      if (mode === 'superseded') service.post('one', 'needs-input', 'Latest', '')
      if (mode === 'read') service.clear(['one'])
      if (mode === 'disabled') await service.update({ needsInput: false })
      expect(posts().map(p => p.title)).toEqual(['Old'])

      status.resolve('authorized')
      if (mode === 'retry in flight') {
        await settle()
        expect(posts().map(p => p.title)).toEqual(['Old'])
        retry.resolve('authorized')
      }
      await check
      await settle()
      const expected = mode === 'pending' || mode === 'retry in flight' ? ['Old', 'New']
        : mode === 'superseded' ? ['Old', 'Latest'] : ['Old']
      expect(posts().map(p => p.title)).toEqual(expected)
      expect(attempts).toBe(2)
      expect(JSON.parse(readFileSync(file, 'utf8')).remove).toEqual(mode === 'retry failed' ? [old] : [])
      if (mode === 'retry failed') expect(service.state.error).toMatch(/clear a banner/)
      else expect(service.state.error).toBeNull()
    }
  )

  it('does not retry a failed withdrawal just because an unrelated post finishes', async () => {
    const held = pendingPermission()
    let offline = true
    const { service, posts, requests } = desktop(async r => {
      if (r.op === 'post' && r.title === 'B') return held.promise
      if (r.op === 'remove' && offline) throw Error('offline')
      return 'authorized'
    })
    await service.update({ needsInput: true, turnFinished: true })
    service.post('A', 'needs-input', 'A', '')
    service.post('B', 'turn-finished', 'B', '')
    await settle()
    service.post('C', 'turn-finished', 'C', '')
    service.clear(['A'])
    await settle()
    expect(service.state.error).toMatch(/clear a banner/)
    const a = posts()[0].id
    held.resolve('authorized')
    await settle()
    expect(requests.filter(r => r.op === 'remove')).toEqual([{ op: 'remove', ids: [a] }])
    expect(posts().map(p => p.title)).toEqual(['A', 'B'])
    expect(JSON.parse(readFileSync(file, 'utf8')).remove).toEqual([a])
    offline = false
    await service.settings(true)
    await settle()
    expect(requests.filter(r => r.op === 'remove')).toEqual([{ op: 'remove', ids: [a] }, { op: 'remove', ids: [a] }])
    expect(posts().map(p => p.title)).toEqual(['A', 'B', 'C'])
    expect(service.state.error).toBeNull()
  })

  it.each(['status first', 'remove first'] as const)('keeps the explicit access result when status and removal overlap (%s)', async order => {
    const status = pendingPermission()
    const removal = pendingPermission()
    const { service, posts, requests } = desktop(r => r.op === 'status' ? status.promise
      : r.op === 'remove' ? removal.promise : Promise.resolve('authorized'))
    await service.update({ needsInput: true, detail: 'preview' })
    service.post('one', 'needs-input', 'Question', 'private')
    await settle()
    const first = order === 'status first' ? service.settings(true) : service.update({ detail: 'generic' })
    await settle()
    const second = order === 'status first' ? service.update({ detail: 'generic' }) : service.settings(true)
    try {
      await settle()
      expect(requests.filter(r => r.op === 'remove')).toEqual([{ op: 'remove', ids: [posts()[0].id] }])
      expect(requests.filter(r => r.op === 'status')).toHaveLength(1)
      if (order === 'status first') {
        removal.resolve('notDetermined')
        await settle()
        expect(service.state.permission).toBe('authorized')
      } else {
        status.resolve('denied')
        await settle()
        expect(service.state.permission).toBe('denied')
      }
    } finally {
      status.resolve('denied')
      removal.resolve('notDetermined')
      await Promise.all([first, second])
    }
    expect(service.state.permission).toBe('denied')
    expect(service.state.error).toBeNull()
  })

  it('accepts an authorization decision after an independent withdrawal while the permission prompt was outstanding', async () => {
    const decision = pendingPermission()
    let asks = 0
    const { service, posts, requests } = desktop(r => {
      if (r.op === 'authorize' && ++asks > 1) return decision.promise
      if (r.op === 'status' || r.op === 'remove') return Promise.resolve('notDetermined')
      return Promise.resolve('authorized')
    })
    await service.update({ needsInput: true })
    service.post('one', 'needs-input', 'Question', '')
    await settle()
    const test = service.test()
    await settle()
    expect(asks).toBe(2)
    service.clear(['one'])
    try {
      await settle()
      expect(requests.at(-1)).toEqual({ op: 'remove', ids: [posts()[0].id] })
    } finally {
      decision.resolve('authorized')
      await test
    }
    expect(service.state.permission).toBe('authorized')
    expect(posts().map(p => p.title)).toEqual(['Question', 'Switchboard notifications'])
  })

  it('keeps a rejected preference edit visible after a remove that was already in flight succeeds', async () => {
    const held = pendingPermission()
    const { service } = desktop(r => r.op === 'remove' ? held.promise : Promise.resolve('authorized'))
    await service.update({ needsInput: true })
    service.post('one', 'needs-input', 'Question', '')
    await settle()
    service.clear(['one'])
    await settle()
    mkdirSync(file + '.tmp')
    const rejected = service.update({ needsInput: false })
    expect(service.state.error).toMatch(/save this change/)
    rmSync(file + '.tmp', { recursive: true })
    held.resolve('authorized')
    expect((await rejected).error).toMatch(/save this change/)
    expect(service.state.preferences.needsInput).toBe(true)
  })

  it.each(['post', 'remove'] as const)('keeps the persisted retry when a blocked %s exceeds the quit deadline', async blocked => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let release!: (permission: NotificationPermission) => void
    try {
      const { service, posts, requests } = desktop(r => r.op === blocked
        ? new Promise(resolve => { release = resolve }) : Promise.resolve('authorized'))
      await service.update({ turnFinished: true })
      service.post('old', 'turn-finished', 'old', '')
      await settle()
      const id = posts()[0].id
      service.clear(['old'])
      await settle()
      const quit = service.dispose(25)
      expect(quit).toBeInstanceOf(Promise)
      const finished = vi.fn()
      void quit!.then(finished)
      await vi.advanceTimersByTimeAsync(24)
      expect(finished).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      expect(finished).toHaveBeenCalledOnce()
      expect(requests.filter(r => r.op === 'remove')).toHaveLength(blocked === 'remove' ? 1 : 0)
      expect(JSON.parse(readFileSync(file, 'utf8')).remove).toEqual([id])
      const restored = desktop()
      await settle()
      expect(restored.requests).toEqual([{ op: 'remove', ids: [id] }])
      restored.service.post('new', 'turn-finished', 'after restart', '')
      await settle()
      const saved = readFileSync(file, 'utf8')
      release('authorized')
      await settle()
      expect(readFileSync(file, 'utf8')).toBe(saved)
      expect(requests.filter(r => r.op === 'remove')).toHaveLength(blocked === 'remove' ? 1 : 0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps all 256 delivered routes and withdraws precisely the oldest when adding the 257th', async () => {
    const { service, posts, requests } = desktop()
    await service.update({ turnFinished: true })
    const sessions = Array.from({ length: 257 }, (_, i) => 'session-' + i)
    for (const session of sessions.slice(0, 256)) service.post(session, 'turn-finished', session, '')
    await settle()
    expect(posts().map(p => p.title)).toEqual(sessions.slice(0, 256))
    expect(requests.filter(r => r.op === 'remove')).toEqual([])
    service.post(sessions[256], 'turn-finished', sessions[256], '')
    await settle()
    const ids = posts().map(p => p.id)
    expect(ids).toHaveLength(257)
    expect(requests.filter(r => r.op === 'remove')).toEqual([{ op: 'remove', ids: [ids[0]] }])
    service.dispose()
    const restored = desktop()
    expect(ids.map(id => restored.service.claim(id)?.sessionId)).toEqual([undefined, ...sessions.slice(1)])
    await settle()
  })

  it('clears a withdrawal error after Check access succeeds with both kinds disabled', async () => {
    let fail = true
    const { service, requests } = desktop(async r => {
      if (r.op === 'remove' && fail) throw Error('offline')
      return 'authorized'
    })
    await service.update({ needsInput: true })
    service.post('one', 'needs-input', 'input', '')
    await settle()
    expect((await service.update({ needsInput: false })).error).toMatch(/clear a banner/)
    fail = false
    expect((await service.settings(true)).error).toBeNull()
    expect(requests.map(r => r.op)).toEqual(['authorize', 'post', 'remove', 'remove'])
  })

  it('clears an obsolete posting error on opt-out and retries a pending withdrawal', async () => {
    let fail = true
    const { service, requests } = desktop(async r => {
      if (r.op === 'post' || (r.op === 'remove' && fail)) throw Error('offline')
      return 'authorized'
    })
    await service.update({ needsInput: true })
    service.post('one', 'needs-input', 'input', '')
    await settle()
    expect(service.state.error).toMatch(/clear a banner/)
    fail = false
    expect((await service.update({ needsInput: false })).error).toBeNull()
    expect((await service.settings()).error).toBeNull()
    expect(requests.map(r => r.op)).toEqual(['authorize', 'post', 'remove', 'remove'])
  })

  it('clears a past post failure on opt-out after the banner was already withdrawn', async () => {
    const { service, requests } = desktop(async r => {
      if (r.op === 'post') throw Error('offline')
      return 'authorized'
    })
    await service.update({ needsInput: true })
    service.post('one', 'needs-input', 'input', '')
    await settle()
    expect(service.state.error).toMatch(/send the notification/)
    expect((await service.update({ needsInput: false })).error).toBeNull()
    expect((await service.settings()).error).toBeNull()
    expect(requests.map(r => r.op)).toEqual(['authorize', 'post', 'remove'])
  })

  it('keeps a post failure arriving after opt-out out of Settings and withdraws the uncertain delivery', async () => {
    let fail!: (err: Error) => void
    const { service, requests } = desktop(r => r.op === 'post'
      ? new Promise((_, reject) => { fail = reject }) : Promise.resolve('authorized'))
    await service.update({ needsInput: true })
    service.post('one', 'needs-input', 'input', '')
    await settle()
    const disabled = service.update({ needsInput: false })
    fail(new Error('offline'))
    expect((await disabled).error).toBeNull()
    expect(requests.map(r => r.op)).toEqual(['authorize', 'post', 'remove'])
  })

  it('observes a grant made outside the running app on the next qualifying event', async () => {
    let permission: NotificationPermission = 'denied'
    const { service, posts, requests } = desktop(async () => permission)
    await service.update({ turnFinished: true })
    service.post('one', 'turn-finished', 'first', '')
    await settle()
    expect(service.claim(posts()[0].id)).toBeNull()
    permission = 'authorized'
    service.post('one', 'turn-finished', 'second', '')
    await settle()
    expect(service.state.permission).toBe('authorized')
    expect(service.claim(posts()[1].id)?.sessionId).toBe('one')
    expect(requests.filter(r => r.op === 'authorize')).toHaveLength(1)
    await settle()
  })

  it('reports unavailable installations without posting and leaves a test click without a conversation', async () => {
    const dev = new DesktopNotifications(file, null, noop, noop)
    expect((await dev.update({ needsInput: true })).permission).toBe('unavailable')
    expect((await dev.test()).permission).toBe('unavailable')
    const { service, posts } = desktop()
    await service.test()
    expect(service.claim(posts()[0].id)).toMatchObject({ kind: 'test', sessionId: null })
    await settle()
  })

  it('reconciles restored completions after later work or interruption and keeps the same completed turn', async () => {
    const { service, posts } = desktop()
    await service.update({ turnFinished: true })
    for (const id of ['old', 'interrupted', 'current', 'hidden', 'handoff']) service.post(id, 'turn-finished', id, '')
    await settle()
    service.dispose()
    const restored = desktop()
    const later = Date.now() + 1000
    const handedOff = extractTurnState([
      { type: 'assistant', timestamp: new Date(later - 5000).toISOString(), message: { id: 'response', stop_reason: 'end_turn' } },
      { type: 'system', subtype: 'informational', timestamp: new Date(later).toISOString(),
        content: 'Backgrounding after the current tool finishes' }
    ].map(r => JSON.stringify(r)).join('\n'))
    expect(handedOff).toMatchObject({ turnState: 'awaiting', turnEndedAt: later, lastActivityAt: later - 5000 })
    expect(handedOff.notificationEvent).toBeUndefined()
    const index = new Map<string, ConversationMeta>([
      // Codex task_started clears the old completion before another message advances lastActivityAt.
      ['old', { turnState: 'in_progress', lastActivityAt: 1 } as ConversationMeta],
      ['interrupted', { turnState: 'awaiting', lastActivityAt: later } as ConversationMeta],
      ['handoff', { ...handedOff, agent: 'claude' } as ConversationMeta],
      ['current', { turnState: 'awaiting', lastActivityAt: later, turnEndedAt: later,
        notificationEvent: { kind: 'turn-finished', sourceId: 'original', at: 1 } } as ConversationMeta]
    ])
    restored.service.reconcile(index, new Set(['hidden']), false)
    await settle()
    expect(restored.requests).toEqual([{ op: 'remove', ids: [posts()[3].id] }])
    restored.service.reconcile(index, new Set(['hidden']), true)
    expect(posts().map(p => restored.service.claim(p.id)?.sessionId)).toEqual([undefined, undefined, 'current', undefined, undefined])
    await settle()
  })

  it.each([
    ['unchanged', 'first', 1100, true],
    ['newer before dispatch', 'second', 1400, false],
    ['different ID at the same time', 'second', 1100, false],
    ['reused ID with an earlier time', 'first', 1050, false]
  ] as const)('restores the completion identified before a delayed ownership check (%s)', async (_case, sourceId, at, keep) => {
    const { service, posts } = desktop()
    await service.update({ turnFinished: true, detail: 'preview' })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    let prove!: (value: boolean) => void
    const tracker = trackerFor(service, () => new Promise(resolve => { prove = resolve }))
    const completion = (id: string, time: number) => ({
      ...extractTurnState(JSON.stringify({ type: 'assistant', timestamp: new Date(time).toISOString(),
        message: { id, role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done' }] } })),
      agent: 'claude', sessionId: 'one'
    }) as ConversationMeta
    try {
      tracker.sync([], new Set(), service.state.preferences)
      clock.mockReturnValue(1100)
      tracker.sync([{ ptyId: 'terminal', sessionId: 'one', startedAt: 1000, agent: 'claude',
        inputRequestedAt: null, meta: completion('first', 1100) }], new Set(), service.state.preferences)
      expect(posts()).toEqual([])
      clock.mockReturnValue(1500)
      prove(true)
      await settle()
      const id = posts()[0].id
      expect(JSON.parse(readFileSync(file, 'utf8')).delivered[0]).toMatchObject({ id, at: 1100, sourceId: 'id:first' })
      tracker.dispose()
      service.dispose()
      const restored = desktop()
      restored.service.reconcile(new Map([['one', completion(sourceId, at)]]), new Set(), true)
      await settle()
      expect(restored.requests).toEqual(keep ? [] : [{ op: 'remove', ids: [id] }])
      expect(restored.service.claim(id)?.sessionId).toBe(keep ? 'one' : undefined)
      await settle()
    } finally {
      tracker.dispose()
      clock.mockRestore()
    }
  })

  it('uses the legacy post-time comparison when restoring completions saved without a source ID', async () => {
    const before = '00000000-0000-4000-8000-000000000001'
    const after = '00000000-0000-4000-8000-000000000002'
    writeFileSync(file, JSON.stringify({ version: 1, preferences: { turnFinished: true },
      delivered: [{ id: before, sessionId: 'before', kind: 'turn-finished', at: 1500 },
        { id: after, sessionId: 'after', kind: 'turn-finished', at: 1500 }], remove: [] }))
    const { service, requests } = desktop()
    const completion = (at: number) => ({ notificationEvent: { kind: 'turn-finished', sourceId: 'id:done', at } }) as ConversationMeta
    service.reconcile(new Map([['before', completion(1400)], ['after', completion(1600)]]), new Set(), true)
    await settle()
    expect(requests).toEqual([{ op: 'remove', ids: [after] }])
    expect(service.claim(before)?.sessionId).toBe('before')
    expect(service.claim(after)).toBeNull()
    await settle()
  })

  it('clears restored Codex questions and completions at a later task start even if an abandoned call keeps the old liveness', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(2000)
    try {
      const first = desktop()
      await first.service.update({ needsInput: true, turnFinished: true })
      first.service.post('question', 'needs-input', 'Question', '')
      first.service.post('finished', 'turn-finished', 'Done', '')
      first.service.post('equal', 'needs-input', 'Question', '')
      await settle()
      const iso = (at: number) => new Date(at).toISOString()
      const index = new Map<string, ConversationMeta>()
      for (const id of ['question', 'finished', 'equal']) {
        const lines = [
          { type: 'session_meta', payload: { cwd: '/work' } },
          { type: 'event_msg', timestamp: iso(1000), payload: { type: 'user_message', message: 'Continue' } },
          { type: 'response_item', timestamp: iso(1200), payload: { type: 'function_call', name: 'request_user_input', call_id: 'missing-answer' } },
          { type: 'event_msg', timestamp: iso(1400), payload: { type: 'turn_aborted' } },
          { type: 'event_msg', timestamp: iso(id === 'equal' ? 2000 : 2100), payload: { type: 'task_started' } }
        ]
        const meta = extractCodexMetaFromText(lines.map(line => JSON.stringify(line)).join('\n'), id, 2200, 1)!
        expect(meta).toMatchObject({ turnState: 'awaiting_input', lastActivityAt: 1400 })
        expect(meta.notificationEvent).toBeUndefined()
        index.set(id, meta)
      }
      first.service.reconcile(index, new Set(), true)
      await settle()
      expect(first.requests.filter(r => r.op === 'remove')).toEqual([])
      const [question, finished, equal] = first.posts().map(p => p.id)
      first.service.dispose()
      const restored = desktop()
      restored.service.reconcile(index, new Set(), false)
      await settle()
      expect(restored.requests).toEqual([])
      restored.service.reconcile(index, new Set(), true)
      await settle()
      expect(restored.requests).toEqual([{ op: 'remove', ids: [question, finished] }])
      expect(restored.service.claim(equal)?.sessionId).toBe('equal')
      await settle()
    } finally {
      clock.mockRestore()
    }
  })

  it('withdraws every restored unlisted conversation once indexing settles', async () => {
    const first = desktop()
    await first.service.update({ needsInput: true, turnFinished: true, detail: 'preview' })
    first.service.post('deleted', 'turn-finished', 'private', 'reply')
    first.service.post('closed-question', 'needs-input', 'question', '')
    first.service.post('live-question', 'needs-input', 'approval', '')
    await settle()
    const [deleted, closed, live] = first.posts().map(p => p.id)
    first.service.dispose()
    const second = desktop()
    second.service.reconcile(new Map(), new Set(), false)
    await settle()
    expect(second.requests).toEqual([])
    second.service.reconcile(new Map(), new Set(), true)
    await settle()
    expect(second.requests).toEqual([{ op: 'remove', ids: [deleted, closed, live] }])
    expect(second.service.claim(deleted)).toBeNull()
    expect(second.service.claim(closed)).toBeNull()
    expect(second.service.claim(live)).toBeNull()
    await settle()
  })

  it('keeps a live Codex banner when the rollout describes the same runtime question later', async () => {
    const { service, requests, posts } = desktop()
    await service.update({ needsInput: true })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    const tracker = trackerFor(service)
    try {
      tracker.sync([], new Set(), service.state.preferences)
      const lines = [
        { type: 'session_meta', payload: { cwd: '/work', originator: 'codex-tui' } },
        { type: 'event_msg', timestamp: new Date(1200).toISOString(), payload: { type: 'user_message', message: 'continue' } }
      ]
      const jsonl = lines.map(l => JSON.stringify(l)).join('\n')
      function publish(text: string): void {
        const meta = extractCodexMetaFromText(text, 'one', Date.now(), text.length)!
        const index = new Map([['one', meta]])
        service.reconcile(index, new Set(), true)
        tracker.sync([{ ptyId: 'terminal', sessionId: 'one', startedAt: 1000, agent: 'codex',
          inputRequestedAt: 1500, meta }], new Set(), service.state.preferences)
      }
      clock.mockReturnValue(2000)
      publish(jsonl)
      await settle()
      const ask = JSON.stringify({ type: 'response_item', timestamp: new Date(3000).toISOString(),
        payload: { type: 'function_call', name: 'request_user_input', call_id: 'call-1', arguments: '{}' } })
      clock.mockReturnValue(3500)
      publish(jsonl + '\n' + ask)
      await settle()
      expect(requests.map(r => r.op)).toEqual(['authorize', 'post'])
      // Even an outstanding terminal request becomes unrouteable when its session disappears.
      service.reconcile(new Map(), new Set(), true)
      await settle()
      expect(requests.at(-1)).toEqual({ op: 'remove', ids: [posts()[0].id] })
      expect(service.claim(posts()[0].id)).toBeNull()
    } finally {
      clock.mockRestore()
      tracker.dispose()
    }
  })

  it.each(['posted', 'pending proof', 'new question'] as const)('saves the matched rollout time for restart (%s)', async mode => {
    const { service, posts, requests } = desktop()
    await service.update({ needsInput: true })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    let prove!: (owns: boolean) => void
    const tracker = trackerFor(service, () => mode === 'pending proof' ? new Promise<boolean>(resolve => { prove = resolve }) : true)
    try {
      const iso = (at: number) => new Date(at).toISOString()
      const rows: object[] = [
        { type: 'session_meta', payload: { cwd: '/work' } },
        { type: 'event_msg', timestamp: iso(1200), payload: { type: 'user_message', message: 'Please begin' } }
      ]
      const parse = () => extractCodexMetaFromText(rows.map(r => JSON.stringify(r)).join('\n'), 'one', 3500, 1)!
      const publish = () => tracker.sync([{ ptyId: 'pty', sessionId: 'one', agent: 'codex', startedAt: 1000,
        inputRequestedAt: 1500, meta: parse() }], new Set(), service.state.preferences)
      const ask = (at: number, id: string) => ({ type: 'response_item', timestamp: iso(at),
        payload: { type: 'function_call', name: 'request_user_input', call_id: id } })
      tracker.sync([], new Set(), service.state.preferences)
      clock.mockReturnValue(2000)
      publish()
      await settle()
      expect(posts()).toHaveLength(mode === 'pending proof' ? 0 : 1)
      // Timestamp the evidence by its source, even if the wall clock lags or the index arrives late.
      clock.mockReturnValue(mode === 'pending proof' ? 2500 : 3500)
      rows.push(ask(3000, 'first'))
      publish()
      if (mode === 'pending proof') prove(true)
      await settle()
      expect(requests.map(r => r.op)).toEqual(['authorize', 'post'])
      const id = posts()[0].id
      tracker.dispose()
      service.dispose()
      const restored = desktop()
      if (mode === 'new question') {
        rows.push({ type: 'response_item', timestamp: iso(3100), payload: { type: 'function_call_output', call_id: 'first' } },
          ask(3200, 'second'))
      }
      restored.service.reconcile(new Map([['one', parse()]]), new Set(), true)
      await settle()
      expect(restored.requests).toEqual(mode === 'new question' ? [{ op: 'remove', ids: [id] }] : [])
      expect(restored.service.claim(id)?.sessionId).toBe(mode === 'new question' ? undefined : 'one')
      await settle()
    } finally {
      tracker.dispose()
      clock.mockRestore()
    }
  })

  it.each(['same', 'answer', 'turn', 'older stays open', 'same time different ID', 'reused ID'] as const)(
    'reconciles a runtime banner when the call first reaches the index after quit (%s)', async mode => {
      const { service, posts } = desktop()
      await service.update({ needsInput: true })
      const tracker = trackerFor(service)
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
      const iso = (at: number) => new Date(at).toISOString()
      const call = (at: number, id: string) => ({ type: 'response_item', timestamp: iso(at),
        payload: { type: 'function_call', name: 'request_user_input', call_id: id } })
      const answer = (at: number, id: string) => ({ type: 'response_item', timestamp: iso(at),
        payload: { type: 'function_call_output', call_id: id } })
      const rows: object[] = [
        { type: 'session_meta', payload: { cwd: '/work' } },
        { type: 'event_msg', timestamp: iso(1200), payload: { type: 'user_message', message: 'Continue' } }
      ]
      const meta = () => extractCodexMetaFromText(rows.map(r => JSON.stringify(r)).join('\n'), 's', 3500, 10)!
      try {
        tracker.sync([], new Set(), service.state.preferences)
        clock.mockReturnValue(2000)
        tracker.sync([{ ptyId: 'terminal', sessionId: 's', startedAt: 1000, agent: 'codex', inputRequestedAt: 1500,
          meta: meta() }], new Set(), service.state.preferences)
        await settle()
        const id = posts()[0].id
        const saved = () => JSON.parse(readFileSync(file, 'utf8')).delivered[0]
        expect(saved()).toEqual({ id, sessionId: 's', kind: 'needs-input', at: 1500, questionId: null })
        tracker.dispose()
        service.dispose()

        if (mode === 'answer' || mode === 'older stays open') rows.push(call(1400, 'earlier'))
        if (mode === 'same time different ID') rows.push(call(3000, 'earlier'))
        if (mode === 'answer') rows.push(answer(1600, 'earlier'))
        if (mode === 'turn') rows.push({ type: 'event_msg', timestamp: iso(1600), payload: { type: 'task_started' } })
        rows.push(call(mode === 'answer' || mode === 'turn' ? 1800 : 3000, 'current'))
        const restored = desktop()
        restored.service.reconcile(new Map([['s', meta()]]), new Set(), true)
        await settle()
        if (mode === 'answer' || mode === 'turn') {
          expect(restored.requests).toEqual([{ op: 'remove', ids: [id] }])
          expect(restored.service.claim(id)).toBeNull()
          return
        }
        expect(restored.requests).toEqual([])
        expect(saved()).toEqual({ id, sessionId: 's', kind: 'needs-input', at: 3000, questionId: 'id:current' })
        if (mode === 'same') {
          expect(restored.service.claim(id)?.sessionId).toBe('s')
          await settle()
          return
        }
        // A second restart must retain the newly identified call, including its original time.
        // The earlier unanswered call is older than the banner; the reused ID also needs its time.
        restored.service.dispose()
        rows.push(answer(3200, 'current'))
        if (mode === 'reused ID') rows.push(call(3300, 'current'))
        const again = desktop()
        again.service.reconcile(new Map([['s', meta()]]), new Set(), true)
        await settle()
        expect(again.requests).toEqual([{ op: 'remove', ids: [id] }])
        expect(again.service.claim(id)).toBeNull()
      } finally {
        tracker.dispose()
        clock.mockRestore()
      }
    })

  it('withdraws the known Claude question after a background handoff clears the call', async () => {
    const { service, posts } = desktop()
    await service.update({ needsInput: true, detail: 'preview' })
    const tracker = trackerFor(service)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    try {
      tracker.sync([], new Set(), service.state.preferences)
      const rows: object[] = [{ type: 'assistant', timestamp: new Date(1100).toISOString(), message: {
        stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'AskUserQuestion', id: 'prompt' }]
      } }]
      const meta = () => ({ ...extractTurnState(rows.map(r => JSON.stringify(r)).join('\n')),
        agent: 'claude', sessionId: 's', title: 'A session' } as ConversationMeta)
      clock.mockReturnValue(2000)
      tracker.sync([{ ptyId: 'pty', sessionId: 's', startedAt: 1000, agent: 'claude', inputRequestedAt: null,
        meta: meta() }], new Set(), service.state.preferences)
      await settle()
      const id = posts()[0].id
      tracker.dispose()
      service.dispose()
      rows.push({ type: 'system', subtype: 'informational', timestamp: new Date(3000).toISOString(),
        content: 'Backgrounding after the current tool finishes' })
      expect(meta().lastActivityAt).toBe(1100)
      const restored = desktop()
      restored.service.reconcile(new Map([['s', meta()]]), new Set(), true)
      await settle()
      expect(restored.requests).toEqual([{ op: 'remove', ids: [id] }])
      expect(restored.service.claim(id)).toBeNull()
    } finally {
      tracker.dispose()
      clock.mockRestore()
    }
  })

  it('retires a legacy question without evidence on the first settled index', async () => {
    const { service, posts } = desktop()
    await service.update({ needsInput: true })
    service.post('s', 'needs-input', 'A session', '')
    await settle()
    const id = posts()[0].id
    service.dispose()
    const old = JSON.parse(readFileSync(file, 'utf8'))
    delete old.delivered[0].questionId
    writeFileSync(file, JSON.stringify(old))
    const restored = desktop()
    const index = new Map([['s', { sessionId: 's', notificationEvent: { kind: 'needs-input', sourceId: 'id:q', at: 1 } } as ConversationMeta]])
    restored.service.reconcile(index, new Set(), false)
    await settle()
    expect(restored.requests).toEqual([])
    restored.service.reconcile(index, new Set(), true)
    await settle()
    expect(restored.requests).toEqual([{ op: 'remove', ids: [id] }])
    expect(restored.service.claim(id)).toBeNull()
  })
})

describe('first-run notification access', () => {
  // The sender answers each op from a script, so a test can say what macOS has decided so far.
  function scripted(answers: Partial<Record<SenderRequest['op'], NotificationPermission | Error>>) {
    return desktop(async request => {
      const answer = answers[request.op] ?? 'authorized'
      if (answer instanceof Error) throw answer
      return answer
    })
  }

  it('turns both banners on with conversation titles when nothing is saved, and writes nothing until a change', async () => {
    rmSync(file)
    const { service } = desktop()
    expect((await service.settings()).preferences).toEqual({ needsInput: true, turnFinished: true, detail: 'title' })
    expect(existsSync(file)).toBe(false)
  })

  it('asks macOS once when terminals start while the permission is undecided', async () => {
    rmSync(file)
    const { service, requests } = scripted({ status: 'notDetermined' })
    await Promise.all([service.requestAccess(), service.requestAccess()])
    expect(requests.map(r => r.op)).toEqual(['status', 'authorize'])
    expect(service.state.permission).toBe('authorized')
  })

  it('does not ask again in the same run after a request that failed', async () => {
    rmSync(file)
    const { service, requests } = scripted({ status: 'notDetermined', authorize: new Error('offline') })
    await service.requestAccess()
    expect(service.state.permission).toBe('notDetermined')
    await service.requestAccess()
    expect(requests.map(r => r.op)).toEqual(['status', 'authorize'])
  })

  it.each(['authorized', 'denied'] as const)('leaves a permission that is already %s alone', async (permission) => {
    rmSync(file)
    const { service, requests } = scripted({ status: permission })
    await service.requestAccess()
    expect(requests.map(r => r.op)).toEqual(['status'])
    expect(service.state.permission).toBe(permission)
    // A fresh service that learned the answer from an open Preferences page has nothing to ask.
    const next = scripted({ status: permission })
    await next.service.settings(true)
    next.requests.length = 0
    await next.service.requestAccess()
    expect(next.requests).toEqual([])
  })

  it('does not prompt when the sender cannot confirm the permission is still undecided', async () => {
    rmSync(file)
    let reachable = true
    const { service, requests } = desktop(async request => {
      if (request.op === 'status' && !reachable) throw new Error('offline')
      return request.op === 'status' ? 'notDetermined' : 'authorized'
    })
    await service.settings(true)
    expect(service.state.permission).toBe('notDetermined')
    reachable = false
    await service.requestAccess()
    expect(requests.map(r => r.op)).toEqual(['status', 'status'])
    expect(service.state.error).toMatch(/reach/)
  })

  it('keeps the run’s request for a terminal started after notifications are turned on', async () => {
    const { service, requests } = scripted({ status: 'notDetermined', authorize: 'notDetermined' })
    await service.requestAccess()
    expect(requests).toEqual([])
    await service.update({ needsInput: true })
    expect(requests.map(r => r.op)).toEqual(['authorize'])
    await service.requestAccess()
    expect(requests.map(r => r.op)).toEqual(['authorize', 'status', 'authorize'])
  })
})

it('waits for an absent cold-click target while the session index still owes a parse', () => {
  const hidden = new Set(['child'])
  expect(notificationDestination('id', false, hidden, false)).toBe('wait')
  expect(notificationDestination('id', true, hidden, false)).toBe('reveal')
  expect(notificationDestination('id', false, hidden, true)).toBe('drop')
  expect(notificationDestination('child', true, hidden, false)).toBe('drop')
  expect(notificationDestination(null, false, hidden, false)).toBe('reveal')
})

it('requires a listed and linked conversation to send, while preserving pre-confirmation read baselines', () => {
  const terminals = ['claude', 'unlisted', 'provisional', 'parked', 'linked-parked', 'hidden', 'codex', 'assumed', 'gone'].map(sessionId => ({
    ptyId: sessionId, sessionId, startedAt: 10, agent: ['codex', 'assumed'].includes(sessionId) ? 'codex' : 'claude',
    status: sessionId === 'gone' ? 'exited' : 'busy', provisional: sessionId === 'provisional',
    parkedJob: sessionId.includes('parked') ? { shortId: 'bg', name: 'background' } : null
  } as PtySession))
  const index = new Map(['claude', 'linked-parked', 'codex', 'assumed'].map(id => [id, { messageCount: 1 } as ConversationMeta]))
  const result = notificationLiveSessions(terminals, index, new Set(['hidden']), id => id === 'codex', new Map([['codex', 30]]))
  expect(result.filter(p => !p.awaitingIdentity).map(p => [p.sessionId, p.startedAt])).toEqual([['claude', 10], ['linked-parked', 10], ['codex', 30]])
  expect(result.filter(p => p.awaitingIdentity).map(p => p.sessionId)).toEqual(['unlisted', 'provisional', 'parked', 'assumed'])
})
