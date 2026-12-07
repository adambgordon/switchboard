import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPermission,
  type NotificationPreferences,
  type NotificationSettingsState
} from '../shared/notifications'
import type { ConversationMeta, ConversationNotificationEvent } from '../shared/types'
import type { PostHandoff, SenderRequest } from './notificationSender'
import { codexTurnBoundary, sameQuestion, type QuestionEvidence } from './notificationQuestion'

type Kind = ConversationNotificationEvent['kind']
type Delivery =
  | { id: string; sessionId: string; kind: 'needs-input'; at: number; questionId?: string | null }
  | { id: string; sessionId: string; kind: 'turn-finished'; at: number; sourceId?: string }
  | { id: string; sessionId: null; kind: 'test'; at: number }
type Send = (request: SenderRequest, handoff?: PostHandoff) => Promise<NotificationPermission>
type PendingPost = { request: Extract<SenderRequest, { op: 'post' }>; controller: AbortController }
const LIMIT = 256
const UUID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function patched(prefs: NotificationPreferences, patch: unknown): NotificationPreferences {
  if (!isRecord(patch)) return prefs
  return {
    needsInput: typeof patch.needsInput === 'boolean' ? patch.needsInput : prefs.needsInput,
    turnFinished: typeof patch.turnFinished === 'boolean' ? patch.turnFinished : prefs.turnFinished,
    detail: patch.detail === 'generic' || patch.detail === 'title' || patch.detail === 'preview' ? patch.detail : prefs.detail
  }
}

function eligible(kind: Delivery['kind'], prefs: NotificationPreferences): boolean {
  if (kind === 'needs-input') return prefs.needsInput
  if (kind === 'turn-finished') return prefs.turnFinished
  return prefs.needsInput || prefs.turnFinished
}

/** Only opaque IDs, routing information and preferences go to disk. Banner content lives until dispatch. */
export class DesktopNotifications {
  private prefs = DEFAULT_NOTIFICATION_PREFERENCES
  private permission: NotificationPermission
  private error: string | null = null
  private withdrawalFailed = false
  private storageFailure: 'preferences' | 'delivery' | null = null
  private revision = 0
  private readonly delivered = new Map<string | null, Delivery>()
  private readonly restored = new WeakSet<Delivery>()
  private readonly removals = new Set<string>()
  private readonly posts = new Map<string, PendingPost>()
  private serial: Promise<void> = Promise.resolve()
  private flushing: Promise<void> | null = null
  private postingId: string | null = null
  private withdrawing: Promise<boolean> | null = null
  private wakeWithdrawals?: () => void
  private checking: Promise<void> | null = null
  private accessRequest: Promise<void> | null = null
  private phase: 'active' | 'draining' | 'disposed' = 'active'
  private quitDrain?: Promise<void>

  constructor(
    private readonly file: string,
    private readonly send: Send | null,
    private readonly changed: (state: NotificationSettingsState) => void,
    private readonly preferencesChanged: () => void
  ) {
    this.permission = send ? 'unknown' : 'unavailable'
    let saved: unknown
    try { saved = JSON.parse(readFileSync(file, 'utf8')) } catch { return }
    if (!isRecord(saved) || saved.version !== 1) return
    this.prefs = patched(DEFAULT_NOTIFICATION_PREFERENCES, saved.preferences)
    if (Array.isArray(saved.remove)) {
      for (const id of saved.remove.slice(0, LIMIT * 2)) {
        if (typeof id === 'string' && UUID.test(id)) this.removals.add(id)
      }
    }
    if (Array.isArray(saved.delivered)) {
      for (const d of saved.delivered.slice(-LIMIT)) {
        if (!isRecord(d) || typeof d.id !== 'string' || !UUID.test(d.id) || this.removals.has(d.id)) continue
        const { id, sessionId, kind, at } = d
        if (typeof at !== 'number' || !Number.isFinite(at)) continue
        if (kind === 'test' && sessionId === null) this.delivered.set(null, { id, sessionId, kind, at })
        else if (typeof sessionId === 'string' && sessionId) {
          if (kind === 'turn-finished') {
            const sourceId = typeof d.sourceId === 'string' && d.sourceId ? d.sourceId : undefined
            this.delivered.set(sessionId, { id, sessionId, kind, at, sourceId })
          }
          if (kind === 'needs-input') {
            // Older ledgers stored the post time alone. Their question cannot be identified on restore.
            const questionId = d.questionId === null || (typeof d.questionId === 'string' && d.questionId.length > 0)
              ? d.questionId : undefined
            this.delivered.set(sessionId, { id, sessionId, kind, at, questionId })
          }
        }
      }
    }
    for (const entry of this.delivered.values()) {
      this.restored.add(entry)
      if (!eligible(entry.kind, this.prefs)) this.forget(entry)
    }
    if (this.removals.size) void this.flush()
  }

