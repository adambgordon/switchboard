// Imports the shared contract by RELATIVE path (not the `@shared` alias) so this stays
// unit-testable under vitest, which has no alias resolution.
import type { ChatBatch, ChatEvent, ChatItem, ItemKind } from '../../shared/chatEvents'
import type { Transcript, TranscriptMessage } from '../../shared/types'

/**
 * What a Chat view holds of one conversation's live items: the in-flight part the transcript file does
 * not have yet. History always comes from the file, so discarding this loses nothing for good.
 */
export interface ChatLiveState {
  generation: number
  /** The last batch applied, or the one a snapshot reflects. -1 before either. */
  seq: number
  /** In the order items first appeared. */
  items: ReadonlyMap<string, ChatItem>
  /** Turn id to the `fileGeneration` passed when the turn completed. */
  completedTurns: ReadonlyMap<string, number>
  /**
   * Ids a completion has closed: the completed item's own, and the provisional id it replaced. A
   * closed id takes no more starts or deltas, so a late event cannot leave a partial tail on a
   * finished item or bring a replaced one back. A closed id missing from `items` was replaced or
   * pruned, and takes no completion either.
   */
  closed: ReadonlySet<string>
  /** Set after a gap. Batches are ignored until a snapshot arrives. */
  needsSnapshot: boolean
}

/** The host's in-flight items at one point of its stream. */
export interface ChatSnapshot {
  generation: number
  seq: number
  items: readonly ChatItem[]
}

export type ChatRow =
  | {
      source: 'file'
      message: TranscriptMessage
      /**
       * Live items for this message's tool calls that the file has no result for yet, in block order.
       * Their status and streamed output stand in for the result until it lands.
       */
      live?: readonly ChatItem[]
    }
  | { source: 'live'; item: ChatItem }

type FileRow = Extract<ChatRow, { source: 'file' }>
type LiveRow = Extract<ChatRow, { source: 'live' }>
type DeltaField = Extract<ChatEvent, { t: 'item.delta' }>['field']

export const INITIAL_CHAT_LIVE_STATE: ChatLiveState = {
  generation: 0,
  seq: -1,
  items: new Map(),
  completedTurns: new Map(),
  closed: new Set(),
  needsSnapshot: false
}

/**
 * Fold one batch into the live state. `fileGeneration` is recorded against each turn the batch
 * completes; `mergeChat` says what it must count.
 *
 * Work is per batch, never per event: the item map is copied on the batch's first change to it (and
 * rebuilt once more for each `replaces`, which moves an item), and a batch that changes no items keeps
 * the map itself, so `mergeChat` can tell nothing moved.
 */
export function applyBatch(state: ChatLiveState, batch: ChatBatch, fileGeneration: number): ChatLiveState {
  if (batch.generation < state.generation) return state
  if (batch.generation > state.generation) return discardLive(state, batch.generation)
  // A batch at or below the held seq is already covered, by a snapshot that overtook it.
  if (state.needsSnapshot || batch.seq <= state.seq) return state
  if (batch.seq !== state.seq + 1) return discardLive(state, state.generation)

  let items: Map<string, ChatItem> | null = null
  let closed: Set<string> | null = null
  let completedTurns: Map<string, number> | null = null
  const editItems = (): Map<string, ChatItem> => (items ??= new Map(state.items))
  const editClosed = (): Set<string> => (closed ??= new Set(state.closed))

  for (const event of batch.events) {
    const currentItems = items ?? state.items
    const currentClosed = closed ?? state.closed
    switch (event.t) {
      case 'item.started':
        if (!currentClosed.has(event.item.id)) editItems().set(event.item.id, event.item)
        break
      case 'item.delta': {
        const item = currentItems.get(event.id)
        // An unknown id is ignored: the host starts every item it streams.
        if (!item || currentClosed.has(event.id)) break
        const next = withDelta(item, event.field, event.append)
        if (next !== item) editItems().set(event.id, next)
        break
      }
      case 'item.completed': {
        const { item, replaces } = event
        if (currentClosed.has(item.id) && !currentItems.has(item.id)) {
          // A replaced or pruned id takes no completion, but the provisional item it names still goes.
          if (replaces !== undefined && currentItems.has(replaces)) {
            editItems().delete(replaces)
            editClosed().add(replaces)
          }
          break
        }
        editClosed().add(item.id)
        if (replaces !== undefined && replaces !== item.id) {
          editClosed().add(replaces)
          if (currentItems.has(replaces)) {
            items = takeSlot(currentItems, replaces, item)
            break
          }
        }
        editItems().set(item.id, item)
        break
      }
      case 'turn.completed':
        completedTurns ??= new Map(state.completedTurns)
        completedTurns.set(event.turnId, fileGeneration)
        break
    }
  }

  return {
    ...state,
    seq: batch.seq,
    items: items ?? state.items,
    closed: closed ?? state.closed,
    completedTurns: completedTurns ?? state.completedTurns
  }
}

