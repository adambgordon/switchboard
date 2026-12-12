import { describe, expect, it } from 'vitest'
import {
  applyBatch,
  applySnapshot,
  INITIAL_CHAT_LIVE_STATE,
  mergeChat,
  pruneLive,
  type ChatLiveState,
  type ChatRow
} from '../src/renderer/lib/chatItems'
import type { ChatEvent, ChatItem, ItemKind } from '../src/shared/chatEvents'
import type { Transcript, TranscriptBlock, TranscriptMessage } from '../src/shared/types'

const MATCHED: ReadonlySet<ItemKind> = new Set<ItemKind>(['user', 'assistant', 'tool'])

function item(id: string, over: Partial<ChatItem> = {}): ChatItem {
  return { id, turnId: 't1', kind: 'assistant', status: 'streaming', author: 'agent', startedAt: 0, ...over }
}

function message(uuid: string, blocks: TranscriptBlock[] = [{ kind: 'text', text: uuid }]): TranscriptMessage {
  return { uuid, role: 'assistant', blocks, timestamp: null, isSidechain: false }
}

function transcript(...messages: TranscriptMessage[]): Transcript {
  return { sessionId: 's1', agent: 'claude', cwd: '/work/project', title: 'A conversation', messages }
}

function apply(
  state: ChatLiveState,
  events: ChatEvent[],
  { fileGeneration = 0, generation = state.generation, seq = state.seq + 1 } = {}
): ChatLiveState {
  return applyBatch(state, { sessionId: 's1', generation, seq, events }, fileGeneration)
}

const started = (it: ChatItem): ChatEvent => ({ t: 'item.started', item: it })
const completed = (it: ChatItem, replaces?: string): ChatEvent =>
  replaces === undefined ? { t: 'item.completed', item: it } : { t: 'item.completed', item: it, replaces }
const delta = (id: string, field: 'text' | 'toolInput' | 'output', append: string): ChatEvent => ({
  t: 'item.delta',
  id,
  field,
  append
})
const turnDone = (turnId: string): ChatEvent => ({ t: 'turn.completed', turnId, outcome: 'done' })

function view(rows: readonly ChatRow[]): string[] {
  return rows.map((row) => {
    if (row.source === 'live') return `live ${row.item.id}`
    return row.live ? `file ${row.message.uuid} [${row.live.map((it) => it.id).join(' ')}]` : `file ${row.message.uuid}`
  })
}

const toolUse = (id: string, extra: { done?: true } = {}): TranscriptBlock => ({
  kind: 'tool_use',
  id,
  name: 'Bash',
  input: {},
  ...extra
})
const toolResult = (toolUseId: string): TranscriptBlock => ({ kind: 'tool_result', toolUseId, text: 'ok', isError: false })
const tool = (id: string, over: Partial<ChatItem> = {}): ChatItem =>
  item(id, { kind: 'tool', tool: { name: 'Bash', input: {} }, ...over })

const items = (state: ChatLiveState): ChatItem[] => [...state.items.values()]

