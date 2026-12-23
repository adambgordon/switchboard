import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ReadStream } from 'node:fs'
import {
  codexWatchGlobs,
  decompressRollout,
  listCodexRollouts,
  metaAlias,
  pickRolloutNames,
  readRolloutBytes,
  readRolloutChunks,
  resolveCodexFile,
  rolloutSiblingPath,
  sessionIdFromPath
} from '../src/main/sessions/codexRollout'

const A = '00000000-0000-7000-8000-00000000000a'
const B = '00000000-0000-7000-8000-00000000000b'
const C = '00000000-0000-7000-8000-00000000000c'
const name = (id: string, suffix: string): string => `rollout-2026-07-27T12-00-00-${id}${suffix}`

/** Deterministic hex text that compresses only about 2:1, so a few MB stay many zstd blocks long. */
function noisyText(bytes: number): string {
  let out = ''
  for (let i = 0; out.length < bytes; i++) out += createHash('sha256').update(String(i)).digest('hex')
  return out.slice(0, bytes)
}

let dir: string
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'codex-rollout-'))
})
afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('sessionIdFromPath', () => {
  it('reads the same id from both forms', () => {
    expect(sessionIdFromPath(`/home/user/s/${name(A, '.jsonl')}`)).toBe(A)
    expect(sessionIdFromPath(`/home/user/s/${name(A, '.jsonl.zst')}`)).toBe(A)
  })
})

describe('rolloutSiblingPath', () => {
  it('maps each form to the other, and anything else to null', () => {
    expect(rolloutSiblingPath(`/s/${name(A, '.jsonl')}`)).toBe(`/s/${name(A, '.jsonl.zst')}`)
    expect(rolloutSiblingPath(`/s/${name(A, '.jsonl.zst')}`)).toBe(`/s/${name(A, '.jsonl')}`)
    expect(rolloutSiblingPath(`/s/${A}.jsonl`)).toBeNull()
  })

  it('is the cached-metadata alias for a Codex rollout, and a Claude transcript has none', () => {
    expect(metaAlias('codex', `/s/${name(A, '.jsonl.zst')}`)).toBe(`/s/${name(A, '.jsonl')}`)
    expect(metaAlias('claude', `/s/${name(A, '.jsonl')}`)).toBeNull()
  })
})

describe('codexWatchGlobs', () => {
  it('watches both forms under the root it is given', () => {
    expect(codexWatchGlobs('/elsewhere/sessions')).toEqual([
      path.join('/elsewhere/sessions', '**', '*.jsonl'),
      path.join('/elsewhere/sessions', '**', 'rollout-*.jsonl.zst')
    ])
  })
})

describe('pickRolloutNames', () => {
  it('keeps both forms, drops a compressed name whose plain sibling is present, and ignores the rest', () => {
    const names = [
      name(A, '.jsonl.zst'),
      name(B, '.jsonl'),
      'rollout-compress-locked-x1y2z3.tmp',
      '.rollout-materialize-x1y2z3',
      'notes.txt',
      `backup-${A}.jsonl`,
      `backup-${B}.jsonl.zst`,
      name(C, '.jsonl.zst'),
      name(A, '.jsonl')
    ]
    expect(pickRolloutNames(names)).toEqual([name(B, '.jsonl'), name(C, '.jsonl.zst'), name(A, '.jsonl')])
  })
})

describe('listCodexRollouts and resolveCodexFile', () => {
  let root: string
  beforeAll(async () => {
    root = path.join(dir, 'sessions')
    const plainOnly = path.join(root, '2026', '07', '25')
    const compressedOnly = path.join(root, '2026', '07', '26')
    const both = path.join(root, '2026', '07', '27')
    for (const d of [plainOnly, compressedOnly, both]) await mkdir(d, { recursive: true })
    await writeFile(path.join(plainOnly, name(A, '.jsonl')), '')
    await writeFile(path.join(compressedOnly, name(B, '.jsonl.zst')), '')
    await writeFile(path.join(both, name(C, '.jsonl.zst')), '')
    await writeFile(path.join(both, name(C, '.jsonl')), '')
    await writeFile(path.join(both, 'rollout-compress-locked-q1w2e3.tmp'), '')
  })

  it('lists plain-only, compressed-only and paired rollouts once each, the pair as its plain file', async () => {
    expect((await listCodexRollouts(root)).sort()).toEqual([
      path.join(root, '2026', '07', '25', name(A, '.jsonl')),
      path.join(root, '2026', '07', '26', name(B, '.jsonl.zst')),
      path.join(root, '2026', '07', '27', name(C, '.jsonl'))
    ])
  })

  it('resolves an id to its plain file when both exist, else to whichever form exists', async () => {
    expect(await resolveCodexFile(C, root)).toBe(path.join(root, '2026', '07', '27', name(C, '.jsonl')))
    expect(await resolveCodexFile(B, root)).toBe(path.join(root, '2026', '07', '26', name(B, '.jsonl.zst')))
    expect(await resolveCodexFile('00000000-0000-7000-8000-0000000000ff', root)).toBeNull()
  })
})

