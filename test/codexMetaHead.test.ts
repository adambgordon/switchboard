import { createHash } from 'node:crypto'
import { mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { extractCodexMeta, parseCodexTranscript } from '../src/main/sessions/codexParser'

const ID = '00000000-0000-7000-8000-000000000001'
const TS = '2026-07-27T12:00:00.000Z'

function sessionMeta(payload: Record<string, unknown>): object {
  return {
    timestamp: TS,
    type: 'session_meta',
    payload: { id: ID, cwd: '/repo/one', originator: 'codex-tui', cli_version: '0.150.0', ...payload }
  }
}

/** A tail that, if read, makes the result unmistakably different: one counted human turn. */
const TAIL = [
  { timestamp: TS, type: 'turn_context', payload: { cwd: '/repo/one', model: 'gpt-x' } },
  { timestamp: TS, type: 'event_msg', payload: { type: 'user_message', message: 'a real prompt' } }
]

function jsonl(lines: object[]): string {
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n'
}

let dir: string
let n = 0
async function rollout(text: string): Promise<string> {
  const file = path.join(dir, `rollout-2026-07-27T12-00-0${n++}-${ID}.jsonl`)
  await writeFile(file, text, 'utf8')
  return file
}

/** The same rollout as one zstd frame, cut to `keep` of its bytes when given. */
async function compressedRollout(text: string, keep?: number): Promise<string> {
  const file = path.join(dir, `rollout-2026-07-27T12-00-0${n++}-${ID}.jsonl.zst`)
  const frame = zstdCompressSync(Buffer.from(text, 'utf8'))
  await writeFile(file, keep === undefined ? frame : frame.subarray(0, keep))
  return file
}

/** Hex text that compresses only about 2:1, so it spans many zstd blocks. */
function noise(bytes: number): string {
  let out = ''
  for (let i = 0; out.length < bytes; i++) out += createHash('sha256').update(String(i)).digest('hex')
  return out.slice(0, bytes)
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'codex-meta-head-'))
})
afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('extractCodexMeta — subagent answered from the session_meta head', () => {
  it('does not read past the head of a subagent rollout', async () => {
    const meta = await extractCodexMeta(await rollout(jsonl([sessionMeta({ thread_source: 'subagent' }), ...TAIL])))
    expect(meta).toMatchObject({ codexSubagent: true, threadSource: 'subagent', cwd: '/repo/one', version: '0.150.0' })
    // The tail's prompt and model were never read.
    expect(meta?.messageCount).toBe(0)
    expect(meta?.model).toBeNull()
  })

  it('reads the marker from any line of a multi-line head, e.g. a fork', async () => {
    const meta = await extractCodexMeta(
      await rollout(jsonl([sessionMeta({}), sessionMeta({ source: { subagent: { other: 'x' } } }), ...TAIL]))
    )
    expect(meta?.codexSubagent).toBe(true)
    expect(meta?.messageCount).toBe(0)
  })

  it('reads the whole file when the head does not say subagent', async () => {
    const meta = await extractCodexMeta(await rollout(jsonl([sessionMeta({ thread_source: 'user' }), ...TAIL])))
    expect(meta).toMatchObject({ codexSubagent: false, messageCount: 1, model: 'gpt-x' })
  })

  it('still finds a marker that only appears after the head, by reading the whole file', async () => {
    const meta = await extractCodexMeta(
      await rollout(jsonl([sessionMeta({}), ...TAIL, sessionMeta({ thread_source: 'subagent' })]))
    )
    expect(meta).toMatchObject({ codexSubagent: true, messageCount: 1 })
  })

  it('decodes a multi-byte character that straddles a read-chunk boundary', async () => {
    // Pad ahead of the cwd so the 3-byte '€' in it starts one byte before the 64 KiB boundary.
    const cwd = '/repo/€uro'
    const lineWith = (pad: string): string =>
      JSON.stringify({
        timestamp: TS,
        type: 'session_meta',
        payload: { pad, cwd, originator: 'codex-tui', thread_source: 'subagent' }
      })
    const probe = lineWith('')
    const euroAt = Buffer.byteLength(probe.slice(0, probe.indexOf('€')), 'utf8')
    const line = lineWith('x'.repeat(64 * 1024 - 1 - euroAt))
    expect(Buffer.byteLength(line.slice(0, line.indexOf('€')), 'utf8')).toBe(64 * 1024 - 1)
    const meta = await extractCodexMeta(await rollout(line + '\n' + jsonl(TAIL)))
    expect(meta).toMatchObject({ codexSubagent: true, cwd, messageCount: 0 })
  })

  it('falls back to the whole file when the head runs past the size cap', async () => {
    const huge = sessionMeta({ thread_source: 'subagent', base_instructions: 'x'.repeat(1100 * 1024) })
    const meta = await extractCodexMeta(await rollout(jsonl([huge, ...TAIL])))
    // Still hidden — the full read sees the same marker — but the tail WAS read.
    expect(meta).toMatchObject({ codexSubagent: true, messageCount: 1 })
  })

  it('marks a non-interactive subagent rollout headless, like the full read', async () => {
    const meta = await extractCodexMeta(
      await rollout(jsonl([sessionMeta({ thread_source: 'subagent', originator: 'codex_exec' }), ...TAIL]))
    )
    expect(meta).toMatchObject({ headless: true, codexSubagent: true })
  })
})

