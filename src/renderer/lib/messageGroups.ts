// Imports the shared contract by RELATIVE path (not the `@shared` alias) so this stays
// unit-testable under vitest, which has no alias resolution. (Same reason as liveness.ts.)
import { AGENTS, type AgentKind, type LiveState, type TranscriptBlock, type TranscriptMessage, type TranscriptTailKind } from '../../shared/types'

/**
 * The transcript renders as an ordered list of RenderItems, NOT one-per-message:
 *   - `turn`      — a prose beat: a human prompt ("You"), or the agent's narration text
 *                   ('Claude' / 'Codex'). Consecutive same-source prose coalesces into one.
 *   - `toolrun`   — a maximal run of consecutive tool activity (tool_use calls + their
 *                   tool_result outputs), collapsed behind a single "⚙ N tool calls" disclosure.
 *                   A run crosses assistant-message boundaries (Claude fires each tool in its own
 *                   message) and is broken only by prose, a human turn, an interrupt, or a
 *                   main↔sidechain switch. The agent's narration text is split OUT of its message
 *                   into a preceding `turn`, so "Now applying the edits." stays visible while the
 *                   edits themselves fold into the run.
 *   - `interrupt` — the Esc sentinel, a standalone muted note.
 */
export interface ToolCall {
  /** tool_use id — the pairing key against a result's toolUseId. */
  id: string
  name: string
  input: unknown
  /** Finished with no result record to pair (see TranscriptBlock), so never shown as running. */
  done?: true
}

export interface ToolResult {
  text: string
  isError: boolean
}

/** One call paired with its result. `result` is null for a still-pending call (live turn / blocking
 *  tool); `call` is null for an orphan result (a call compacted/truncated away — rare). */
export interface ToolPair {
  key: string
  call: ToolCall | null
  result: ToolResult | null
}

export interface TurnItem {
  kind: 'turn'
  key: string
  /** 'You' | the agent's assistant label ('Claude' | 'Codex'). */
  label: string
  /** True when the agent authored it (drives the "Copy turn" affordance without string-matching). */
  isAssistant: boolean
  isSidechain: boolean
  /** The coalesced messages, each with blocks filtered to PROSE only (text / image) — the tool_use
   *  blocks have been peeled off into runs. Kept as messages so turnText + timestamps still work. */
  messages: TranscriptMessage[]
  timestamp: string | null
}

export interface ToolRunItem {
  kind: 'toolrun'
  key: string
  isSidechain: boolean
  pairs: ToolPair[]
  /** Number of tool CALLS in the run — what the collapsed row counts ("N tool calls"). */
  count: number
  timestamp: string | null
  /** The newest still-running call, shown in the run's summary line while the session works (liftPending). */
  pending?: ToolPair
  /** What the summary line says the lifted call is doing (see pendingLabel). */
  pendingLabel?: string
  /** The session's status between calls, when this run ends a live transcript (see liveProgress). */
  idleLabel?: string
}

export interface InterruptItem {
  kind: 'interrupt'
  key: string
}

export type RenderItem = TurnItem | ToolRunItem | InterruptItem

/** A contiguous same-author section — ONE header for a whole "who's speaking" stretch. An agent
 *  section bundles the agent's prose beats AND its tool runs (so repeated "Claude" headers collapse to
 *  one); a You section holds the human turn. Interrupts stay standalone. Section breaks land exactly on
 *  the You↔agent boundaries the transcript divider already marks. */
export interface Section {
  kind: 'section'
  key: string
  label: string
  isAssistant: boolean
  isSidechain: boolean
  /** The transcript's agent — so an assistant section's header can render the right logo. */
  agent: AgentKind
  items: (TurnItem | ToolRunItem)[]
  timestamp: string | null
}

/** What the transcript maps over: a same-author section, or a standalone interrupt note. */
export type TranscriptItem = Section | InterruptItem

type ToolUseBlock = Extract<TranscriptBlock, { kind: 'tool_use' }>
type ToolResultBlockT = Extract<TranscriptBlock, { kind: 'tool_result' }>

