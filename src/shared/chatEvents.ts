/**
 * The normalized Chat event model: what a host (one agent process driven for Chat) emits, what main
 * batches, and what the renderer folds into its live items. Both agents map onto these types, so the
 * renderer branches on `ChatCapabilities`, never on the agent's name.
 */

export type ItemKind =
  | 'user' | 'assistant' | 'reasoning' | 'tool' | 'command' | 'file_change'
  | 'subagent' | 'skill' | 'todo' | 'plan' | 'web' | 'mcp' | 'compaction' | 'hook' | 'notice' | 'unknown'

export type ItemStatus = 'streaming' | 'done' | 'failed' | 'interrupted'

/** Ids the host makes up before the agent assigns one start with this, so they never collide with a real id. */
export const LIVE_ID_PREFIX = 'live:'

export function isProvisionalId(id: string): boolean {
  return id.startsWith(LIVE_ID_PREFIX)
}

export interface ChatItem {
  /** The agent's own item id (Claude transcript uuid, Codex item id), or a provisional `live:` id. */
  id: string
  turnId: string | null
  kind: ItemKind
  status: ItemStatus
  author: 'person' | 'agent' | 'system'
  /** Set for subagent (Claude) or delegated-thread (Codex) items. */
  parentId?: string
  /** For kind 'subagent': the agent's own id (Claude agentId, Codex child thread id). */
  subagent?: {
    agentId: string
    label: string
    model?: string
    effort?: string
    status: 'running' | 'done' | 'failed' | 'stopped'
  }
  /** For kind 'todo'. */
  todos?: TodoList
  /** For kind 'skill'. `text` is the injected prompt when the source recorded it. */
  skill?: { name: string; text?: string }
  /** For kind 'hook': context a hook added. `event` is absent when the source does not name it. */
  hook?: { event?: string; name?: string; text: string; command?: string; output?: string }
  /** For kinds 'user', 'assistant', 'reasoning' and 'notice'. */
  text?: string
  tool?: { name: string; input: unknown; output?: string; isError?: boolean }
  /** For kind 'file_change'. */
  changes?: FileChange[]
  startedAt: number
  /**
   * Set by the host on items that exist only live (queued prompts, local notices). The transcript file
   * never records them, so they drop when their turn ends instead of waiting for the file.
   */
  ephemeral?: true
  /** Unknown agent payloads are kept verbatim for a generic row, never thrown on. */
  raw?: unknown
}

export interface BackgroundJob {
  /** Codex processId; Claude backgroundTaskId or agentId. */
  id: string
  /** The command, or the agent's description. */
  label: string
  kind: 'shell' | 'agent'
  /** From the launching item. Absent means unknown, shown without a timer. */
  startedAt?: number
}

/** Issued by the host for every actionable thing. Opaque to the renderer, checked by main at dispatch. */
export interface ActionHandle {
  sessionId: string
  /** Any rebind, restart or gap moves the generation on, so older handles go stale. */
  generation: number
  turnId: string | null
  itemId?: string
  /**
   * The protocol's or the mod's request id, unique only within one generation. "The mod" here and below is
   * a Claude Code mod, loaded with `--plugin-dir`, that reports a session's events.
   */
  requestId?: string
  /** Random per handle, so a handle cannot be guessed or reused across hosts. */
  nonce: string
}

export type PendingRequest =
  | {
      kind: 'approval'
      id: string
      itemId: string
      stage: 'held' | 'dialog' | 'protocol'
      tool: string
      input: unknown
      reason?: string
      options: Array<{ key: string; label: string }>
      handle: ActionHandle
    }
  | {
      kind: 'question'
      id: string
      itemId: string
      stage: 'held' | 'dialog' | 'protocol'
      questions: unknown
      handle: ActionHandle
    }
  | {
      kind: 'plan'
      id: string
      itemId: string
      stage: 'dialog'
      plan: string
      options: Array<{ key: string; label: string }>
      handle: ActionHandle
    }
  | { kind: 'terminal-only'; id: string; label: string; handle: ActionHandle }

/** Why a host cannot run. `detail` carries the specific message when there is one. */
export type UnavailableReason = 'below-floor' | 'mod-not-loaded' | 'server-failed' | 'policy-blocked'

export type HostStatus =
  | { phase: 'starting' }
  | { phase: 'ready'; busy: boolean; mode?: string }
  | { phase: 'reconnecting'; since: number }
  | { phase: 'held-elsewhere'; detail: string }
  /** Two tabs on one conversation, after a resume inside the terminal. */
  | { phase: 'collision'; otherPtyId: string }
  | { phase: 'unavailable'; reason: UnavailableReason; detail?: string }