describe('extractCodexMeta — compressed rollouts', () => {
  const sameApartFromFile = async (text: string): Promise<void> => {
    // Compression keeps the plain file's mtime.
    const plainFile = await rollout(text)
    const file = await compressedRollout(text)
    await utimes(plainFile, 1_800_000_000, 1_800_000_000)
    await utimes(file, 1_800_000_000, 1_800_000_000)
    const plain = await extractCodexMeta(plainFile)
    const compressed = await extractCodexMeta(file)
    expect(compressed).not.toBeNull()
    expect(compressed?.birthtimeMs).toBeUndefined()
    expect(compressed?.sizeBytes).toBe((await stat(file)).size)
    const { sizeBytes: _a, birthtimeMs: _b, ...rest } = plain!
    const { sizeBytes: _c, ...restCompressed } = compressed!
    expect(restCompressed).toEqual(rest)
  }

  it('gives a conversation the plain form\'s metadata, apart from size and creation time', async () => {
    await sameApartFromFile(jsonl([sessionMeta({ thread_source: 'user' }), ...TAIL]))
  })

  it('gives a subagent the plain form\'s head answer, apart from size and creation time', async () => {
    await sameApartFromFile(jsonl([sessionMeta({ thread_source: 'subagent' }), ...TAIL]))
  })

  it('answers a subagent from the head without decoding the rest of the frame', async () => {
    const text = jsonl([sessionMeta({ thread_source: 'subagent' }), ...TAIL]) + noise(4 * 1024 * 1024) + '\n'
    const whole = zstdCompressSync(Buffer.from(text))
    // A frame cut in half cannot be decoded whole, so only a head-only read can answer.
    const meta = await extractCodexMeta(await compressedRollout(text, whole.length >> 1))
    expect(meta).toMatchObject({ codexSubagent: true, messageCount: 0 })
  })

  it('reads nothing from a truncated frame that the head cannot answer', async () => {
    const text = jsonl([sessionMeta({ thread_source: 'user' }), ...TAIL]) + noise(4 * 1024 * 1024) + '\n'
    const whole = zstdCompressSync(Buffer.from(text))
    expect(await extractCodexMeta(await compressedRollout(text, whole.length >> 1))).toBeNull()
  })

  it('parses the same transcript from both forms', async () => {
    const text = jsonl([sessionMeta({}), ...TAIL])
    expect(await parseCodexTranscript(await compressedRollout(text))).toEqual(await parseCodexTranscript(await rollout(text)))
  })
})