describe('mergeChat', () => {
  it('drops a live item once the file has its message id', () => {
    const state = apply(INITIAL_CHAT_LIVE_STATE, [started(item('a')), started(item('b')), started(item('c'))])
    expect(view(mergeChat(transcript(message('u1')), state, 1, MATCHED))).toEqual([
      'file u1',
      'live a',
      'live b',
      'live c'
    ])
    // The matched id is neither the file's last message nor next to the other live items.
    expect(view(mergeChat(transcript(message('u1'), message('b'), message('u3')), state, 2, MATCHED))).toEqual([
      'file u1',
      'file b',
      'file u3',
      'live a',
      'live c'
    ])
  })

  it('drops a live tool item once the file has its result', () => {
    const state = apply(INITIAL_CHAT_LIVE_STATE, [started(item('a')), started(tool('toolu_1')), started(item('b'))])
    const file = transcript(message('m1', [toolUse('toolu_1')]), message('m2'), message('r1', [toolResult('toolu_1')]))
    expect(view(mergeChat(file, state, 1, MATCHED))).toEqual(['file m1', 'file m2', 'file r1', 'live a', 'live b'])
  })

  it('keeps a finished item the file lacks until the file moves past its turn end, then drops it', () => {
    let state = apply(INITIAL_CHAT_LIVE_STATE, [
      started(item('x', { turnId: 't2', status: 'done' })),
      started(item('a', { status: 'done' })),
      started(item('b', { turnId: 't2', status: 'done' }))
    ])
    state = apply(state, [turnDone('t1')], { fileGeneration: 3 })
    // One transcript object for both: a later read can hand back the same object.
    const file = transcript(message('u1'))
    expect(view(mergeChat(file, state, 3, MATCHED))).toEqual(['file u1', 'live x', 'live a', 'live b'])
    expect(view(mergeChat(file, state, 4, MATCHED))).toEqual(['file u1', 'live x', 'live b'])
  })

  it('drops an ephemeral item as soon as its turn ends', () => {
    let state = apply(INITIAL_CHAT_LIVE_STATE, [
      started(item('q', { kind: 'user', author: 'person', status: 'done', ephemeral: true })),
      started(item('n', { status: 'done' })),
      started(item('m', { turnId: 't2', ephemeral: true })),
      started(item('p', { turnId: 't3', ephemeral: true }))
    ])
    expect(view(mergeChat(null, state, 3, MATCHED))).toEqual(['live q', 'live n', 'live m', 'live p'])
    // Two turns ending in one batch, around one still running.
    state = apply(state, [turnDone('t1'), turnDone('t3')], { fileGeneration: 3 })
    expect(view(mergeChat(null, state, 3, MATCHED))).toEqual(['live n', 'live m'])
  })

  it('drops an item of a kind without matched ids as soon as its turn ends', () => {
    let state = apply(INITIAL_CHAT_LIVE_STATE, [
      // Failed, not done: the kind rule must not wait on the done rule.
      started(item('c', { kind: 'command', status: 'failed' })),
      started(item('a', { status: 'done' })),
      started(item('r', { kind: 'reasoning', turnId: 't2' }))
    ])
    expect(view(mergeChat(null, state, 3, MATCHED))).toEqual(['live c', 'live a', 'live r'])
    state = apply(state, [turnDone('t1')], { fileGeneration: 3 })
    expect(view(mergeChat(null, state, 3, MATCHED))).toEqual(['live a', 'live r'])
  })

  it('keeps a finished item of a kind the caller matches until the file moves past its turn end', () => {
    let state = apply(INITIAL_CHAT_LIVE_STATE, [
      started(item('c', { kind: 'command', status: 'done' })),
      started(item('a', { turnId: 't2' }))
    ])
    state = apply(state, [turnDone('t1')], { fileGeneration: 3 })
    const withCommands = new Set<ItemKind>([...MATCHED, 'command'])
    expect(view(mergeChat(null, state, 3, withCommands))).toEqual(['live c', 'live a'])
    expect(pruneLive(state, null, 3, withCommands)).toBe(state)
    expect(view(mergeChat(null, state, 3, MATCHED))).toEqual(['live a'])
  })

  it('keeps a streaming item of a completed turn after the file moves on', () => {
    let state = apply(INITIAL_CHAT_LIVE_STATE, [started(item('d', { status: 'done' })), started(item('s'))])
    state = apply(state, [turnDone('t1')], { fileGeneration: 3 })
    expect(view(mergeChat(null, state, 4, MATCHED))).toEqual(['live s'])
  })

  it('reads a transcript object once across merges', () => {
    const inner = transcript(message('u1'))
    let reads = 0
    const file: Transcript = {
      ...inner,
      get messages() {
        reads += 1
        return inner.messages
      }
    }
    const state = apply(INITIAL_CHAT_LIVE_STATE, [started(item('a', { text: 'A' }))])
    expect(view(mergeChat(file, state, 1, MATCHED))).toEqual(['file u1', 'live a'])
    expect(view(mergeChat(file, apply(state, [delta('a', 'text', '!')]), 1, MATCHED))).toEqual(['file u1', 'live a'])
    expect(reads).toBe(1)
  })

  it('returns the same rows when nothing changed, and keeps the identity of unchanged rows', () => {
    const file = transcript(message('u1'))
    const state = apply(INITIAL_CHAT_LIVE_STATE, [started(item('a', { text: 'A' })), started(item('b', { text: 'B' }))])
    const rows = mergeChat(file, state, 1, MATCHED)
    expect(mergeChat(file, state, 1, MATCHED)).toBe(rows)

    const noItemChange = apply(state, [
      { t: 'status', status: { phase: 'ready', busy: true } },
      { t: 'turn.started', turnId: 't1', at: 1 }
    ])
    expect(noItemChange).not.toBe(state)
    expect(mergeChat(file, noItemChange, 1, MATCHED)).toBe(rows)

    const grown = apply(noItemChange, [delta('b', 'text', '!')])
    const next = mergeChat(file, grown, 1, MATCHED)
    expect(next).not.toBe(rows)
    expect(next[0]).toBe(rows[0])
    expect(next[1]).toBe(rows[1])
    expect(next[2]).toEqual({ source: 'live', item: item('b', { text: 'B!' }) })

    // A newer transcript object that keeps a message object keeps that message's row.
    const longer = transcript(file.messages[0], message('u2'))
    const later = mergeChat(longer, grown, 2, MATCHED)
    expect(view(later)).toEqual(['file u1', 'file u2', 'live a', 'live b'])
    expect(later[0]).toBe(rows[0])
  })
})

