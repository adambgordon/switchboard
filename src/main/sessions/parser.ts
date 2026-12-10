/**
 * Read-only parsing of Claude Code session transcripts (`*.jsonl`).
 *
 * Each line of a session file is one JSON object carrying a `type`.
 * `parseTranscript` keeps the `user` / `assistant` message lines for the
 * transcript itself; `extractMeta` additionally reads a handful of metadata
 * line types (`custom-title`, `ai-title`, `summary`, `last-prompt`) for the
 * sidebar index. Everything is normalized to the shapes in `../../shared/types`.
 *
 * Pure Node — no Electron, no DOM. Malformed lines are skipped, never thrown.
 */

import { readFile, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import type {
  ConversationGroup,
  ConversationMeta,
  ConversationNotificationEvent,
  MessageRole,
  Transcript,
  TranscriptBlock,
  TranscriptMessage,
  TranscriptTail,
  TranscriptTailKind
} from '../../shared/types'
import { isConversationalMessage } from '../../shared/messageCount'
import { claudeBlockingTool, claudeNotificationEvent } from './notificationEvent'

/** Max characters for a cleaned title before we truncate. */
const TITLE_MAX = 80
/** Max characters for the preview line. */
const PREVIEW_MAX = 320

/** Split raw file text into non-empty lines, tolerant of CRLF and trailing newline. */
function splitLines(text: string): string[] {
  const out: string[] = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length > 0) out.push(trimmed)
  }
  return out
}

/** Parse one line as JSON, returning null on any failure (never throws). */
function parseLine(line: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(line)
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * Normalize a `tool_result` content payload to a plain string. The on-disk
 * shape is EITHER a string OR an array of `{type:"text", text}` parts (and
 * occasionally other part kinds we render as their text, if any).
 */
function normalizeToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const part of content) {
      if (typeof part === 'string') {
        parts.push(part)
      } else if (part && typeof part === 'object') {
        const text = (part as Record<string, unknown>).text
        if (typeof text === 'string') parts.push(text)
      }
    }
    return parts.join('\n')
  }
  if (content == null) return ''
  // Fallback for unexpected shapes: stringify so nothing is silently dropped.
  try {
    return JSON.stringify(content)
  } catch {
    return String(content)
  }
}

/** Map a single raw content block to a normalized `TranscriptBlock`, or null to drop it. */
function normalizeBlock(raw: unknown): TranscriptBlock | null {
  if (!raw || typeof raw !== 'object') return null
  const block = raw as Record<string, unknown>
  switch (block.type) {
    case 'text': {
      const text = typeof block.text === 'string' ? block.text : ''
      return { kind: 'text', text }
    }
    // `thinking` blocks are intentionally dropped (return null below) — the Formatted view
    // never shows them.
    case 'tool_use': {
      const id = typeof block.id === 'string' ? block.id : ''
      const name = typeof block.name === 'string' ? block.name : ''
      return { kind: 'tool_use', id, name, input: block.input }
    }
    case 'tool_result': {
      const toolUseId = typeof block.tool_use_id === 'string' ? block.tool_use_id : ''
      const text = normalizeToolResultContent(block.content)
      return { kind: 'tool_result', toolUseId, text, isError: block.is_error === true }
    }
    case 'image': {
      const alt = typeof block.alt === 'string' ? block.alt : 'image'
      return { kind: 'image', alt }
    }
    default:
      return null
  }
}

/**
 * Build the normalized block list for a message line. `message.content` is
 * either a bare string (rendered as one text block) or an array of blocks.
 */
function blocksFromMessage(message: Record<string, unknown>): TranscriptBlock[] {
  const content = message.content
  if (typeof content === 'string') {
    return content.length > 0 ? [{ kind: 'text', text: content }] : []
  }
  if (Array.isArray(content)) {
    const blocks: TranscriptBlock[] = []
    for (const raw of content) {
      const block = normalizeBlock(raw)
      if (block) blocks.push(block)
    }
    return blocks
  }
  return []
}

/** Normalize only prose/image blocks for the cheap user-facing count; never touch large tool output. */
function conversationalBlocksFromMessage(message: Record<string, unknown>): TranscriptBlock[] {
  const content = message.content
  if (typeof content === 'string') {
    return content.length > 0 ? [{ kind: 'text', text: content }] : []
  }
  if (!Array.isArray(content)) return []

  const blocks: TranscriptBlock[] = []
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') continue
    const type = (raw as Record<string, unknown>).type
    if (type !== 'text' && type !== 'image') continue
    const block = normalizeBlock(raw)
    if (block) blocks.push(block)
  }
  return blocks
}

