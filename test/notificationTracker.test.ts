import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NotificationTracker, type NotificationLiveSession } from '../src/main/notificationTracker'
import type { NotificationPreferences } from '../src/shared/notifications'
import type { AgentKind, ConversationMeta, ConversationNotificationEvent } from '../src/shared/types'

const both: NotificationPreferences = { needsInput: true, turnFinished: true, detail: 'title' }
const off: NotificationPreferences = { ...both, needsInput: false, turnFinished: false }
const question = (sourceId: string, at = Date.now()): ConversationNotificationEvent => ({ kind: 'needs-input', sourceId, at })
const finish = (sourceId: string, at = Date.now()): ConversationNotificationEvent => ({ kind: 'turn-finished', sourceId, at })
const advance = (ms = 1) => vi.advanceTimersByTime(ms)

function live(
  sessionId: string,
  event?: ConversationNotificationEvent,
  agent: AgentKind = 'claude',
  runtime: number | null = null
): NotificationLiveSession {
  return {
    ptyId: sessionId + '-pty', sessionId, startedAt: 900, agent, inputRequestedAt: runtime,
    meta: {
      sessionId, agent, cwd: '/project', title: 'Title for ' + sessionId, preview: 'Earlier human prompt',
      gitBranch: null, mtime: 0, messageCount: 3, version: null, sizeBytes: 2, model: null,
      outputTokens: 2, inputTokens: 1, contextTokens: 1, firstActivityAt: 900,
      turnState: event?.kind === 'needs-input' ? 'awaiting_input' : event ? 'awaiting' : 'in_progress',
      notificationEvent: event, lastActivityAt: event?.at ?? 900
    }
  }
}

function harness(preferences = both, preview = vi.fn(
  async (_meta: ConversationMeta, _event: ConversationNotificationEvent): Promise<string | null> => 'Short answer'
)) {
  const post = vi.fn<(id: string, kind: ConversationNotificationEvent['kind'], title: string, body: string) => void>()
  const clear = vi.fn<(id: string) => void>()
  const tracker = new NotificationTracker({ post, clear, preview })
  const sync = (sessions: NotificationLiveSession[], visible: string[] = [], prefs = preferences) =>
    tracker.sync(sessions, new Set(visible), prefs)
  sync([])
  advance()
  return { tracker, sync, post, clear, preview }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(1000)
})
afterEach(() => vi.useRealTimers())