export type ChatEvent =
  | { t: 'item.started'; item: ChatItem }
  | { t: 'item.delta'; id: string; field: 'text' | 'toolInput' | 'output'; append: string }
  /** Replaces the whole item. With `replaces`, it also supersedes that provisional item. */
  | { t: 'item.completed'; item: ChatItem; replaces?: string }
  | { t: 'turn.pending'; at: number }
  | { t: 'turn.started'; turnId: string; at: number }
  | { t: 'turn.completed'; turnId: string; outcome: 'done' | 'interrupted' | 'failed' }
  | { t: 'request.opened'; request: PendingRequest }
  | { t: 'request.resolved'; id: string }
  | { t: 'status'; status: HostStatus }
  /** The full list. The latest wins. */
  | { t: 'background'; jobs: BackgroundJob[]; unknown: boolean }
  | { t: 'session.rebound'; from: string; to: string; reason: 'clear' | 'new' | 'fork' | 'resume' }
  /**
   * A full snapshot built by the host, never a patch: the latest whole object wins, and a field it
   * leaves out is unknown, not unchanged.
   */
  | { t: 'session.info'; info: SessionInfo }
  /** The docked summary. The latest per turn wins. */
  | { t: 'todos'; turnId: string; list: TodoList }

/** What the header row and composer footer show. Every field is optional: absent means unknown, never zero. */
export interface SessionInfo {
  model?: string
  effort?: string
  /** Set while a requested switch has not been read back yet. */
  pending?: { model?: string; effort?: string }
  contextTokens?: number
  contextWindow?: number
  contextPercent?: number
  /** Claude's permission mode; Codex's collaboration mode and approval policy. */
  mode?: string
  cwd?: string
  branch?: string
}

/** One file's change in one item, line-numbered when the source has hunks. */
export interface FileChange {
  path: string
  kind: 'add' | 'delete' | 'update'
  movedTo?: string
  /** For 'update', from the source's hunks. */
  hunks?: Hunk[]
  /** For 'add', the whole new file. For 'delete', the last content, when the source has it. */
  content?: string
  stats?: { added: number; removed: number }
}

export interface Hunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  /** Each prefixed with ' ', '+' or '-'. */
  lines: string[]
}

export interface TodoList {
  explanation?: string
  items: Array<{ text: string; status: 'pending' | 'active' | 'done' }>
}

export interface ChatBatch {
  sessionId: string
  /**
   * Never repeats for a conversation while the app runs, across hosts too: a host started after an
   * earlier one went away continues the count. A view still holding the old generation would otherwise
   * take the new host's batches as already applied and drop them.
   */
  generation: number
  /** Restarts at 0 for each generation and is contiguous within it. */
  seq: number
  events: ChatEvent[]
}

/**
 * What a host can do, declared per process because version and policy can differ per launch. The
 * renderer branches on these, never on the agent's name.
 */
export interface ChatCapabilities {
  /** Per-token assistant text. */
  streamText: boolean
  /** Claude sends one chunk per step; Codex sends deltas. */
  streamReasoning: boolean
  /** Codex streams tool output; Claude's results arrive whole. */
  streamToolOutput: boolean
  send: boolean
  images: 'protocol' | 'keys-path' | 'none'
  steer: boolean
  interrupt: boolean
  approvals: 'protocol' | 'mod+keys' | 'terminal-only'
  /** Whether denying an approval lets the turn continue. */
  denyKeepsTurn: boolean
  questions: 'protocol' | 'mod+keys' | 'terminal-only'
  planApproval: 'keys' | 'terminal-only'
  modeChange: 'keys' | 'protocol' | 'none'
  /** The footer menu's choices, in the agent's words. */
  modes: string[]
  readMode: boolean
  /** Commands that run in place. The rest fall back to Terminal. */
  slashCommands: string[]
  /** False when compaction is known only from the transcript file. */
  liveCompaction: boolean
  backgroundWork: 'tracked' | 'unknown'
  backgroundJobs: 'listed' | 'tracked' | 'none'
  hookContext: 'live' | 'file'
  /** 'file' means the model and token counts come from the conversation's metadata only. */
  sessionInfo: 'live' | 'file'
  contextWindowKnown: boolean
  modelSwitch: 'protocol' | 'keys' | 'none'
  effortSwitch: 'protocol' | 'keys' | 'none'
  models: 'listed' | 'aliases'
  todos: 'live' | 'file' | 'none'
  subagents: 'live' | 'file'
  turnDiff: boolean
  skills: 'command' | 'protocol' | 'none'
}
