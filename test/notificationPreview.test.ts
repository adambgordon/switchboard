import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ConversationNotificationEvent } from '../src/shared/types'
import { notificationPreview } from '../src/main/sessions/notificationEvent'
import { readNotificationPreview } from '../src/main/sessions/notificationPreview'

const timestamp = '2026-03-01T16:00:01Z'
const at = Date.parse(timestamp)
const finished: ConversationNotificationEvent = { kind: 'turn-finished', sourceId: 'id:t1', at }
const needsInput: ConversationNotificationEvent = { kind: 'needs-input', sourceId: 'id:q1', at }
const lines = (...rows: object[]) => rows.map((row) => JSON.stringify(row)).join('\n')

describe('notification previews', () => {
  it('uses only the visible prose from the exact Claude response even when its final row carries no text', () => {
    const part = (id: string, content: unknown, extra: object = {}) => ({
      type: 'assistant', timestamp, message: { id, content, ...extra }
    })
    const text = lines(
      part('another', 'Other turn'),
      part('t1', [{ type: 'thinking', thinking: 'Private thought' }, { type: 'text', text: 'First\nline' }]),
      { ...part('t1', 'Child'), isSidechain: true },
      part('t1', 'Placeholder', { model: '<synthetic>' }),
      part('t1', [{ type: 'tool_use', name: 'Bash', input: { command: 'command' } },
        { type: 'text', text: '\u001b[31msecond\u001b[0m\u0007line' }]),
      part('t1', [], { stop_reason: 'end_turn' }),
      part('t1', 'After this event')
    )
    expect(notificationPreview('claude', text, finished, true)).toBe('First line second line')
    expect(notificationPreview('claude', text, { ...finished, at: at + 1 }, true)).toBeNull()
  })

  it('uses only the matched Claude envelope when two replies lack message IDs', () => {
    const first = '1bb7db92-05b9-42e4-b9ba-61b6b4870655'
    const second = '6342d119-b792-4f18-a90e-af28aa3d93df'
    const reply = (uuid: string, content: string) => ({
      type: 'assistant', uuid, timestamp, message: { content, stop_reason: 'end_turn' }
    })
    const text = lines(reply(first, 'All three tests passed.'), reply(second, 'Delivery is scheduled for Friday.'))
    expect(notificationPreview('claude', text, { ...finished, sourceId: 'id:' + second }, true))
      .toBe('Delivery is scheduled for Friday.')
  })

  it('selects the question by call ID, even at an identical timestamp, and exposes only its question string', () => {
    const tool = (id: string, question: string) => ({ type: 'tool_use', name: 'AskUserQuestion', id,
      input: { questions: [{ question, header: 'Internal label', options: [{ description: 'unrelated' }] }] } })
    const claude = (id: string, question: string) => ({ type: 'assistant', timestamp,
      message: { content: [tool(id, question)], stop_reason: 'tool_use' } })
    expect(notificationPreview('claude', lines(claude('q2', 'Wrong?'), claude('q1', 'Right?')), needsInput, true)).toBe('Right?')
    const codex = (id: string, args: string) => ({ type: 'response_item', timestamp,
      payload: { type: 'function_call', name: 'request_user_input', call_id: id, arguments: args } })
    expect(notificationPreview('codex', lines(codex('q2', '{"questions":[{"question":"Wrong?"}]}'),
      codex('q1', '{"questions":[{"question":"Pick one?"}]}')), needsInput, true)).toBe('Pick one?')
    expect(notificationPreview('codex', lines(codex('q1', 'invalid arguments')), needsInput, true)).toBeNull()
    const plan = { type: 'assistant', timestamp, message: { content: [{ type: 'tool_use', name: 'ExitPlanMode',
      id: 'q1', input: { allowedPrompts: [{ prompt: 'shell command' }] } }] } }
    expect(notificationPreview('claude', lines(plan), needsInput, true)).toBeNull()
  })

  it('clips Codex completion text at a code point and does not substitute preceding messages or mismatched event kinds', () => {
    const previous = { type: 'response_item', timestamp, payload: { type: 'message', role: 'assistant', content: 'Earlier reply' } }
    const complete = { type: 'event_msg', timestamp, payload: { type: 'task_complete', turn_id: 't1' } }
    expect(notificationPreview('codex', lines(previous, complete), finished, true)).toBeNull()
    const body = 'a'.repeat(138) + '🐈' + 'bc'
    const text = lines(previous, { ...complete, payload: { ...complete.payload, last_agent_message: body } })
    expect(notificationPreview('codex', text, finished, true)).toBe('a'.repeat(138) + '🐈…')
    expect(notificationPreview('codex', text, { ...finished, kind: 'needs-input' }, true)).toBeNull()
  })

  it('reads only a bounded suffix, respects record boundaries and declines an ambiguous ID-less match', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'notification-preview-'))
    try {
      const file = join(directory, 'rollout.jsonl')
      await expect(readNotificationPreview(file, 'codex', finished)).resolves.toBeNull()
      const row = { type: 'event_msg', timestamp, payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'Found' } }
      const padding = JSON.stringify({ note: '🐈'.repeat(20000) })
      await writeFile(file, padding + '\n' + lines(row))
      await expect(readNotificationPreview(file, 'codex', finished)).resolves.toBe('Found')
      await writeFile(file, lines(row) + '\n' + padding)
      await expect(readNotificationPreview(file, 'codex', finished)).resolves.toBeNull()
      await writeFile(file, ' '.repeat(70000) + lines(row))
      await expect(readNotificationPreview(file, 'codex', finished)).resolves.toBeNull()
      const noId = { ...row, payload: { type: 'task_complete', last_agent_message: 'Fallback' } }
      const fallback = { ...finished, sourceId: `line:0:${at}` }
      await writeFile(file, lines(noId))
      await expect(readNotificationPreview(file, 'codex', fallback)).resolves.toBe('Fallback')
      await writeFile(file, padding + '\n' + lines(noId))
      await expect(readNotificationPreview(file, 'codex', fallback)).resolves.toBeNull()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('never reads a compressed rollout, whose end is not text', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'notification-preview-'))
    try {
      // Plain text under a compressed name, so only the name can stop the read.
      const file = join(directory, 'rollout.jsonl.zst')
      const row = { type: 'event_msg', timestamp, payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'Found' } }
      await writeFile(file, lines(row))
      await expect(readNotificationPreview(file, 'codex', finished)).resolves.toBeNull()
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
