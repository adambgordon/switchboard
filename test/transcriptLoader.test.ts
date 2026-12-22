import { describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, rename, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import { zstdCompressSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Transcript, TranscriptReply } from '../src/shared/types'
import { TranscriptLoader, type TranscriptSource } from '../src/main/transcriptLoader'
import { TranscriptTailStore } from '../src/main/sessions/transcriptTail'

const reply = (text: string): TranscriptReply => ({ epoch: 'e1', base: 0, transcript: transcript(text) })

const transcript = (text: string): Transcript => ({
  sessionId: 'session',
  agent: 'claude',
  cwd: '/repo',
  title: 'Title',
  messages: [{
    uuid: text,
    role: 'assistant',
    blocks: [{ kind: 'text', text }],
    timestamp: null,
    isSidechain: false
  }]
})

describe('TranscriptLoader', () => {
  it('shares an in-flight parse for one revision', async () => {
    let finish = (_value: TranscriptReply | null): void => {}
    let parses = 0
    const loader = new TranscriptLoader(
      async () => ({ agent: 'claude', path: '/session.jsonl' }),
      () => {
        parses += 1
        return new Promise((resolve) => {
          finish = resolve
        })
      }
    )
    const first = loader.load('session', '1:10')
    const second = loader.load('session', '1:10')
    expect(second).toBe(first)
    await Promise.resolve()
    expect(parses).toBe(1)
    finish(reply('done'))
    await expect(first).resolves.toEqual(reply('done'))
  })

  it('starts a new parse for a new revision while reusing the resolved path', async () => {
    let resolves = 0
    const parsed: string[] = []
    const loader = new TranscriptLoader(
      async () => {
        resolves += 1
        return { agent: 'codex', path: '/rollout.jsonl' }
      },
      async (source: TranscriptSource) => {
        parsed.push(source.path)
        return reply(String(parsed.length))
      }
    )
    await loader.load('session', '1:10')
    await loader.load('session', '2:20')
    expect(resolves).toBe(1)
    expect(parsed).toEqual(['/rollout.jsonl', '/rollout.jsonl'])
  })

  it('does not retain a missing source or rejected parse', async () => {
    let resolves = 0
    let fail = true
    const loader = new TranscriptLoader(
      async () => {
        resolves += 1
        return resolves === 1 ? null : { agent: 'claude', path: '/session.jsonl' }
      },
      async () => {
        if (fail) throw new Error('partial write')
        return reply('recovered')
      }
    )
    await expect(loader.load('session', '1:0')).resolves.toBeNull()
    await expect(loader.load('session', '2:10')).resolves.toBeNull()
    fail = false
    await expect(loader.load('session', '3:20')).resolves.toEqual(reply('recovered'))
  })

  it.each(['claude', 'codex'] as const)('recovers a moved %s file in the same request using the real parser', async (agent) => {
    const dir = await mkdtemp(join(tmpdir(), 'transcript-loader-'))
    try {
      await mkdir(join(dir, 'old'))
      await mkdir(join(dir, 'new'))
      const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
      const file = agent === 'claude' ? `${id}.jsonl` : `rollout-2026-09-09T00-00-00-${id}.jsonl`
      const before = join(dir, 'old', file)
      const after = join(dir, 'new', file)
      const record = agent === 'claude'
        ? { type: 'user', uuid: 'one', cwd: '/repo', message: { role: 'user', content: 'Hello' } }
        : { type: 'event_msg', payload: { type: 'user_message', message: 'Hello' } }
      await writeFile(before, JSON.stringify(record) + '\n')
      const store = new TranscriptTailStore()
      let currentPath = before
      let resolves = 0
      const loader = new TranscriptLoader(async () => {
        resolves += 1
        return { agent, path: currentPath }
      }, (source, sessionId, have) => store.read(source.agent, source.path, sessionId, have))
      expect((await loader.load(id, '1'))?.transcript.messages).toHaveLength(1)
      await rename(before, after)
      currentPath = after
      const recovered = await loader.load(id, '2')
      expect(recovered?.transcript.messages[0]?.blocks).toEqual([{ kind: 'text', text: 'Hello' }])
      expect((await loader.load(id, '3'))?.transcript.messages).toHaveLength(1)
      expect(resolves).toBe(2)

      await rm(after)
      await expect(loader.load(id, '4')).resolves.toBeNull()
      await writeFile(after, JSON.stringify(record) + '\n')
      expect((await loader.load(id, '5'))?.transcript.messages).toHaveLength(1)
      expect(resolves).toBe(4)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('bounds recovery to one retry and leaves failed paths uncached', async () => {
    let fail = false
    const attempted: string[] = []
    let resolves = 0
    const loader = new TranscriptLoader(async () => ({
      agent: 'claude', path: `/path-${++resolves}.jsonl`
    }), async (source) => {
      attempted.push(source.path)
      if (fail) throw new Error('unreadable')
      return reply('available')
    })
    await loader.load('session', '1')
    fail = true
    await expect(loader.load('session', '2')).resolves.toBeNull()
    expect(attempted).toEqual(['/path-1.jsonl', '/path-1.jsonl', '/path-2.jsonl'])
    fail = false
    await expect(loader.load('session', '3')).resolves.toEqual(reply('available'))
    expect(resolves).toBe(3)
  })

  it('does not evict a newer resolved path when an older cold parse fails late', async () => {
    let rejectOld: (error: Error) => void = () => {}
    let releaseRetry: () => void = () => {}
    let resolves = 0
    let parses = 0
    const loader = new TranscriptLoader(async () => {
      resolves += 1
      if (resolves === 3) await new Promise<void>((resolve) => { releaseRetry = resolve })
      return { agent: 'claude', path: resolves === 1 ? '/old.jsonl' : '/new.jsonl' }
    }, async (source) => {
      parses += 1
      if (parses === 1) return new Promise((_resolve, reject) => { rejectOld = reject })
      if (source.path === '/old.jsonl') throw new Error('moved')
      return reply('new')
    })
    const older = loader.load('session', '1')
    await Promise.resolve()
    await expect(loader.load('session', '2')).resolves.toEqual(reply('new'))
    rejectOld(new Error('moved'))
    // The older load resolves again; until that lands, the newer path stays cached.
    await vi.waitFor(() => expect(resolves).toBe(3))
    expect(loader.knownSource('session')?.path).toBe('/new.jsonl')
    releaseRetry()
    await expect(older).resolves.toEqual(reply('new'))
    await expect(loader.load('session', '3')).resolves.toEqual(reply('new'))
    expect(resolves).toBe(3)
  })

  it('recovers a freshly resolved Codex rollout that is compressed before it is read', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'transcript-loader-'))
    try {
      const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
      const plain = join(dir, `rollout-2026-09-09T00-00-00-${id}.jsonl`)
      const compressed = `${plain}.zst`
      const record = { type: 'event_msg', payload: { type: 'user_message', message: 'Hello' } }
      await writeFile(plain, JSON.stringify(record) + '\n')
      const store = new TranscriptTailStore()
      let resolves = 0
      const loader = new TranscriptLoader(async () => {
        resolves += 1
        if (resolves > 1) return { agent: 'codex', path: compressed }
        // The listing found the plain file, which is compressed before the read opens it.
        const { mtime } = await stat(plain)
        await writeFile(compressed, zstdCompressSync(await readFile(plain)))
        await utimes(compressed, mtime, mtime)
        await unlink(plain)
        return { agent: 'codex', path: plain }
      }, (source, sessionId, have) => store.read(source.agent, source.path, sessionId, have))
      const recovered = await loader.load(id, '1')
      expect(recovered?.transcript.messages[0]?.blocks).toEqual([{ kind: 'text', text: 'Hello' }])
      expect(resolves).toBe(2)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  // Sequential loads at different revisions cannot catch a key that ignores the revision, because
  // each settles and is deleted before the next starts — both a keyed and an unkeyed loader parse
  // twice. Only CONCURRENT loads at different revisions distinguish them: an unkeyed loader would
  // hand the second caller the first revision's older parse.
  it('does not share a concurrent parse across two different revisions', async () => {
    const finishers: Array<(value: TranscriptReply | null) => void> = []
    const loader = new TranscriptLoader(
      async () => ({ agent: 'claude', path: '/session.jsonl' }),
      () => new Promise((resolve) => finishers.push(resolve))
    )

    const older = loader.load('session', '1:10')
    const newer = loader.load('session', '2:20')
    expect(newer).not.toBe(older)
    await Promise.resolve()
    expect(finishers).toHaveLength(2)

    finishers[0](reply('older'))
    finishers[1](reply('newer'))
    await expect(older).resolves.toEqual(reply('older'))
    await expect(newer).resolves.toEqual(reply('newer'))
  })

  // A reply is a delta against what one caller holds, so two callers at one revision holding
  // different counts must not share a read — the second would get a delta from the wrong base.
  it('shares a read only between callers holding the same messages', async () => {
    const asked: Array<number | null> = []
    const finishers: Array<() => void> = []
    const loader = new TranscriptLoader(
      async () => ({ agent: 'claude', path: '/session.jsonl' }),
      (_source, _id, have) => {
        asked.push(have?.count ?? null)
        return new Promise((resolve) => finishers.push(() => resolve(reply(String(have?.count)))))
      }
    )
    const a = loader.load('session', '1:10', { epoch: 'e1', count: 2 })
    const b = loader.load('session', '1:10', { epoch: 'e1', count: 7 })
    const c = loader.load('session', '1:10', { epoch: 'e1', count: 2 })
    expect(b).not.toBe(a)
    expect(c).toBe(a)
    await Promise.resolve()
    expect(asked).toEqual([2, 7])
    for (const finish of finishers) finish()
    await expect(b).resolves.toEqual(reply('7'))
  })

  // The same count from another parse is a different holder: a delta cut for one does not fit the other.
  it('does not share a read between callers holding the same count from different parses', async () => {
    const asked: Array<string | null> = []
    const loader = new TranscriptLoader(
      async () => ({ agent: 'claude', path: '/session.jsonl' }),
      async (_source, _id, have) => {
        asked.push(have?.epoch ?? null)
        return reply(String(have?.epoch))
      }
    )
    const a = loader.load('session', '1:10', { epoch: 'e1', count: 2 })
    const b = loader.load('session', '1:10', { epoch: 'e2', count: 2 })
    expect(b).not.toBe(a)
    await expect(b).resolves.toEqual(reply('e2'))
    expect(asked).toEqual(['e1', 'e2'])
  })
})
