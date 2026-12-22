import { appendFileSync } from 'node:fs'
import { appendFile, mkdir, mkdtemp, open, rename, rm, stat, truncate, utimes, writeFile } from 'node:fs/promises'
import { zstdCompressSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AgentKind, Transcript, TranscriptReply } from '../src/shared/types'
import { parseTranscript } from '../src/main/sessions/parser'
import { parseCodexTranscript } from '../src/main/sessions/codexParser'
import { FINGERPRINT_BYTES, TranscriptTailStore } from '../src/main/sessions/transcriptTail'
import { applyTranscriptReply } from '../src/renderer/lib/transcriptDelta'

/**
 * A way to hold one read at the disk: while `gate` is set, the `nth` file opened from then on waits on
 * `until` before each read from it. Unset, `open` is the real one.
 */
const disk = vi.hoisted(() => ({
  gate: null as null | { nth: number; until: Promise<void>; reached?: () => void }
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const open: typeof actual.open = async (...args) => {
    const handle = await actual.open(...args)
    const gate = disk.gate
    if (!gate || --gate.nth > 0) return handle
    disk.gate = null
    return new Proxy(handle, {
      get(target, key) {
        if (key === 'read') {
          return async (...readArgs: Parameters<typeof target.read>) => {
            gate.reached?.()
            await gate.until
            return target.read(...readArgs)
          }
        }
        const value = Reflect.get(target, key)
        return typeof value === 'function' ? value.bind(target) : value
      }
    })
  }
  return { ...actual, open }
})

const ID = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d'
let dir: string
let fileSeq = 0

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'transcript-tail-'))
})
afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

function fileFor(agent: AgentKind): string {
  fileSeq += 1
  return agent === 'claude'
    ? path.join(dir, `c${fileSeq}`, `${ID}.jsonl`)
    : path.join(dir, `x${fileSeq}`, `rollout-2026-01-01T00-00-00-${ID}.jsonl`)
}

async function freshFile(agent: AgentKind, text = ''): Promise<string> {
  const file = fileFor(agent)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, text)
  return file
}

const fullParse = (agent: AgentKind, file: string): Promise<Transcript> =>
  agent === 'claude' ? parseTranscript(file) : parseCodexTranscript(file)

/** What a renderer holding the store's replies ends up with. */
class Holder {
  transcript: Transcript | null = null
  epoch: string | null = null
  apply(reply: TranscriptReply): void {
    const next = applyTranscriptReply(this.transcript, this.epoch, reply)
    if (next === 'refetch') throw new Error('unexpected gap')
    this.transcript = next.transcript
    this.epoch = next.epoch
  }
  have(): { epoch: string; count: number } | null {
    return this.transcript && this.epoch ? { epoch: this.epoch, count: this.transcript.messages.length } : null
  }
}

/** A small seeded generator, so a failing chunking can be replayed. */
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const T = (s: number): string => `2026-01-01T00:00:${String(s).padStart(2, '0')}.000Z`

function claudeLines(): object[] {
  return [
    { type: 'user', uuid: 'u1', isSidechain: false, timestamp: T(1), cwd: '/work/project',
      message: { role: 'user', content: 'Résumé of the café menu, 日本語 too 🙂' } },
    { type: 'assistant', uuid: 'a1', isSidechain: false, timestamp: T(2),
      message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'considering ✓' }] } },
    { type: 'assistant', uuid: 'a2', isSidechain: false, timestamp: T(3),
      message: { role: 'assistant', content: [{ type: 'text', text: 'Looking at the files — naïve approach first.' }] } },
    { type: 'assistant', uuid: 'a3', isSidechain: false, timestamp: T(4),
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: '/work/project/a.txt' } }] } },
    { type: 'user', uuid: 'r1', isSidechain: false, timestamp: T(5),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'line one\nline two ✨' }] } },
    { type: 'assistant', uuid: 's1', isSidechain: true, timestamp: T(6),
      message: { role: 'assistant', content: [{ type: 'text', text: 'sub-agent note 🧪' }] } },
    { type: 'custom-title', customTitle: 'Menu review' },
    { type: 'user', uuid: 'i1', isSidechain: false, timestamp: T(7),
      message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } },
    { type: 'user', uuid: 'u2', isSidechain: false, timestamp: T(8),
      message: { role: 'user', content: 'Carry on, please. Ñandú 🐦' } },
    { type: 'assistant', uuid: 'a4', isSidechain: false, timestamp: T(9),
      message: { role: 'assistant', content: [{ type: 'text', text: 'Done — ☕' }] } }
  ]
}

