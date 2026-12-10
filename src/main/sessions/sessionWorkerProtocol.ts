/**
 * Messages between the main process and the session-parsing worker (sessionWorker.ts). One request,
 * exactly one reply, matched by `id`. Jobs are discriminated by `kind` so the worker can take on more
 * kinds of session parsing than sidebar metadata without a second channel.
 */

import type { AgentKind, ConversationMeta, TranscriptHave, TranscriptReply } from '../../shared/types'

/** Sidebar metadata for one session file. */
export interface MetaJob {
  kind: 'meta'
  agent: AgentKind
  path: string
}

/** One transcript read, as a delta against what the caller holds (see TranscriptTailStore). */
export interface TranscriptJob {
  kind: 'transcript'
  agent: AgentKind
  path: string
  sessionId: string
  have: TranscriptHave | null
}

export type SessionJob = MetaJob | TranscriptJob

/** A transcript read that failed. Carried as a value so the caller can reject: a read error means the
 *  path may be stale, which is not the same answer as an empty transcript. */
export interface JobError {
  error: string
}

/** What each job kind resolves to. Null meta means "no metadata" — exactly as the in-process parser. */
export interface SessionJobResult {
  meta: ConversationMeta | null
  transcript: TranscriptReply | JobError
}

export interface SessionWorkerRequest {
  id: number
  job: SessionJob
}

export interface SessionWorkerReply {
  id: number
  result: SessionJobResult[SessionJob['kind']]
}
