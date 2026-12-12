import type { ChatBatch, ChatEvent } from '../../shared/chatEvents'

/**
 * Holds each conversation's Chat events briefly and sends them on as one batch, so a stream of
 * per-token deltas costs a few IPC messages a second rather than one per token. Electron-free, with
 * the clock injected.
 *
 * Merging happens as events arrive, against a per-item index of buffer slots, so each event costs
 * O(1) amortized and a flush walks the buffer once. Merging never changes what the renderer ends up
 * with, only how many events it takes to get there.
 */

const VISIBLE_FLUSH_MS = 40
const HIDDEN_FLUSH_MS = 750
/**
 * A safety valve on buffer slots. Merging keeps real streams far below it, and every latest-wins
 * event takes a fresh slot, so counting slots rather than surviving events bounds memory too.
 */
export const MAX_BUFFERED_EVENTS = 2000

export interface CoalescerClock {
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(handle: unknown): void
}

export interface CoalescerOptions {
  clock: CoalescerClock
  emit(batch: ChatBatch): void
  isVisible(sessionId: string): boolean
}

export interface Coalescer {
  push(sessionId: string, generation: number, event: ChatEvent): void
  setVisible(sessionId: string, visible: boolean): void
  flush(sessionId: string): void
  /**
   * Forgets the conversation, generation included, and drops what it still holds: `flush` first to
   * send a host's last events (its final status, say). A later push starts again at seq 0 of the
   * generation it names, which must be newer than any used before (see `ChatBatch.generation`).
   */
  dispose(sessionId: string): void
}

type DeltaField = Extract<ChatEvent, { t: 'item.delta' }>['field']

interface MergedDelta {
  id: string
  field: DeltaField
  parts: string[]
}

/** A removed slot stays as `null` until the flush, so the indexes into the buffer stay valid. */
type Slot = { event: ChatEvent } | { delta: MergedDelta } | null

interface ItemSlots {
  /** `item.started` and `item.completed` slots, in buffer order. */
  entities: number[]
  deltas: number[]
  /** Per field, the delta later deltas may still join: none of this item's entity events sits after it. */
  open: Partial<Record<DeltaField, MergedDelta>>
  /**
   * Set once a completion with `replaces` arrives. From then on this item's completions keep their
   * arrival order, since a `replaces` must stay after the provisional item it removes and must not be
   * overwritten by a later completion that lacks it.
   */
  inOrder: boolean
}

interface SessionBuffer {
  generation: number
  nextSeq: number
  slots: Slot[]
  items: Map<string, ItemSlots>
  latest: Map<string, number>
  timer: unknown
  timerMs: number
}

const LATEST_WINS = new Set<ChatEvent['t']>(['status', 'background', 'session.info'])

export function createCoalescer({ clock, emit, isVisible }: CoalescerOptions): Coalescer {
  const sessions = new Map<string, SessionBuffer>()

  const cancelTimer = (buf: SessionBuffer): void => {
    if (buf.timerMs === 0) return
    clock.clearTimer(buf.timer)
    buf.timer = undefined
    buf.timerMs = 0
  }

  const schedule = (sessionId: string, buf: SessionBuffer, ms: number): void => {
    cancelTimer(buf)
    buf.timerMs = ms
    buf.timer = clock.setTimer(() => flush(sessionId), ms)
  }

  const flush = (sessionId: string): void => {
    const buf = sessions.get(sessionId)
    if (!buf) return
    cancelTimer(buf)
    const events: ChatEvent[] = []
    for (const slot of buf.slots) {
      if (slot === null) continue
      if ('event' in slot) events.push(slot.event)
      else events.push({ t: 'item.delta', id: slot.delta.id, field: slot.delta.field, append: slot.delta.parts.join('') })
    }
    buf.slots = []
    buf.items.clear()
    buf.latest.clear()
    if (events.length === 0) return
    emit({ sessionId, generation: buf.generation, seq: buf.nextSeq++, events })
  }

  const itemSlots = (buf: SessionBuffer, id: string): ItemSlots => {
    let slots = buf.items.get(id)
    if (!slots) {
      slots = { entities: [], deltas: [], open: {}, inOrder: false }
      buf.items.set(id, slots)
    }
    return slots
  }

  const append = (buf: SessionBuffer, slot: Slot): number => buf.slots.push(slot) - 1

  const merge = (buf: SessionBuffer, event: ChatEvent): void => {
    switch (event.t) {
      case 'item.delta': {
        const slots = itemSlots(buf, event.id)
        const open = slots.open[event.field]
        if (open) {
          open.parts.push(event.append)
          return
        }
        const delta: MergedDelta = { id: event.id, field: event.field, parts: [event.append] }
        slots.deltas.push(append(buf, { delta }))
        slots.open[event.field] = delta
        return
      }
      case 'item.started': {
        const slots = itemSlots(buf, event.item.id)
        slots.entities.push(append(buf, { event }))
        slots.open = {}
        return
      }
      case 'item.completed': {
        // The completion carries the whole item, so everything still pending for it is superseded. It
        // takes the earliest entity slot, which keeps the order in which items first appeared.
        const slots = itemSlots(buf, event.item.id)
        for (const i of slots.deltas) buf.slots[i] = null
        slots.deltas = []
        slots.open = {}
        if (event.replaces !== undefined) slots.inOrder = true
        if (slots.inOrder) {
          slots.entities.push(append(buf, { event }))
          return
        }
        const [first, ...rest] = slots.entities
        for (const i of rest) buf.slots[i] = null
        if (first === undefined) {
          slots.entities = [append(buf, { event })]
        } else {
          buf.slots[first] = { event }
          slots.entities = [first]
        }
        return
      }
      case 'todos':
        replaceLatest(buf, `todos\u0000${event.turnId}`, event)
        return
      default:
        if (LATEST_WINS.has(event.t)) replaceLatest(buf, event.t, event)
        else append(buf, { event })
    }
  }

  const replaceLatest = (buf: SessionBuffer, key: string, event: ChatEvent): void => {
    const previous = buf.latest.get(key)
    if (previous !== undefined) buf.slots[previous] = null
    buf.latest.set(key, append(buf, { event }))
  }

  const push = (sessionId: string, generation: number, event: ChatEvent): void => {
    let buf = sessions.get(sessionId)
    if (buf && generation < buf.generation) return
    if (buf && generation > buf.generation) {
      // A newer generation may follow a rebind, so what the old one said still goes out first.
      flush(sessionId)
      buf.generation = generation
      buf.nextSeq = 0
    }
    if (!buf) {
      buf = { generation, nextSeq: 0, slots: [], items: new Map(), latest: new Map(), timer: undefined, timerMs: 0 }
      sessions.set(sessionId, buf)
    }
    const wasEmpty = buf.slots.length === 0
    merge(buf, event)
    if (buf.slots.length >= MAX_BUFFERED_EVENTS) flush(sessionId)
    else if (wasEmpty) schedule(sessionId, buf, isVisible(sessionId) ? VISIBLE_FLUSH_MS : HIDDEN_FLUSH_MS)
  }

  const setVisible = (sessionId: string, visible: boolean): void => {
    const buf = sessions.get(sessionId)
    // Becoming hidden never delays a flush already promised to a window that was watching.
    if (!buf || !visible || buf.timerMs !== HIDDEN_FLUSH_MS) return
    schedule(sessionId, buf, VISIBLE_FLUSH_MS)
  }

  const dispose = (sessionId: string): void => {
    const buf = sessions.get(sessionId)
    if (!buf) return
    cancelTimer(buf)
    sessions.delete(sessionId)
  }

  return { push, setVisible, flush, dispose }
}
