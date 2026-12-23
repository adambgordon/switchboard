import { describe, it, expect, afterEach } from 'vitest'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

// node:sqlite is a recent built-in; skip the suite where the test runner's Node lacks it (the app
// itself runs under Electron's Node 24+, which has it). Guarded so the file never errors
// on load when the module is absent.
const require = createRequire(import.meta.url)
let DatabaseSync: typeof import('node:sqlite').DatabaseSync | undefined
try {
  DatabaseSync = require('node:sqlite').DatabaseSync
} catch {
  DatabaseSync = undefined
}

const tmpDirs: string[] = []
function freshHome(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'sb-codexdb-'))
  tmpDirs.push(dir)
  return dir
}
function makeStateDb(
  home: string,
  n: number,
  rows: Array<[string, string, number?, string?]>,
  withTable = true
): void {
  const db = new DatabaseSync!(path.join(home, `state_${n}.sqlite`))
  if (withTable) {
    db.exec(
      'CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, first_user_message TEXT, archived INTEGER)'
    )
    const ins = db.prepare(
      'INSERT INTO threads (id, title, first_user_message, archived) VALUES (?, ?, ?, ?)'
    )
    for (const [id, title, archived = 0, firstUserMessage = ''] of rows)
      ins.run(id, title, firstUserMessage, archived)
  } else {
    db.exec('CREATE TABLE other (x TEXT)')
  }
  db.close()
}

afterEach(() => {
  while (tmpDirs.length) {
    const d = tmpDirs.pop()!
    try {
      rmSync(d, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
})

describe.skipIf(!DatabaseSync)('readCodexThreads', () => {
  it('maps id -> { title, firstUserMessage, archived }, keeps raw values, and flags archived rows', async () => {
    const home = freshHome()
    makeStateDb(home, 5, [
      ['id-a', 'Alpha thread', 0],
      ['id-b', '  ', 0], // raw — the indexer applies the non-empty check, not the reader
      ['id-c', 'Archived one', 1],
      ['id-d', 'Title D', 0, 'first msg of d']
    ])
    const { readCodexThreads } = await import('../src/main/sessions/codexThreadsDb')
    const { threads, read } = readCodexThreads(home)
    // This schema lacks the columns that say which threads are conversations, so the read is partial.
    expect(read).toBe(false)
    expect(threads.get('id-a')).toEqual({ title: 'Alpha thread', firstUserMessage: '', archived: false })
    expect(threads.get('id-b')).toEqual({ title: '  ', firstUserMessage: '', archived: false })
    expect(threads.get('id-c')).toEqual({ title: 'Archived one', firstUserMessage: '', archived: true })
    expect(threads.get('id-d')).toEqual({
      title: 'Title D',
      firstUserMessage: 'first msg of d',
      archived: false
    })
  })

  it('reads the newest state_<N>.sqlite when several exist', async () => {
    const home = freshHome()
    makeStateDb(home, 3, [['id-a', 'OLD title', 0]])
    makeStateDb(home, 5, [['id-a', 'NEW title', 0]])
    const { readCodexThreads } = await import('../src/main/sessions/codexThreadsDb')
    expect(readCodexThreads(home).threads.get('id-a')?.title).toBe('NEW title')
  })

  it('reads a home with no state DB as an empty index', async () => {
    const home = freshHome()
    const { readCodexThreads } = await import('../src/main/sessions/codexThreadsDb')
    const { threads, read } = readCodexThreads(home)
    expect([threads.size, read]).toEqual([0, true])
    expect(readCodexThreads(path.join(home, 'absent')).read).toBe(true)
  })

  it('reports an unread index when the home exists but cannot be listed', async () => {
    const home = path.join(freshHome(), 'not-a-directory')
    writeFileSync(home, '')
    const { readCodexThreads } = await import('../src/main/sessions/codexThreadsDb')
    expect(readCodexThreads(home).read).toBe(false)
  })

  it('dates only the threads Codex lists as conversations', async () => {
    const home = freshHome()
    const db = new DatabaseSync!(path.join(home, 'state_5.sqlite'))
    db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, first_user_message TEXT, archived INTEGER,
      updated_at INTEGER, updated_at_ms INTEGER, preview TEXT, attached_thread_parent_id TEXT, source TEXT)`)
    const ins = db.prepare(`INSERT INTO threads (id, title, first_user_message, archived, updated_at, updated_at_ms,
      preview, attached_thread_parent_id, source) VALUES (?, '', '', ?, ?, ?, ?, ?, ?)`)
    ins.run('terminal', 0, 5, 5_123, 'hi', null, 'cli')
    ins.run('editor', 0, 7, null, 'hi', null, 'vscode')
    ins.run('delegated', 0, 5, 5_000, 'hi', null, '{"subagent":"review"}')
    ins.run('one-shot', 0, 5, 5_000, 'hi', null, 'exec')
    ins.run('attached', 0, 5, 5_000, 'hi', 'terminal', 'cli')
    ins.run('unstarted', 0, 5, 5_000, '', null, 'cli')
    ins.run('archived', 1, 5, 5_000, 'hi', null, 'cli')
    db.close()
    const { readCodexThreads } = await import('../src/main/sessions/codexThreadsDb')
    const { threads, read } = readCodexThreads(home)
    expect(read).toBe(true)
    const dated = [...threads].map(([id, row]) => [id, row.conversationUpdatedAt])
    expect(dated).toEqual([
      ['terminal', 5_123],
      ['editor', 7_000],
      ['delegated', undefined],
      ['one-shot', undefined],
      ['attached', undefined],
      ['unstarted', undefined],
      ['archived', undefined]
    ])
  })

  it('reports an unread index (never throws) when the threads table is missing', async () => {
    const home = freshHome()
    makeStateDb(home, 5, [], false)
    const { readCodexThreads } = await import('../src/main/sessions/codexThreadsDb')
    const { threads, read } = readCodexThreads(home)
    expect([threads.size, read]).toEqual([0, false])
  })

  it('reports an unread index when the state DB cannot be opened', async () => {
    const home = freshHome()
    writeFileSync(path.join(home, 'state_5.sqlite'), 'not a database')
    const { readCodexThreads } = await import('../src/main/sessions/codexThreadsDb')
    expect(readCodexThreads(home).read).toBe(false)
  })
})