const isProse = (b: TranscriptBlock): boolean => b.kind === 'text' || b.kind === 'image'
const isToolUse = (b: TranscriptBlock): b is ToolUseBlock => b.kind === 'tool_use'
const isToolResult = (b: TranscriptBlock): b is ToolResultBlockT => b.kind === 'tool_result'

/** Which messages each render item came from, kept beside the items so a later build can resume. */
interface ItemSpans {
  /** Index of the first message that contributed to the item. */
  starts: number[]
  /** Index of the last message that contributed to the item. */
  ends: number[]
  /** The fallback run counter before the item, so a resumed build names keyless runs the same way. */
  seqs: number[]
}

/**
 * Build the ordered RenderItems from the flat message list. Single O(n) pass with an open tool-run
 * accumulator that flushes whenever prose / a human turn / an interrupt / a sidechain switch breaks
 * the run. Pairs calls to results by id at flush time.
 *
 * `agent` selects the assistant label ('Claude' / 'Codex'); defaults to 'claude' when none is given.
 */
export function buildRenderItems(
  messages: TranscriptMessage[],
  agent: AgentKind = 'claude'
): RenderItem[] {
  const items: RenderItem[] = []
  renderItemsFrom(messages, 0, agent, items, { starts: [], ends: [], seqs: [] }, 0)
  return items
}

/**
 * The render-item pass from message `from` on, appending to `items` and `spans`. Resuming at the first
 * message of an item, with the items before it and the run counter they left, yields exactly what a
 * full pass would, because the pass only ever changes the item it last pushed.
 */
