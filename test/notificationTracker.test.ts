import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NotificationTracker, type NotificationLiveSession } from '../src/main/notificationTracker'
import { namedNotificationIds, notificationLiveSessions } from '../src/main/notificationLive'
import { extractCodexMetaFromText } from '../src/main/sessions/codexParser'
import type { NotificationPreferences } from '../src/shared/notifications'
import type { AgentKind, ConversationMeta, ConversationNotificationEvent, PtySession } from '../src/shared/types'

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
), owns: (pty: NotificationLiveSession, pending: () => boolean) => boolean | Promise<boolean> = () => true) {
  const post = vi.fn<(id: string, kind: ConversationNotificationEvent['kind'], title: string, body: string) => void>()
  const clear = vi.fn<(id: string) => void>()
  const tracker = new NotificationTracker({ post: (id, kind, title, body) => post(id, kind, title, body),
    matchedQuestion: vi.fn(), clear, preview, owns })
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

function codexInputReplay() {
  const iso = (at: number) => new Date(at).toISOString()
  const call = (at: number, id: string) => ({ type: 'response_item', timestamp: iso(at),
    payload: { type: 'function_call', name: 'request_user_input', call_id: id } })
  const output = (at: number, id: string) => ({ type: 'response_item', timestamp: iso(at),
    payload: { type: 'function_call_output', call_id: id } })
  const turn = (at: number, type: 'task_complete' | 'task_started') => ({ type: 'event_msg', timestamp: iso(at),
    payload: { type, turn_id: 't' } })
  const q = call(1200, 'q')
  const answer = output(1300, 'q')
  const parse = (...tail: object[]) => {
    const rows = [
      { type: 'session_meta', payload: { cwd: '/sample' } },
      { type: 'event_msg', timestamp: iso(1010), payload: { type: 'user_message', message: 'Begin' } },
      { type: 'event_msg', timestamp: iso(1020), payload: { type: 'task_started', turn_id: 't' } },
      ...tail
    ]
    return extractCodexMetaFromText(rows.map(row => JSON.stringify(row)).join('\n'), 'c', Date.now(), 1)!
  }
  const acrossTurn = (at: number, type: 'task_complete' | 'task_started' = 'task_complete') => {
    const boundary = turn(at, type)
    return at < 1300 ? parse(q, boundary, answer) : parse(q, answer, boundary)
  }
  const deliveries: (number | 'clear')[] = []
  const tracker = new NotificationTracker({
    owns: () => true, preview: async () => null, matchedQuestion: () => {},
    post: (_id, _kind, _title, _body, evidence) => { deliveries.push(evidence.at) },
    clear: () => { deliveries.push('clear') }
  })
  const prefs = { ...both, turnFinished: false }
  tracker.sync([], new Set(), prefs)
  const publish = (now: number, meta: ConversationMeta, receipt: number | null, visible = false) => {
    vi.setSystemTime(now)
    tracker.sync([{ ...live('c', undefined, 'codex', receipt), meta }], new Set(visible ? ['c'] : []), prefs)
  }
  return { publish, deliveries, initial: parse(), asking: parse(q), answered: parse(q, answer), acrossTurn,
    turnOnly: (at: number, type: 'task_complete' | 'task_started') => parse(turn(at, type)),
    reusedId: parse(q, output(1230, 'q'), call(1240, 'q'), answer),
    parallelCall: parse(q, call(1200, 'other'), answer, output(1310, 'other')),
    otherPending: parse(q, call(1245, 'other'), answer) }
}

describe('NotificationTracker', () => {
  it.each(['answered', 'reusedId', 'parallelCall'] as const)(
    'matches a late answer after an explicit terminal clear by call ID and request time (%s)', source => {
      const r = codexInputReplay()
      r.publish(1190, r.initial, 1190)
      r.publish(1210, r.asking, 1190)
      r.publish(1215, r.asking, 1190, true)
      r.publish(1220, r.asking, null, true)
      r.publish(1230, r.asking, null)
      r.publish(1250, r.asking, 1250)
      r.publish(1400, r.asking, 1400)
      r.publish(1450, r[source], 1400)
      r.publish(1460, r[source], 1400)
      expect(r.deliveries).toEqual(source === 'answered' ? [1190, 'clear', 1250] : [1190, 'clear', 1250, 'clear'])
    })

  it.each(['index first', 'receipt first'])('posts both receipts on opposite sides of a completed turn (%s)', order => {
    const r = codexInputReplay()
    const ended = r.turnOnly(1350, 'task_complete')
    r.publish(1100, r.initial, 1100)
    if (order === 'index first') r.publish(1380, ended, 1100)
    r.publish(1400, order === 'index first' ? ended : r.initial, 1400)
    r.publish(1450, ended, 1400)
    r.publish(1460, ended, 1400)
    r.publish(1500, ended, 1500)
    expect(r.deliveries).toEqual([1100, 'clear', 1400])
  })

  it.each(['none', 'first receipt', 'last receipt'])('coalesces repeated receipts without a strict turn boundary (%s)', edge => {
    const r = codexInputReplay()
    r.publish(1100, r.initial, 1100)
    r.publish(1400, r.initial, 1400)
    const indexed = edge === 'none' ? r.initial : r.turnOnly(edge === 'first receipt' ? 1100 : 1400, 'task_started')
    r.publish(1450, indexed, 1400)
    expect(r.deliveries).toEqual(edge === 'last receipt' ? [1100, 'clear'] : [1100])
  })

  it('keeps the first receipt available to a late answer when completion coincides with that receipt', () => {
    const r = codexInputReplay()
    r.publish(1250, r.initial, 1250)
    r.publish(1400, r.initial, 1400)
    r.publish(1450, r.turnOnly(1250, 'task_complete'), 1400)
    r.publish(1460, r.acrossTurn(1250), 1400)
    expect(r.deliveries).toEqual([1250, 'clear'])
  })

  it.each(['receipt first', 'index first'] as const)('recognizes the approval beyond a completed turn (%s)', order => {
    const r = codexInputReplay()
    const ended = r.acrossTurn(1350)
    r.publish(1100, r.initial, 1100)
    r.publish(1220, r.asking, 1100)
    if (order === 'index first') r.publish(1380, ended, 1100)
    r.publish(1400, order === 'receipt first' ? r.asking : ended, 1400)
    r.publish(1450, ended, 1400)
    r.publish(1500, ended, 1400)
    expect(r.deliveries).toEqual([1100, 'clear', 1400])
  })

  it('suppresses the old visible question but delivers the distinct approval beyond its turn', () => {
    const r = codexInputReplay()
    r.publish(1100, r.initial, 1100, true)
    r.publish(1220, r.asking, 1100, true)
    r.publish(1320, r.asking, 1100)
    r.publish(1400, r.asking, 1400)
    r.publish(1450, r.acrossTurn(1350), 1400)
    expect(r.deliveries).toEqual([1400])
  })

  it.each(['completion before the answer', 'turn start equal to the receipt'])(
    'consumes an observed repeat when the boundary does not establish a separate approval (%s)', order => {
      const r = codexInputReplay()
      r.publish(1100, r.initial, 1100)
      r.publish(1220, r.asking, 1100)
      r.publish(1400, r.asking, 1400)
      const indexed = order === 'completion before the answer' ? r.acrossTurn(1250) : r.acrossTurn(1400, 'task_started')
      r.publish(1450, indexed, 1400)
      expect(r.deliveries).toEqual([1100, 'clear'])
      r.publish(1500, indexed, 1500)
      expect(r.deliveries).toEqual([1100, 'clear', 1500])
    })

  it.each(['separately', 'together'])('retires the delivered question when call and answer are indexed %s', mode => {
    const r = codexInputReplay()
    r.publish(1250, r.initial, 1250)
    if (mode === 'separately') r.publish(1260, r.asking, 1250)
    r.publish(1400, mode === 'separately' ? r.asking : r.initial, 1400)
    r.publish(1450, r.answered, 1400)
    r.publish(1460, r.answered, 1400)
    expect(r.deliveries).toEqual([1250, 'clear'])
    r.publish(1500, r.answered, 1500)
    expect(r.deliveries).toEqual([1250, 'clear', 1500])
  })

  it.each([1150, 1350])('keeps an anonymous receipt outside the recorded call lifetime (%d)', first => {
    const r = codexInputReplay()
    r.publish(first, r.initial, first)
    r.publish(1400, r.initial, 1400)
    r.publish(1450, r.answered, 1400)
    expect(r.deliveries).toEqual([first])
  })

  it.each([1200, 1300])('settles an anonymous receipt at either endpoint of the recorded call (%d)', first => {
    const r = codexInputReplay()
    r.publish(first, r.initial, first)
    r.publish(1400, r.initial, 1400)
    r.publish(1450, r.answered, 1400)
    expect(r.deliveries).toEqual([first, 'clear'])
  })

  it('keeps the anonymous approval when the old call stayed open across a completed turn', () => {
    const r = codexInputReplay()
    r.publish(1250, r.initial, 1250)
    r.publish(1400, r.initial, 1400)
    r.publish(1450, r.acrossTurn(1240), 1400)
    expect(r.deliveries).toEqual([1250])
  })

  it('keeps an anonymous receipt when a different still-open call also accounts for it', () => {
    const r = codexInputReplay()
    r.publish(1250, r.initial, 1250)
    r.publish(1400, r.initial, 1400)
    r.publish(1450, r.otherPending, 1400)
    expect(r.deliveries).toEqual([1250])
  })

  it('remembers which indexed call settled the receipt when another pending call appears later', () => {
    const r = codexInputReplay()
    r.publish(1230, r.initial, 1230)
    r.publish(1400, r.initial, 1400)
    r.publish(1450, r.answered, 1400)
    r.publish(1460, r.otherPending, 1400)
    expect(r.deliveries).toEqual([1230, 'clear', 1245])
  })

  it.each(['terminal', 'rollout', 'first receipt after answer', 'answer and fresh receipt together'] as const)(
    'settles a delivered call against the first terminal receipt (%s)', order => {
      const { sync, post, clear, tracker } = harness()
      const session = live('c', undefined, 'codex')
      const iso = (at: number) => new Date(at).toISOString()
      const rows: object[] = [
        { type: 'session_meta', payload: { cwd: '/sample' } },
        { type: 'event_msg', timestamp: iso(1010), payload: { type: 'user_message', message: 'Start' } },
        { type: 'event_msg', timestamp: iso(1020), payload: { type: 'task_started', turn_id: 't' } }
      ]
      const parse = () => extractCodexMetaFromText(rows.map(row => JSON.stringify(row)).join('\n'), 'c', Date.now(), 1)!
      const first = order === 'terminal' ? 1100 : order === 'first receipt after answer' ? 1350 : 1250
      if (order === 'terminal') {
        vi.setSystemTime(first)
        sync([{ ...session, meta: parse(), inputRequestedAt: first }])
      }
      vi.setSystemTime(1200)
      rows.push({ type: 'response_item', timestamp: iso(1200), payload: { type: 'function_call', name: 'request_user_input', call_id: 'q' } })
      const asking = parse()
      sync([{ ...session, meta: asking, inputRequestedAt: order === 'terminal' ? first : null }])
      vi.setSystemTime(Math.max(first, 1201))
      sync([{ ...session, meta: asking, inputRequestedAt: first }])
      expect(post.mock.calls.map(([, kind]) => kind)).toEqual(['needs-input'])
      expect(clear).not.toHaveBeenCalled()
      if (order === 'answer and fresh receipt together') {
        vi.setSystemTime(1350)
        tracker.read(['c'])
      }

      // Exercise the repeat arriving before that index pass, and a fresh receipt arriving with it.
      vi.setSystemTime(1400)
      if (order !== 'answer and fresh receipt together') sync([{ ...session, meta: asking, inputRequestedAt: 1400 }])
      rows.push({ type: 'response_item', timestamp: iso(1300), payload: { type: 'function_call_output', call_id: 'q' } })
      const answered = parse()
      vi.setSystemTime(1450)
      sync([{ ...session, meta: answered, inputRequestedAt: 1400 }])
      sync([{ ...session, meta: answered, inputRequestedAt: 1400 }])
      const separate = order === 'first receipt after answer' || order === 'answer and fresh receipt together'
      expect(post).toHaveBeenCalledTimes(separate ? 2 : 1)
      expect(clear.mock.calls).toEqual([['c']])

      if (separate) {
        sync([{ ...session, meta: answered, inputRequestedAt: null }])
        expect(clear.mock.calls).toEqual([['c'], ['c']])
      }
      vi.setSystemTime(1500)
      sync([{ ...session, meta: answered, inputRequestedAt: 1500 }])
      expect(post).toHaveBeenCalledTimes(separate ? 3 : 2)
    })

  it.each(['other ID', 'earlier occurrence'])('keeps a delivered question when the indexed answer is for %s', other => {
    const { sync, post, clear } = harness()
    const q = question('q', 1100)
    vi.setSystemTime(1150)
    const asking = live('c', q, 'codex', 1150)
    sync([asking])
    vi.setSystemTime(1300)
    const repeat = { ...asking, inputRequestedAt: 1300 }
    sync([repeat])
    const answer = { sourceId: other === 'other ID' ? 'other' : 'q', requestedAt: other === 'other ID' ? 1100 : 1090, answeredAt: 1200 }
    sync([{ ...repeat, meta: { ...asking.meta!, lastInputAnswer: answer } }])
    expect(post).toHaveBeenCalledTimes(1)
    expect(clear).not.toHaveBeenCalled()
  })

  it('does not carry a superseded receipt into a different call’s later approval', () => {
    const { sync, post, clear } = harness()
    vi.setSystemTime(1100)
    sync([live('c', undefined, 'codex', 1100)])
    vi.setSystemTime(1300)
    const next = live('c', question('second', 1250), 'codex', 1100)
    next.meta!.lastInputAnswer = { sourceId: 'first', requestedAt: 1050, answeredAt: 1200 }
    sync([next])
    vi.setSystemTime(1500)
    sync([{ ...next, inputRequestedAt: 1450 }])
    const answered = live('c', undefined, 'codex', 1450)
    answered.meta!.lastInputAnswer = { sourceId: 'second', requestedAt: 1250, answeredAt: 1400 }
    answered.meta!.lastActivityAt = 1400
    sync([answered])
    expect(post).toHaveBeenCalledTimes(3)
    expect(clear.mock.calls).toEqual([['c'], ['c']])
  })

  it.each(['answered', 'terminal cleared', 'no answer', 'answer before signal'] as const)(
    'attributes pre-bind reads across same-turn Codex questions (%s)', mode => {
      const { sync, tracker, post } = harness()
      const firstSignal = Date.now()
      const pending = { ...live('pending', undefined, 'codex', firstSignal), awaitingIdentity: 'provisional' as const }
      sync([pending], ['pending'])
      advance()
      sync([pending], [])
      advance(5)
      const iso = (at: number) => new Date(at).toISOString()
      const call = (at: number, id: string) => ({ type: 'response_item', timestamp: iso(at),
        payload: { type: 'function_call', name: 'request_user_input', call_id: id } })
      const rows: object[] = [
        { type: 'session_meta', payload: { cwd: '/work' } },
        { type: 'event_msg', timestamp: iso(firstSignal - 3), payload: { type: 'user_message', message: 'Continue' } },
        call(firstSignal - 2, 'first')
      ]
      if (mode !== 'no answer') rows.push({ type: 'response_item',
        timestamp: iso(mode === 'answer before signal' ? firstSignal - 1 : firstSignal + 2),
        payload: { type: 'function_call_output', call_id: 'first' } })
      rows.push(call(firstSignal + 4, 'second'))
      const meta = extractCodexMetaFromText(rows.map(r => JSON.stringify(r)).join('\n'), 'bound', Date.now(), 1)!
      tracker.bindInitial(pending.ptyId, 'pending', 'bound')
      const bound = { ...live('bound', undefined, 'codex', mode === 'terminal cleared' ? null : Date.now()),
        ptyId: pending.ptyId, meta }
      sync([bound])
      sync([bound])
      expect(post.mock.calls.map(([id]) => id)).toEqual(mode === 'answered' || mode === 'terminal cleared' ? ['bound'] : [])
    })

  it.each(['same', 'later turn', 'cleared on bind', 'equal boundary'] as const)('attributes a pre-bind read to the original question (%s)', mode => {
    const { sync, tracker, post } = harness()
    const old = Date.now()
    const pending = { ...live('placeholder', undefined, 'codex', old), awaitingIdentity: 'provisional' as const }
    sync([pending], ['placeholder'])
    advance()
    sync([pending], [])
    advance()
    const boundary = Date.now()
    advance()
    const later = live('real', question('indexed'), 'codex', mode === 'cleared on bind' ? null : old)
    later.meta!.turnStartedAt = mode === 'same' ? old - 1 : mode === 'equal boundary' ? Date.now() : boundary
    tracker.bindInitial(pending.ptyId, 'placeholder', 'real')
    sync([{ ...later, ptyId: pending.ptyId }])
    expect(post.mock.calls.map(([id]) => id)).toEqual(mode === 'later turn' || mode === 'cleared on bind' ? ['real'] : [])
  })

  it.each(['turn_aborted', 'task_started', 'task_complete'])('separates a later approval across %s in either publication order', (boundary) => {
    for (const order of ['rollout-first', 'terminal-first']) {
      const { sync, post } = harness()
      const iso = (at: number) => new Date(at).toISOString()
      const ask = Date.now()
      const reset = ask + 4
      const approval = ask + 8
      const records: object[] = [
        { type: 'session_meta', payload: { cwd: '/sample' } },
        { type: 'event_msg', timestamp: iso(ask - 2), payload: { type: 'user_message', message: 'Start' } },
        { type: 'response_item', timestamp: iso(ask), payload: { type: 'function_call', name: 'request_user_input', call_id: 'call' } }
      ]
      const parse = () => extractCodexMetaFromText(records.map(row => JSON.stringify(row)).join('\n'), 'c', Date.now(), 1)!
      const session = live('c', undefined, 'codex')
      const old = parse()
      sync([{ ...session, meta: old }], ['c'])
      advance()
      sync([{ ...session, meta: old }])
      records.push({ type: 'event_msg', timestamp: iso(reset), payload: { type: boundary } })
      const next = parse()
      vi.setSystemTime(approval)
      if (order === 'rollout-first') sync([{ ...session, meta: next }])
      else sync([{ ...session, meta: old, inputRequestedAt: approval }])
      sync([{ ...session, meta: next, inputRequestedAt: approval }])
      sync([{ ...session, meta: next, inputRequestedAt: approval }])
      expect(post.mock.calls.map(([, kind]) => kind), order).toEqual(['needs-input'])
    }
  })

  it.each(['at old question', 'at runtime', 'after runtime'])('does not infer two questions when the turn boundary falls %s', (order) => {
    const { sync, post } = harness()
    const ask = Date.now()
    const approval = ask + 6
    const boundary = order === 'at old question' ? ask : order === 'at runtime' ? approval : approval + 2
    const current = live('c', question('q', ask), 'codex')
    sync([current], ['c'])
    advance()
    sync([current])
    vi.setSystemTime(approval)
    sync([{ ...current, inputRequestedAt: approval }])
    vi.setSystemTime(approval + 5)
    const ended = live('c', undefined, 'codex', Date.now())
    ended.meta!.turnEndedAt = boundary
    sync([ended])
    expect(post).not.toHaveBeenCalled()
  })

  it('recognizes a reused structured call ID when its prior answer and replacement arrive together', () => {
    const { sync, post } = harness()
    const ask = Date.now()
    const iso = (at: number) => new Date(at).toISOString()
    const call = (at: number) => ({ type: 'response_item', timestamp: iso(at), payload: {
      type: 'function_call', name: 'request_user_input', call_id: 'same-id'
    } })
    const records: object[] = [
      { type: 'session_meta', payload: { cwd: '/sample' } },
      { type: 'event_msg', timestamp: iso(ask - 2), payload: { type: 'user_message', message: 'Start' } }, call(ask)
    ]
    const publish = (visible: string[]) => sync([{ ...live('c', undefined, 'codex'), meta:
      extractCodexMetaFromText(records.map(row => JSON.stringify(row)).join('\n'), 'c', Date.now(), 1)! }], visible)
    publish(['c'])
    advance()
    publish([])
    records.push({ type: 'response_item', timestamp: iso(ask + 2), payload: { type: 'function_call_output', call_id: 'same-id' } },
      call(ask + 3))
    vi.setSystemTime(ask + 4)
    publish([])
    publish([])
    expect(post.mock.calls.map(([, kind]) => kind)).toEqual(['needs-input'])
  })

  it('withdraws a runtime prompt when a turn start overtakes it and allows a subsequent terminal signal', () => {
    const { sync, post, clear } = harness()
    const first = Date.now()
    const session = live('c', undefined, 'codex', first)
    session.meta!.turnState = 'awaiting_input'
    sync([session])
    advance()
    const restarted = { ...session, meta: { ...session.meta!, turnStartedAt: Date.now() } }
    sync([restarted])
    expect(clear.mock.calls).toEqual([['c']])
    advance()
    sync([{ ...restarted, inputRequestedAt: Date.now() }])
    expect(post.mock.calls.map(([, kind]) => kind)).toEqual(['needs-input', 'needs-input'])
  })

  it.each(['before', 'when', 'after'] as const)('distinguishes an OSC first observed %s a pending call was answered', (order) => {
    const { sync, post } = harness()
    const iso = (at: number) => new Date(at).toISOString()
    const ask = Date.now()
    const answer = ask + 4
    const firstOsc = order === 'before' ? ask + 2 : order === 'after' ? ask + 6 : answer
    const records: object[] = [
      { type: 'session_meta', timestamp: iso(900), payload: { cwd: '/project' } },
      { type: 'event_msg', timestamp: iso(910), payload: { type: 'user_message', message: 'Please begin.' } },
      { type: 'event_msg', timestamp: iso(911), payload: { type: 'task_started', turn_id: 'turn' } },
      { type: 'response_item', timestamp: iso(ask), payload: { type: 'function_call', name: 'request_user_input', call_id: 'first' } }
    ]
    const meta = () => extractCodexMetaFromText(records.map(r => JSON.stringify(r)).join('\n'), 'c', Date.now(), 1)!
    const waiting = meta()
    const session = live('c', undefined, 'codex')
    sync([{ ...session, meta: waiting }], ['c'])
    advance()
    sync([{ ...session, meta: waiting }])
    vi.setSystemTime(firstOsc)
    sync([{ ...session, meta: waiting, inputRequestedAt: firstOsc }])
    // By the next pass even a duplicate OSC can have a receipt time newer than the answer.
    vi.setSystemTime(answer + 8)
    sync([{ ...session, meta: waiting, inputRequestedAt: Date.now() }])
    records.push({ type: 'response_item', timestamp: iso(answer), payload: { type: 'function_call_output', call_id: 'first' } })
    // The latest activity can fall after the new request. Only the matching call's answer separates them.
    records.push({ type: 'event_msg', timestamp: iso(answer + 3), payload: { type: 'agent_message', message: 'Continuing.' } })
    const answered = { ...session, meta: meta(), inputRequestedAt: Date.now() }
    sync([answered])
    sync([answered])
    expect(post.mock.calls.map(([, kind]) => kind)).toEqual(order === 'after' ? ['needs-input'] : [])
  })

  it('retains a parked Claude parent’s read and visibility baselines until its own transcript is indexed', () => {
    const { tracker, post } = harness()
    const ids = ['viewed', 'read', 'away']
    const ptys = ids.map(id => ({ ...live(id), status: 'idle', provisional: false,
      parkedJob: { shortId: 'abc123', name: 'Other job' } } as unknown as PtySession))
    const index = new Map<string, ConversationMeta>()
    const sync = (visible: string[]) => tracker.sync(
      notificationLiveSessions(ptys, index, new Set(), () => true, new Map()), new Set(visible), both)
    sync(['viewed'])
    const q = question('first parent event')
    advance()
    tracker.read(['read'])
    sync([])
    advance()
    for (const id of ids) index.set(id, live(id, q).meta!)
    sync([])
    expect(post.mock.calls.map(([id]) => id)).toEqual(['away'])
  })

  it.each(['different call', 'earlier use of this call ID'])('does not split a question using the answer to a %s', (caseName) => {
    const { sync, post } = harness()
    const q = question('call')
    const original = live('c', q, 'codex')
    sync([original], ['c'])
    advance()
    sync([original])
    advance()
    const osc = Date.now()
    sync([{ ...original, inputRequestedAt: osc }])
    const earlierCall = caseName === 'different call' ? { sourceId: 'another', requestedAt: q.at } :
      { sourceId: q.sourceId, requestedAt: q.at - 5 }
    const withoutQuestion = live('c', undefined, 'codex', osc)
    withoutQuestion.meta!.lastInputAnswer = { ...earlierCall, answeredAt: q.at }
    sync([withoutQuestion])
    expect(post).not.toHaveBeenCalled()
  })

  it('retains foreground and explicit-read timestamps through first confirmation without losing an unseen fast turn', () => {
    const { sync, tracker, post } = harness()
    const pending = (id: string) => ({ ...live(id, undefined, 'codex'), awaitingIdentity: 'provisional' as const })
    sync([pending('placeholder'), pending('resumed'), pending('unseen')], ['placeholder'])
    advance()
    const seen = question('earlier')
    tracker.read(['resumed'])
    sync([pending('placeholder'), pending('resumed'), pending('unseen')])
    advance()
    tracker.bindInitial('placeholder-pty', 'placeholder', 'named')
    const bound = { ...live('named', seen, 'codex'), ptyId: 'placeholder-pty' }
    sync([bound, live('resumed', seen, 'codex'), live('unseen', seen, 'codex')])
    expect(post.mock.calls.map(([id]) => id)).toEqual(['unseen'])
    advance()
    sync([{ ...bound, meta: live('named', question('later'), 'codex').meta }, live('resumed', question('fresh'), 'codex')])
    expect(post.mock.calls.map(([id]) => id)).toEqual(['unseen', 'named', 'resumed'])
  })

  it('keeps both visible pane identities coherent across an initial bind, including a late placeholder report', () => {
    const { sync, tracker, post, clear } = harness()
    const before = new Set(['other', 'placeholder'])
    const initial = new Map<string, { from: string; to: string }>()
    sync([{ ...live('placeholder', undefined, 'codex'), awaitingIdentity: 'provisional' as const }], [...before])
    tracker.bindInitial('placeholder-pty', 'placeholder', 'actual')
    initial.set('placeholder-pty', { from: 'placeholder', to: 'actual' })
    advance()
    const bound = { ...live('actual', question('first'), 'codex'), ptyId: 'placeholder-pty' }
    const visible = [...namedNotificationIds(before, initial)]
    expect(visible.sort()).toEqual(['actual', 'other'])
    sync([bound, live('other', finish('done'))], visible)
    advance()
    sync([{ ...bound, meta: live('actual', question('second'), 'codex').meta }], [...namedNotificationIds(before, initial)])
    expect(post).not.toHaveBeenCalled()
    expect(clear).not.toHaveBeenCalled()
  })

  it.each([
    ['a question', question, { ...both, turnFinished: false }],
    ['a finished turn', finish, { ...both, needsInput: false }]
  ] as const)('treats its first sync as the opt-in, ignoring %s from before it', (_name, event, only) => {
    const post = vi.fn()
    const tracker = new NotificationTracker({ post, matchedQuestion: vi.fn(), clear: vi.fn(),
      preview: async () => null, owns: () => true })
    const before = event('before')
    advance(10)
    tracker.sync([live('c', before)], new Set(), only)
    advance()
    expect(post).not.toHaveBeenCalled()
    tracker.sync([live('c', event('after'))], new Set(), only)
    expect(post.mock.calls.map(([id]) => id)).toEqual(['c'])
  })

  it('seeds viewed and previously read events while awaiting confirmation during opt-in', () => {
    const { sync, tracker, post } = harness(off)
    const pty = { ...live('c', question('old'), 'codex'), awaitingIdentity: 'unverified' as const }
    sync([pty], ['c'], both)
    advance()
    sync([pty], [], both)
    const q = question('implicitly seen')
    tracker.read(['c'])
    advance()
    sync([live('c', q, 'codex')], [], both)
    expect(post).not.toHaveBeenCalled()
  })

  it('remembers an indexed ID seen or read apart from its pending PTY without suppressing other IDs', () => {
    const { sync, tracker, post } = harness()
    const ids = ['viewed', 'read', 'unseen']
    const pending = ids.map(id => ({ ...live('pending-' + id, undefined, 'codex'), awaitingIdentity: 'provisional' as const }))
    sync(pending, ['viewed'])
    const old = question('before')
    advance()
    tracker.read(['read'])
    sync(pending, [])
    advance()
    for (const [i, id] of ids.entries()) tracker.bindInitial(pending[i].ptyId, pending[i].sessionId, id)
    sync(ids.map((id, i) => ({ ...live(id, old, 'codex'), ptyId: pending[i].ptyId })))
    expect(post.mock.calls.map(([id]) => id)).toEqual(['unseen'])
  })

  it('preserves an unseen fast question through the provisional ID changing, but consumes an older repeated OSC at enable', () => {
    const { sync, tracker, post } = harness(off)
    const existing = { ...live('old-placeholder', undefined, 'codex', Date.now()), awaitingIdentity: 'provisional' as const }
    sync([existing], [], both)
    advance()
    const fresh = { ...live('new-placeholder', undefined, 'codex', Date.now()), awaitingIdentity: 'provisional' as const }
    sync([{ ...existing, inputRequestedAt: Date.now() }, fresh], [], both)
    tracker.bindInitial(existing.ptyId, existing.sessionId, 'old')
    tracker.bindInitial(fresh.ptyId, fresh.sessionId, 'new')
    advance()
    const q = question('bound')
    sync([existing, fresh].map((p, i) => ({
      ...live(i === 0 ? 'old' : 'new', q, 'codex', Date.now()), ptyId: p.ptyId
    })), [], both)
    expect(post.mock.calls.map(([id]) => id)).toEqual(['new'])
  })

  it('does not publish a late rollout of a runtime question answered before the terminal could be named', () => {
    const { sync, post } = harness()
    const event = question('q')
    const pending = { ...live('c', undefined, 'codex', Date.now()), awaitingIdentity: 'provisional' as const }
    sync([pending])
    advance()
    sync([{ ...pending, inputRequestedAt: null }])
    advance()
    sync([live('c', event, 'codex')])
    expect(post).not.toHaveBeenCalled()
  })

  it.each(['approval', 'question', 'completion'])('never reads or sends for a Codex %s without a fresh local owner', async (source) => {
    const owns = vi.fn(async () => false)
    const { sync, preview, post } = harness({ ...both, detail: 'preview' }, undefined, owns)
    const session = live('c', source === 'completion' ? finish('f') : source === 'question' ? question('q') : undefined,
      'codex', source === 'approval' ? Date.now() : null)
    sync([session])
    sync([session])
    await vi.advanceTimersByTimeAsync(550)
    expect(owns).toHaveBeenCalledTimes(1)
    expect(preview).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()
  })

  it('cancels asynchronous ownership proof when the user reads before the OS replies', async () => {
    let finishProof!: (value: boolean) => void
    const owns = vi.fn((_pty: NotificationLiveSession, _pending: () => boolean) =>
      new Promise<boolean>((resolve) => { finishProof = resolve }))
    const { sync, tracker, preview, post } = harness({ ...both, detail: 'preview' }, undefined, owns)
    sync([live('a', question('q'))])
    const pending = owns.mock.calls[0][1]
    expect(pending()).toBe(true)
    tracker.read(['a'])
    expect(pending()).toBe(false)
    finishProof(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(preview).not.toHaveBeenCalled()
    expect(post).not.toHaveBeenCalled()
  })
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
    expect(post.mock.calls).toEqual([['one', 'needs-input', 'Claude needs input', 'Title for one']])
    advance()
    sync([a, live('two', finish('new-finish'))], [], both)
    expect(post.mock.calls.at(-1)).toEqual(['two', 'turn-finished', 'Claude finished a turn', 'Title for two'])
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
    const other = live('other', question('c'))
    sync([a, b, other], ['left', 'right'])
    advance(3)
    const readAt = Date.now()
    sync([a, b, other])
    advance(4)
    sync([live('left', finish('indexed-late', readAt - 1)), b, other])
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
      ['Claude needs input', ''], ['Codex needs input', '']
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
    expect(post.mock.calls.at(-1)).toEqual(['a', 'needs-input', 'Claude needs input', 'Title for a\nShort answer'])
  })

  it('keeps a Codex banner and its preview when an external title exceeds the native frame limit', async () => {
    const { sync, post } = harness({ ...both, detail: 'preview' })
    const session = live('long-title', question('q'), 'codex')
    const prefix = 'a'.repeat(138) + '😀'
    session.meta!.title = prefix + 'b'.repeat(32769)
    sync([session])
    await vi.advanceTimersByTimeAsync(0)
    const body = post.mock.calls[0]?.[3] ?? ''
    expect(Buffer.byteLength(body)).toBeLessThan(512)
    expect(body).toBe(prefix + '…\nShort answer')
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
    expect(post.mock.calls).toEqual([['a', 'turn-finished', 'Claude finished a turn', 'Title for a\nNew answer']])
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