/** Is this a user/assistant message line we should turn into a TranscriptMessage? */
function isMessageLine(obj: Record<string, unknown>): boolean {
  return obj.type === 'user' || obj.type === 'assistant'
}

/** Extract the plain text of a user message (string content, or joined text blocks). */
function userMessageText(message: Record<string, unknown>): string {
  const content = message.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const parts: string[] = []
    for (const raw of content) {
      if (raw && typeof raw === 'object') {
        const b = raw as Record<string, unknown>
        if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
      }
    }
    return parts.join('\n')
  }
  return ''
}

/**
 * Clean a raw title/first-prompt string: strip slash-command wrapper tags that
 * leak in from command messages and pastes, drop surrounding backticks / code
 * fences, collapse whitespace and take the first line, then cap length.
 * Returns '' when nothing meaningful remains (callers fall through to the next
 * title source).
 */
export function cleanTitle(raw: string): string {
  if (typeof raw !== 'string') return ''
  let s = raw

  // Remove paired command wrapper tags (and their content).
  s = s.replace(/<command-message>[\s\S]*?<\/command-message>/gi, ' ')
  s = s.replace(/<command-name>[\s\S]*?<\/command-name>/gi, ' ')
  s = s.replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi, ' ')
  // `<command-args>` may appear with or without a closing tag.
  s = s.replace(/<command-args>[\s\S]*?<\/command-args>/gi, ' ')
  s = s.replace(/<command-args>[\s\S]*/gi, ' ')
  // Defensively strip any other leftover command-* tags (open or close).
  s = s.replace(/<\/?command-[a-z-]*>/gi, ' ')

  // Drop fenced code-block markers.
  s = s.replace(/```+/g, ' ')

  // First non-empty line.
  const firstLine = s
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0)
  s = firstLine ?? ''

  // Trim surrounding backticks/whitespace, collapse internal whitespace.
  s = s.replace(/^[`\s]+/, '').replace(/[`\s]+$/, '')
  s = s.replace(/\s+/g, ' ').trim()

  if (s.length === 0) return ''
  if (s.length > TITLE_MAX) {
    const end = s.codePointAt(TITLE_MAX - 1)! > 0xffff ? TITLE_MAX - 1 : TITLE_MAX
    s = s.slice(0, end).trimEnd()
  }
  return s
}

/** How far back from the cap a preview may be cut to end on a whole word rather than mid-word. */
const PREVIEW_WORD_BACKOFF = 30

/**
 * Collapse arbitrary text to a trimmed, single-line preview of at most `max` characters. A preview that
 * had to be cut says so with a trailing `…` — inside the budget — and ends on a word break when one is
 * close enough to the cap, so it never reads as a complete sentence or ends on half a word. Shared by
 * both agents' parsers.
 */
export function toPreview(raw: string, max = PREVIEW_MAX): string {
  const oneLine = raw.replace(/\s+/g, ' ').trim()
  if (oneLine.length <= max) return oneLine
  let cut = oneLine.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  if (space > 0 && space >= cut.length - PREVIEW_WORD_BACKOFF) cut = cut.slice(0, space)
  return `${cut.trimEnd()}…`
}

/** Inputs collected during a scan, fed to {@link resolveTitle}. */
interface TitleSources {
  /** User-set title via `/rename` (or a forked session's auto title). Highest priority. */
  customTitle?: string | null
  aiTitle: string | null
  summary: string | null
  firstUserText: string | null
}

/**
 * Resolve the best human title from the available sources, in order:
 * last `customTitle` (/rename) -> last `aiTitle` -> last `summary` ->
 * cleaned first user message -> "Untitled". Each candidate is cleaned; empty
 * results fall through to the next source.
 */
export function resolveTitle(sources: TitleSources): string {
  const candidates = [sources.customTitle, sources.aiTitle, sources.summary, sources.firstUserText]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) {
      const cleaned = cleanTitle(candidate)
      if (cleaned.length > 0) return cleaned
    }
  }
  return 'Untitled'
}

/**
 * An append-only transcript parse: lines are fed in file order, messages accumulate, and the rest of
 * the transcript is read off at any point. A full parse is "feed every line", so a transcript read
 * incrementally and one read whole come out of the same code. `feed` answers `'reset'` when a line
 * changes how earlier lines read, so the caller must start over from the top of the file.
 */
export interface TranscriptFold {
  feed(obj: Record<string, unknown>): 'reset' | void
  readonly messages: readonly TranscriptMessage[]
  snapshot(): Omit<Transcript, 'messages'>
}

/** Parse one line as a JSON object, or null when it is not one. Shared with the tail reader. */
export function parseTranscriptLine(line: string): Record<string, unknown> | null {
  return parseLine(line)
}

/** The kind of a main-chain message line, for {@link Transcript.tail}. Thinking-only lines count. */
function claudeTailKind(role: MessageRole, msg: Record<string, unknown>, userKind: TranscriptMessage['userKind']): TranscriptTailKind {
  if (role === 'user') return userKind === 'human' ? 'human' : userKind === 'tool_result' ? 'tool' : 'other'
  const content = msg.content
  if (typeof content === 'string') return content.length > 0 ? 'text' : 'other'
  if (!Array.isArray(content)) return 'other'
  const types = content.map((b) => (b && typeof b === 'object' ? (b as Record<string, unknown>).type : undefined))
  if (types.includes('tool_use')) return 'tool'
  if (types.includes('text') || types.includes('image')) return 'text'
  // Both thinking block types end in `thinking`.
  if (types.some((t) => typeof t === 'string' && t.endsWith('thinking'))) return 'thinking'
  return 'other'
}

export function createClaudeTranscriptFold(sessionId: string): TranscriptFold {
  const messages: TranscriptMessage[] = []
  let cwd = ''
  let customTitle: string | null = null
  let aiTitle: string | null = null
  let summary: string | null = null
  let firstUserText: string | null = null
  let tail: TranscriptTail | undefined

  const feed = (obj: Record<string, unknown>): void => {
    if (typeof obj.cwd === 'string' && cwd === '' && obj.cwd.length > 0) {
      cwd = obj.cwd
    }

    if (obj.type === 'custom-title' && typeof obj.customTitle === 'string') {
      customTitle = obj.customTitle
      return
    }
    if (obj.type === 'ai-title' && typeof obj.aiTitle === 'string') {
      aiTitle = obj.aiTitle
      return
    }
    if (obj.type === 'summary' && typeof obj.summary === 'string') {
      summary = obj.summary
      return
    }

    if (!isMessageLine(obj)) return

    const message = obj.message
    if (!message || typeof message !== 'object') return
    const msg = message as Record<string, unknown>
    const role: MessageRole = msg.role === 'assistant' ? 'assistant' : 'user'

    // Attribute user lines so the renderer never labels tool output / echo as "You".
    // (classifyUserLine + hasToolResult are defined in the turn-state section below; both are
    // hoisted function declarations.) Non-conversational echo is dropped outright.
    let userKind: 'human' | 'tool_result' | 'interrupted' | undefined
    if (role === 'user') {
      const kind = classifyUserLine(obj)
      // 'noise' (slash-command/bash/notification echo) and 'compact' (the `/compact` summary —
      // machine-injected continuation context, not a typed prompt) are both dropped from the view.
      if (kind === 'noise' || kind === 'compact') return
      userKind = hasToolResult(msg) ? 'tool_result' : kind === 'interrupted' ? 'interrupted' : 'human'
    }

    const timestamp = typeof obj.timestamp === 'string' ? obj.timestamp : null
    // A sub-agent's lines say nothing about where the parent turn is.
    if (obj.isSidechain !== true) tail = { kind: claudeTailKind(role, msg, userKind), at: timestamp }

    // Only a genuinely typed prompt seeds the title fallback (not tool output or the sentinel).
    if (userKind === 'human' && firstUserText == null) {
      const t = userMessageText(msg)
      if (t.trim().length > 0) firstUserText = t
    }

    const blocks = blocksFromMessage(msg)
    // Skip messages with nothing left to show (e.g. an assistant turn that was ONLY thinking,
    // now removed). The interrupt sentinel renders as a fixed note, so it's exempt.
    if (blocks.length === 0 && userKind !== 'interrupted') return

    const uuid = typeof obj.uuid === 'string' ? obj.uuid : ''
    messages.push({
      uuid,
      role,
      userKind,
      blocks,
      timestamp,
      isSidechain: obj.isSidechain === true
    })
  }

  return {
    feed,
    messages,
    snapshot: () => ({
      sessionId,
      agent: 'claude',
      cwd,
      title: resolveTitle({ customTitle, aiTitle, summary, firstUserText }),
      tail
    })
  }
}

/**
 * Parse a full transcript: build the ordered list of user/assistant messages
 * with normalized blocks, plus the resolved title and the cwd from the file.
 * Tolerant of malformed lines (they are skipped); file-read errors propagate to the loader.
 */
export async function parseTranscript(filePath: string): Promise<Transcript> {
  const fold = createClaudeTranscriptFold(basename(filePath, '.jsonl'))
  for (const line of splitLines(await readFile(filePath, 'utf8'))) {
    const obj = parseLine(line)
    if (obj) fold.feed(obj)
  }
  return { ...fold.snapshot(), messages: [...fold.messages] }
}

/**
 * Fragile by necessity: the original transcript has no structured turn-boundary for this handoff.
 * This persisted English informational prefix is the only on-disk signal that this file's turn
 * ended, so a wording change upstream must be reflected here.
 */
const BACKGROUND_HANDOFF = 'Backgrounding after the current tool finishes'

/**
 * `user`-type lines Claude Code writes that are NOT a conversational turn: slash-command
 * echo / output (`/model`, `/clear`, …), `!` bash I/O, background-task notifications, and the
 * caveat injected ahead of local commands. Each is the FULL content of the line and BEGINS
 * with its wrapper tag, so the anchored test won't trip on a real prompt that merely mentions
 * one of these tags mid-text. (The caveat also carries `isMeta:true`, caught separately.)
 */
const NONCONVERSATIONAL_USER =
  /^\s*<(?:local-command-stdout|local-command-caveat|command-name|command-message|command-args|bash-input|bash-stdout|bash-stderr|task-notification)>/

/** Does a user message carry a tool_result block? (Tool output the assistant acts on — a real, continuing turn.) */
function hasToolResult(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false
  const content = (message as Record<string, unknown>).content
  if (!Array.isArray(content)) return false
  return content.some(
    (b) => b !== null && typeof b === 'object' && (b as Record<string, unknown>).type === 'tool_result'
  )
}

/**
 * Classify a `user`-type transcript line for turn-state:
 *  - 'real'        — a typed prompt or a tool_result: a genuine turn (Claude is, or is about to be, working).
 *  - 'interrupted' — the "[Request interrupted by user]" sentinel: the turn was aborted (ended).
 *  - 'compact'     — the `/compact` summary line (`isCompactSummary`): machine-injected continuation
 *                    context that REPLACES history, not a typed prompt. {@link extractTurnState} models
 *                    it as a finished (ended) turn, so a manual `/compact` — after which Claude sits idle
 *                    at the prompt — does not read as in-progress and breathe forever.
 *  - 'noise'       — slash-command / bash / task-notification / caveat echo: not a turn at all.
 */
function classifyUserLine(obj: Record<string, unknown>): 'real' | 'interrupted' | 'noise' | 'compact' {
  // Structural top-level flag, checked first and unambiguously — the summary's content is free text
  // that none of the text-based tests below would catch.
  if (obj.isCompactSummary === true) return 'compact'
  const message = obj.message
  // A tool_result is always a real, continuing turn — checked before the tag/meta tests, since
  // its result text could itself contain a wrapper tag (e.g. a Bash tool printing `<bash-stdout>`).
  if (hasToolResult(message)) return 'real'
  const text =
    message !== null && typeof message === 'object'
      ? userMessageText(message as Record<string, unknown>).trim()
      : ''
  if (text.startsWith('[Request interrupted by user')) return 'interrupted'
  if (obj.isMeta === true) return 'noise'
  if (NONCONVERSATIONAL_USER.test(text)) return 'noise'
  return 'real'
}

/**
 * Derive the coarse turn-state of a transcript from its tail, looking ONLY at the
 * main chain — sidechain / sub-agent lines are skipped, since a sub-agent finishing
 * must not look like the parent turn ending. Trailing metadata (mode, ai-title,
 * last-prompt, attachment, …) is ignored for free: it is neither a user/assistant
 * message nor a recognized turn-boundary system event, so it never advances the signals below.
 * Non-conversational USER lines are skipped the same way (see {@link classifyUserLine}):
 * slash-command echo/output (`/model`), `!` bash I/O, task notifications, and injected
 * caveats are not a turn, so e.g. running `/model` after a finished turn leaves the turn
 * 'awaiting', not falsely 'in_progress'.
 *
 *   - last main line is an assistant whose final tool_use BLOCKS for the user's reply
 *     (AskUserQuestion / ExitPlanMode) -> 'awaiting_input' (+ `awaitingTool`). Checked
 *     FIRST: these carry stop_reason 'tool_use' (which would otherwise read in-progress),
 *     but they wait on YOU, not on a running tool. Resolves on its own once you answer — a
 *     user tool_result is appended, flipping the tail to a user line -> 'in_progress'.
 *   - last main line is an assistant with stop_reason 'tool_use' (a non-blocking tool —
 *     running, or blocked on a permission prompt we can't see) -> 'in_progress'
 *   - last meaningful user line is a real prompt or a tool_result to act on -> 'in_progress'
 *   - last meaningful user line is an interrupt sentinel ("[Request interrupted by user]")
 *     -> 'awaiting' (the turn was aborted; modeled as a terminal turn so the preceding
 *     dangling tool_use stops reading as in-progress)
 *   - last meaningful user line is the `/compact` summary (`isCompactSummary`) -> 'awaiting'
 *     (compaction REPLACES history and leaves the session idle at the prompt; modeled as a
 *     terminal turn so a manual /compact does not read as in-progress and breathe forever — an
 *     auto-compact's continuation assistant line that follows flips it back to in-progress)
 *   - last meaningful event is Claude's background-handoff notice -> 'awaiting' (the original
 *     transcript ends at the handoff; all continuation events land in a separate `bg` transcript)
 *   - last main line is an assistant that otherwise ended (end_turn / max_tokens /
 *     an interrupted turn with no stop_reason) -> 'awaiting'
 *   - no messages at all -> undefined
 *
 * `turnEndedAt` is ms epoch (from the assistant message, or a later `turn_duration`), or
 * null when unknown / not applicable (including 'awaiting_input', where the turn has not
 * ended). `awaitingTool` is set only for 'awaiting_input'.
 */
export function extractTurnState(text: string): {
  turnState?: 'in_progress' | 'awaiting' | 'awaiting_input'
  turnEndedAt: number | null
  lastActivityAt: number | null
  awaitingTool?: 'AskUserQuestion' | 'ExitPlanMode' | null
  notificationEvent?: ConversationNotificationEvent
} {
  let lastRole: 'user' | 'assistant' | null = null
  let lastAssistantStop: string | null = null
  let lastAssistantBlockingTool: 'AskUserQuestion' | 'ExitPlanMode' | null = null
  let notificationEvent: ConversationNotificationEvent | undefined
  let lastAssistantAt = 0
  let lastTurnDurationAt = 0
  let lastMessageAt = 0

  for (const [index, line] of splitLines(text).entries()) {
    const obj = parseLine(line)
    if (!obj || obj.isSidechain === true) continue

    if (obj.type === 'system') {
      if (obj.subtype === 'compact_boundary') notificationEvent = undefined
      if (obj.subtype === 'turn_duration' && typeof obj.timestamp === 'string') {
        const t = Date.parse(obj.timestamp)
        if (!Number.isNaN(t)) lastTurnDurationAt = t
      }
      if (
        obj.subtype === 'informational' &&
        typeof obj.content === 'string' &&
        obj.content.startsWith(BACKGROUND_HANDOFF)
      ) {
        // The original transcript stops here; all continuation events land in a distinct `bg`
        // transcript. Model this file's final turn as ended without borrowing state from that child.
        lastRole = 'assistant'
        lastAssistantStop = 'end_turn'
        lastAssistantBlockingTool = null
        notificationEvent = undefined
        if (typeof obj.timestamp === 'string') {
          const t = Date.parse(obj.timestamp)
          if (!Number.isNaN(t)) lastAssistantAt = t
        }
      }
      continue
    }

    if (obj.type !== 'user' && obj.type !== 'assistant') continue

    // Skip non-conversational user lines (slash-command/bash/notification/caveat echo) so they
    // never advance the turn-state — the tail then reflects the last REAL exchange.
    let userKind: 'real' | 'interrupted' | 'noise' | 'compact' | null = null
    if (obj.type === 'user') {
      userKind = classifyUserLine(obj)
      if (userKind === 'noise') continue
    }

    const at = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN
    if (!Number.isNaN(at)) lastMessageAt = at

    if (obj.type === 'assistant') {
      lastRole = 'assistant'
      const message = obj.message
      lastAssistantStop =
        message &&
        typeof message === 'object' &&
        typeof (message as Record<string, unknown>).stop_reason === 'string'
          ? ((message as Record<string, unknown>).stop_reason as string)
          : null
      const tool = claudeBlockingTool(message)
      lastAssistantBlockingTool = tool?.name ?? null
      const next = claudeNotificationEvent(obj, tool, at, index)
      if (next?.sourceId !== notificationEvent?.sourceId || next?.kind !== notificationEvent?.kind) {
        notificationEvent = next
      }
      if (!Number.isNaN(at)) lastAssistantAt = at
    } else if (userKind === 'interrupted' || userKind === 'compact') {
      // Both END the turn, so model each as a terminal (ended) turn:
      //  • 'interrupted' — Esc mid-turn aborts it, so the dangling assistant tool_use that precedes
      //    the interrupt stops reading as in-progress.
      //  • 'compact' — the `/compact` summary REPLACES history; after a manual /compact Claude sits
      //    idle at the prompt, so the summary must not read as a fresh user turn (in-progress) and
      //    breathe forever. An auto-compact streams a continuation assistant line right after, which
      //    overwrites this back to in-progress — correct, since Claude is then working again.
      lastRole = 'assistant'
      lastAssistantStop = 'end_turn'
      lastAssistantBlockingTool = null
      notificationEvent = undefined
      if (!Number.isNaN(at)) lastAssistantAt = at
    } else {
      lastRole = 'user'
      notificationEvent = undefined
    }
  }

  const lastActivityAt = lastMessageAt > 0 ? lastMessageAt : null

  if (lastRole === 'assistant') {
    // Parked on a tool that blocks for the user's reply (AskUserQuestion / ExitPlanMode).
    // Checked before the generic tool_use case below: these carry stop_reason 'tool_use'
    // (which would read as in-progress) but they wait on YOU, not on a running tool.
    if (lastAssistantBlockingTool != null) {
      return {
        turnState: 'awaiting_input',
        turnEndedAt: null,
        lastActivityAt,
        awaitingTool: lastAssistantBlockingTool,
        notificationEvent
      }
    }
    // Claude writes assistant messages as STREAMING FRAGMENTS — a partial line carries no
    // stop_reason yet — so a missing stop_reason means "still generating", and `tool_use` /
    // `pause_turn` mean "more is coming": all in-progress. Only a terminal stop_reason
    // (end_turn / stop_sequence / max_tokens / refusal / …) means the turn handed back to the
    // user. (Caveat: an interrupted turn also lacks a terminal stop_reason, so it reads as
    // in-progress until the next event; the hook-based signal will resolve that ambiguity.)
    const continuing =
      lastAssistantStop == null ||
      lastAssistantStop === 'tool_use' ||
      lastAssistantStop === 'pause_turn'
    if (continuing) return { turnState: 'in_progress', turnEndedAt: null, lastActivityAt }
    const endedAt = Math.max(lastAssistantAt, lastTurnDurationAt)
    return { turnState: 'awaiting', turnEndedAt: endedAt > 0 ? endedAt : null, lastActivityAt, notificationEvent }
  }
  if (lastRole === 'user') return { turnState: 'in_progress', turnEndedAt: null, lastActivityAt }
  return { turnState: undefined, turnEndedAt: null, lastActivityAt }
}

/** A finite number, or 0 — for reading optional numeric `usage` fields without NaN poisoning a sum. */
function numField(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

/** Entrypoints Claude Code stamps on lines written by a programmatic launch (`claude -p`, the Agent SDK). */
const SDK_ENTRYPOINTS: ReadonlySet<string> = new Set(['sdk-cli', 'sdk-ts', 'sdk-py'])

/**
 * Efficient metadata-only pass for the sidebar. Returns null when the file has
 * no parseable content or no cwd (cwd is the source of truth for grouping).
 */
export async function extractMeta(filePath: string): Promise<ConversationMeta | null> {
  const sessionId = basename(filePath, '.jsonl')

  let text: string
  let mtime: number
  let sizeBytes: number
  let birthtimeMs: number
  try {
    const [content, stats] = await Promise.all([readFile(filePath, 'utf8'), stat(filePath)])
    text = content
    mtime = stats.mtimeMs
    sizeBytes = stats.size
    birthtimeMs = stats.birthtimeMs
  } catch {
    return null
  }

  let cwd: string | null = null
  let customTitle: string | null = null
  let aiTitle: string | null = null
  let summary: string | null = null
  let firstUserText: string | null = null
  let lastPrompt: string | null = null
  let gitBranch: string | null = null
  let version: string | null = null
  let sessionKind: string | null = null
  let sdkLineSeen = false
  let otherLineSeen = false
  let messageCount = 0
  let compactionCount = 0
  let model: string | null = null
  let outputTokens = 0
  let inputBaseTokens = 0
  let cacheWriteTokens = 0
  let cacheReadTokens = 0
  // The same assistant response is written across multiple JSONL lines (one per content block), each
  // repeating identical `usage` — so count each response ONCE, keyed by message id, or totals inflate
  // ~3x. Sidechain (sub-agent) turns have their own ids and are real cost, so they're counted too.
  const countedUsageIds = new Set<string>()
  // The latest MAIN-CHAIN turn's input + cache = current context-window occupancy (a live snapshot,
  // what Claude Code's status line shows) — distinct from the cumulative sums above.
  let contextTokens = 0
  let firstActivityAt: number | null = null

  for (const line of splitLines(text)) {
    const obj = parseLine(line)
    if (!obj) continue

    if (cwd == null && typeof obj.cwd === 'string' && obj.cwd.length > 0) {
      cwd = obj.cwd
    }
    if (typeof obj.gitBranch === 'string') gitBranch = obj.gitBranch
    if (typeof obj.version === 'string') version = obj.version
    // Read the structured top-level field (NOT a substring of the raw text): a conversation that
    // merely quotes `"sessionKind":"bg"` in message content has no such top-level key, so it won't
    // be mistaken for a background session. 'bg' marks an independently resumable background row.
    if (sessionKind == null && typeof obj.sessionKind === 'string') sessionKind = obj.sessionKind
    // Each line records the `entrypoint` of the process that wrote it. The transcript is headless only
    // while EVERY stamped line came from an SDK launch: one line from anything else — an interactive
    // resume, an editor, an unrecognized value — makes it a conversation for good, so stop checking.
    if (!otherLineSeen && typeof obj.entrypoint === 'string') {
      if (SDK_ENTRYPOINTS.has(obj.entrypoint)) sdkLineSeen = true
      else otherLineSeen = true
    }

    switch (obj.type) {
      case 'custom-title':
        if (typeof obj.customTitle === 'string') customTitle = obj.customTitle
        continue
      case 'ai-title':
        if (typeof obj.aiTitle === 'string') aiTitle = obj.aiTitle
        continue
      case 'summary':
        if (typeof obj.summary === 'string') summary = obj.summary
        continue
      case 'last-prompt':
        if (typeof obj.lastPrompt === 'string') lastPrompt = obj.lastPrompt
        continue
      case 'system':
        if (obj.subtype === 'compact_boundary' && obj.isSidechain !== true) compactionCount += 1
        continue
      case 'user':
      case 'assistant':
        break
      default:
        continue
    }

    // First/last message timestamps bound the conversation's elapsed span (Duration in the info modal).
    const ts = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN
    if (!Number.isNaN(ts) && firstActivityAt == null) firstActivityAt = ts

    const message = obj.message
    if (message && typeof message === 'object') {
      const msg = message as Record<string, unknown>
      const role: MessageRole = msg.role === 'assistant' ? 'assistant' : 'user'
      const kind = role === 'user' ? classifyUserLine(obj) : null
      const userKind =
        role !== 'user'
          ? undefined
          : hasToolResult(msg)
            ? 'tool_result'
            : kind === 'interrupted'
              ? 'interrupted'
              : kind === 'real'
                ? 'human'
                : undefined
      if (
        isConversationalMessage({
          role,
          userKind,
          blocks: conversationalBlocksFromMessage(msg)
        })
      ) {
        messageCount += 1
      }
    }

    if (obj.type === 'user' && firstUserText == null && message && typeof message === 'object') {
      const t = userMessageText(message as Record<string, unknown>)
      if (t.trim().length > 0) firstUserText = t
    }

    // Per-turn model + token usage (assistant lines only). `usage` shape: { input_tokens,
    // cache_creation_input_tokens, cache_read_input_tokens, output_tokens }. Cumulative sums dedup by
    // message id (the same response repeats across lines); contextTokens tracks the live window.
    if (obj.type === 'assistant' && message && typeof message === 'object') {
      const m = message as Record<string, unknown>
      if (typeof m.model === 'string' && m.model.length > 0 && m.model !== '<synthetic>') model = m.model
      const usage = m.usage
      if (usage && typeof usage === 'object') {
        const u = usage as Record<string, unknown>
        const base = numField(u.input_tokens)
        const write = numField(u.cache_creation_input_tokens)
        const read = numField(u.cache_read_input_tokens)
        // Current context = the most recent MAIN-CHAIN turn's input + cache (sidechain turns don't
        // define the main window). Re-set on every such line; the last one wins.
        if (obj.isSidechain !== true) contextTokens = base + write + read
        // Sum each response once. A missing id (shouldn't happen) is always counted.
        const id = typeof m.id === 'string' ? m.id : ''
        if (id === '' || !countedUsageIds.has(id)) {
          if (id !== '') countedUsageIds.add(id)
          outputTokens += numField(u.output_tokens)
          inputBaseTokens += base
          cacheWriteTokens += write
          cacheReadTokens += read
        }
      }
    }
  }

  if (cwd == null) return null

  const title = resolveTitle({ customTitle, aiTitle, summary, firstUserText })
  const previewSource = lastPrompt ?? firstUserText ?? ''
  const preview = toPreview(previewSource)
  const { turnState, turnEndedAt, lastActivityAt, awaitingTool, notificationEvent } = extractTurnState(text)

  return {
    sessionId,
    agent: 'claude',
    cwd,
    title,
    preview,
    gitBranch,
    mtime,
    messageCount,
    compactionCount,
    version,
    sizeBytes,
    model,
    outputTokens,
    inputTokens: inputBaseTokens + cacheWriteTokens + cacheReadTokens,
    inputBaseTokens,
    cacheWriteTokens,
    cacheReadTokens,
    contextTokens,
    firstActivityAt,
    // A filesystem that does not track creation reports 0; absent reads unambiguously as unknown.
    ...(birthtimeMs > 0 ? { birthtimeMs } : {}),
    turnState,
    notificationEvent,
    turnEndedAt,
    lastActivityAt,
    awaitingTool,
    sessionKind: sessionKind ?? undefined,
    headless: sdkLineSeen && !otherLineSeen,
    provisional: false
  }
}

/**
 * The parsed rows whose raw line contains `marker`, last line first. It walks the text backward by
 * index, so a caller that stops at its first match neither splits nor parses the rest of the file.
 */
function* rowsContainingFromEnd(text: string, marker: string): Generator<Record<string, unknown>> {
  let at = text.lastIndexOf(marker)
  while (at !== -1) {
    const start = text.lastIndexOf('\n', at) + 1
    const newline = text.indexOf('\n', at)
    const obj = parseLine(text.slice(start, newline === -1 ? text.length : newline))
    if (obj) yield obj
    if (start === 0) return
    at = text.lastIndexOf(marker, start - 1)
  }
}

/**
 * The permission mode the session last recorded, as written, or null when it recorded none. Claude
 * Code writes it on `permission-mode` rows and on main-chain user rows, and the later row wins
 * whichever kind it is. A sidechain row carries a subagent's mode, not the session's, so it is
 * skipped. The structured top-level field is read, never a substring, because message text can
 * quote it.
 */
export function latestPermissionMode(text: string): string | null {
  for (const obj of rowsContainingFromEnd(text, '"permissionMode"')) {
    const recordsMode = obj.type === 'permission-mode' || (obj.type === 'user' && obj.isSidechain !== true)
    if (recordsMode && typeof obj.permissionMode === 'string' && obj.permissionMode.length > 0) {
      return obj.permissionMode
    }
  }
  return null
}

/** `latestPermissionMode` of a transcript file, or null when the file can't be read. */
export async function readLatestPermissionMode(filePath: string): Promise<string | null> {
  try {
    return latestPermissionMode(await readFile(filePath, 'utf8'))
  } catch {
    return null
  }
}

/**
 * The mode to pass back when resuming `sessionId`: what `readMode` reports, except none for a session
 * the index lists as background (`sessionKind: "bg"`), whose transcript is then not read at all.
 * Resuming a background session that is still running attaches to it, and Claude refuses that resume
 * when it carries a mode flag.
 */
export async function resumePermissionMode(
  groups: readonly ConversationGroup[],
  sessionId: string,
  readMode: () => Promise<string | null>
): Promise<string | null> {
  const background = groups.some((g) => g.conversations.some((c) => c.sessionId === sessionId && c.sessionKind === 'bg'))
  return background ? null : readMode()
}
