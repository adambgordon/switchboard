// Imports the shared contract by RELATIVE path (not the `@shared` alias) so this stays
// unit-testable under vitest, which has no alias resolution.
import type { Transcript, TranscriptReply } from '../../shared/types'

/**
 * Fold a transcript reply into what is held. A reply with `base` 0 is whole and replaces it.
 * Otherwise the reply's messages from the held count on are appended, so every message already held
 * keeps its object identity — which is what lets the view reuse every finished section — and a reply
 * that overlaps what is held never duplicates it. A partial reply that fits nothing held (nothing
 * held, another parse's `epoch`, or a start past the held count) leaves a gap only a full read can
 * fill: `'refetch'`. What is held can change while a read is in flight, so this happens.
 *
 * A reply that adds nothing returns `prev` itself, so nothing downstream re-renders.
 */
export function applyTranscriptReply(
  prev: Transcript | null,
  prevEpoch: string | null,
  reply: TranscriptReply
): { transcript: Transcript; epoch: string } | 'refetch' {
  const next = reply.transcript
  if (reply.base === 0) return { transcript: next, epoch: reply.epoch }
  if (!prev || reply.epoch !== prevEpoch || reply.base > prev.messages.length) return 'refetch'
  const fresh = next.messages.slice(prev.messages.length - reply.base)
  if (fresh.length === 0 && sameHeader(prev, next)) return { transcript: prev, epoch: reply.epoch }
  return {
    transcript: { ...next, messages: fresh.length > 0 ? prev.messages.concat(fresh) : prev.messages },
    epoch: reply.epoch
  }
}

function sameHeader(a: Transcript, b: Transcript): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.agent === b.agent &&
    a.title === b.title &&
    a.cwd === b.cwd &&
    a.tail?.kind === b.tail?.kind &&
    a.tail?.at === b.tail?.at
  )
}