function renderItemsFrom(
  messages: TranscriptMessage[],
  from: number,
  agent: AgentKind,
  items: RenderItem[],
  spans: ItemSpans,
  seqStart: number
): void {
  const assistantLabel = AGENTS[agent].assistantLabel

  // ---- open tool-run accumulator ----
  let calls: ToolCall[] = []
  let results: { toolUseId: string; text: string; isError: boolean }[] = []
  let runSidechain = false
  let runTs: string | null = null
  let runOpen = false
  let runStart = 0
  let runEnd = 0
  let seq = seqStart

  const pushItem = (item: RenderItem, first: number, last: number, seqBefore: number): void => {
    items.push(item)
    spans.starts.push(first)
    spans.ends.push(last)
    spans.seqs.push(seqBefore)
  }

  const flushRun = (): void => {
    if (!runOpen) return
    const used = new Array(results.length).fill(false)
    const pairs: ToolPair[] = []
    // Each call, in order, takes the first unused result with a matching id (handles parallel calls
    // whose results arrive batched). Empty ids never match, so a call with no id stays "pending".
    for (let i = 0; i < calls.length; i += 1) {
      const call = calls[i]
      let result: ToolResult | null = null
      if (call.id !== '') {
        const ri = results.findIndex((r, idx) => !used[idx] && r.toolUseId === call.id)
        if (ri >= 0) {
          used[ri] = true
          result = { text: results[ri].text, isError: results[ri].isError }
        }
      }
      pairs.push({ key: call.id || `call${i}`, call, result })
    }
    // Orphan results (no matching call — truncation / compaction edge) render on their own.
    for (let i = 0; i < results.length; i += 1) {
      if (!used[i]) {
        pairs.push({ key: `orphan${i}`, call: null, result: { text: results[i].text, isError: results[i].isError } })
      }
    }
    const seqBefore = seq
    pushItem(
      {
        kind: 'toolrun',
        key: calls[0]?.id || results[0]?.toolUseId || `run${seq++}`,
        isSidechain: runSidechain,
        pairs,
        count: calls.length || results.length,
        timestamp: runTs
      },
      runStart,
      runEnd,
      seqBefore
    )
    calls = []
    results = []
    runOpen = false
    runTs = null
  }

  const openRun = (sidechain: boolean, ts: string | null, index: number): void => {
    // A main↔sidechain switch never merges — flush the open run first.
    if (runOpen && runSidechain !== sidechain) flushRun()
    if (!runOpen) {
      runOpen = true
      runSidechain = sidechain
      runTs = ts
      runStart = index
    }
    runEnd = index
  }

  const appendTurn = (
    label: string,
    isAssistant: boolean,
    sidechain: boolean,
    m: TranscriptMessage,
    blocks: TranscriptBlock[],
    index: number
  ): void => {
    const msg: TranscriptMessage = { ...m, blocks }
    const last = items[items.length - 1]
    if (last && last.kind === 'turn' && last.label === label && last.isSidechain === sidechain) {
      last.messages.push(msg)
      spans.ends[items.length - 1] = index
      return
    }
    pushItem(
      {
        kind: 'turn',
        key: m.uuid || `turn${items.length}`,
        label,
        isAssistant,
        isSidechain: sidechain,
        messages: [msg],
        timestamp: m.timestamp ?? null
      },
      index,
      index,
      seq
    )
  }

  for (let i = from; i < messages.length; i += 1) {
    const m = messages[i]
    if (m.userKind === 'interrupted') {
      flushRun()
      pushItem({ kind: 'interrupt', key: m.uuid || `int${items.length}` }, i, i, seq)
      continue
    }

    if (m.role === 'user' && m.userKind === 'tool_result') {
      const rblocks = m.blocks.filter(isToolResult)
      if (rblocks.length > 0) {
        openRun(m.isSidechain, m.timestamp, i)
        for (const b of rblocks) results.push({ toolUseId: b.toolUseId, text: b.text, isError: b.isError })
      }
      continue
    }

    if (m.role === 'user') {
      // A typed human prompt — its own "You" turn; ends any open run.
      flushRun()
      appendTurn('You', false, m.isSidechain, m, m.blocks.filter(isProse), i)
      continue
    }

    // assistant: narration text splits into a prose turn (breaking the run); tool calls join the run.
    const prose = m.blocks.filter(isProse)
    const tools = m.blocks.filter(isToolUse)
    if (prose.length > 0) {
      flushRun()
      appendTurn(assistantLabel, true, m.isSidechain, m, prose, i)
    }
    if (tools.length > 0) {
      openRun(m.isSidechain, m.timestamp, i)
      for (const b of tools) calls.push({ id: b.id, name: b.name, input: b.input, ...(b.done ? { done: true as const } : {}) })
    }
  }
  flushRun()
}

/**
 * Group the flat render items into same-author sections (one header each). Consecutive items on the
 * same side (You vs agent) with the same sidechain flag coalesce; interrupts pass through standalone.
 * `agent` supplies the section label for an agent section that BEGINS with a tool run (no prose to
 * name it). The section break lands on every You↔agent transition — the same boundary the divider marks.
 */
export function groupSections(items: RenderItem[], agent: AgentKind = 'claude'): TranscriptItem[] {
  const out: TranscriptItem[] = []
  groupFrom(items, 0, agent, out, [])
  return out
}

/** The grouping pass from render item `from` on, appending to `out`; `starts` records the render item
 *  each entry begins at. Like the render-item pass, it only ever changes the entry it last pushed. */
function groupFrom(
  items: RenderItem[],
  from: number,
  agent: AgentKind,
  out: TranscriptItem[],
  starts: number[]
): void {
  const assistantLabel = AGENTS[agent].assistantLabel
  for (let i = from; i < items.length; i += 1) {
    const item = items[i]
    if (item.kind === 'interrupt') {
      out.push(item)
      starts.push(i)
      continue
    }
    const isAssistant = !(item.kind === 'turn' && item.label === 'You')
    const last = out[out.length - 1]
    if (
      last &&
      last.kind === 'section' &&
      last.isAssistant === isAssistant &&
      last.isSidechain === item.isSidechain
    ) {
      last.items.push(item)
      continue
    }
    out.push({
      kind: 'section',
      key: item.key,
      label: isAssistant ? assistantLabel : 'You',
      isAssistant,
      isSidechain: item.isSidechain,
      agent,
      items: [item],
      timestamp: item.timestamp
    })
    starts.push(i)
  }
}

