import type { ConversationMeta } from '../shared/types'

/** The first terminal signal has only a time. The parsed call has its own stable ID and source time. */
export interface QuestionEvidence {
  at: number
  sourceId?: string
}

export function codexTurnBoundary(meta: ConversationMeta | undefined): number {
  return meta?.agent === 'codex' ? Math.max(meta.turnStartedAt ?? 0, meta.turnEndedAt ?? 0) : 0
}

export function sameQuestion(
  a: QuestionEvidence, b: QuestionEvidence, boundary: number, answer: ConversationMeta['lastInputAnswer']
): boolean {
  if (a.sourceId && b.sourceId) return a.sourceId === b.sourceId && a.at === b.at
  if (Math.min(a.at, b.at) < boundary && boundary < Math.max(a.at, b.at)) return false
  if (!answer || (!a.sourceId && !b.sourceId)) return true
  const call = a.sourceId ? a : b
  const runtime = a.sourceId ? b : a
  // A later terminal request is separate if THIS call ended first. Conversely, a later indexed
  // call cannot identify the earlier signal if a different question was answered between them.
  if (call.at < runtime.at) {
    return !(answer.sourceId === call.sourceId && answer.requestedAt === call.at && answer.answeredAt < runtime.at)
  }
  return !(runtime.at < answer.answeredAt && answer.answeredAt < call.at)
}