  get state(): NotificationSettingsState {
    return { preferences: this.prefs, permission: this.permission,
      error: this.storageFailure === 'preferences' ? 'Couldn’t save this change. Your previous notification settings are still in use.'
        : this.storageFailure === 'delivery' ? 'Couldn’t save notification delivery state.'
        : this.withdrawalFailed ? 'Couldn’t reach the notification sender to clear a banner. Check access and try again.'
          : this.error, revision: this.revision }
  }

  get enabled(): boolean {
    return !!this.send && eligible('test', this.prefs) && this.phase === 'active'
  }

  private publish(): void {
    if (this.phase !== 'active') return
    this.revision++
    this.changed(this.state)
  }

  private status(permission: NotificationPermission, error: string | null, withdrawalFailed = this.withdrawalFailed): void {
    if (!this.enabled) error = null
    if (this.permission === permission && this.error === error && this.withdrawalFailed === withdrawalFailed) return
    this.permission = permission
    this.error = error
    this.withdrawalFailed = withdrawalFailed
    this.publish()
  }

  private save(reason: 'delivery' | 'preferences' | 'retry' = 'delivery', preferences = this.prefs): boolean {
    if (this.phase === 'disposed') return false
    const temp = this.file + '.tmp'
    try {
      writeFileSync(temp, JSON.stringify({ version: 1, preferences, delivered: [...this.delivered.values()], remove: [...this.removals] }), { mode: 0o600 })
      renameSync(temp, this.file)
      // A background write can persist the old preferences after the user's edit failed.
      // Only a successful edit or Check access dismisses the rejection.
      if (this.storageFailure && (this.storageFailure === 'delivery' || reason !== 'delivery')) {
        this.storageFailure = null
        if (reason !== 'preferences') this.publish()
      }
      return true
    } catch {
      const failure = reason === 'preferences' ? 'preferences' : this.storageFailure ?? 'delivery'
      if (this.storageFailure !== failure) {
        this.storageFailure = failure
        this.publish()
      }
      return false
    }
  }

  private enqueue(action: () => Promise<void>): Promise<void> {
    this.serial = this.serial.then(async () => {
      if (this.phase !== 'active' || !this.send) return
      try { await action() }
      catch { this.status(this.permission, 'Couldn’t reach the notification sender. Check access and try again.') }
    })
    return this.serial
  }

  private check(op: 'status' | 'authorize'): Promise<void> {
    if (!this.enabled) return Promise.resolve()
    if (op === 'status' && this.checking) return this.checking
    const run = this.enqueue(async () => {
      if (this.enabled) this.status(await this.send!({ op }), null)
    })
    this.checking = run
    void run.then(() => { if (this.checking === run) this.checking = null })
    return run
  }

  /**
   * Asks macOS for permission when a terminal starts, so banners can be delivered without a visit to
   * Preferences. Only an undecided permission is asked about, and only once per run: a denial stays
   * the user's answer until they change it in System Settings.
   */
  requestAccess(): Promise<void> {
    if (this.accessRequest) return this.accessRequest
    if (!this.enabled || (this.permission !== 'unknown' && this.permission !== 'notDetermined')) return Promise.resolve()
    const run = (async () => {
      await this.check('status')
      if (this.permission === 'notDetermined' && !this.error) await this.check('authorize')
    })()
    this.accessRequest = run
    return run
  }

  async settings(waitForAccess = false): Promise<NotificationSettingsState> {
    if (waitForAccess && this.storageFailure) this.save('retry')
    const status = this.check('status')
    const removal = this.removals.size ? this.flush() : undefined
    // An open panel needs the saved choices while it can still withdraw a pending preview.
    // The native results publish their own revisions when the sender is ready.
    if (waitForAccess) await Promise.all([status, removal])
    return this.state
  }

