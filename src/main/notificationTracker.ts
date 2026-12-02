import { DEFAULT_NOTIFICATION_PREFERENCES, type NotificationPreferences } from '../shared/notifications'
import { inputRequestedAt } from '../shared/turnActivity'
import type { AgentKind, ConversationMeta, ConversationNotificationEvent } from '../shared/types'

type Kind = ConversationNotificationEvent['kind']
type Detail = NotificationPreferences['detail']

export interface NotificationLiveSession {
  ptyId: string
  sessionId: string
  startedAt: number
  agent: AgentKind
  inputRequestedAt: number | null
  meta?: ConversationMeta
}

interface Host {
  post(sessionId: string, kind: Kind, title: string, body: string): void
  clear(sessionId: string): void
  preview(meta: ConversationMeta, event: ConversationNotificationEvent): Promise<string | null>
}

interface Episode {
  kind: Kind
  sourceId?: string
}

interface Session {
  id: string
  startedAt: number
  seenThrough: number
  wasVisible: boolean
  runtimeAt: number | null
  hadRuntime: boolean
  answered?: { through: number; sourceId?: string }
  newestAt: number
  keysAtNewest: Set<string>
  current?: Episode
  posted?: Detail
  pending?: { timer?: ReturnType<typeof setTimeout> }
}

const detailRank: Record<Detail, number> = { generic: 0, title: 1, preview: 2 }
const CODEX_FINISH_DELAY_MS = 500
const PREVIEW_TIMEOUT_MS = 100

function remember(state: Session, kind: Kind, key: string, at: number): boolean {
  if (at < state.newestAt) return false
  if (at > state.newestAt) {
    state.newestAt = at
    state.keysAtNewest.clear()
  }
  const id = kind + '/' + key
  if (state.keysAtNewest.has(id)) return false
  state.keysAtNewest.add(id)
  return true
}

function sameEpisode(old: Episode, kind: Kind, sourceId: string | undefined): boolean {
  if (old.kind !== kind) return false
  // A runtime-only question has no call ID. While unanswered it can acquire its transcript ID,
  // or its rollout can resolve before the PTY reports that the same prompt has gone.
  return old.sourceId === sourceId || (kind === 'needs-input' && (!old.sourceId || !sourceId))
}

export class NotificationTracker {
  private readonly sessions = new Map<string, Session>()
  private prefs = DEFAULT_NOTIFICATION_PREFERENCES
  private inputSince = 0
  private finishSince = 0
  private disposed = false

  constructor(private readonly host: Host) {}

  /** Supply the complete set of eligible live PTYs and the conversations visible in the focused window. */
  sync(live: readonly NotificationLiveSession[], visible: ReadonlySet<string>, prefs: NotificationPreferences): void {
    if (this.disposed) return
    const now = Date.now()
    const inputEnabled = prefs.needsInput && !this.prefs.needsInput
    const finishEnabled = prefs.turnFinished && !this.prefs.turnFinished
    if (inputEnabled) this.inputSince = now
    if (finishEnabled) this.finishSince = now
    const tightened = detailRank[prefs.detail] < detailRank[this.prefs.detail]
    this.prefs = prefs
    if (!prefs.needsInput && !prefs.turnFinished) {
      for (const state of this.sessions.values()) this.withdraw(state)
      this.sessions.clear()
      return
    }

    const retained = new Set(live.map((pty) => pty.ptyId))
    for (const [id, state] of this.sessions) {
      if (retained.has(id)) continue
      this.withdraw(state)
      this.sessions.delete(id)
    }

    for (const pty of live) {
      let state = this.sessions.get(pty.ptyId)
      const corrected = state !== undefined && state.id !== pty.sessionId
      if (!state || corrected || state.startedAt !== pty.startedAt) {
        if (state) this.withdraw(state)
        state = {
          id: pty.sessionId, startedAt: pty.startedAt, seenThrough: corrected ? now : 0, wasVisible: false,
          runtimeAt: null, hadRuntime: false, newestAt: -Infinity, keysAtNewest: new Set()
        }
        this.sessions.set(pty.ptyId, state)
      }
      const viewing = visible.has(state.id)
      if (viewing || state.wasVisible) state.seenThrough = now
      state.wasVisible = viewing
      const disabled = state.current && (state.current.kind === 'needs-input' ? !prefs.needsInput : !prefs.turnFinished)
      const tooDetailed = state.posted && detailRank[state.posted] > detailRank[prefs.detail]
      if (viewing || disabled || (tightened && (state.pending || tooDetailed))) this.withdraw(state)
      this.observe(state, pty, corrected || inputEnabled, corrected || finishEnabled)
    }
  }

