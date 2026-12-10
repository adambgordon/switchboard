import { useEffect, useRef, useState } from 'react'
import type { Transcript, TranscriptHave } from '@shared/types'
import {
  NO_TRANSCRIPT,
  ReplyOrder,
  cacheGet,
  cachePut,
  effectiveRevision,
  hintRetired,
  isCurrent,
  pendingState,
  shownState,
  type CachedTranscript,
  type TranscriptState
} from './transcriptCache'
import { applyTranscriptReply } from './transcriptDelta'

/**
 * Fetch a conversation transcript for the formatted view.
 *
 * - Snappy: if we've seen this session, show the cached transcript INSTANTLY
 *   (no spinner) and refresh in the background; first-time loads show a spinner.
 *   A cached copy already at the current revision needs no refresh at all. Both are
 *   decided during the render that asks for the session, not in the effect after it,
 *   so no frame shows the previous session or an empty pane — see transcriptCache.
 * - Live: re-fetches whenever the file changes — on the index's broadcast, or sooner on main's
 *   push for a live session — and asks only for the messages it does not hold. They are appended
 *   to the held array, so every message already shown keeps its identity (see transcriptDelta).
 *   Background refreshes never flip the loading flag, so there's no flicker.
 */
export function useTranscript(
  sessionId: string | null,
  revision: string,
  enabled: boolean,
  sharedCache?: Map<string, CachedTranscript>
): { transcript: Transcript | null; loading: boolean } {
  const localCache = useRef(new Map<string, CachedTranscript>())
  const cache = sharedCache ?? localCache.current
  const [state, setState] = useState<TranscriptState>(NO_TRANSCRIPT)
  const [hint, setHint] = useState<{ id: string; revision: string } | null>(null)

  useEffect(() => {
    if (!sessionId || !enabled) return
    return window.api.onTranscriptGrew((id, grown) => {
      if (id === sessionId) setHint({ id, revision: grown })
    })
  }, [sessionId, enabled])

  // Render-phase, like shownState: once the index has reached the hint, the hint can only mask a
  // later index revision it outranks (a deleted or replaced file).
  if (hint && (hint.id !== sessionId || hintRetired(revision, hint.revision))) setHint(null)
  const fetchRevision = effectiveRevision(revision, hint && hint.id === sessionId ? hint.revision : null)

  // The session the view shows, for replies that outlive the effect that asked for them.
  const shownRef = useRef<string | null>(null)
  const order = useRef(new ReplyOrder())

  useEffect(() => {
    if (!sessionId || !enabled) {
      setState(NO_TRANSCRIPT)
      return
    }
    const id = sessionId
    shownRef.current = id

    const fetch = (have: TranscriptHave | null, retry: boolean): void => {
      const seq = order.current.next()
      void window.api.getTranscriptTail(id, fetchRevision, have).then((reply) => {
        // Every push restarts this effect, so a read routinely outlives the effect that asked for it.
        // Its reply is still this session's transcript: dropping it would keep a view whose reads take
        // longer than the push interval loading for as long as pushes come. Dropped: a reply for a
        // session no longer shown, and one older than a reply already applied (see ReplyOrder).
        if (shownRef.current !== id) return
        if (!reply) {
          if (!order.current.accept(seq)) return
          cachePut(cache, id, { transcript: null, revision: fetchRevision })
          setState({ id, transcript: null, loading: false })
          return
        }
        // Applied to what is cached NOW, which may be newer than what `have` described.
        const held = cache.get(id)
        const applied = applyTranscriptReply(held?.transcript ?? null, held?.epoch ?? null, reply)
        if (applied === 'refetch') {
          if (retry) fetch(null, false)
          return
        }
        if (!order.current.accept(seq)) return
        cachePut(cache, id, { transcript: applied.transcript, revision: fetchRevision, epoch: applied.epoch })
        setState((prev) =>
          prev.id === id && prev.transcript === applied.transcript && !prev.loading
            ? prev
            : { id, transcript: applied.transcript, loading: false }
        )
      })
    }

    const cached = cacheGet(cache, id)
    setState((prev) => pendingState(prev, id, cached))
    if (!isCurrent(cached, fetchRevision)) {
      const held = cached?.transcript
      fetch(held && cached.epoch ? { epoch: cached.epoch, count: held.messages.length } : null, true)
    }

    return () => {
      // The next run of this effect, in the same commit, sets it again when the session is unchanged.
      shownRef.current = null
    }
  }, [sessionId, fetchRevision, enabled, cache])

  const shown = shownState(state, sessionId, enabled, sessionId ? cache.get(sessionId) : undefined)
  return { transcript: shown.transcript, loading: shown.loading }
}
