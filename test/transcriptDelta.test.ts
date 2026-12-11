import { describe, expect, it } from 'vitest'
import { applyTranscriptReply } from '../src/renderer/lib/transcriptDelta'
import type { Transcript, TranscriptMessage, TranscriptReply } from '../src/shared/types'

/**
 * Folding a transcript reply into what the renderer holds: messages already held keep their object
 * identity, an overlap is never duplicated, and a gap asks for a full read.
 */

const message = (uuid: string): TranscriptMessage => ({ uuid, role: 'user', blocks: [] }) as unknown as TranscriptMessage
const transcript = (uuids: string[], extra: Partial<Transcript> = {}): Transcript => ({
  sessionId: 's',
  agent: 'claude',
  cwd: '/work/project',
  title: 'Title',
  messages: uuids.map(message),
  ...extra
})
const reply = (epoch: string, base: number, t: Transcript): TranscriptReply => ({ epoch, base, transcript: t })

describe('applyTranscriptReply', () => {
  it('appends only the messages not held, keeping every held message object', () => {
    const prev = transcript(['a', 'b', 'c'])
    // The reply starts at 2, so it overlaps the held `c`.
    const result = applyTranscriptReply(prev, 'e1', reply('e1', 2, transcript(['c', 'd', 'e'])))
    if (result === 'refetch') throw new Error('expected an append')
    expect(result.transcript.messages.map((m) => m.uuid)).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(result.transcript.messages[0]).toBe(prev.messages[0])
    expect(result.transcript.messages[2]).toBe(prev.messages[2])
    expect(result.epoch).toBe('e1')
  })

  it('appends a reply that starts exactly at the held count', () => {
    const prev = transcript(['a', 'b'])
    const result = applyTranscriptReply(prev, 'e1', reply('e1', 2, transcript(['c'])))
    if (result === 'refetch') throw new Error('expected an append')
    expect(result.transcript.messages.map((m) => m.uuid)).toEqual(['a', 'b', 'c'])
  })

  it('asks for a full read when the reply starts past what is held', () => {
    const prev = transcript(['a', 'b'])
    expect(applyTranscriptReply(prev, 'e1', reply('e1', 3, transcript(['d'])))).toBe('refetch')
  })

  it('replaces what is held with a whole reply from another parse', () => {
    const prev = transcript(['a', 'b'])
    const next = transcript(['x'])
    const result = applyTranscriptReply(prev, 'e1', reply('e2', 0, next))
    expect(result).toEqual({ transcript: next, epoch: 'e2' })
  })

  it('asks for a full read when a partial reply comes from another parse', () => {
    // Base 1 at the held length would append under a matching epoch, so only the epoch decides.
    expect(applyTranscriptReply(transcript(['a']), 'e1', reply('e2', 1, transcript(['x'])))).toBe('refetch')
  })

  it('asks for a full read when a partial reply finds nothing held', () => {
    // What was held can fall out of the cache while the read is in flight.
    expect(applyTranscriptReply(null, null, reply('e1', 2, transcript(['c'])))).toBe('refetch')
  })

  it('replaces what is held for a whole reply, and takes a first reply as is', () => {
    const next = transcript(['x', 'y'])
    expect(applyTranscriptReply(transcript(['a']), 'e1', reply('e1', 0, next))).toEqual({ transcript: next, epoch: 'e1' })
    expect(applyTranscriptReply(null, null, reply('e1', 0, next))).toEqual({ transcript: next, epoch: 'e1' })
  })

  it('returns the held transcript itself when the reply adds nothing', () => {
    const prev = transcript(['a', 'b'], { tail: { kind: 'text', at: 't1' } })
    const result = applyTranscriptReply(prev, 'e1', reply('e1', 2, transcript([], { tail: { kind: 'text', at: 't1' } })))
    if (result === 'refetch') throw new Error('expected no change')
    expect(result.transcript).toBe(prev)
  })

  it('takes a new header without new messages, keeping the held array', () => {
    // Same timestamp, so only the kind says the header changed (a prompt and a thinking line can share one).
    const prev = transcript(['a'], { tail: { kind: 'human', at: 't1' } })
    const result = applyTranscriptReply(prev, 'e1', reply('e1', 1, transcript([], { tail: { kind: 'thinking', at: 't1' } })))
    if (result === 'refetch') throw new Error('expected a header change')
    expect(result.transcript).not.toBe(prev)
    expect(result.transcript.tail).toEqual({ kind: 'thinking', at: 't1' })
    // And a new line of the same kind moves only the timestamp.
    const later = applyTranscriptReply(prev, 'e1', reply('e1', 1, transcript([], { tail: { kind: 'human', at: 't2' } })))
    if (later === 'refetch') throw new Error('expected a header change')
    expect(later.transcript.tail).toEqual({ kind: 'human', at: 't2' })
    expect(result.transcript.messages).toBe(prev.messages)
  })
})
