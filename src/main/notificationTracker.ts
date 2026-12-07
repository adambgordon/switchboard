import { shortBannerText } from './sessions/notificationEvent'
import { DEFAULT_NOTIFICATION_PREFERENCES, type NotificationPreferences } from '../shared/notifications'
import { inputRequestedAt } from '../shared/turnActivity'
import { AGENTS, type AgentKind, type ConversationMeta, type ConversationNotificationEvent } from '../shared/types'
import { codexTurnBoundary, sameQuestion, type QuestionEvidence } from './notificationQuestion'

type Kind = ConversationNotificationEvent['kind']
type Detail = NotificationPreferences['detail']

export interface NotificationLiveSession {
  ptyId: string
  sessionId: string
  startedAt: number
  agent: AgentKind
  inputRequestedAt: number | null
  awaitingIdentity?: 'provisional' | 'unverified'
  meta?: ConversationMeta
}

interface Host {
  owns(pty: NotificationLiveSession, pending: () => boolean): boolean | Promise<boolean>
  post(sessionId: string, kind: Kind, title: string, body: string, evidence: QuestionEvidence): void
  matchedQuestion(sessionId: string, event: ConversationNotificationEvent): void
  clear(sessionId: string): void
  preview(meta: ConversationMeta, event: ConversationNotificationEvent): Promise<string | null>
}

interface Episode extends QuestionEvidence {
  kind: Kind
}

interface Session {
  id: string
  startedAt: number
  seenThrough: number
  wasVisible: boolean
  runtimeAt: number | null
  lastReceiptAt: number | null
  unconfirmedInputAt?: number
  answered?: { through: number; at: number; sourceId?: string }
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

function settledQuestion(
  state: Session, receipt: number | null, meta: ConversationMeta | undefined, boundary: number
): Session['answered'] {
  const current = state.current
  if (current?.kind !== 'needs-input') return
  if (state.lastReceiptAt !== null && receipt === null) {
    return { through: Date.now(), at: current.at, sourceId: current.sourceId }
  }
  const answer = meta?.lastInputAnswer
  const first = state.runtimeAt
  if (!answer || first === null || first > answer.answeredAt) return
  const call = { at: answer.requestedAt, sourceId: answer.sourceId }
  if (!sameQuestion(current, call, boundary, answer)) return
  if (!current.sourceId) {
    // The terminal can clear a known call before the index publishes its answer.
    if (state.answered?.sourceId === call.sourceId && state.answered.at === call.at) return
    // An index pass can contain both call and answer. A timestamp alone must fall inside that
    // call's lifetime, and a different open call must not account for the same receipt.
    const open = meta?.notificationEvent
    if (first < call.at || (open?.kind === 'needs-input' && sameQuestion(current, open, boundary, answer))) return
  }
  // Consume previously observed repeats unless a turn boundary separates the answered call from
  // the receipt. A receipt first published with the answer has not been counted as a repeat.
  const previous = state.lastReceiptAt ?? 0
  const laterTurn = call.at < boundary && answer.answeredAt <= boundary && boundary < previous
  return { ...call, through: laterTurn ? answer.answeredAt : Math.max(answer.answeredAt, previous) }
}

export class NotificationTracker {
  private readonly sessions = new Map<string, Session>()
  // A visible indexed conversation can be the eventual identity of a *different* placeholder pane.
  // Keep these read times only until all pending terminals have been named.
  private beforeBinding?: { read: Map<string, number>; visible: ReadonlySet<string> }
  // Both events start off, whatever the defaults: the first sync that turns one on sets its cutoff,
  // so nothing from before opt-in is posted.
  private prefs: NotificationPreferences = { ...DEFAULT_NOTIFICATION_PREFERENCES, needsInput: false, turnFinished: false }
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
      this.beforeBinding = undefined
      return
    }