describe('a tool call the file records before its result', () => {
  it("carries its live item on the call's row until the result lands, then the file wins", () => {
    const state = apply(INITIAL_CHAT_LIVE_STATE, [
      started(item('a')),
      started(tool('toolu_1', { tool: { name: 'Bash', input: {}, output: 'line 1\n' } })),
      started(tool('toolu_2', { status: 'done' }))
    ])
    // Only the later call has its result, and the two calls are not adjacent.
    const file = transcript(
      message('m1', [toolUse('toolu_1')]),
      message('m2'),
      message('m3', [toolUse('toolu_2')]),
      message('r2', [toolResult('toolu_2')])
    )
    const rows = mergeChat(file, state, 1, MATCHED)
    expect(view(rows)).toEqual(['file m1 [toolu_1]', 'file m2', 'file m3', 'file r2', 'live a'])

    const pruned = pruneLive(state, file, 1, MATCHED)
    expect(items(pruned).map((it) => it.id)).toEqual(['a', 'toolu_1'])
    // The running call keeps streaming onto its row, and the call whose result landed is closed.
    const grown = apply(pruned, [
      delta('toolu_1', 'output', 'line 2'),
      delta('toolu_2', 'output', 'late'),
      started(tool('toolu_2'))
    ])
    const next = mergeChat(file, grown, 1, MATCHED)
    expect(view(next)).toEqual(view(rows))
    expect(next[0]).toEqual({
      source: 'file',
      message: file.messages[0],
      live: [tool('toolu_1', { tool: { name: 'Bash', input: {}, output: 'line 1\nline 2' } })]
    })

    const done = tool('toolu_1', { status: 'done', tool: { name: 'Bash', input: {}, output: 'line 1\nline 2' } })
    const finished = apply(grown, [completed(done)])
    expect(mergeChat(file, finished, 1, MATCHED)[0]).toEqual({ source: 'file', message: file.messages[0], live: [done] })

    const landed = transcript(...file.messages, message('r1', [toolResult('toolu_1')]))
    expect(view(mergeChat(landed, finished, 2, MATCHED))).toEqual([
      'file m1',
      'file m2',
      'file m3',
      'file r2',
      'file r1',
      'live a'
    ])
    const after = pruneLive(finished, landed, 2, MATCHED)
    expect(items(after).map((it) => it.id)).toEqual(['a'])
    expect(apply(after, [delta('toolu_1', 'output', 'x')]).items).toBe(after.items)
  })

  it('matches a Codex call, whose message id is the call id, and counts a call marked done as finished', () => {
    const state = apply(INITIAL_CHAT_LIVE_STATE, [
      started(tool('call_1', { tool: { name: 'shell', input: {}, output: 'building' } })),
      started(tool('ws_1')),
      started(tool('call_2', { status: 'done' }))
    ])
    const file: Transcript = {
      ...transcript(
        message('call_1', [toolUse('call_1')]),
        // A reused id falls back to a `c<n>` message id, so the call id must count on its own.
        message('c1', [toolUse('ws_1', { done: true })]),
        message('call_2', [toolUse('call_2')]),
        { ...message('c3', [toolResult('call_2')]), role: 'user', userKind: 'tool_result' }
      ),
      agent: 'codex'
    }
    expect(view(mergeChat(file, state, 1, MATCHED))).toEqual(['file call_1 [call_1]', 'file c1', 'file call_2', 'file c3'])
    expect(items(pruneLive(state, file, 1, MATCHED)).map((it) => it.id)).toEqual(['call_1'])
  })

  it('lists the live items of one message in block order', () => {
    const state = apply(INITIAL_CHAT_LIVE_STATE, [
      started(tool('toolu_a')),
      started(tool('toolu_b')),
      started(tool('toolu_c'))
    ])
    // Three calls on row 0, so using a call's row in place of its block, anywhere, changes the result.
    const file = transcript(message('m1', [toolUse('toolu_b'), toolUse('toolu_a'), toolUse('toolu_c')]))
    expect(view(mergeChat(file, state, 1, MATCHED))).toEqual(['file m1 [toolu_b toolu_a toolu_c]'])
  })

  it('updates a row that carries two live items, and closes each call by its own result', () => {
    const file = transcript(message('m0'), message('m1', [toolUse('toolu_b'), toolUse('toolu_a')]))
    const one = apply(INITIAL_CHAT_LIVE_STATE, [started(tool('toolu_b'))])
    expect(view(mergeChat(file, one, 1, MATCHED))).toEqual(['file m0', 'file m1 [toolu_b]'])
    const two = apply(one, [started(tool('toolu_a'))])
    const twoRows = mergeChat(file, two, 1, MATCHED)
    expect(view(twoRows)).toEqual(['file m0', 'file m1 [toolu_b toolu_a]'])
    // Another item starting keeps the row.
    expect(mergeChat(file, apply(two, [started(item('x'))]), 1, MATCHED)[1]).toBe(twoRows[1])
    // The second item changes while the first stays the same object.
    const doneA = tool('toolu_a', { status: 'done' })
    const finished = apply(two, [completed(doneA)])
    expect(mergeChat(file, finished, 1, MATCHED)[1]).toEqual({
      source: 'file',
      message: file.messages[1],
      live: [tool('toolu_b'), doneA]
    })

    // The call opened first fails first: its error result closes it alone.
    const failed: TranscriptBlock = { kind: 'tool_result', toolUseId: 'toolu_b', text: 'denied', isError: true }
    const landed = transcript(...file.messages, message('r1', [failed]))
    expect(view(mergeChat(landed, finished, 2, MATCHED))).toEqual(['file m0', 'file m1 [toolu_a]', 'file r1'])
    expect(items(pruneLive(finished, landed, 2, MATCHED)).map((it) => it.id)).toEqual(['toolu_a'])
  })

  it('still drops its live item by the turn-end rules', () => {
    let state = apply(INITIAL_CHAT_LIVE_STATE, [
      started(tool('call_c', { kind: 'command' })),
      started(tool('toolu_d', { status: 'done' })),
      started(tool('toolu_s'))
    ])
    state = apply(state, [turnDone('t1')], { fileGeneration: 3 })
    const file = transcript(
      message('mc', [toolUse('call_c')]),
      message('md', [toolUse('toolu_d')]),
      message('ms', [toolUse('toolu_s')])
    )
    expect(view(mergeChat(file, state, 3, MATCHED))).toEqual(['file mc', 'file md [toolu_d]', 'file ms [toolu_s]'])
    expect(view(mergeChat(file, state, 4, MATCHED))).toEqual(['file mc', 'file md', 'file ms [toolu_s]'])
  })

  it("keeps the identity of its row until the row's own item changes", () => {
    const file = transcript(message('m1'), message('m2', [toolUse('toolu_1')]), message('m3'))
    const plain = mergeChat(file, INITIAL_CHAT_LIVE_STATE, 1, MATCHED)
    const state = apply(INITIAL_CHAT_LIVE_STATE, [started(tool('toolu_1')), started(item('a'))])
    const rows = mergeChat(file, state, 1, MATCHED)
    expect(view(rows)).toEqual(['file m1', 'file m2 [toolu_1]', 'file m3', 'live a'])
    expect(rows[0]).toBe(plain[0])
    expect(rows[2]).toBe(plain[2])

    const other = apply(state, [delta('a', 'text', 'x')])
    const next = mergeChat(file, other, 1, MATCHED)
    expect(next).not.toBe(rows)
    expect(next[1]).toBe(rows[1])
    // A newer transcript object that keeps the message keeps its row, and one that reparsed it does not.
    expect(mergeChat(transcript(...file.messages, message('m4')), other, 2, MATCHED)[1]).toBe(rows[1])
    const reparsed = message('m2', [toolUse('toolu_1')])
    const reparsedRow = mergeChat(transcript(message('m1'), reparsed, message('m3')), other, 2, MATCHED)[1]
    expect(reparsedRow.source === 'file' && reparsedRow.message).toBe(reparsed)
    expect(reparsedRow.source === 'file' && reparsedRow.live).toEqual([tool('toolu_1')])

    const grown = apply(other, [delta('toolu_1', 'output', 'x')])
    const after = mergeChat(file, grown, 1, MATCHED)
    expect(after[1]).not.toBe(rows[1])
    expect(after[0]).toBe(rows[0])
    expect(after[3]).toBe(next[3])
  })
})