  async update(patch: unknown): Promise<NotificationSettingsState> {
    if (this.phase !== 'active') return this.state
    const previous = this.prefs
    const next = patched(previous, patch)
    if (previous.needsInput === next.needsInput && previous.turnFinished === next.turnFinished && previous.detail === next.detail) return this.state
    const tighten = (previous.detail === 'preview' && next.detail !== 'preview') ||
      (previous.detail === 'title' && next.detail === 'generic')
    for (const entry of this.delivered.values()) {
      if (!eligible(entry.kind, next) || (tighten && entry.kind !== 'test')) this.forget(entry)
    }
    if (!this.save('preferences', next)) {
      await this.flush()
      return this.state
    }
    this.prefs = next
    if (!eligible('test', next)) this.error = null
    this.publish()
    const permission = !eligible('test', previous) ? this.check('authorize') : Promise.resolve()
    this.preferencesChanged()
    await Promise.all([permission, this.flush()])
    return this.state
  }

  post(sessionId: string, kind: Kind, title: string, body: string, evidence?: QuestionEvidence): void {
    const id = randomUUID()
    const at = evidence?.at ?? Date.now()
    const entry: Delivery = kind === 'needs-input'
      ? { id, sessionId, kind, at, questionId: evidence?.sourceId ?? null }
      : { id, sessionId, kind, at, sourceId: evidence?.sourceId }
    this.add(entry, title, body)
  }

  /** A later rollout can identify the same question a terminal already announced. Keep its token. */
  matchedQuestion(sessionId: string, event: ConversationNotificationEvent): void {
    const entry = this.delivered.get(sessionId)
    if (this.phase !== 'active' || entry?.kind !== 'needs-input' || entry.questionId !== null || this.restored.has(entry)) return
    entry.questionId = event.sourceId
    entry.at = event.at
    this.save()
  }

  async test(): Promise<NotificationSettingsState> {
    if (!this.enabled) return this.state
    await this.check('status')
    if (this.permission === 'notDetermined' && !this.error) await this.check('authorize')
    if (this.permission === 'authorized' && !this.error) {
      this.add({ id: randomUUID(), sessionId: null, kind: 'test', at: Date.now() }, 'Switchboard notifications', 'This is a test notification.')
      await this.flush(true)
    }
    return this.state
  }

  private add(entry: Delivery, title: string, body: string): void {
    if (!this.enabled || !eligible(entry.kind, this.prefs)) return
    const prior = this.delivered.get(entry.sessionId)
    if (prior) this.forget(prior)
    if (this.removals.size >= LIMIT) {
      this.save()
      void this.flush()
      return
    }
    if (this.delivered.size >= LIMIT) this.forget(this.delivered.values().next().value!)
    this.delivered.set(entry.sessionId, entry)
    if (!this.save()) {
      this.delivered.delete(entry.sessionId)
      void this.flush()
      return
    }
    this.posts.set(entry.id, { request: { op: 'post', id: entry.id, title, body }, controller: new AbortController() })
    void this.flush()
  }

  private forget(entry: Delivery): void {
    this.delivered.delete(entry.sessionId)
    // A post stays cancelable until the authenticated socket takes it. After that the native
    // sender may already have displayed it and needs a withdrawal.
    const pending = this.posts.get(entry.id)
    if (pending) {
      this.posts.delete(entry.id)
      pending.controller.abort()
    } else this.removals.add(entry.id)
  }

  clear(ids: Iterable<string>): void {
    if (this.phase !== 'active') return
    let dirty = false
    for (const id of ids) {
      const entry = this.delivered.get(id)
      if (entry) {
        this.forget(entry)
        dirty = true
      }
    }
    if (dirty) {
      this.save()
      void this.flush()
    }
  }

  reconcile(index: ReadonlyMap<string, ConversationMeta>, hidden: ReadonlySet<string>, settled: boolean): void {
    if (this.phase !== 'active') return
    const stale: string[] = []
    let identified = false
    for (const entry of this.delivered.values()) {
      if (entry.sessionId === null) continue
      const meta = index.get(entry.sessionId)
      if (hidden.has(entry.sessionId) || (settled && !meta)) {
        stale.push(entry.sessionId)
        continue
      }
      // The live tracker knows when newer transcript text describes the same terminal question.
      // Only a banner from an earlier run needs its supersession inferred from the settled index.
      if (!meta || !settled || !this.restored.has(entry)) continue
      const event = meta.notificationEvent
      if (entry.kind === 'turn-finished') {
        // Older completion entries carry only the post time. New entries identify the exact event
        // even when another turn finishes while the first one's ownership check is still running.
        const matches = event?.kind === 'turn-finished' && (entry.sourceId === undefined
          ? event.at <= entry.at : event.sourceId === entry.sourceId && event.at === entry.at)
        if (!matches || (meta.turnStartedAt ?? 0) > entry.at) stale.push(entry.sessionId)
        continue
      }
      const question = event?.kind === 'needs-input' ? event : undefined
      const boundary = codexTurnBoundary(meta)
      const evidence = { at: entry.at, sourceId: entry.questionId ?? undefined }
      if (entry.questionId !== undefined && question && sameQuestion(evidence, question, boundary, meta.lastInputAnswer)) {
        if (entry.questionId === null) {
          entry.questionId = question.sourceId
          entry.at = question.at
          identified = true
        }
      } else if (entry.questionId !== null ||
        Math.max(boundary, event?.at ?? 0, meta.lastActivityAt ?? 0, meta.lastInputAnswer?.answeredAt ?? 0) > entry.at) {
        stale.push(entry.sessionId)
      }
    }
    if (stale.length) this.clear(stale)
    else if (identified) this.save()
  }

