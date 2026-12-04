import { stripVTControlCharacters } from 'node:util'
import type { AgentKind, ConversationNotificationEvent } from '../../shared/types'

type Row = Record<string, unknown>
type ClaudeBlockingTool = {
  name: 'AskUserQuestion' | 'ExitPlanMode'
  id: unknown
  input: unknown
}

function record(value: unknown): Row | undefined {
  return value != null && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined
}

/** A suffix of a large file has no absolute line numbers, so it cannot identify an ID-less record. */
function sourceEvent(
  kind: ConversationNotificationEvent['kind'],
  id: unknown,
  at: number,
  line: number | null
): ConversationNotificationEvent | undefined {
  if (!Number.isFinite(at)) return
  if (typeof id === 'string' && id.length > 0) return { kind, sourceId: `id:${id}`, at }
  if (line !== null) return { kind, sourceId: `line:${line}:${at}`, at }
}

/** Only the final named tool use can park the turn waiting for a reply. */
export function claudeBlockingTool(message: unknown): ClaudeBlockingTool | undefined {
  const content = record(message)?.content
  if (!Array.isArray(content)) return
  for (let i = content.length - 1; i >= 0; i--) {
    const tool = record(content[i])
    if (tool?.type !== 'tool_use' || typeof tool.name !== 'string') continue
    if (tool.name === 'AskUserQuestion' || tool.name === 'ExitPlanMode') {
      return { name: tool.name, id: tool.id, input: tool.input }
    }
    return
  }
}

const TERMINAL_STOP_REASONS = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'refusal', 'model_context_window_exceeded'])

export function claudeNotificationEvent(
  row: Row,
  tool: ClaudeBlockingTool | undefined,
  at: number,
  line: number | null
): ConversationNotificationEvent | undefined {
  const message = record(row.message)
  if (row.type !== 'assistant' || row.isSidechain === true || !message || message.model === '<synthetic>') return
  if (tool) return sourceEvent('needs-input', tool.id, at, line)
  if (typeof message.stop_reason !== 'string' || !TERMINAL_STOP_REASONS.has(message.stop_reason)) return
  const messageId = typeof message.id === 'string' && message.id ? message.id : row.uuid
  return sourceEvent('turn-finished', messageId, at, line)
}

export function codexNotificationEvent(
  type: unknown,
  payload: Row,
  at: number,
  line: number | null
): ConversationNotificationEvent | undefined {
  if (type === 'event_msg' && payload.type === 'task_complete') {
    return sourceEvent('turn-finished', payload.turn_id, at, line)
  }
  if (type === 'response_item' && payload.type === 'function_call' && payload.name === 'request_user_input') {
    return sourceEvent('needs-input', payload.call_id, at, line)
  }
}

function parseRow(text: string): Row | undefined {
  try {
    return record(JSON.parse(text))
  } catch {
    return undefined
  }
}

function firstQuestion(input: unknown): string {
  const data = typeof input === 'string' ? parseRow(input) : record(input)
  if (!Array.isArray(data?.questions)) return ''
  for (const item of data.questions) {
    const question = record(item)?.question
    if (typeof question === 'string' && question.trim()) return question
  }
  return ''
}

function assistantText(message: Row): string {
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content.flatMap((part: unknown) => {
    const block = record(part)
    return block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []
  }).join(' ')
}

const BANNER_TEXT_LIMIT = 140

export function shortBannerText(text: string): string | null {
  const plain = stripVTControlCharacters(text).replace(/[\s\p{Cc}]+/gu, ' ').trim()
  // Two UTF-16 units per code point suffice to detect overflow even in an all-emoji title.
  const chars = Array.from(plain.slice(0, 2 * (BANNER_TEXT_LIMIT + 1)))
  return chars.length > BANNER_TEXT_LIMIT ? chars.slice(0, BANNER_TEXT_LIMIT - 1).join('') + '…' : plain || null
}

/** Match the exact source event before reading its prose. The caller supplies whole JSONL lines. */
export function notificationPreview(
  agent: AgentKind,
  text: string,
  target: ConversationNotificationEvent,
  fromStart: boolean
): string | null {
  const rows = text.split('\n').filter((line) => line.trim().length > 0).map(parseRow)
  for (const [index, row] of rows.entries()) {
    if (!row || typeof row.timestamp !== 'string') continue
    const at = Date.parse(row.timestamp)
    if (at !== target.at) continue
    const line = fromStart ? index : null
    if (agent === 'codex') {
      const payload = record(row.payload)
      if (!payload) continue
      const found = codexNotificationEvent(row.type, payload, at, line)
      if (found?.sourceId !== target.sourceId || found.kind !== target.kind) continue
      if (target.kind === 'needs-input') return shortBannerText(firstQuestion(payload.arguments))
      return typeof payload.last_agent_message === 'string' ? shortBannerText(payload.last_agent_message) : null
    }
    const message = record(row.message)
    if (!message) continue
    const tool = claudeBlockingTool(message)
    const found = claudeNotificationEvent(row, tool, at, line)
    if (found?.sourceId !== target.sourceId || found.kind !== target.kind) continue
    if (target.kind === 'needs-input') return shortBannerText(firstQuestion(tool?.input))
    if (typeof message.id !== 'string' || !message.id) return shortBannerText(assistantText(message))
    // Claude can write the prose and terminal stop on separate lines of the same response.
    const parts: string[] = []
    for (const earlier of rows.slice(0, index + 1)) {
      if (earlier?.type !== 'assistant' || earlier.isSidechain === true) continue
      const fragment = record(earlier.message)
      if (fragment?.id === message.id && fragment.model !== '<synthetic>') {
        const part = assistantText(fragment)
        if (part && part !== parts.at(-1)) parts.push(part)
      }
    }
    return shortBannerText(parts.join(' '))
  }
  return null
}