describe('applyBatch', () => {
  it('appends each delta to its own field', () => {
    const text = item('a', { text: 'He' })
    const bare = item('b')
    const tool = item('tl', { kind: 'tool', tool: { name: 'Bash', input: {} } })
    let state = apply(INITIAL_CHAT_LIVE_STATE, [started(text), started(bare), started(tool)])
    state = apply(state, [
      delta('a', 'text', 'l'),
      delta('tl', 'toolInput', '{"cmd":'),
      delta('tl', 'output', 'line 1\n'),
      delta('b', 'text', 'x'),
      delta('a', 'text', 'lo'),
      delta('tl', 'toolInput', '"ls"}'),
      delta('tl', 'output', 'line 2')
    ])
    expect(items(state)).toEqual([
      item('a', { text: 'Hello' }),
      item('b', { text: 'x' }),
      item('tl', { kind: 'tool', tool: { name: 'Bash', input: '{"cmd":"ls"}', output: 'line 1\nline 2' } })
    ])
  })

  it('ignores a delta for an unknown id, or for a tool field of an item with no tool', () => {
    const state = apply(INITIAL_CHAT_LIVE_STATE, [started(item('a', { text: 'A' }))])
    const next = apply(state, [delta('ghost', 'text', 'x'), delta('a', 'toolInput', 'x'), delta('a', 'output', 'y')])
    expect(next.seq).toBe(state.seq + 1)
    expect(next.items).toBe(state.items)
  })

  it('puts a replacing completion where the provisional item was', () => {
    let state = apply(INITIAL_CHAT_LIVE_STATE, [
      started(item('live:p', { kind: 'user', author: 'person', text: 'hi' })),
      started(item('a')),
      started(item('b')),
      started(item('X', { kind: 'user', author: 'person' }))
    ])
    state = apply(state, [completed(item('X', { kind: 'user', author: 'person', status: 'done', text: 'hi' }), 'live:p')])
    expect(items(state)).toEqual([
      item('X', { kind: 'user', author: 'person', status: 'done', text: 'hi' }),
      item('a'),
      item('b')
    ])
    // A later completion naming the same provisional id updates the real item where it stands.
    const final = item('X', { kind: 'user', author: 'person', status: 'done', text: 'hi!' })
    expect(items(apply(state, [completed(final, 'live:p')]))).toEqual([final, item('a'), item('b')])
  })

  it('ignores late events for a completed or replaced item', () => {
    let state = apply(INITIAL_CHAT_LIVE_STATE, [
      started(item('live:p', { kind: 'user', author: 'person' })),
      started(item('a', { text: 'dr' })),
      started(item('b'))
    ])
    state = apply(state, [
      delta('a', 'text', 'aft'),
      completed(item('a', { status: 'done', text: 'final' })),
      completed(item('X', { kind: 'user', author: 'person', status: 'done' }), 'live:p')
    ])
    const expected = [
      item('X', { kind: 'user', author: 'person', status: 'done' }),
      item('a', { status: 'done', text: 'final' }),
      item('b')
    ]
    expect(items(state)).toEqual(expected)
    const late = apply(state, [
      delta('a', 'text', 'tail'),
      started(item('a', { text: 'restart' })),
      delta('live:p', 'text', 'stray'),
      started(item('live:p', { kind: 'user', author: 'person' })),
      completed(item('live:p', { kind: 'user', author: 'person', status: 'done' }))
    ])
    expect(late.items).toBe(state.items)
    expect(items(late)).toEqual(expected)
    // A completed item still held takes a later completion: it can carry the final result.
    const result = item('a', { status: 'done', text: 'final', tool: { name: 'Bash', input: {}, output: 'ok' } })
    expect(items(apply(late, [completed(result)]))).toEqual([expected[0], result, expected[2]])
  })

  it('returns the same state for a batch from an older generation', () => {
    const state = applySnapshot(INITIAL_CHAT_LIVE_STATE, { generation: 2, seq: 0, items: [item('a')] })
    expect(apply(state, [started(item('b'))], { generation: 1, seq: 1 })).toBe(state)
  })

  it('discards live items and asks for a snapshot on a newer generation, then takes its snapshot', () => {
    const state = applySnapshot(INITIAL_CHAT_LIVE_STATE, { generation: 0, seq: 4, items: [item('a')] })
    const next = apply(state, [started(item('b'))], { generation: 1, seq: 0 })
    expect(next.generation).toBe(1)
    expect(next.needsSnapshot).toBe(true)
    expect(items(next)).toEqual([])
    expect(apply(next, [started(item('c'))], { generation: 1, seq: 1 })).toBe(next)
    // The new generation's seq restarts below the one held from the old generation.
    const restored = applySnapshot(next, { generation: 1, seq: 1, items: [item('d')] })
    expect(restored.needsSnapshot).toBe(false)
    expect(items(apply(restored, [started(item('e'))], { seq: 2 }))).toEqual([item('d'), item('e')])
  })

  it('discards live items and asks for a snapshot on a seq gap', () => {
    let state = apply(INITIAL_CHAT_LIVE_STATE, [started(item('a'))])
    state = apply(state, [started(item('b'))])
    const next = apply(state, [started(item('c'))], { seq: state.seq + 2 })
    expect(next.generation).toBe(0)
    expect(next.needsSnapshot).toBe(true)
    expect(items(next)).toEqual([])
    expect(apply(next, [started(item('c'))], { seq: state.seq + 3 })).toBe(next)
    // A rebind while waiting moves the generation on, so the old generation's snapshot is refused.
    const rebound = apply(next, [started(item('d'))], { generation: 1, seq: 0 })
    expect(rebound.generation).toBe(1)
    expect(applySnapshot(rebound, { generation: 0, seq: 9, items: [item('old')] })).toBe(rebound)
  })

  it('ignores a batch a snapshot already covers, then applies the next one', () => {
    const state = applySnapshot(INITIAL_CHAT_LIVE_STATE, { generation: 0, seq: 5, items: [item('a', { text: 'A' })] })
    expect(apply(state, [delta('a', 'text', 'old')], { seq: 4 })).toBe(state)
    expect(apply(state, [delta('a', 'text', 'old')], { seq: 5 })).toBe(state)
    expect(items(apply(state, [delta('a', 'text', 'new')], { seq: 6 }))).toEqual([item('a', { text: 'Anew' })])
  })
})