/**
 * Install the host's in-flight items. A snapshot older than what is held is ignored, so a slow reply
 * cannot roll the view back. A snapshot's finished items are closed, because the events that finished
 * them are behind its `seq` and will never arrive to close them.
 */
export function applySnapshot(state: ChatLiveState, snapshot: ChatSnapshot): ChatLiveState {
  if (snapshot.generation < state.generation) return state
  if (snapshot.generation === state.generation && !state.needsSnapshot && snapshot.seq <= state.seq) return state
  const items = new Map<string, ChatItem>()
  const closed = new Set<string>()
  for (const item of snapshot.items) {
    items.set(item.id, item)
    if (item.status !== 'streaming') closed.add(item.id)
  }
  return {
    generation: snapshot.generation,
    seq: snapshot.seq,
    items,
    completedTurns: state.completedTurns,
    closed,
    needsSnapshot: false
  }
}

/**
 * The rows a Chat view renders: the file's messages in order, then the live items the file does not
 * account for yet. A tool call the file records without its result does not account for its live item,
 * so that item rides on the call's file row until the result lands.
 *
 * `fileGeneration` orders the transcript content the view applies. It may exceed the value `applyBatch`
 * recorded at a turn's end only for a transcript whose bytes were read after that turn ended, not one
 * from a read in flight, shared or cached then, because a finished item that transcript still lacks is
 * dropped. `idMatchedKinds` names the kinds whose live ids the file is known to reuse; a live item of
 * any other kind drops when its turn ends, so it never shows beside its file twin.
 *
 * Rows keep their object identity across calls (one per message, one per item object), and the same
 * inputs return the same array, so a memoized row re-renders only when its item changed.
 */
export function mergeChat(
  file: Transcript | null,
  live: ChatLiveState,
  fileGeneration: number,
  idMatchedKinds: ReadonlySet<ItemKind>
): readonly ChatRow[] {
  const memo = mergeMemo.get(live.items)
  if (
    memo &&
    memo.file === file &&
    memo.completedTurns === live.completedTurns &&
    memo.fileGeneration === fileGeneration &&
    memo.idMatchedKinds === idMatchedKinds
  ) {
    return memo.rows
  }
  const index = file ? indexFile(file) : EMPTY_FILE
  const liveRows: LiveRow[] = []
  let overlays: Map<number, Array<{ block: number; item: ChatItem }>> | null = null
  for (const item of live.items.values()) {
    if (!showsLive(item, index, live.completedTurns, fileGeneration, idMatchedKinds)) continue
    const call = index.openCalls.get(item.id)
    if (call === undefined) {
      liveRows.push(liveRow(item))
      continue
    }
    overlays ??= new Map()
    const onRow = overlays.get(call.row)
    if (onRow) onRow.push({ block: call.block, item })
    else overlays.set(call.row, [{ block: call.block, item }])
  }
  let fileRows: readonly FileRow[] = index.rows
  if (overlays) {
    const withOverlays = [...index.rows]
    for (const [row, onRow] of overlays) {
      onRow.sort((a, b) => a.block - b.block)
      withOverlays[row] = overlaidRow(index.rows[row].message, onRow.map((entry) => entry.item))
    }
    fileRows = withOverlays
  }
  const rows: readonly ChatRow[] = liveRows.length === 0 ? fileRows : [...fileRows, ...liveRows]
  mergeMemo.set(live.items, { file, completedTurns: live.completedTurns, fileGeneration, idMatchedKinds, rows })
  return rows
}

/**
 * Drop the live items `mergeChat` no longer shows, so the live state holds only what the file lacks.
 * Call it with each transcript object the view applies, passing what `mergeChat` gets. A hidden item
 * never shows again, because the ids the file accounts for, the completed turns and `fileGeneration`
 * only grow. Its id is closed so a late event cannot bring it back. Returns `live` itself when nothing
 * is dropped.
 */
export function pruneLive(
  live: ChatLiveState,
  file: Transcript | null,
  fileGeneration: number,
  idMatchedKinds: ReadonlySet<ItemKind>
): ChatLiveState {
  const index = file ? indexFile(file) : EMPTY_FILE
  let items: Map<string, ChatItem> | null = null
  let closed: Set<string> | null = null
  for (const [id, item] of live.items) {
    if (showsLive(item, index, live.completedTurns, fileGeneration, idMatchedKinds)) continue
    items ??= new Map(live.items)
    closed ??= new Set(live.closed)
    items.delete(id)
    closed.add(id)
  }
  return items && closed ? { ...live, items, closed } : live
}