describe('NotificationTracker', () => {
  it('keeps both kinds off without work, seeds each switch independently, and consumes existing events', () => {
    const { sync, post, preview } = harness(off)
    const old = live('one', question('old'))
    sync([old])
    expect(vi.getTimerCount()).toBe(0)
    expect(preview).not.toHaveBeenCalled()
    const inputOnly = { ...both, turnFinished: false }
    sync([old], [], inputOnly)
    advance()
    sync([old], [], inputOnly)
    expect(post).not.toHaveBeenCalled()
    const a = live('one', question('new'))
    const b = live('two', finish('baseline'))
    sync([a, b], [], both)
    expect(post.mock.calls).toEqual([['one', 'needs-input', 'Claude Code needs input', 'Title for one']])
    advance()
    sync([a, live('two', finish('new-finish'))], [], both)
    expect(post.mock.calls.at(-1)).toEqual(['two', 'turn-finished', 'Claude Code finished a turn', 'Title for two'])
  })

  it('allows a fast first event after binding, while a resumed terminal ignores its earlier history', () => {
    const { sync, post } = harness()
    const start = Date.now()
    advance(10)
    const fresh = { ...live('fresh', question('first', start + 3)), startedAt: start }
    const old = { ...live('resumed', finish('carryover', start + 1)), startedAt: start + 2 }
    sync([fresh, old])
    sync([fresh, old])
    expect(post.mock.calls.map(([id]) => id)).toEqual(['fresh'])
    sync([fresh, { ...old, meta: live('resumed', finish('next')).meta }])
    expect(post.mock.calls.map(([id]) => id)).toEqual(['fresh', 'resumed'])
  })

  it('does not alert for session history exposed by a real-to-real PTY correction', () => {
    const { sync, post, clear } = harness()
    sync([live('from', question('q'))])
    advance()
    const correction = { ...live('to', question('old')), ptyId: 'from-pty' }
    sync([correction])
    expect(clear.mock.calls).toEqual([['from']])
    expect(post.mock.calls.map(([id]) => id)).toEqual(['from'])
    advance()
    sync([{ ...correction, meta: live('to', question('actual')).meta }])
    expect(post.mock.calls.map(([id]) => id)).toEqual(['from', 'to'])
  })

  it('keeps distinct same-time source IDs, and never replays earlier pending calls as other calls resolve', () => {
    const { sync, post, clear } = harness()
    const a = live('one', question('a'))
    const b = live('one', question('b'))
    sync([a])
    sync([b])
    sync([a])
    sync([b])
    sync([live('one')])
    expect(post.mock.calls).toHaveLength(2)
    expect(clear.mock.calls).toEqual([['one'], ['one']])
  })

  it('suppresses either visible pane, includes late indexing before focus loss, and alerts for other windows', () => {
    const { sync, post, clear } = harness()
    const a = live('left', finish('a'))
    const b = live('right', question('b'))
    sync([a, b, live('other', question('c'))], ['left', 'right'])
    advance(3)
    const readAt = Date.now()
    sync([a, b, live('other', question('c'))])
    advance(4)
    sync([live('left', finish('indexed-late', readAt - 1)), b, live('other', question('c'))])
    expect(post.mock.calls.map(([id]) => id)).toEqual(['other'])
    sync([live('left', finish('after-focus-loss'))])
    expect(post.mock.calls.map(([id]) => id)).toEqual(['other', 'left'])
    expect(clear.mock.calls).toEqual([['other']])
  })

  it('clears reads, new turns and process exits, and preserves an already delivered banner when quitting', () => {
    const { sync, tracker, post, clear } = harness()
    const a = live('a', finish('one'))
    const b = live('b', question('two'))
    const c = live('c', question('three'))
    const d = live('d', finish('four'))
    sync([a, b, c, d])
    tracker.read(['a'])
    sync([a, live('b'), d])
    expect(clear.mock.calls.flat().sort()).toEqual(['a', 'b', 'c'])
    sync([a, live('b'), d])
    tracker.dispose()
    sync([])
    tracker.read(['d'])
    expect(clear).toHaveBeenCalledTimes(3)
    expect(post).toHaveBeenCalledTimes(4)
  })

  it('delivers only the prompt when Codex requests input inside the completion grace period', () => {
    const { sync, post, clear } = harness()
    const completed = finish('t')
    sync([live('c', completed, 'codex')])
    advance(499)
    expect(post).not.toHaveBeenCalled()
    sync([live('c', completed, 'codex', Date.now())])
    expect(post.mock.calls).toEqual([['c', 'needs-input', 'Codex needs input', 'Title for c']])
    advance(1000)
    sync([live('c', completed, 'codex')])
    advance(501)
    expect(clear.mock.calls).toEqual([['c']])
    expect(post).toHaveBeenCalledTimes(1)
  })

  it('uses newer rollout activity to expire an unacknowledged runtime question', () => {
    const { sync, post, clear } = harness()
    const runtime = Date.now()
    sync([live('c', undefined, 'codex', runtime)])
    advance()
    sync([live('c', finish('later'), 'codex', runtime)])
    advance(500)
    expect(post.mock.calls.map(([, kind]) => kind)).toEqual(['needs-input', 'turn-finished'])
    expect(clear.mock.calls).toEqual([['c']])
  })

  it('ignores stale metadata first indexed after an explicit read', () => {
    const { sync, tracker, post } = harness()
    sync([live('a')])
    const late = finish('already read')
    advance()
    tracker.read(['a'])
    advance()
    sync([live('a', late)])
    sync([live('a', question('new'))])
    expect(post.mock.calls.map(([, kind]) => kind)).toEqual(['needs-input'])
  })

  it('drops unattributable or delegated metadata before consulting its runtime signal', () => {
    const { sync, post, clear } = harness()
    const c = live('c', question('q'), 'codex', Date.now())
    sync([c])
    const wrong = { ...c.meta!, sessionId: 'elsewhere' }
    const delegated = { ...c.meta!, codexSubagent: true }
    const pending = { ...c.meta!, provisional: true }
    for (const meta of [wrong, delegated, pending]) {
      advance()
      sync([{ ...c, meta, inputRequestedAt: Date.now() }])
    }
    expect(clear.mock.calls).toEqual([['c']])
    expect(post).toHaveBeenCalledTimes(1)
  })

  it('replaces a delivered Codex completion when a later approval arrives', () => {
    const { sync, post, clear } = harness()
    const completed = finish('t')
    sync([live('c', completed, 'codex')])
    advance(499)
    expect(post).not.toHaveBeenCalled()
    advance()
    expect(post.mock.calls[0]?.[1]).toBe('turn-finished')
    sync([live('c', completed, 'codex', Date.now())])
    expect(post.mock.calls.map(([, kind]) => kind)).toEqual(['turn-finished', 'needs-input'])
    expect(clear.mock.calls).toEqual([['c']])
  })

  it.each(['rollout', 'runtime'])('merges repeated OSC and structured questions in %s-first order', (first) => {
    const { sync, post } = harness()
    const q = question('q')
    sync([live('c', first === 'rollout' ? q : undefined, 'codex', first === 'runtime' ? Date.now() : null)])
    advance()
    sync([live('c', q, 'codex', Date.now())])
    advance()
    sync([live('c', q, 'codex', Date.now())])
    expect(post).toHaveBeenCalledTimes(1)
    advance()
    sync([live('c', question('different call'), 'codex', Date.now())])
    expect(post).toHaveBeenCalledTimes(2)
  })

  it('clears an answered OSC and ignores its late rollout while allowing another runtime request immediately', () => {
    const { sync, post, clear } = harness()
    const old = question('late')
    sync([live('c', undefined, 'codex', Date.now())])
    advance()
    sync([live('c', undefined, 'codex')])
    advance()
    sync([live('c', old, 'codex')])
    expect(clear.mock.calls).toEqual([['c']])
    expect(post).toHaveBeenCalledTimes(1)
    advance()
    sync([live('c', old, 'codex', Date.now())])
    expect(post).toHaveBeenCalledTimes(2)
  })

  it('accepts a newly timestamped call after a prior answered call with the same ID', () => {
    const { sync, post } = harness()
    const old = question('call')
    sync([live('c', old, 'codex', Date.now())])
    advance()
    sync([live('c', old, 'codex')])
    advance()
    sync([live('c', question('call'), 'codex')])
    expect(post).toHaveBeenCalledTimes(2)
  })

  it('clears a question on explicit input even when its newer rollout already outranks the OSC clock', () => {
    const { sync, clear, post } = harness()
    const runtime = Date.now()
    sync([live('c', undefined, 'codex', runtime)])
    advance()
    const q = question('q')
    sync([live('c', q, 'codex', runtime)])
    advance()
    sync([live('c', q, 'codex')])
    expect(clear.mock.calls).toEqual([['c']])
    expect(post).toHaveBeenCalledTimes(1)
  })

  it('cancels a pending finish when an input request is suppressed by preferences, and never replays it', () => {
    const { sync, post } = harness({ ...both, needsInput: false })
    const done = finish('done')
    sync([live('c', done, 'codex')])
    advance(50)
    sync([live('c', done, 'codex', Date.now())])
    sync([live('c', done, 'codex')])
    advance(1000)
    expect(post).not.toHaveBeenCalled()
  })

  it('uses only the agent and event for generic detail and never reads a preview', () => {
    const { sync, post, preview } = harness({ ...both, detail: 'generic' })
    const event = question('example')
    sync([live('sensitive-name', event), live('c', event, 'codex')])
    expect(post.mock.calls.map(([, , title, body]) => [title, body])).toEqual([
      ['Claude Code needs input', ''], ['Codex needs input', '']
    ])
    expect(preview).not.toHaveBeenCalled()
  })

  it('passes the exact structured event to preview, while a runtime-only request uses the title immediately', async () => {
    const { sync, post, preview } = harness({ ...both, detail: 'preview' })
    const q = question('q')
    const a = live('a', q)
    sync([a, live('c', undefined, 'codex', Date.now())])
    expect(preview.mock.calls).toEqual([[a.meta, q]])
    expect(post.mock.calls).toEqual([['c', 'needs-input', 'Codex needs input', 'Title for c']])
    await vi.advanceTimersByTimeAsync(0)
    expect(post.mock.calls.at(-1)).toEqual(['a', 'needs-input', 'Claude Code needs input', 'Title for a\nShort answer'])
  })

  it.each(['tighten', 'disable', 'read', 'view', 'exit', 'resolve', 'quit'])('cancels pending preview on %s', async (change) => {
    let resolve!: (text: string) => void
    const get = vi.fn((_meta: ConversationMeta, _event: ConversationNotificationEvent) =>
      new Promise<string>((r) => { resolve = r }))
    const { sync, post, tracker } = harness({ ...both, detail: 'preview' }, get)
    const a = live('a', question('q'))
    sync([a])
    if (change === 'tighten') sync([a], [], both)
    if (change === 'disable') sync([a], [], { ...both, needsInput: false })
    if (change === 'read') tracker.read(['a'])
    if (change === 'view') sync([a], ['a'])
    if (change === 'exit') sync([])
    if (change === 'resolve') sync([live('a')])
    if (change === 'quit') tracker.dispose()
    resolve('private')
    await vi.advanceTimersByTimeAsync(200)
    expect(post).not.toHaveBeenCalled()
  })

  it('falls back to title detail on preview failure or timeout and ignores a late result', async () => {
    let resolve!: (text: string) => void
    const preview = vi.fn(async (_meta: ConversationMeta, _event: ConversationNotificationEvent): Promise<string | null> => null)
      .mockRejectedValueOnce(new Error('source missing'))
      .mockImplementationOnce(() => new Promise((r) => { resolve = r }))
    const { sync, post } = harness({ ...both, detail: 'preview' }, preview)
    sync([live('a', question('q')), live('b', finish('f'))])
    await vi.advanceTimersByTimeAsync(100)
    resolve('too late')
    await vi.advanceTimersByTimeAsync(0)
    expect(post.mock.calls.map(([, , , body]) => body)).toEqual(['Title for a', 'Title for b'])
  })

  it('cannot replace a newer notification with an older preview that finishes out of order', async () => {
    let finishFirst!: (text: string) => void
    const preview = vi.fn(async (_meta: ConversationMeta, _event: ConversationNotificationEvent): Promise<string | null> => 'New answer')
      .mockImplementationOnce(() => new Promise((r) => { finishFirst = r }))
    const { sync, post } = harness({ ...both, detail: 'preview' }, preview)
    sync([live('a', question('old'))])
    advance()
    sync([live('a', finish('new'))])
    await vi.advanceTimersByTimeAsync(0)
    finishFirst('Stale question')
    await vi.advanceTimersByTimeAsync(0)
    expect(post.mock.calls).toEqual([['a', 'turn-finished', 'Claude Code finished a turn', 'Title for a\nNew answer']])
  })

  it('withdraws delivered private detail on tightening or disable without raising it again after reenable', async () => {
    const { sync, post, clear } = harness({ ...both, detail: 'preview' })
    const a = live('a', question('q'))
    sync([a])
    await vi.advanceTimersByTimeAsync(0)
    sync([a], [], both)
    sync([a], [], off)
    sync([a], [], both)
    expect(clear.mock.calls).toEqual([['a']])
    expect(post).toHaveBeenCalledTimes(1)
    advance()
    sync([live('a', question('other'))], [], both)
    sync([], [], off)
    expect(clear.mock.calls).toEqual([['a'], ['a']])
  })
})