    const awaiting = live.some(pty => pty.awaitingIdentity === 'provisional')
    if (awaiting) {
      this.beforeBinding ??= { read: new Map(), visible: new Set() }
      for (const id of this.beforeBinding.visible) {
        if (!visible.has(id)) this.beforeBinding.read.set(id, now)
      }
      this.beforeBinding.visible = visible
    } else this.beforeBinding = undefined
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
          runtimeAt: null, lastReceiptAt: null, newestAt: -Infinity, keysAtNewest: new Set()
        }
        this.sessions.set(pty.ptyId, state)
      }
      const viewing = visible.has(state.id)
      if (viewing || state.wasVisible) state.seenThrough = now
      state.wasVisible = viewing
      const disabled = state.current && (state.current.kind === 'needs-input' ? !prefs.needsInput : !prefs.turnFinished)
      const tooDetailed = state.posted && detailRank[state.posted] > detailRank[prefs.detail]
      if (viewing || disabled || (tightened && (state.pending || tooDetailed))) this.withdraw(state)
      if (pty.awaitingIdentity) {
        this.withdraw(state)
        this.primeInput(state, pty, now)
        continue
      }
      this.observe(state, pty, corrected || inputEnabled, corrected || finishEnabled)
    }
  }

  bindInitial(ptyId: string, from: string, to: string): void {
    const state = this.sessions.get(ptyId)
    if (state?.id !== from) return
    state.id = to
    const readAt = this.beforeBinding?.visible.has(to) ? Date.now() : this.beforeBinding?.read.get(to) ?? 0
    state.seenThrough = Math.max(state.seenThrough, readAt)
  }

  private primeInput(state: Session, pty: NotificationLiveSession, now: number): void {
    if (pty.inputRequestedAt !== null) {
      state.unconfirmedInputAt ??= pty.inputRequestedAt
    } else if (state.unconfirmedInputAt !== undefined) {
      state.answered = { through: now, at: state.unconfirmedInputAt }
      state.unconfirmedInputAt = undefined
    }
  }

  read(ids: readonly string[]): void {
    if (this.sessions.size === 0 || ids.length === 0) return
    const read = new Set(ids)
    if (this.beforeBinding) for (const id of read) this.beforeBinding.read.set(id, Date.now())
    for (const state of this.sessions.values()) {
      if (!read.has(state.id)) continue
      state.seenThrough = Date.now()
      this.withdraw(state)
    }
  }

  /** At quit the helper may retain a delivered banner for a later launch to open. */
  dispose(): void {
    this.disposed = true
    this.beforeBinding = undefined
    for (const state of this.sessions.values()) this.cancel(state)
    this.sessions.clear()
  }

  private observe(state: Session, pty: NotificationLiveSession, inputEnabled: boolean, finishEnabled: boolean): void {
    const unconfirmedAt = state.unconfirmedInputAt
    state.unconfirmedInputAt = undefined
    if (unconfirmedAt !== undefined && pty.inputRequestedAt === null) state.answered = { through: Date.now(), at: unconfirmedAt }
    const meta = pty.meta
    if (meta && (meta.sessionId !== state.id || meta.agent !== pty.agent || meta.provisional || meta.codexSubagent)) {
      state.current = undefined
      state.runtimeAt = null
      state.lastReceiptAt = null
      this.withdraw(state)
      return
    }
    const parsed = meta?.notificationEvent
    const answer = meta?.lastInputAnswer
    const receipt = pty.agent === 'codex' ? pty.inputRequestedAt : null
    const boundary = codexTurnBoundary(meta)
    const settled = settledQuestion(state, receipt, meta, boundary)
    if (settled) {
      state.answered = settled
      state.current = undefined
      state.runtimeAt = null
    }
    state.lastReceiptAt = receipt
    if (receipt === null || receipt < boundary || receipt <= (state.answered?.through ?? 0)) state.runtimeAt = null
    else {
      // If the index caught up after both terminal signals, start the later turn at its own receipt.
      const current = state.current
      const laterTurn = current?.kind === 'needs-input' && !current.sourceId && current.at < boundary && boundary < receipt
      const first = laterTurn ? receipt : state.runtimeAt ?? unconfirmedAt ?? receipt
      // The transcript can identify this prompt after its first terminal receipt. Keep that receipt
      // even while the structured call's newer timestamp drives the liveness dot.
      const matchesCall = parsed?.kind === 'needs-input' && sameQuestion({ at: first }, parsed, boundary, answer)
      state.runtimeAt = matchesCall || inputRequestedAt(meta, receipt) === receipt ? first : null
    }
    // A newer receipt can be a repeat of an OSC already superseded by the indexed turn boundary.
    const runtimeAt = state.runtimeAt !== null && state.runtimeAt >= boundary ? state.runtimeAt : null
    let question = parsed?.kind === 'needs-input' ? parsed : undefined
    if (question && state.answered && question.at <= state.answered.through && sameQuestion(state.answered, question, boundary, answer)) {
      remember(state, question.kind, question.sourceId, question.at)
      state.answered.sourceId = question.sourceId
      state.answered.at = question.at
      question = undefined
    }
    if (question && runtimeAt !== null && runtimeAt > question.at && !sameQuestion(question, { at: runtimeAt }, boundary, answer)) {
      // A completed task can leave its call open in the rollout. Its later terminal prompt belongs
      // to the new episode even while the old call is still listed.
      question = undefined
    }
    const finished = parsed?.kind === 'turn-finished' ? parsed : undefined
    const hasQuestion = question !== undefined || runtimeAt !== null
    if (hasQuestion && finished) {
      // An OSC prompt can follow a completed Codex turn. Answering it must not replay that completion.
      remember(state, finished.kind, finished.sourceId, finished.at)
    }
    const event = hasQuestion ? question : finished
    const at = event?.at ?? runtimeAt
    if (at === null) {
      state.current = undefined
      this.withdraw(state)
      return
    }
    const kind = event?.kind ?? 'needs-input'
    const fresh = remember(state, kind, event?.sourceId ?? 'runtime', at)
    const next: Episode = { kind, sourceId: event?.sourceId, at }
    if (state.current?.kind === kind && (kind === 'needs-input' ? sameQuestion(state.current, next, boundary, answer) :
      state.current.sourceId === next.sourceId)) {
      if (!state.current.sourceId && event) {
        state.current.sourceId = event.sourceId
        state.current.at = event.at
        if (state.posted) this.host.matchedQuestion(state.id, event)
      }
      return
    }
    this.withdraw(state)
    state.current = next
    // A later rollout or repeated OSC can name a question the terminal showed before its identity
    // was confirmed. Use its first observed time for read/enable cutoffs.
    const occurred = kind === 'needs-input' && unconfirmedAt !== undefined && sameQuestion({ at: unconfirmedAt }, next, boundary, answer)
      ? Math.min(at, unconfirmedAt) : at
    if (!fresh || state.wasVisible || occurred <= state.seenThrough || occurred < state.startedAt) return
    if (kind === 'needs-input') {
      if (!this.prefs.needsInput || inputEnabled || occurred <= this.inputSince) return
    } else if (!this.prefs.turnFinished || finishEnabled || at <= this.finishSince) return
    this.deliver(state, pty, next, event)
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

  private deliver(state: Session, pty: NotificationLiveSession, episode: Episode, event?: ConversationNotificationEvent): void {
    const { kind } = episode
    const pending: NonNullable<Session['pending']> = {}
    state.pending = pending
    const detail = this.prefs.detail
    const agent = AGENTS[pty.agent].assistantLabel
    const title = kind === 'needs-input' ? agent + ' needs input' : agent + ' finished a turn'
    const name = detail === 'generic' ? '' : shortBannerText(pty.meta?.title ?? '') ?? ''
    const post = (snippet: string | null): void => {
      if (state.pending !== pending) return
      this.cancel(state)
      state.posted = snippet ? 'preview' : name ? 'title' : 'generic'
      this.host.post(state.id, kind, title, [name, snippet].filter(Boolean).join('\n'), episode)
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
    const checked = (owns: boolean): void => {
      if (state.pending !== pending) return
      if (owns) ready()
      else this.cancel(state)
    }
    const verify = (): void => {
      try {
        const owns = this.host.owns(pty, () => state.pending === pending)
        if (typeof owns === 'boolean') checked(owns)
        else void owns.then(checked, () => checked(false))
      } catch {
        checked(false)
      }
    }
    if (kind === 'turn-finished' && pty.agent === 'codex') pending.timer = setTimeout(verify, CODEX_FINISH_DELAY_MS)
    else verify()
  }
}