function showsLive(
  item: ChatItem,
  file: FileIndex,
  completedTurns: ReadonlyMap<string, number>,
  fileGeneration: number,
  idMatchedKinds: ReadonlySet<ItemKind>
): boolean {
  if (file.ids.has(item.id) && !file.openCalls.has(item.id)) return false
  const completedAt = item.turnId === null ? undefined : completedTurns.get(item.turnId)
  if (completedAt === undefined) return true
  if (item.ephemeral || !idMatchedKinds.has(item.kind)) return false
  // A finished item the file still lacks once it has moved past the turn's end never reaches it.
  return !(item.status === 'done' && completedAt < fileGeneration)
}

function discardLive(state: ChatLiveState, generation: number): ChatLiveState {
  return {
    generation,
    seq: state.seq,
    items: INITIAL_CHAT_LIVE_STATE.items,
    completedTurns: state.completedTurns,
    closed: INITIAL_CHAT_LIVE_STATE.closed,
    needsSnapshot: true
  }
}

function withDelta(item: ChatItem, field: DeltaField, append: string): ChatItem {
  if (field === 'text') return { ...item, text: (item.text ?? '') + append }
  const tool = item.tool
  if (!tool) return item
  if (field === 'toolInput') {
    // Streamed input is accumulated as text and never parsed mid-stream, because it is incomplete JSON
    // until the completion replaces the item.
    return { ...item, tool: { ...tool, input: (typeof tool.input === 'string' ? tool.input : '') + append } }
  }
  return { ...item, tool: { ...tool, output: (tool.output ?? '') + append } }
}

/** Puts `item` where `replacedId` was, and removes `item`'s own earlier entry if it had one. */
function takeSlot(items: ReadonlyMap<string, ChatItem>, replacedId: string, item: ChatItem): Map<string, ChatItem> {
  const next = new Map<string, ChatItem>()
  for (const [id, existing] of items) {
    if (id === replacedId) next.set(item.id, item)
    else if (id !== item.id) next.set(id, existing)
  }
  return next
}

interface FileIndex {
  /** Message uuids plus `tool_use` block ids, because a live tool item carries the tool-use id. */
  ids: ReadonlySet<string>
  /** Each tool call the file has no result for yet, by tool-use id: the row and block that record it. */
  openCalls: ReadonlyMap<string, { row: number; block: number }>
  rows: readonly FileRow[]
}

const EMPTY_FILE: FileIndex = { ids: new Set(), openCalls: new Map(), rows: [] }
const fileIndexes = new WeakMap<Transcript, FileIndex>()
const liveRowCache = new WeakMap<ChatItem, LiveRow>()
const mergeMemo = new WeakMap<
  ReadonlyMap<string, ChatItem>,
  {
    file: Transcript | null
    completedTurns: ReadonlyMap<string, number>
    fileGeneration: number
    idMatchedKinds: ReadonlySet<ItemKind>
    rows: readonly ChatRow[]
  }
>()

function indexFile(file: Transcript): FileIndex {
  let index = fileIndexes.get(file)
  if (!index) {
    const ids = new Set<string>()
    const openCalls = new Map<string, { row: number; block: number }>()
    const rows: FileRow[] = []
    for (const message of file.messages) {
      ids.add(message.uuid)
      message.blocks.forEach((block, i) => {
        if (block.kind === 'tool_use') {
          ids.add(block.id)
          // A call marked done has no result record coming.
          if (!block.done) openCalls.set(block.id, { row: rows.length, block: i })
        } else if (block.kind === 'tool_result') {
          openCalls.delete(block.toolUseId)
        }
      })
      rows.push(fileRow(message))
    }
    index = { ids, openCalls, rows }
    fileIndexes.set(file, index)
  }
  return index
}

const fileRowCache = new WeakMap<TranscriptMessage, FileRow>()
/**
 * Overlaid rows by their first item, reused while they carry the same message and items. Keyed by an item,
 * not the message, because a message outlives the live items it carried and would keep their output.
 */
const overlaidRowCache = new WeakMap<ChatItem, FileRow>()

function fileRow(message: TranscriptMessage): FileRow {
  let row = fileRowCache.get(message)
  if (!row) {
    row = { source: 'file', message }
    fileRowCache.set(message, row)
  }
  return row
}

function overlaidRow(message: TranscriptMessage, live: readonly ChatItem[]): FileRow {
  const cached = overlaidRowCache.get(live[0])
  if (
    cached?.message === message &&
    cached.live?.length === live.length &&
    cached.live.every((item, i) => item === live[i])
  ) {
    return cached
  }
  const row: FileRow = { source: 'file', message, live }
  overlaidRowCache.set(live[0], row)
  return row
}

function liveRow(item: ChatItem): LiveRow {
  let row = liveRowCache.get(item)
  if (!row) {
    row = { source: 'live', item }
    liveRowCache.set(item, row)
  }
  return row
}