function codexLines(legacy: boolean): object[] {
  const human = (text: string, s: number): object =>
    legacy
      ? { timestamp: T(s), type: 'event_msg', payload: { type: 'user_message', message: text } }
      : { timestamp: T(s), type: 'event_msg',
          payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text }] } } }
  return [
    { timestamp: T(0), type: 'session_meta', payload: { cwd: '/work/project', originator: 'codex-tui' } },
    human('Summarize the café notes 🙂', 1),
    { timestamp: T(2), type: 'response_item', payload: { type: 'reasoning', summary: [] } },
    { timestamp: T(3), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Reading — 日本' }] } },
    { timestamp: T(4), type: 'response_item', payload: { type: 'function_call', name: 'exec', call_id: 'k1', arguments: '{"cmd":"ls"}' } },
    { timestamp: T(5), type: 'response_item', payload: { type: 'function_call_output', call_id: 'k1', output: 'a.txt\nb.txt ✨' } },
    { timestamp: T(6), type: 'event_msg', payload: { type: 'agent_message', message: 'dup' } },
    { timestamp: T(7), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Two files ☕' }] } },
    human('Thanks — and the other one? 🐦', 8),
    { timestamp: T(9), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Also fine.' }] } }
  ]
}

/** No trailing newline: the last state is a final line without one. */
const asText = (lines: object[]): string => lines.map((l) => JSON.stringify(l)).join('\n')

/** Cut points in byte order: random ones, plus one inside each 4-byte character so a split always lands mid-character. */
function cutPoints(bytes: Buffer, rand: () => number): number[] {
  const cuts = new Set<number>()
  for (let i = 0; i < 14; i += 1) cuts.add(1 + Math.floor(rand() * (bytes.length - 1)))
  for (let i = 0; i < bytes.length; i += 1) if ((bytes[i] & 0xf8) === 0xf0) cuts.add(i + 2)
  return [...cuts].filter((c) => c > 0 && c < bytes.length).sort((a, b) => a - b).concat(bytes.length)
}

describe('TranscriptTailStore', () => {
  const cases: { agent: AgentKind; name: string; lines: () => object[] }[] = [
    { agent: 'claude', name: 'Claude', lines: claudeLines },
    { agent: 'codex', name: 'Codex item-stream turns', lines: () => codexLines(false) },
    { agent: 'codex', name: 'Codex per-kind turns', lines: () => codexLines(true) }
  ]
  for (const c of cases) {
    for (const seed of [1, 2, 3, 4, 5]) {
      it(`${c.name}: the applied replies equal a full parse after every append (seed ${seed})`, async () => {
        const bytes = Buffer.from(asText(c.lines()), 'utf8')
        const file = await freshFile(c.agent)
        const store = new TranscriptTailStore()
        const held = new Holder()
        let written = 0
        for (const cut of cutPoints(bytes, rng(seed))) {
          await appendFile(file, bytes.subarray(written, cut))
          written = cut
          held.apply(await store.read(c.agent, file, ID, held.have()))
          expect(held.transcript).toEqual(await fullParse(c.agent, file))
        }
        expect(held.transcript!.messages.length).toBeGreaterThan(4)
        expect(store.stats().fullParses).toBe(1)
      })
    }
  }

  it('reads only what was appended: one full parse, and about the appended bytes plus the fingerprint per read', async () => {
    const lines = claudeLines()
    const file = await freshFile('claude', JSON.stringify(lines[0]) + '\n')
    const store = new TranscriptTailStore()
    const held = new Holder()
    held.apply(await store.read('claude', file, ID, null))
    for (let i = 0; i < 20; i += 1) {
      await appendFile(file, JSON.stringify({ ...lines[i % lines.length], uuid: `n${i}` }) + '\n')
      held.apply(await store.read('claude', file, ID, held.have()))
    }
    const size = (await stat(file)).size
    expect(store.stats().fullParses).toBe(1)
    expect(store.stats().tailReads).toBe(20)
    expect(store.stats().bytesRead).toBeLessThanOrEqual(size + 20 * FINGERPRINT_BYTES)
    expect(held.transcript).toEqual(await parseTranscript(file))
  })

  describe('restarts the parse under a new epoch when the file is not the one it read', () => {
    const line = (uuid: string, text: string): string =>
      JSON.stringify({ type: 'user', uuid, isSidechain: false, cwd: '/work', message: { role: 'user', content: text } }) + '\n'
    const long = 'a fairly long second message so the fingerprint window lies entirely inside it'

    it('a file truncated and rewritten shorter', async () => {
      const file = await freshFile('claude', line('one', 'first') + line('two', long) + line('three', 'third'))
      const store = new TranscriptTailStore()
      const first = await store.read('claude', file, ID, null)
      // Same inode, and the new last bytes are nothing like the old ones would have been — but only
      // the size says so, because the old offset lies past the new end.
      await writeFile(file, line('solo', 'replaced'))
      const second = await store.read('claude', file, ID, { epoch: first.epoch, count: 3 })
      expect(second.epoch).not.toBe(first.epoch)
      expect(second.base).toBe(0)
      expect(second.transcript.messages.map((m) => m.uuid)).toEqual(['solo'])
    })

    it('a file replaced by rename with a larger one whose bytes before the offset match', async () => {
      const file = await freshFile('claude', line('one', 'first') + line('two', long))
      const store = new TranscriptTailStore()
      const first = await store.read('claude', file, ID, null)
      // Same length first line, same second line: the fingerprint matches and the size grew.
      const replacement = file + '.next'
      await writeFile(replacement, line('one', 'FIRST') + line('two', long) + line('three', 'third'))
      await rename(replacement, file)
      const held = new Holder()
      held.apply(first)
      const second = await store.read('claude', file, ID, held.have())
      expect(second.epoch).not.toBe(first.epoch)
      held.apply(second)
      expect(held.transcript).toEqual(await parseTranscript(file))
    })

    it('a rewrite in place inside the fingerprint window while the size still grows', async () => {
      const file = await freshFile('claude', line('one', 'first') + line('two', long))
      const store = new TranscriptTailStore()
      const first = await store.read('claude', file, ID, null)
      const size = (await stat(file)).size
      const handle = await open(file, 'r+')
      await handle.write(Buffer.from('LONG'), 0, 4, size - 20)
      await handle.close()
      await appendFile(file, line('three', 'third'))
      const held = new Holder()
      held.apply(first)
      const second = await store.read('claude', file, ID, held.have())
      expect(second.epoch).not.toBe(first.epoch)
      held.apply(second)
      expect(held.transcript).toEqual(await parseTranscript(file))
    })
  })

  it('ends a read at the file end when the file is cut short between sizing the read and making it', async () => {
    const line = (uuid: string, text: string): string =>
      JSON.stringify({ type: 'user', uuid, isSidechain: false, cwd: '/work', message: { role: 'user', content: text } }) + '\n'
    const kept = line('one', 'first') + line('two', 'second')
    const file = await freshFile('claude', kept)
    const store = new TranscriptTailStore()
    const first = await store.read('claude', file, ID, null)
    appendFileSync(file, line('three', 'third'))
    let release = (): void => {}
    let reached = (): void => {}
    const atDisk = new Promise<void>((resolve) => (reached = resolve))
    disk.gate = { nth: 1, until: new Promise<void>((resolve) => (release = resolve)), reached }
    const second = store.read('claude', file, ID, { epoch: first.epoch, count: 2 })
    // The read has taken the size with the appended line in it; now the line goes.
    await atDisk
    await truncate(file, Buffer.byteLength(kept))
    release()
    const reply = await second
    expect(reply.epoch).toBe(first.epoch)
    expect(reply.transcript.messages).toEqual([])
  })

  describe('Codex human-turn streams', () => {
    const meta = { timestamp: T(0), type: 'session_meta', payload: { cwd: '/work', originator: 'codex-tui' } }
    const item = (text: string): object => ({ timestamp: T(1), type: 'event_msg',
      payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text }] } } })
    const legacy = (text: string): object => ({ timestamp: T(2), type: 'event_msg', payload: { type: 'user_message', message: text } })
    const reply = (text: string): object => ({ timestamp: T(3), type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } })
    const jsonl = (lines: object[]): string => lines.map((l) => JSON.stringify(l) + '\n').join('')

    it('starts over when a per-kind turn arrives after envelope turns were shown, as a full parse drops those', async () => {
      const file = await freshFile('codex', jsonl([meta, item('first'), reply('ok')]))
      const store = new TranscriptTailStore()
      const held = new Holder()
      held.apply(await store.read('codex', file, ID, null))
      expect(held.transcript!.messages.map((m) => m.role)).toEqual(['user', 'assistant'])
      await appendFile(file, jsonl([legacy('second'), item('second')]))
      const next = await store.read('codex', file, ID, held.have())
      expect(next.base).toBe(0)
      held.apply(next)
      expect(held.transcript).toEqual(await parseCodexTranscript(file))
      expect(store.stats().fullParses).toBe(2)
    })

    it('does not start over when the per-kind stream arrives before any envelope turn', async () => {
      const file = await freshFile('codex', jsonl([meta]))
      const store = new TranscriptTailStore()
      const held = new Holder()
      held.apply(await store.read('codex', file, ID, null))
      await appendFile(file, jsonl([legacy('first'), item('first')]))
      held.apply(await store.read('codex', file, ID, held.have()))
      await appendFile(file, jsonl([reply('ok'), legacy('second'), item('second')]))
      held.apply(await store.read('codex', file, ID, held.have()))
      expect(held.transcript).toEqual(await parseCodexTranscript(file))
      expect(held.transcript!.messages.filter((m) => m.userKind === 'human')).toHaveLength(2)
      expect(store.stats().fullParses).toBe(1)
    })
  })

  describe('compressed Codex rollouts', () => {
    const lines = (...texts: string[]): string =>
      [{ timestamp: T(0), type: 'session_meta', payload: { cwd: '/work', originator: 'codex-tui' } },
        ...texts.flatMap((text, i) => [
          { timestamp: T(i + 1), type: 'event_msg', payload: { type: 'user_message', message: `ask ${text}` } },
          { timestamp: T(i + 1), type: 'response_item',
            payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } }
        ])].map((l) => JSON.stringify(l) + '\n').join('')

    /** A compressed rollout holding `text`, with a fixed mtime. */
    async function compressed(text: string, file?: string): Promise<string> {
      const target = file ?? fileFor('codex') + '.zst'
      await mkdir(path.dirname(target), { recursive: true })
      await writeFile(target, zstdCompressSync(Buffer.from(text)))
      await utimes(target, 1_800_000_000, 1_800_000_000)
      return target
    }

    it('reads the same transcript as the plain form', async () => {
      const text = lines('one', 'two')
      const file = await compressed(text)
      const reply = await new TranscriptTailStore().read('codex', file, ID, null)
      expect(reply.transcript).toEqual(await parseCodexTranscript(await freshFile('codex', text)))
    })

    it('answers an unchanged file from its parse without reading or decoding it again', async () => {
      const file = await compressed(lines('one', 'two'))
      const store = new TranscriptTailStore()
      const held = new Holder()
      held.apply(await store.read('codex', file, ID, null))
      const before = store.stats()
      const again = await store.read('codex', file, ID, held.have())
      expect(again).toMatchObject({ epoch: held.epoch, base: 4 })
      expect(again.transcript.messages).toEqual([])
      expect(store.stats()).toMatchObject({ fullParses: before.fullParses, bytesRead: before.bytesRead, tailReads: 0 })
    })

    it.each([
      ['replaced by an identical file', async (file: string) => {
        await compressed(lines('one', 'two'), file + '.next')
        await rename(file + '.next', file)
      }],
      ['rewritten in place with the same mtime', async (file: string) => {
        await compressed(lines('one', 'two', 'three'), file)
      }],
      ['touched', async (file: string) => {
        await utimes(file, 1_800_000_100, 1_800_000_100)
      }]
    ])('starts a new epoch when the file is %s', async (_how, change) => {
      const file = await compressed(lines('one', 'two'))
      const store = new TranscriptTailStore()
      const held = new Holder()
      held.apply(await store.read('codex', file, ID, null))
      const first = held.epoch
      await change(file)
      const next = await store.read('codex', file, ID, held.have())
      expect(next.epoch).not.toBe(first)
      expect(next.base).toBe(0)
      expect(store.stats().fullParses).toBe(2)
    })
  })

  describe('answers what the caller holds', () => {
    const msg = (i: number): string =>
      JSON.stringify({ type: 'user', uuid: `m${i}`, isSidechain: false, message: { role: 'user', content: `message ${i}` } }) + '\n'
    const msgs = (from: number, to: number): string => Array.from({ length: to - from }, (_, k) => msg(from + k)).join('')

    it('in full for another epoch, from `count` when behind, in full when ahead', async () => {
      const file = await freshFile('claude', msgs(0, 5))
      const store = new TranscriptTailStore()
      const first = await store.read('claude', file, ID, null)
      const other = await store.read('claude', file, ID, { epoch: 'elsewhere-1', count: 2 })
      expect([other.base, other.transcript.messages.length]).toEqual([0, 5])
      const behind = await store.read('claude', file, ID, { epoch: first.epoch, count: 2 })
      expect([behind.base, behind.transcript.messages.map((m) => m.uuid)]).toEqual([2, ['m2', 'm3', 'm4']])
      const ahead = await store.read('claude', file, ID, { epoch: first.epoch, count: 9 })
      expect([ahead.base, ahead.transcript.messages.length]).toEqual([0, 5])
    })

    it('serves two windows holding very different counts from their own counts', async () => {
      const file = await freshFile('claude', msgs(0, 3))
      const store = new TranscriptTailStore()
      const a = new Holder()
      const b = new Holder()
      a.apply(await store.read('claude', file, ID, a.have()))
      await appendFile(file, msgs(3, 30))
      b.apply(await store.read('claude', file, ID, b.have()))
      await appendFile(file, msgs(30, 33))
      const forA = await store.read('claude', file, ID, a.have())
      const forB = await store.read('claude', file, ID, b.have())
      expect([forA.base, forB.base]).toEqual([3, 30])
      a.apply(forA)
      b.apply(forB)
      const full = await parseTranscript(file)
      expect(a.transcript).toEqual(full)
      expect(b.transcript).toEqual(full)
    })
  })

  it('keeps reads of one file in order, so concurrent callers never feed the same bytes twice', async () => {
    const lines = claudeLines()
    const file = await freshFile('claude', asText(lines.slice(0, 3)) + '\n')
    const store = new TranscriptTailStore()
    const [x, y] = await Promise.all([store.read('claude', file, ID, null), store.read('claude', file, ID, null)])
    expect(y.epoch).toBe(x.epoch)
    expect(store.stats().fullParses).toBe(1)
    await appendFile(file, asText(lines.slice(3)) + '\n')
    const held = new Holder()
    held.apply(x)
    const [p, q] = await Promise.all([
      store.read('claude', file, ID, held.have()),
      store.read('claude', file, ID, held.have())
    ])
    held.apply(p)
    held.apply(q)
    expect(held.transcript).toEqual(await parseTranscript(file))
  })

  // A read that finishes must not clear the queue a newer read has joined: a third read started then
  // would run beside the second, and both would feed the same appended bytes into the one parse.
  it('keeps a read queued behind one still running after an earlier read finishes', async () => {
    const lines = claudeLines()
    const file = await freshFile('claude', asText(lines.slice(0, 3)) + '\n')
    const store = new TranscriptTailStore()
    const held = new Holder()
    held.apply(await store.read('claude', file, ID, null))
    appendFileSync(file, asText(lines.slice(3, 9)) + '\n')
    let release = (): void => {}
    // Hold the second read once it has decided where to read from.
    disk.gate = { nth: 2, until: new Promise<void>((resolve) => (release = resolve)) }
    const first = store.read('claude', file, ID, held.have())
    const second = store.read('claude', file, ID, held.have())
    held.apply(await first)
    appendFileSync(file, asText(lines.slice(9)) + '\n')
    const third = store.read('claude', file, ID, held.have())
    // Time for a third read that wrongly skipped the queue to run to the end before the second resumes.
    await new Promise((resolve) => setTimeout(resolve, 50))
    release()
    held.apply(await second)
    held.apply(await third)
    expect(held.transcript).toEqual(await parseTranscript(file))
  })

  it('forgets the least recently read file past its cap, so that file is read again under a new epoch', async () => {
    const text = asText(claudeLines()) + '\n'
    const [one, two, three] = [await freshFile('claude', text), await freshFile('claude', text), await freshFile('claude', text)]
    const store = new TranscriptTailStore(2)
    const first = await store.read('claude', one, ID, null)
    await store.read('claude', two, ID, null)
    await store.read('claude', three, ID, null)
    const again = await store.read('claude', one, ID, { epoch: first.epoch, count: first.transcript.messages.length })
    expect(again.epoch).not.toBe(first.epoch)
    expect(store.stats().fullParses).toBe(4)
  })

  it('counts a read as use, so a file read again outlasts one read since', async () => {
    const text = asText(claudeLines()) + '\n'
    const [one, two, three] = [await freshFile('claude', text), await freshFile('claude', text), await freshFile('claude', text)]
    const store = new TranscriptTailStore(2)
    const first = await store.read('claude', one, ID, null)
    await store.read('claude', two, ID, null)
    await store.read('claude', one, ID, null)
    await store.read('claude', three, ID, null)
    // First-in-first-out would drop `one` here; least recently read drops `two`.
    expect((await store.read('claude', one, ID, null)).epoch).toBe(first.epoch)
    expect(store.stats().fullParses).toBe(3)
  })

  it('rejects when the file cannot be read', async () => {
    const store = new TranscriptTailStore()
    await expect(store.read('claude', path.join(dir, 'missing.jsonl'), ID, null)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