/** The transcript's render list: flat items grouped into same-author sections, in one call. */
export function buildTranscript(messages: TranscriptMessage[], agent: AgentKind = 'claude'): TranscriptItem[] {
  return groupSections(buildRenderItems(messages, agent), agent)
}

/**
 * A transcript's render list plus what a later build needs to resume it: the render items, the
 * messages each came from, and the render item each entry begins at.
 */
export interface TranscriptBuild {
  items: TranscriptItem[]
  renderItems: RenderItem[]
  spans: ItemSpans
  /** The render item each entry of `items` begins at. */
  itemStarts: number[]
  messages: TranscriptMessage[]
  agent: AgentKind
}

function fullBuild(messages: TranscriptMessage[], agent: AgentKind): TranscriptBuild {
  const renderItems: RenderItem[] = []
  const spans: ItemSpans = { starts: [], ends: [], seqs: [] }
  renderItemsFrom(messages, 0, agent, renderItems, spans, 0)
  const items: TranscriptItem[] = []
  const itemStarts: number[] = []
  groupFrom(renderItems, 0, agent, items, itemStarts)
  return { items, renderItems, spans, itemStarts, messages, agent }
}

/**
 * `buildTranscript` for a message list that `prev` was built from a prefix of, reusing every finished
 * entry by identity, so memoized sections skip their render. Both passes only ever change the item they
 * last pushed, so every render item but the last is final, and so is every entry before the one holding
 * it. A message split across two items (narration and its calls) moves the resume point back to the
 * first of them.
 *
 * Messages appended to a held list keep their identity, which is the proof that `messages` extends
 * `prev.messages`. A list from another parse fails it and is built whole.
 */
export function extendTranscript(
  prev: TranscriptBuild | null,
  messages: TranscriptMessage[],
  agent: AgentKind = 'claude'
): TranscriptBuild {
  if (prev && prev.messages === messages && prev.agent === agent) return prev
  const resume = prev ? resumePoint(prev, messages, agent) : -1
  if (!prev || resume < 0) return fullBuild(messages, agent)

  const renderItems = prev.renderItems.slice(0, resume)
  const spans: ItemSpans = {
    starts: prev.spans.starts.slice(0, resume),
    ends: prev.spans.ends.slice(0, resume),
    seqs: prev.spans.seqs.slice(0, resume)
  }
  renderItemsFrom(messages, prev.spans.starts[resume], agent, renderItems, spans, prev.spans.seqs[resume])

  let entry = prev.itemStarts.length - 1
  while (prev.itemStarts[entry] > resume) entry -= 1
  const items = prev.items.slice(0, entry)
  const itemStarts = prev.itemStarts.slice(0, entry)
  groupFrom(renderItems, prev.itemStarts[entry], agent, items, itemStarts)
  return { items, renderItems, spans, itemStarts, messages, agent }
}

/** The render item to rebuild from, or -1 when nothing can be reused. */
function resumePoint(prev: TranscriptBuild, messages: TranscriptMessage[], agent: AgentKind): number {
  const held = prev.messages.length
  if (prev.agent !== agent || held === 0 || messages.length < held) return -1
  if (messages[held - 1] !== prev.messages[held - 1]) return -1
  const { starts, ends } = prev.spans
  let resume = prev.renderItems.length - 1
  while (resume > 0 && ends[resume - 1] >= starts[resume]) resume -= 1
  return resume > 0 ? resume : -1
}

/** The status a lifted call shows: an asking session is waiting on the user, not on the tool. */
export function pendingLabel(live: LiveState | null): string {
  return live === 'asking' ? 'Waiting for you' : 'Running…'
}

/**
 * Lift the newest still-running call out of the transcript's final tool run, so a live view can show
 * it in the run's summary line instead of counting it (see runSummary). Only while the session is
 * working or asking, and only when the transcript ends in a main-chain run. The lifted call leaves the
 * run's pairs and count. Returns `items` itself when nothing lifts.
 */