  /** Claiming the native token before navigation makes repeated activations harmless across restarts. */
  claim(id: string): Delivery | null {
    if (!this.enabled) return null
    for (const entry of this.delivered.values()) {
      if (entry.id !== id || !eligible(entry.kind, this.prefs)) continue
      this.forget(entry)
      const saved = this.save()
      void this.flush()
      return saved ? entry : null
    }
    return null
  }

  private withdraw(): Promise<boolean> {
    this.wakeWithdrawals?.()
    if (this.withdrawing) return this.withdrawing
    if (!this.removals.size || !this.send || this.phase === 'disposed') return Promise.resolve(true)
    this.withdrawing = Promise.resolve().then(async () => {
      try {
        while (this.phase !== 'disposed' && this.removals.size) {
          // The helper removes exact IDs. Only the banner still being posted can appear after its
          // removal. New withdrawals must remain able to wake this loop while that ID waits.
          const ids = [...this.removals].filter(id => id !== this.postingId).slice(0, 32)
          if (!ids.length) {
            await new Promise<void>(resolve => { this.wakeWithdrawals = resolve })
            this.wakeWithdrawals = undefined
            continue
          }
          try { await this.send!({ op: 'remove', ids }) }
          catch {
            this.status(this.permission, this.error, true)
            return false
          }
          for (const id of ids) this.removals.delete(id)
          // A removal works even without permission and may overlap an authorization decision.
          this.status(this.permission, this.error, false)
          this.save()
        }
        return true
      } finally {
        this.withdrawing = null
      }
    })
    return this.withdrawing
  }

  private async sendPost({ request, controller }: PendingPost): Promise<void> {
    this.postingId = request.id
    try {
      const permission = await this.send!(request, {
        signal: controller.signal, take: () => this.posts.delete(request.id)
      })
      this.status(permission, null)
      if (permission === 'authorized') return
    } catch {
      if (controller.signal.aborted) return
      this.status(this.permission, 'Couldn’t send the notification. Check access and try again.')
    } finally {
      this.postingId = null
    }
    const entry = [...this.delivered.values()].find(d => d.id === request.id)
    if (entry) {
      this.forget(entry)
      this.save()
    }
  }

  private async flush(waitForPost = false): Promise<void> {
    const removals = this.withdraw()
    if (this.phase === 'active' && this.send && this.posts.size && !this.flushing) {
      this.flushing = this.enqueue(async () => {
        try {
          while (this.phase === 'active' && this.posts.size) {
            // A replacement can be shown once its predecessor has been withdrawn.
            if (this.withdrawalFailed && !this.withdrawing) return
            if (this.removals.size && !await this.withdraw()) return
            const post = this.posts.values().next().value
            if (!post) return
            await this.sendPost(post)
            // A failed or superseded post may have reached the OS even if it was the last in the queue.
            if (this.removals.has(post.request.id) && !await this.withdraw()) return
          }
        } finally {
          this.flushing = null
        }
      })
    }
    await (waitForPost && this.flushing ? this.flushing : removals)
  }

  dispose(graceMs = 0): Promise<void> | undefined {
    if (this.phase !== 'active') return this.quitDrain
    this.phase = 'draining'
    if (this.posts.size) {
      for (const entry of this.delivered.values()) if (this.posts.has(entry.id)) this.forget(entry)
      this.save()
    }
    if (!graceMs || !this.send || !this.removals.size) {
      this.phase = 'disposed'
      return
    }
    let timer: ReturnType<typeof setTimeout>
    const deadline = new Promise<void>(resolve => { timer = setTimeout(resolve, graceMs) })
    this.quitDrain = Promise.race([this.withdraw().then(() => {}), deadline]).finally(() => {
      clearTimeout(timer)
      this.phase = 'disposed'
      this.wakeWithdrawals?.()
      this.quitDrain = undefined
    })
    return this.quitDrain
  }
}
