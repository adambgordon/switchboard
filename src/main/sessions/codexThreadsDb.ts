/**
 * Reading Codex conversation metadata (title + archived) from Codex's own index DB.
 *
 * A Codex rename (codexRename.ts) writes `threads.title` in `~/.codex/state_*.sqlite`, NOT the
 * rollout — so the rollout-derived title (codexParser's `cleanTitle(firstUser)`) never reflects it.
 * This module reads that table so the indexer can prefer Codex's own title (auto-derived for
 * un-renamed sessions, the custom name once renamed), keeping Switchboard's display in sync with
 * what Codex itself shows.
 *
 * `state_N.sqlite` is WAL-mode; `node:sqlite` opened read-only honors the `-wal`, so a
 * fresh rename is visible immediately even before a checkpoint. The filename is versioned, so we glob
 * `state_*.sqlite` and pick the newest. Every failure mode degrades to an empty map — the read must
 * never crash the index — including a readonly-open race: while Codex is actively writing, a
 * read-only open can transiently fail (`SQLITE_CANTOPEN`); the next pass picks it up.
 *
 * Pure Node — no Electron, no DOM. Synchronous (node:sqlite is sync; the `threads` table is tiny).
 */

import { DatabaseSync } from 'node:sqlite'
import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

/** Default Codex home: `~/.codex` (parent of the sessions root). */
export function defaultCodexHome(): string {
  return path.join(homedir(), '.codex')
}

/**
 * Newest `state_<N>.sqlite` under `home` (highest N), or null when there is none. Throws when `home`
 * exists but can't be listed, because that says nothing about whether a DB is there.
 */
function newestStateDb(home: string): string | null {
  let best: { n: number; file: string } | null = null
  let entries: string[]
  try {
    entries = readdirSync(home)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw e
  }
  for (const name of entries) {
    const m = name.match(/^state_(\d+)\.sqlite$/)
    if (!m) continue
    const n = Number(m[1])
    if (!best || n > best.n) best = { n, file: name }
  }
  return best ? path.join(home, best.file) : null
}

/** A Codex thread's index-DB row (the bits Switchboard needs). */
export interface CodexThreadRow {
  /** The session's title (auto-derived from the first message, or the renamed value); '' when absent. */
  title: string
  /** The first user message (raw); '' when absent. Lets the indexer detect an auto-derived title —
   *  Codex marks a title as a real rename only when it differs from this (see codexSessionIndex.ts). */
  firstUserMessage: string
  /** Codex's own archived flag (`archived` INTEGER, 0/1) — archived threads are hidden from its own
   *  list, so Switchboard drops them too, keeping the two browsers in sync. */
  archived: boolean
  /**
   * When Codex last updated the thread (ms), present only for a thread Codex lists as an interactive
   * conversation of its own: unarchived, with a first message, not attached to a parent, and started
   * from its terminal or editor clients. Absent too when the database predates those columns.
   */
  conversationUpdatedAt?: number
}

/**
 * The threads Codex itself lists as conversations, matching the core of its own interactive-thread
 * index. Run after the title read, so a database without these columns still yields the titles.
 */
const CONVERSATIONS_SQL = `SELECT id, COALESCE(updated_at_ms, updated_at * 1000) AS updated FROM threads
  WHERE archived = 0 AND preview <> '' AND attached_thread_parent_id IS NULL AND source IN ('cli', 'vscode')`

/**
 * Map of Codex sessionId (== threadId) -> { title, archived, conversationUpdatedAt }, read from the
 * newest `state_*.sqlite`, and whether it was read. `read` is false when the Codex home can't be
 * listed, or a state DB exists but could not be opened or queried (schema drift, or a readonly-open
 * race while Codex is mid-write — see the gotcha). `threads` then holds whatever titles came back
 * before the failure, so callers keep their rollout-derived fallback, but its absences prove nothing.
 * No DB at all reads as an empty index.
 * Includes EVERY thread row, so the caller can both prefer the DB title and drop archived ids; the
 * title is the raw value ('' when absent) — the indexer applies the non-empty check.
 */
export function readCodexThreads(
  home: string = defaultCodexHome()
): { threads: Map<string, CodexThreadRow>; read: boolean } {
  const threads = new Map<string, CodexThreadRow>()
  let dbPath: string | null
  try {
    dbPath = newestStateDb(home)
  } catch {
    return { threads, read: false }
  }
  if (!dbPath) return { threads, read: true }

  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const rows = db
      .prepare('SELECT id, title, first_user_message, archived FROM threads')
      .all() as Array<Record<string, unknown>>
    for (const row of rows) {
      if (typeof row.id !== 'string') continue
      threads.set(row.id, {
        title: typeof row.title === 'string' ? row.title : '',
        firstUserMessage: typeof row.first_user_message === 'string' ? row.first_user_message : '',
        archived: !!row.archived
      })
    }
    for (const row of db.prepare(CONVERSATIONS_SQL).all() as Array<Record<string, unknown>>) {
      const thread = typeof row.id === 'string' ? threads.get(row.id) : undefined
      if (thread && typeof row.updated === 'number') thread.conversationUpdatedAt = row.updated
    }
  } catch {
    return { threads, read: false }
  } finally {
    try {
      db?.close()
    } catch {
      /* already closed */
    }
  }
  return { threads, read: true }
}