export function liftPending(items: TranscriptItem[], live: LiveState | null): TranscriptItem[] {
  if (live !== 'working' && live !== 'asking') return items
  const section = items[items.length - 1]
  if (!section || section.kind !== 'section') return items
  const run = section.items[section.items.length - 1]
  if (!run || run.kind !== 'toolrun' || run.isSidechain) return items
  let at = -1
  for (let i = run.pairs.length - 1; i >= 0; i -= 1) {
    const pair = run.pairs[i]
    if (pair.call && pair.result === null && !pair.call.done) {
      at = i
      break
    }
  }
  if (at < 0) return items
  const lifted: ToolRunItem = {
    ...run,
    pairs: run.pairs.filter((_, i) => i !== at),
    count: run.count - 1,
    pending: run.pairs[at],
    pendingLabel: pendingLabel(live)
  }
  return [...items.slice(0, -1), { ...section, items: [...section.items.slice(0, -1), lifted] }]
}

/** What a live view adds to a transcript: the items to render, and the line that ends the list. */
export interface LiveProgress {
  items: TranscriptItem[]
  /** The line after the last entry (`Thinking…` / `Working…`), or null when nothing goes there. */
  tail: string | null
}

/** What a working session is doing between blocks, from the newest main-chain line's kind. */
function workingLabel(tail: TranscriptTailKind | undefined): string {
  return tail === 'thinking' ? 'Thinking…' : 'Working…'
}

/**
 * Where a live session's status goes. It has ONE home, so it never hops between two lines: when the
 * transcript ends in a main-chain tool run, the run's summary line carries it — the call in flight
 * with `Running…` / `Waiting for you` (see liftPending), or between calls `Working…` / `Thinking…`
 * (`Waiting for you` while asking). Otherwise, a working session's status is the line that ends the
 * list. A session neither working nor asking shows none. Returns `items` itself when nothing changes.
 */
export function liveProgress(
  items: TranscriptItem[],
  live: LiveState | null,
  tail: TranscriptTailKind | undefined
): LiveProgress {
  if (live !== 'working' && live !== 'asking') return { items, tail: null }
  const section = items[items.length - 1]
  const run = section && section.kind === 'section' ? section.items[section.items.length - 1] : undefined
  if (!section || section.kind !== 'section' || !run || run.kind !== 'toolrun' || run.isSidechain) {
    return { items, tail: live === 'working' ? workingLabel(tail) : null }
  }
  const lifted = liftPending(items, live)
  if (lifted !== items) return { items: lifted, tail: null }
  const idle: ToolRunItem = { ...run, idleLabel: live === 'asking' ? pendingLabel(live) : workingLabel(tail) }
  return { items: [...items.slice(0, -1), { ...section, items: [...section.items.slice(0, -1), idle] }], tail: null }
}

/** A quoted literal starting at `i` (on its quote): its text, and the index just past it. Only the
 *  quote, backslash, n, t and r escapes are read; anything else, or an interpolation in a template
 *  literal, would need evaluating to know the value, so it answers null. */
function readLiteral(src: string, i: number): { value: string; end: number } | null {
  const quote = src[i]
  let out = ''
  for (let j = i + 1; j < src.length; j += 1) {
    const ch = src[j]
    if (ch === quote) return { value: out, end: j + 1 }
    if (ch === '\\') {
      const next = src[j + 1]
      if (next === 'n' || next === 't' || next === 'r') out += ' '
      else if (next === quote || next === '\\') out += next
      else return null
      j += 1
      continue
    }
    if (quote === '`' && ch === '$' && src[j + 1] === '{') return null
    out += ch
  }
  return null
}

/** The `tools.<name>(` calls in the source's code — not inside strings or comments — as the index of
 *  each call's `(`, or null when the source does not scan cleanly (an unterminated string, say). */