describe('decompressRollout', () => {
  // Sizes for the header's one- and two-byte content-size fields; the four-byte one is the next case.
  it.each([10, 1000])('round-trips %i bytes', (bytes) => {
    const text = Buffer.from(noisyText(bytes))
    expect(decompressRollout(zstdCompressSync(text)).equals(text)).toBe(true)
  })

  it('round-trips a frame large enough to carry a window descriptor, as large rollouts do', () => {
    const text = Buffer.from(noisyText(4 * 1024 * 1024))
    const frame = zstdCompressSync(text)
    expect(frame[4] & 0x20).toBe(0)
    expect(decompressRollout(frame).equals(text)).toBe(true)
  })

  it('rejects a decode shorter than the size the frame declares', () => {
    const text = Buffer.from(noisyText(1000))
    const short = (): Buffer => text.subarray(0, 999)
    expect(() => decompressRollout(zstdCompressSync(text), short)).toThrow(/expected 1000/)
  })

  it('rejects a frame that declares no content size, since there is nothing to check its length against', () => {
    const sizeless = Buffer.from('28b52ffd0000020000000000000000001100007b7d', 'hex')
    expect(() => decompressRollout(sizeless)).toThrow(/declares no content size/)
  })

  it('rejects bytes that are not a zstd frame', () => {
    expect(() => decompressRollout(Buffer.from('{"type":"session_meta"}\n'))).toThrow(/not a zstd frame/)
  })

  it('reads a compressed rollout file as its decoded bytes, and a plain one as is', async () => {
    const text = Buffer.from('{"type":"session_meta"}\n')
    const plain = path.join(dir, name(A, '.jsonl'))
    const compressed = path.join(dir, name(B, '.jsonl.zst'))
    await writeFile(plain, text)
    await writeFile(compressed, zstdCompressSync(text))
    expect((await readRolloutBytes(plain)).equals(text)).toBe(true)
    expect((await readRolloutBytes(compressed)).equals(text)).toBe(true)
  })
})

describe('readRolloutChunks', () => {
  it('yields a compressed rollout from the top and reads no further than the consumer asks', async () => {
    const head = '{"type":"session_meta","payload":{}}\n'
    const full = zstdCompressSync(Buffer.from(head + noisyText(4 * 1024 * 1024)))
    // Cut the frame in half: a reader that decodes the whole file fails, one that stops early does not.
    const file = path.join(dir, name(C, '.jsonl.zst'))
    await writeFile(file, full.subarray(0, full.length >> 1))
    await expect(readRolloutBytes(file)).rejects.toThrow()

    const destroyed = vi.spyOn(ReadStream.prototype, 'destroy')
    let first: Buffer | null = null
    try {
      for await (const chunk of readRolloutChunks(file)) {
        first = chunk
        break
      }
      // Stopping early closes the file, or every head read would leak a descriptor.
      expect(destroyed).toHaveBeenCalled()
    } finally {
      destroyed.mockRestore()
    }
    expect(first?.subarray(0, head.length).toString('utf8')).toBe(head)
  })

  it('rejects, rather than throwing out of band, when a compressed rollout is gone', async () => {
    const chunks = readRolloutChunks(path.join(dir, `missing-${A}.jsonl.zst`))
    await expect(chunks.next()).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('yields a plain rollout in order', async () => {
    const text = noisyText(150_000)
    const file = path.join(dir, name(A, '.jsonl'))
    await writeFile(file, text)
    const chunks: Buffer[] = []
    for await (const chunk of readRolloutChunks(file)) chunks.push(chunk)
    expect(Buffer.concat(chunks).toString('utf8')).toBe(text)
    expect(chunks.length).toBeGreaterThan(1)
  })
})
