import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DesktopNotifications } from '../src/main/desktopNotifications'
import { notificationDestination, notificationLiveSessions } from '../src/main/notificationLive'
import type { SenderRequest } from '../src/main/notificationSender'
import type { NotificationPermission } from '../src/shared/notifications'
import type { ConversationMeta, PtySession } from '../src/shared/types'

const settle = (): Promise<void> => new Promise(resolve => setImmediate(resolve))
const noop = (): void => {}
let dir: string
let file: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'notification-test-'))
  file = join(dir, 'settings.json')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

function desktop(send?: (request: SenderRequest) => Promise<NotificationPermission>) {
  const requests: SenderRequest[] = []
  const changed = vi.fn()
  const service = new DesktopNotifications(file, async request => {
    requests.push(request)
    return send ? send(request) : 'authorized'
  }, changed, noop)
  const posts = () => requests.filter((r): r is Extract<SenderRequest, { op: 'post' }> => r.op === 'post')
  return { service, requests, posts, changed }
}

describe('desktop notification delivery', () => {
  it('leaves the native sender untouched until opt-in and shares concurrent permission checks', async () => {
    const { service, requests } = desktop()
    expect((await service.settings()).preferences).toEqual({ needsInput: false, turnFinished: false, detail: 'title' })
    await service.test()
    await service.update({ turnFinished: 'true', detail: 'anything' })
    expect(requests).toEqual([])
    expect(existsSync(file)).toBe(false)
    await service.update({ needsInput: true })
    await service.update({ turnFinished: true })
    await Promise.all([service.settings(), service.settings()])
    expect(requests).toEqual([{ op: 'authorize' }, { op: 'status' }])
  })

  it('leaves the previous preference in force and reports an unsaved opt-in', async () => {
    mkdirSync(file + '.tmp')
    const { service, requests } = desktop()
    const result = await service.update({ needsInput: true })
    expect(result.preferences.needsInput).toBe(false)
    expect(result.error).toMatch(/save/)
    expect((await service.settings()).error).toMatch(/save/)
    expect(requests).toEqual([])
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

  it('clears old unviewed events when the index observes a later turn, and always clears delegated sessions', async () => {
    const { service, posts } = desktop()
    await service.update({ turnFinished: true })
    for (const id of ['old', 'current', 'hidden']) service.post(id, 'turn-finished', id, '')
    await settle()
    const later = Date.now() + 1000
    const index = new Map<string, ConversationMeta>([
      ['old', { turnState: 'in_progress', lastActivityAt: later } as ConversationMeta],
      ['current', { turnState: 'awaiting', turnEndedAt: later } as ConversationMeta]
    ])
    service.reconcile(index, new Set(['hidden']), true, () => false)
    expect(posts().map(p => service.claim(p.id)?.sessionId)).toEqual([undefined, 'current', undefined])
    await settle()
  })

  it('withdraws restored missing conversations only after indexing settles, preserving a live runtime question', async () => {
    const first = desktop()
    await first.service.update({ needsInput: true, turnFinished: true, detail: 'preview' })
    first.service.post('deleted', 'turn-finished', 'private', 'reply')
    first.service.post('closed-question', 'needs-input', 'question', '')
    first.service.post('live-question', 'needs-input', 'approval', '')
    await settle()
    const [deleted, closed, live] = first.posts().map(p => p.id)
    first.service.dispose()
    const second = desktop()
    const runtimeInput = (id: string) => id === 'live-question'
    second.service.reconcile(new Map(), new Set(), false, runtimeInput)
    await settle()
    expect(second.requests).toEqual([])
    second.service.reconcile(new Map(), new Set(), true, runtimeInput)
    await settle()
    expect(second.requests).toEqual([{ op: 'remove', ids: [deleted, closed] }])
    expect(second.service.claim(deleted)).toBeNull()
    expect(second.service.claim(closed)).toBeNull()
    expect(second.service.claim(live)?.sessionId).toBe('live-question')
    await settle()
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

it('supplies only linked terminals and preserves a parked session that did write its own conversation', () => {
  const terminals = ['claude', 'provisional', 'parked', 'linked-parked', 'hidden', 'codex', 'assumed', 'gone'].map(sessionId => ({
    ptyId: sessionId, sessionId, startedAt: 10, agent: ['codex', 'assumed'].includes(sessionId) ? 'codex' : 'claude',
    status: sessionId === 'gone' ? 'exited' : 'busy', provisional: sessionId === 'provisional',
    parkedJob: sessionId.includes('parked') ? { shortId: 'bg', name: 'background' } : null
  } as PtySession))
  const index = new Map([['linked-parked', { messageCount: 1 } as ConversationMeta]])
  const result = notificationLiveSessions(terminals, index, new Set(['hidden']), id => id === 'codex', new Map([['codex', 30]]))
  expect(result.map(p => [p.sessionId, p.startedAt])).toEqual([['claude', 10], ['linked-parked', 10], ['codex', 30]])
})