describe('pruneLive', () => {
  it('drops the items the merge hides, keeps the rest, and closes the dropped ids', () => {
    let state = apply(INITIAL_CHAT_LIVE_STATE, [
      started(item('a')),
      started(item('f', { status: 'done' })),
      started(item('k', { turnId: 't2', status: 'done' })),
      started(item('e', { kind: 'notice', status: 'done', ephemeral: true }))
    ])
    state = apply(state, [turnDone('t1')], { fileGeneration: 3 })
    const file = transcript(message('u1'), message('f'))
    const pruned = pruneLive(state, file, 3, MATCHED)
    expect(items(pruned)).toEqual([item('a'), item('k', { turnId: 't2', status: 'done' })])
    expect(view(mergeChat(file, pruned, 3, MATCHED))).toEqual(view(mergeChat(file, state, 3, MATCHED)))

    const late = apply(pruned, [
      started(item('f')),
      delta('e', 'text', 'x'),
      completed(item('e', { kind: 'notice', status: 'done', ephemeral: true }))
    ])
    expect(late.items).toBe(pruned.items)
  })

  it('lets a completion retire its provisional item after the file took the real one', () => {
    const prompt = item('live:p', { kind: 'user', author: 'person', text: 'hi' })
    let state = apply(INITIAL_CHAT_LIVE_STATE, [
      started(prompt),
      started(item('a')),
      started(item('X', { kind: 'user', author: 'person' }))
    ])
    const file = transcript(message('u1'), message('X'))
    state = pruneLive(state, file, 1, MATCHED)
    expect(items(state)).toEqual([prompt, item('a')])
    const final = completed(item('X', { kind: 'user', author: 'person', status: 'done', text: 'hi' }), 'live:p')
    state = apply(state, [final])
    expect(items(state)).toEqual([item('a')])
    expect(view(mergeChat(file, state, 1, MATCHED))).toEqual(['file u1', 'file X', 'live a'])
    expect(apply(state, [started(prompt), final]).items).toBe(state.items)
  })

  it('returns the same state when the merge shows every item', () => {
    const state = apply(INITIAL_CHAT_LIVE_STATE, [started(item('a')), started(item('b', { turnId: 't2' }))])
    expect(pruneLive(state, transcript(message('u1')), 1, MATCHED)).toBe(state)
  })
})

