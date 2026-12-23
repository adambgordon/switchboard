/**
 * Incremental transcript reads. Session files are append-only, so a transcript read again after it
 * grew needs only the bytes past where the last read stopped. The store keeps, per file, that byte
 * offset, the parse so far (a TranscriptFold) and its messages, and answers each read with just the
 * messages the caller does not hold yet.
 *
 * A file is read from the top again — under a new epoch, so callers replace rather than append —
 * when it is not the file last read (another inode, or shorter than the offset), when the bytes just
 * before the offset changed (a rewrite in place), or when the fold says a new line changes how
 * earlier ones read. A rewrite that leaves the size growing and the last {@link FINGERPRINT_BYTES}
 * bytes before the offset intact goes unnoticed; both agents only append.
 *
 * A compressed Codex rollout is never appended to, and offsets into its decoded bytes say nothing about
 * its size on disk, so it is never tailed: it is decoded and parsed whole, and that parse is reused
 * while the file's device, inode, size and mtime stay the same. Any change starts a new epoch.
 *
 * Pure Node — no Electron. Read errors reject, so the caller can treat the path as stale.
 */

import { randomUUID } from 'node:crypto'
import { open } from 'node:fs/promises'
import type { AgentKind, TranscriptHave, TranscriptMessage, TranscriptReply } from '../../shared/types'
import { createClaudeTranscriptFold, parseTranscriptLine, type TranscriptFold } from './parser'
import { createCodexTranscriptFold, hasLegacyUserStream } from './codexParser'
import { decompressRollout, isCompressedRollout } from './codexRollout'

/** How many bytes before the offset are compared on each read to notice a file rewritten in place. */
export const FINGERPRINT_BYTES = 64
/** Files kept parsed at once; the least recently read falls off past this. */
export const TAIL_STORE_CAP = 4

export interface TranscriptTailStats {
  /** Reads that parsed the file from the top. */
  fullParses: number
  /** Reads that parsed only what was appended. */
  tailReads: number
  /** Bytes read from disk, over every read. */
  bytesRead: number
  /** How long the last read took, file I/O included. */
  lastParseMs: number
}

interface Entry {
  agent: AgentKind
  epoch: string
  dev: number
  ino: number
  /** The byte just past the last line consumed. */
  offset: number
  /** The bytes ending at `offset`, up to FINGERPRINT_BYTES of them. */
  fingerprint: Buffer
  fold: TranscriptFold
  /** For a compressed rollout, the size and mtime of the file this parse was decoded from. */
  sealed?: { size: number; mtimeMs: number }
}

const NEWLINE = 0x0a
/** One log line per read, for measuring; off unless asked for. */
const LOG_STATS = process.env.SWITCHBOARD_TRANSCRIPT_STATS === '1'

/**
 * The lines in `buf[from, buf.length)`, split on the newline BYTE before decoding, so a multibyte
 * character split across two appends is never decoded in halves. An unterminated last line is
 * returned only when it already parses: a prefix of an object line never does, and a complete one
 * would be read by a full parse too.
 */
function completeLines(buf: Buffer, from: number): { lines: string[]; end: number } {
  const lines: string[] = []
  let start = from
  for (let nl = buf.indexOf(NEWLINE, start); nl !== -1; nl = buf.indexOf(NEWLINE, start)) {
    lines.push(buf.toString('utf8', start, nl))
    start = nl + 1
  }
  if (start < buf.length) {
    const fragment = buf.toString('utf8', start)
    if (parseTranscriptLine(fragment.trim()) !== null) {
      lines.push(fragment)
      start = buf.length
    }
  }
  return { lines, end: start }
}

/** Feed lines in order; false when the fold asks to start over. */
function feedAll(fold: TranscriptFold, lines: readonly string[]): boolean {
  for (const raw of lines) {
    const line = raw.trim()
    if (line.length === 0) continue
    const obj = parseTranscriptLine(line)
    if (obj && fold.feed(obj) === 'reset') return false
  }
  return true
}

function newFold(agent: AgentKind, sessionId: string, lines: readonly string[]): TranscriptFold {
  if (agent === 'claude') return createClaudeTranscriptFold(sessionId)
  return createCodexTranscriptFold(sessionId, { allowItemStream: !hasLegacyUserStream(lines.map((l) => l.trim())) })
}

export class TranscriptTailStore {
  private readonly id = randomUUID().slice(0, 8)
  private epochs = 0
  private readonly entries = new Map<string, Entry>()
  private readonly chains = new Map<string, Promise<unknown>>()
  private readonly counters: TranscriptTailStats = { fullParses: 0, tailReads: 0, bytesRead: 0, lastParseMs: 0 }

  constructor(private readonly cap = TAIL_STORE_CAP) {}

  /**
   * The transcript at `path`, as messages past what `have` holds when it is from this parse, else in
   * full. Reads of one path run one at a time, so two callers never interleave a fold.
   */
  read(agent: AgentKind, path: string, sessionId: string, have: TranscriptHave | null): Promise<TranscriptReply> {
    const prior = this.chains.get(path) ?? Promise.resolve()
    const run = prior.then(
      () => this.readNow(agent, path, sessionId, have),
      () => this.readNow(agent, path, sessionId, have)
    )
    this.chains.set(path, run)
    void run.then(
      () => this.forgetChain(path, run),
      () => this.forgetChain(path, run)
    )
    return run
  }