function toolCalls(src: string): { name: string; paren: number }[] | null {
  const calls: { name: string; paren: number }[] = []
  // Each entry is a template literal's `${…}` being read as code, with its open-brace depth.
  const templates: number[] = []
  let depth = 0
  const call = /tools\.([A-Za-z_$][\w$]*)\s*\(/y
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    if (ch === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i)
      if (nl < 0) break
      i = nl
    } else if (ch === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2)
      if (close < 0) return null
      i = close + 1
    } else if (ch === '"' || ch === "'" || ch === '`') {
      // Skip the literal; a template's `${` hands back to code until its closing brace.
      let j = i + 1
      for (; j < src.length; j += 1) {
        if (src[j] === '\\') j += 1
        else if (src[j] === ch) break
        else if (ch === '`' && src[j] === '$' && src[j + 1] === '{') {
          templates.push(depth)
          depth += 1
          j += 1
          break
        }
      }
      if (j >= src.length) return null
      i = j
    } else if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (templates.length > 0 && templates[templates.length - 1] === depth) {
        // Back inside the template literal: skip to its end or its next interpolation.
        templates.pop()
        let j = i + 1
        for (; j < src.length; j += 1) {
          if (src[j] === '\\') j += 1
          else if (src[j] === '`') break
          else if (src[j] === '$' && src[j + 1] === '{') {
            templates.push(depth)
            depth += 1
            j += 1
            break
          }
        }
        if (j >= src.length) return null
        i = j
      }
    } else if (ch === 't' && (i === 0 || !/[\w$.]/.test(src[i - 1]))) {
      call.lastIndex = i
      const m = call.exec(src)
      if (m) {
        calls.push({ name: m[1], paren: i + m[0].length - 1 })
        i += m[0].length - 1
      }
    }
  }
  return templates.length === 0 ? calls : null
}

/** One call's `cmd`, when its argument is an object literal holding exactly one `cmd` key whose value
 *  is a whole literal, with no spread and no comment among its properties. Else null. */
function callCommand(src: string, paren: number): string | null {
  let i = paren + 1
  const ws = (): void => {
    while (i < src.length && /\s/.test(src[i])) i += 1
  }
  ws()
  if (src[i] !== '{') return null
  i += 1
  let cmd: string | null = null
  let seen = 0
  for (;;) {
    ws()
    if (src[i] === '}') break
    // The key: a name, or a quoted name. A spread (`...x`) or a comment here is neither, so it fails.
    let key: string
    if (src[i] === '"' || src[i] === "'") {
      const lit = readLiteral(src, i)
      if (!lit) return null
      key = lit.value
      i = lit.end
    } else {
      const m = /[A-Za-z_$][\w$]*/y
      m.lastIndex = i
      const k = m.exec(src)
      if (!k) return null
      key = k[0]
      i += key.length
    }
    ws()
    if (src[i] !== ':') return null // a shorthand property is a variable
    i += 1
    ws()
    if (key === 'cmd') {
      seen += 1
      if (src[i] !== '"' && src[i] !== "'" && src[i] !== '`') return null
      const lit = readLiteral(src, i)
      if (!lit) return null
      cmd = lit.value
      i = lit.end
    } else {
      // Skip the value to the comma or brace that ends it, through nesting and strings.
      let nest = 0
      for (; i < src.length; i += 1) {
        const ch = src[i]
        if (ch === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) return null
        if (ch === '"' || ch === "'" || ch === '`') {
          const lit = readLiteral(src, i)
          if (!lit) return null
          i = lit.end - 1
        } else if (ch === '(' || ch === '[' || ch === '{') nest += 1
        else if (ch === ')' || ch === ']' || ch === '}') {
          if (nest === 0) break
          nest -= 1
        } else if (ch === ',' && nest === 0) break
      }
    }
    ws()
    if (src[i] === ',') {
      i += 1
      continue
    }
    if (src[i] === '}') break
    return null
  }
  return seen === 1 && cmd !== null && cmd.trim() ? cmd : null
}