describe('applySnapshot', () => {
  it('restores the host items, closes the finished ones, and resumes after the snapshot seq', () => {
    const gap = apply(apply(INITIAL_CHAT_LIVE_STATE, [started(item('a'))]), [started(item('b'))], { seq: 3 })
    expect(gap.needsSnapshot).toBe(true)
    const done = item('d', { status: 'done', text: 'D' })
    const streaming = item('s', { text: 'S' })
    const restored = applySnapshot(gap, { generation: 0, seq: 7, items: [done, streaming] })
    expect(restored).toEqual({
      generation: 0,
      seq: 7,
      items: new Map([
        ['d', done],
        ['s', streaming]
      ]),
      completedTurns: new Map(),
      closed: new Set(['d']),
      needsSnapshot: false
    })
    const next = apply(restored, [delta('d', 'text', 'x'), delta('s', 'text', 'x'), started(item('d', { text: 'again' }))])
    expect(items(next)).toEqual([done, item('s', { text: 'Sx' })])
  })

  it('ignores a snapshot older than the held state', () => {
    const state = applySnapshot(INITIAL_CHAT_LIVE_STATE, { generation: 1, seq: 7, items: [item('a')] })
    expect(applySnapshot(state, { generation: 1, seq: 7, items: [] })).toBe(state)
    expect(applySnapshot(state, { generation: 1, seq: 6, items: [] })).toBe(state)
    expect(applySnapshot(state, { generation: 0, seq: 9, items: [] })).toBe(state)
    // A newer generation's seq restarts, so it is not compared with the held one.
    expect(items(applySnapshot(state, { generation: 2, seq: 0, items: [item('b')] }))).toEqual([item('b')])
  })
})