  stats(): TranscriptTailStats {
    return { ...this.counters }
  }

  private forgetChain(path: string, run: Promise<unknown>): void {
    if (this.chains.get(path) === run) this.chains.delete(path)
  }

  private async readNow(
    agent: AgentKind,
    path: string,
    sessionId: string,
    have: TranscriptHave | null
  ): Promise<TranscriptReply> {
    const started = performance.now()
    const bytesBefore = this.counters.bytesRead
    const fullBefore = this.counters.fullParses
    const file = await open(path, 'r')
    let entry: Entry
    try {
      const st = await file.stat()
      const known = this.entries.get(path)
      const same = known !== undefined && known.agent === agent && known.dev === st.dev && known.ino === st.ino
      if (isCompressedRollout(path)) {
        const unchanged = same && known.sealed?.size === st.size && known.sealed.mtimeMs === st.mtimeMs
        entry = unchanged ? known : await this.full(file, agent, sessionId, st, true)
      } else {
        const tailed = same && st.size >= known.offset ? await this.tail(file, known, st.size) : null
        entry = tailed ?? (await this.full(file, agent, sessionId, st, false))
      }
    } catch (e) {
      this.entries.delete(path)
      throw e
    } finally {
      await file.close()
    }
    this.entries.delete(path)
    this.entries.set(path, entry)
    for (const oldest of this.entries.keys()) {
      if (this.entries.size <= this.cap) break
      this.entries.delete(oldest)
    }
    this.counters.lastParseMs = performance.now() - started

    const messages = entry.fold.messages
    const base = have && have.epoch === entry.epoch && have.count <= messages.length ? have.count : 0
    const reply: TranscriptReply = {
      epoch: entry.epoch,
      base,
      transcript: { ...entry.fold.snapshot(), messages: messages.slice(base) as TranscriptMessage[] }
    }
    if (LOG_STATS) this.log(reply, messages.length, this.counters.bytesRead - bytesBefore, this.counters.fullParses > fullBefore)
    return reply
  }

  private log(reply: TranscriptReply, total: number, bytes: number, full: boolean): void {
    const newest = reply.transcript.messages.at(-1)?.timestamp
    const lag = newest ? `${Date.now() - Date.parse(newest)}ms` : '-'
    console.log(
      `[transcript] ${full ? 'full' : 'tail'} read=${bytes}B parse=${this.counters.lastParseMs.toFixed(1)}ms ` +
        `reply=${JSON.stringify(reply).length}B sent=${reply.transcript.messages.length}/${total} lag=${lag} ` +
        `fullParses=${this.counters.fullParses} tailReads=${this.counters.tailReads}`
    )
  }

  /** Read on from the entry's offset; null when the file has to be read from the top instead. */
  private async tail(
    file: Awaited<ReturnType<typeof open>>,
    entry: Entry,
    size: number
  ): Promise<Entry | null> {
    const keep = entry.fingerprint.length
    const from = entry.offset - keep
    const buf = await readRange(file, from, size - from)
    this.counters.bytesRead += buf.length
    if (!buf.subarray(0, keep).equals(entry.fingerprint)) return null
    const { lines, end } = completeLines(buf, keep)
    if (!feedAll(entry.fold, lines)) return null
    this.counters.tailReads += 1
    entry.offset = from + end
    entry.fingerprint = Buffer.from(buf.subarray(Math.max(0, end - FINGERPRINT_BYTES), end))
    return entry
  }

  private async full(
    file: Awaited<ReturnType<typeof open>>,
    agent: AgentKind,
    sessionId: string,
    st: { dev: number; ino: number; size: number; mtimeMs: number },
    compressed: boolean
  ): Promise<Entry> {
    const raw = await readRange(file, 0, st.size)
    this.counters.bytesRead += raw.length
    this.counters.fullParses += 1
    const buf = compressed ? decompressRollout(raw) : raw
    const { lines, end } = completeLines(buf, 0)
    const fold = newFold(agent, sessionId, lines)
    // A full read seeds the fold from every line, so it has nothing to start over for.
    feedAll(fold, lines)
    return {
      agent,
      epoch: `${this.id}-${++this.epochs}`,
      dev: st.dev,
      ino: st.ino,
      offset: end,
      fingerprint: Buffer.from(buf.subarray(Math.max(0, end - FINGERPRINT_BYTES), end)),
      fold,
      ...(compressed ? { sealed: { size: st.size, mtimeMs: st.mtimeMs } } : {})
    }
  }
}

/** Exactly `length` bytes from `position`, or fewer only if the file ends first. */
async function readRange(file: Awaited<ReturnType<typeof open>>, position: number, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(length)
  let filled = 0
  while (filled < length) {
    const { bytesRead } = await file.read(buf, filled, length - filled, position + filled)
    if (bytesRead === 0) break
    filled += bytesRead
  }
  return filled === length ? buf : buf.subarray(0, filled)
}