/**
 * The command a Codex code-mode `exec` call runs (`text(await tools.exec_command({cmd:"ls -la"}))`),
 * or undefined when that cannot be read off as written. Never evaluated: the source is scanned for
 * `tools.*(` calls in its code (not in strings or comments, so sample code being written to a file, or
 * a commented-out call, doesn't count), and every call must be a shell call (`exec_command` / `shell`)
 * whose argument object holds exactly one `cmd`, a whole quoted literal, with no spread or comment
 * among its properties. Several calls read as the first in source order plus ` (+N more)`. Anything
 * else falls back to the source, which is always correct.
 */
export function codeModeCommand(input: string): string | undefined {
  const calls = toolCalls(input)
  if (!calls || calls.length === 0) return undefined
  if (calls.some((c) => c.name !== 'exec_command' && c.name !== 'shell')) return undefined
  const commands = calls.map((c) => callCommand(input, c.paren))
  if (commands.some((c) => c === null)) return undefined
  const [first] = commands as string[]
  return commands.length > 1 ? `${first} (+${commands.length - 1} more)` : first
}

/** The fields that best say what a call is doing, in order of preference. */
const SUMMARY_FIELDS = ['command', 'file_path', 'description']
const SUMMARY_MAX = 200

/** The first nonempty `questions[].question`, the shape both agents' ask-the-user tools take. */
function firstQuestion(fields: Record<string, unknown>): string | undefined {
  if (!Array.isArray(fields.questions)) return undefined
  for (const item of fields.questions) {
    const question = item && typeof item === 'object' ? (item as Record<string, unknown>).question : undefined
    if (typeof question === 'string' && question.trim()) return question
  }
  return undefined
}

/** A one-line description of a call's input: the question it asks, a telling field, else its first
 *  string. A question comes first because a call asking the user is lifted out of its run while the
 *  session waits, so this line is the only place in the view it can be read. Codex's code-mode `exec`
 *  call reads as the command it runs (see codeModeCommand), else as its source. */
export function callSummary(input: unknown, name?: string): string {
  let raw: string | undefined
  if (typeof input === 'string') raw = (name === 'exec' ? codeModeCommand(input) : undefined) ?? input
  else if (input && typeof input === 'object') {
    const fields = input as Record<string, unknown>
    const named = SUMMARY_FIELDS.map((f) => fields[f]).find((v): v is string => typeof v === 'string')
    raw = firstQuestion(fields) ?? named ?? Object.values(fields).find((v): v is string => typeof v === 'string')
  }
  return raw ? raw.replace(/\s+/g, ' ').trim().slice(0, SUMMARY_MAX) : ''
}

/** What a tool run's one-line summary shows. */
export interface RunSummary {
  /** The run's call count without the lifted call (parallel calls still in flight are counted), or
   *  null when the lifted call is the run's only one and the line shows just that. */
  count: number | null
  /** The call in flight: its name and what it is doing. */
  live: { name: string; detail: string } | null
  /** The live session's status on this line (see liveProgress): the call's (`Running…` /
   *  `Waiting for you`), or between calls `Working…` / `Thinking…`. Null once the turn is over. */
  status: string | null
  /** Whether the run has anything to disclose. A run whose only call is in flight has not. */
  canOpen: boolean
}

/**
 * The run's summary line. A lifted call (see liftPending) rides after the count, so when it finishes
 * the suffix moves to the next call in flight or, with none left, goes and the count takes it in, in
 * place; while the lifted
 * call is the run's only call, the line holds just that call, so the line exists from the start and
 * nothing below moves when it turns into "1 tool call".
 */
export function runSummary(run: ToolRunItem): RunSummary {
  const call = run.pending?.call
  return {
    // Zero only once a lift has taken a run's one call: a run always holds a call or a result.
    count: run.count > 0 ? run.count : null,
    live: call ? { name: call.name, detail: callSummary(call.input, call.name) } : null,
    status: call ? (run.pendingLabel ?? pendingLabel('working')) : (run.idleLabel ?? null),
    canOpen: run.pairs.length > 0
  }
}