  read(ids: readonly string[]): void {
    if (this.sessions.size === 0 || ids.length === 0) return
    const read = new Set(ids)
    for (const state of this.sessions.values()) {
      if (!read.has(state.id)) continue
      state.seenThrough = Date.now()
      this.withdraw(state)
    }
  }

  /** At quit the helper may retain a delivered banner for a later launch to open. */
  dispose(): void {
    this.disposed = true
    for (const state of this.sessions.values()) this.cancel(state)
    this.sessions.clear()
  }

  private observe(state: Session, pty: NotificationLiveSession, inputEnabled: boolean, finishEnabled: boolean): void {
    const meta = pty.meta
    if (meta && (meta.sessionId !== state.id || meta.agent !== pty.agent || meta.provisional || meta.codexSubagent)) {
      state.current = undefined
      state.runtimeAt = null
      state.hadRuntime = false
      this.withdraw(state)
      return
    }
    const parsed = meta?.notificationEvent
    if (state.hadRuntime && pty.inputRequestedAt === null && state.current?.kind === 'needs-input') {
      // Explicit input cleared the PTY signal. A delayed rollout of that question can still arrive.
      state.answered = { through: Date.now(), sourceId: state.current.sourceId }
      this.withdraw(state)
      state.current = undefined
    }
    state.hadRuntime = pty.agent === 'codex' && pty.inputRequestedAt !== null
    const runtime = pty.agent === 'codex' && pty.inputRequestedAt !== null &&
      pty.inputRequestedAt > (state.answered?.through ?? 0) &&
      inputRequestedAt(meta, pty.inputRequestedAt) === pty.inputRequestedAt
    state.runtimeAt = runtime ? state.runtimeAt ?? pty.inputRequestedAt : null
    let question = parsed?.kind === 'needs-input' ? parsed : undefined
    if (question && state.answered && question.at <= state.answered.through &&
      (!state.answered.sourceId || state.answered.sourceId === question.sourceId)) {
      remember(state, question.kind, question.sourceId, question.at)
      state.answered.sourceId ??= question.sourceId
      question = undefined
    }
    const finished = parsed?.kind === 'turn-finished' ? parsed : undefined
    const hasQuestion = question !== undefined || state.runtimeAt !== null
    if (hasQuestion && finished) {
      // An OSC prompt can follow a completed Codex turn. Answering it must not replay that completion.
      remember(state, finished.kind, finished.sourceId, finished.at)
    }
    const event = hasQuestion ? question : finished
    const at = event?.at ?? state.runtimeAt
    if (at === null) {
      state.current = undefined
      this.withdraw(state)
      return
    }
    const kind = event?.kind ?? 'needs-input'
    const fresh = remember(state, kind, event?.sourceId ?? 'runtime', at)
    if (state.current && sameEpisode(state.current, kind, event?.sourceId)) {
      state.current.sourceId ??= event?.sourceId
      return
    }
    this.withdraw(state)
    state.current = { kind, sourceId: event?.sourceId }
    if (!fresh || state.wasVisible || at <= state.seenThrough || at < state.startedAt) return
    if (kind === 'needs-input') {
      if (!this.prefs.needsInput || inputEnabled || at <= this.inputSince) return
    } else if (!this.prefs.turnFinished || finishEnabled || at <= this.finishSince) return
    this.deliver(state, pty, kind, event)
  }

  private cancel(state: Session): void {
    clearTimeout(state.pending?.timer)
    state.pending = undefined
  }

  private withdraw(state: Session): void {
    this.cancel(state)
    if (!state.posted) return
    state.posted = undefined
    this.host.clear(state.id)
  }

  private deliver(state: Session, pty: NotificationLiveSession, kind: Kind, event?: ConversationNotificationEvent): void {
    const pending: NonNullable<Session['pending']> = {}
    state.pending = pending
    const detail = this.prefs.detail
    const agent = pty.agent === 'claude' ? 'Claude Code' : 'Codex'
    const title = kind === 'needs-input' ? agent + ' needs input' : agent + ' finished a turn'
    const name = detail === 'generic' ? '' : pty.meta?.title ?? ''
    const post = (snippet: string | null): void => {
      if (state.pending !== pending) return
      this.cancel(state)
      state.posted = snippet ? 'preview' : name ? 'title' : 'generic'
      this.host.post(state.id, kind, title, [name, snippet].filter(Boolean).join('\n'))
    }
    const ready = (): void => {
      if (detail !== 'preview' || !pty.meta || !event) return post(null)
      pending.timer = setTimeout(() => post(null), PREVIEW_TIMEOUT_MS)
      try {
        void this.host.preview(pty.meta, event).then(post, () => post(null))
      } catch {
        post(null)
      }
    }
    if (kind === 'turn-finished' && pty.agent === 'codex') pending.timer = setTimeout(ready, CODEX_FINISH_DELAY_MS)
    else ready()
  }
}
