import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  cleanTitle,
  extractMeta,
  extractTurnState,
  latestPermissionMode,
  parseTranscript,
  readLatestPermissionMode,
  resumePermissionMode,
  toPreview
} from '../src/main/sessions/parser'
import { countConversationalMessages } from '../src/shared/messageCount'
import type { ConversationGroup, ConversationMeta, TranscriptBlock } from '../src/shared/types'

/** Base for vitest temp dirs. */
const TMP_BASE = tmpdir()

const CWD = '/home/user/project-one'
const SESSION_ID = randomUUID()

/** Serialize an array of line-objects to JSONL text. */
function jsonl(lines: unknown[]): string {
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n'
}

let tmpDir: string
let filePath: string

beforeAll(async () => {
  tmpDir = await mkdtemp(path.join(TMP_BASE, 'parser-test-'))
  filePath = path.join(tmpDir, `${SESSION_ID}.jsonl`)

  const lines: unknown[] = [
    // 1. User message with STRING content, wrapped in a command-message block.
    {
      type: 'user',
      uuid: 'u1',
      parentUuid: null,
      isSidechain: false,
      timestamp: '2026-05-29T20:00:00.000Z',
      cwd: CWD,
      gitBranch: 'main',
      version: '2.1.156',
      message: {
        role: 'user',
        content:
          '<command-name>/refactor</command-name>\n            <command-message>refactor</command-message>\n            <command-args>the parser</command-args>'
      }
    },
    // 2. A genuine user prompt (string content) — this is the first "real" text.
    {
      type: 'user',
      uuid: 'u2',
      parentUuid: 'u1',
      isSidechain: false,
      timestamp: '2026-05-29T20:00:05.000Z',
      cwd: CWD,
      gitBranch: 'main',
      version: '2.1.156',
      message: { role: 'user', content: '  Please add a test\nwith details  ' }
    },
    // 3. Assistant message with ARRAY content: text + thinking + tool_use.
    {
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u2',
      isSidechain: false,
      timestamp: '2026-05-29T20:00:10.000Z',
      cwd: CWD,
      gitBranch: 'main',
      version: '2.1.156',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'I should run a tool', signature: 'sig' },
          { type: 'text', text: 'Running the tool now.' },
          { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }
        ]
      }
    },
    // 4. User message with ARRAY content carrying a tool_result (string content, error).
    {
      type: 'user',
      uuid: 'u3',
      parentUuid: 'a1',
      isSidechain: false,
      timestamp: '2026-05-29T20:00:12.000Z',
      cwd: CWD,
      gitBranch: 'main',
      version: '2.1.156',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            is_error: true,
            content: '<tool_use_error>boom</tool_use_error>'
          }
        ]
      }
    },
    // 5. Assistant message with a tool_result-style ARRAY content part + an image block.
    {
      type: 'assistant',
      uuid: 'a2',
      parentUuid: 'u3',
      isSidechain: true,
      timestamp: '2026-05-29T20:00:15.000Z',
      cwd: CWD,
      gitBranch: 'main',
      version: '2.1.156',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_2',
            content: [
              { type: 'text', text: 'line one' },
              { type: 'text', text: 'line two' }
            ]
          },
          { type: 'image', source: { type: 'base64' }, alt: 'a screenshot' }
        ]
      }
    },
    // 6. A malformed line (not valid JSON) — must be skipped, not throw.
    '{ this is not valid json ',
    // 7. An attachment line — must be ignored for messages.
    {
      type: 'attachment',
      uuid: 'att1',
      cwd: CWD,
      attachment: { type: 'hook_success', content: '' }
    },
    // 8. ai-title line (latest wins).
    { type: 'ai-title', aiTitle: 'Refactor the session parser', sessionId: SESSION_ID },
    // 9. last-prompt line carrying lastPrompt (used for preview).
    {
      type: 'last-prompt',
      lastPrompt: 'Now also add an indexer test, please',
      leafUuid: 'u3',
      sessionId: SESSION_ID
    }
  ]

  await writeFile(filePath, jsonl(lines), 'utf8')
})

afterAll(async () => {
  await rm(tmpDir, { recursive: true, force: true })
})

describe('cleanTitle', () => {
  it('strips command wrapper tags and collapses to one line', () => {
    const raw =
      '<command-name>/refactor</command-name>\n<command-message>refactor</command-message>\n<command-args>x</command-args>'
    expect(cleanTitle(raw)).toBe('')
  })

  it('strips surrounding backticks and code fences', () => {
    expect(cleanTitle('```\n`hello world`\n```')).toBe('hello world')
  })

  it('takes the first line and caps length', () => {
    const long = 'A'.repeat(200) + '\nsecond line'
    const cleaned = cleanTitle(long)
    expect(cleaned.length).toBeLessThanOrEqual(80)
    expect(cleaned).not.toContain('second line')
  })

  it('keeps complete emoji on either side of the 80-unit title boundary', () => {
    expect(cleanTitle('a'.repeat(78) + '😀z')).toBe('a'.repeat(78) + '😀')
    expect(cleanTitle('a'.repeat(79) + '😀z')).toBe('a'.repeat(79))
    expect(cleanTitle('a'.repeat(80) + '😀z')).toBe('a'.repeat(80))
  })

  it('collapses internal whitespace', () => {
    expect(cleanTitle('hello     there   world')).toBe('hello there world')
  })
})

describe('toPreview', () => {
  it('collapses whitespace to one line and leaves a preview within the cap untouched', () => {
    expect(toPreview('  first\n\n  second   line ')).toBe('first second line')
    // Exactly at the cap is not "too long": no ellipsis.
    expect(toPreview('abcdefghij', 10)).toBe('abcdefghij')
  })

  it('marks a cut preview with an ellipsis, inside the budget', () => {
    const out = toPreview('x'.repeat(500))
    expect(out).toBe('x'.repeat(319) + '…')
    expect(out).toHaveLength(320)
  })

  it('backs a cut up to the last word break near the cap, rather than ending on half a word', () => {
    // The cap (20) falls inside "branch"; the space before it is within reach.
    expect(toPreview('Review the entire branch today', 20)).toBe('Review the entire…')
  })

  it('cuts mid-word when no break is close enough to the cap', () => {
    // The only space is 36 characters before the cut, past the backoff: backing up to it would throw
    // away most of the budget.
    const out = toPreview(`ab ${'y'.repeat(60)}`, 40)
    expect(out).toBe(`ab ${'y'.repeat(36)}…`)
    expect(out).toHaveLength(40)
  })
})

describe('parseTranscript', () => {
  it('builds ordered, normalized messages — dropping command echo, attachment, and meta lines', async () => {
    const t = await parseTranscript(filePath)

    expect(t.sessionId).toBe(SESSION_ID)
    expect(t.cwd).toBe(CWD)
    // ai-title wins the title resolution.
    expect(t.title).toBe('Refactor the session parser')

    // u1 is a slash-command echo (noise) → filtered; attachment + malformed + meta skipped.
    // Remaining: u2 (typed prompt), a1 (assistant), u3 (tool_result), a2 (assistant/sidechain).
    expect(t.messages).toHaveLength(4)
    expect(t.messages.map((m) => m.uuid)).toEqual(['u2', 'a1', 'u3', 'a2'])
    expect(t.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    // userKind attributes user lines; assistant messages leave it undefined.
    expect(t.messages.map((m) => m.userKind)).toEqual(['human', undefined, 'tool_result', undefined])
  })

  it('normalizes string content to a single text block', async () => {
    const t = await parseTranscript(filePath)
    const u2 = t.messages.find((m) => m.uuid === 'u2')!
    expect(u2.blocks).toEqual<TranscriptBlock[]>([
      { kind: 'text', text: '  Please add a test\nwith details  ' }
    ])
    expect(u2.timestamp).toBe('2026-05-29T20:00:05.000Z')
    expect(u2.isSidechain).toBe(false)
    expect(u2.userKind).toBe('human')
  })

  it('drops thinking blocks, keeping text and tool_use', async () => {
    const t = await parseTranscript(filePath)
    const a1 = t.messages.find((m) => m.uuid === 'a1')!
    // The thinking block is gone; only the text + tool_use survive.
    expect(a1.blocks).toEqual<TranscriptBlock[]>([
      { kind: 'text', text: 'Running the tool now.' },
      { kind: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }
    ])
  })

  it('normalizes a string tool_result with is_error (attributed tool_result, not "You")', async () => {
    const t = await parseTranscript(filePath)
    const u3 = t.messages.find((m) => m.uuid === 'u3')!
    expect(u3.userKind).toBe('tool_result')
    expect(u3.blocks).toEqual<TranscriptBlock[]>([
      {
        kind: 'tool_result',
        toolUseId: 'toolu_1',
        text: '<tool_use_error>boom</tool_use_error>',
        isError: true
      }
    ])
  })

  it('joins array tool_result content to a string and maps image blocks; flags sidechain', async () => {
    const t = await parseTranscript(filePath)
    const a2 = t.messages.find((m) => m.uuid === 'a2')!
    expect(a2.isSidechain).toBe(true)
    expect(a2.blocks).toEqual<TranscriptBlock[]>([
      { kind: 'tool_result', toolUseId: 'toolu_2', text: 'line one\nline two', isError: false },
      { kind: 'image', alt: 'a screenshot' }
    ])
  })

  it('filters non-conversational user lines (command echo, isMeta caveat, task-notification)', async () => {
    const file = path.join(tmpDir, `${randomUUID()}.jsonl`)
    await writeFile(
      file,
      jsonl([
        { type: 'user', uuid: 'p', isSidechain: false, cwd: CWD, message: { role: 'user', content: 'real prompt' } },
        { type: 'user', uuid: 'c', isSidechain: false, cwd: CWD, message: { role: 'user', content: '<command-name>/help</command-name>' } },
        { type: 'user', uuid: 'm', isMeta: true, isSidechain: false, cwd: CWD, message: { role: 'user', content: '<system-reminder>note</system-reminder>' } },
        { type: 'user', uuid: 'n', isSidechain: false, cwd: CWD, message: { role: 'user', content: '<task-notification>\n<task-id>x</task-id>\n</task-notification>' } }
      ]),
      'utf8'
    )
    const t = await parseTranscript(file)
    // Only the genuine typed prompt survives.
    expect(t.messages.map((m) => m.uuid)).toEqual(['p'])
    expect(t.messages[0].userKind).toBe('human')
  })

  it('keeps the interrupt sentinel as an `interrupted` note', async () => {
    const file = path.join(tmpDir, `${randomUUID()}.jsonl`)
    await writeFile(
      file,
      jsonl([
        { type: 'user', uuid: 'p', isSidechain: false, cwd: CWD, message: { role: 'user', content: 'go' } },
        {
          type: 'assistant',
          uuid: 'a',
          isSidechain: false,
          cwd: CWD,
          message: {
            role: 'assistant',
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }]
          }
        },
        {
          type: 'user',
          uuid: 'i',
          isSidechain: false,
          cwd: CWD,
          message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] }
        }
      ]),
      'utf8'
    )
    const t = await parseTranscript(file)
    expect(t.messages.find((m) => m.uuid === 'i')!.userKind).toBe('interrupted')
  })

  it('drops an assistant message whose only block was thinking', async () => {
    const file = path.join(tmpDir, `${randomUUID()}.jsonl`)
    await writeFile(
      file,
      jsonl([
        { type: 'user', uuid: 'p', isSidechain: false, cwd: CWD, message: { role: 'user', content: 'hi' } },
        {
          type: 'assistant',
          uuid: 'tonly',
          isSidechain: false,
          cwd: CWD,
          message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm', signature: 's' }] }
        },
        {
          type: 'assistant',
          uuid: 'a',
          isSidechain: false,
          cwd: CWD,
          message: {
            role: 'assistant',
            content: [{ type: 'thinking', thinking: 'so', signature: 's' }, { type: 'text', text: 'answer' }]
          }
        }
      ]),
      'utf8'
    )
    const t = await parseTranscript(file)
    // The thinking-only message yields no blocks → dropped; the real answer remains.
    expect(t.messages.map((m) => m.uuid)).toEqual(['p', 'a'])
    // Narration alongside thinking is what shows, so the tail reads as text, not thinking.
    expect(t.tail?.kind).toBe('text')
  })

  it('drops the /compact summary line (not a typed prompt)', async () => {
    const file = path.join(tmpDir, `${randomUUID()}.jsonl`)
    await writeFile(
      file,
      jsonl([
        { type: 'user', uuid: 'p', isSidechain: false, cwd: CWD, message: { role: 'user', content: 'go' } },
        {
          type: 'assistant',
          uuid: 'a',
          isSidechain: false,
          cwd: CWD,
          message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] }
        },
        {
          type: 'user',
          uuid: 'compact',
          isSidechain: false,
          isCompactSummary: true,
          isVisibleInTranscriptOnly: true,
          cwd: CWD,
          message: {
            role: 'user',
            content: 'This session is being continued from a previous conversation that ran out of context.\n\nSummary:\n...'
          }
        }
      ]),
      'utf8'
    )
    const t = await parseTranscript(file)
    // The summary is machine-injected continuation context, not a user turn → dropped from the view.
    expect(t.messages.map((m) => m.uuid)).toEqual(['p', 'a'])
  })

  it('reports a thinking-only last main-chain line as the tail, though the line itself is dropped', async () => {
    const file = path.join(tmpDir, `${randomUUID()}.jsonl`)
    await writeFile(
      file,
      jsonl([
        { type: 'user', uuid: 'p', isSidechain: false, cwd: CWD, message: { role: 'user', content: 'a question' } },
        { type: 'assistant', uuid: 'a', isSidechain: false, timestamp: '2026-01-01T00:00:05.000Z',
          message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }] } }
      ]),
      'utf8'
    )
    const t = await parseTranscript(file)
    expect(t.messages.map((m) => m.uuid)).toEqual(['p'])
    expect(t.tail).toEqual({ kind: 'thinking', at: '2026-01-01T00:00:05.000Z' })
  })

  it('never lets a sidechain line move the tail', async () => {
    const file = path.join(tmpDir, `${randomUUID()}.jsonl`)
    await writeFile(
      file,
      jsonl([
        { type: 'assistant', uuid: 'a', isSidechain: false, timestamp: '2026-01-01T00:00:01.000Z',
          message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Task', input: {} }] } },
        { type: 'assistant', uuid: 's', isSidechain: true, timestamp: '2026-01-01T00:00:02.000Z',
          message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'sub' }] } }
      ]),
      'utf8'
    )
    expect((await parseTranscript(file)).tail).toEqual({ kind: 'tool', at: '2026-01-01T00:00:01.000Z' })
  })

  it('propagates file-read errors so the loader can invalidate a stale path', async () => {
    await expect(parseTranscript(path.join(tmpDir, 'does-not-exist.jsonl'))).rejects.toMatchObject({
      code: 'ENOENT'
    })
  })
})

describe('extractMeta', () => {
  it('counts completed main-chain compactions as boundaries are appended', async () => {
    const file = path.join(tmpDir, `${randomUUID()}.jsonl`)
    await writeFile(file, jsonl([
      { type: 'user', cwd: CWD, message: { role: 'user', content: 'What is a compact_boundary?' } },
      { type: 'user', message: { role: 'user', content: '<command-name>/compact</command-name>' } },
      { type: 'summary', summary: 'Project overview' },
      { type: 'system', subtype: 'turn_duration' },
      { type: 'attachment', subtype: 'compact_boundary' },
      { type: 'system', subtype: 'compact_boundary', isSidechain: true, compactMetadata: { trigger: 'manual' } }
    ]))
    expect(await extractMeta(file)).toMatchObject({ compactionCount: 0, messageCount: 1 })

    await appendFile(file, jsonl([
      { type: 'system', subtype: 'compact_boundary', isSidechain: false, compactMetadata: { trigger: 'manual' } },
      { type: 'user', isCompactSummary: true, message: { role: 'user', content: 'Earlier work' } }
    ]))
    expect(await extractMeta(file)).toMatchObject({ compactionCount: 1, messageCount: 1 })

    await appendFile(file, jsonl([
      { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' } }
    ]))
    expect(await extractMeta(file)).toMatchObject({ compactionCount: 2, messageCount: 1 })
  })

  it('produces correct metadata, skipping malformed/meta lines', async () => {
    const meta = await extractMeta(filePath)
    expect(meta).not.toBeNull()
    const m = meta!

    expect(m.sessionId).toBe(SESSION_ID)
    expect(m.cwd).toBe(CWD)
    expect(m.title).toBe('Refactor the session parser')
    // last-prompt drives the preview.
    expect(m.preview).toBe('Now also add an indexer test, please')
    expect(m.gitBranch).toBe('main')
    expect(m.version).toBe('2.1.156')
    // Human prompt + two prose/image-bearing assistant messages. Command echo and tool output
    // are transcript plumbing, not conversational messages.
    expect(m.messageCount).toBe(3)
    expect(m.messageCount).toBe(countConversationalMessages((await parseTranscript(filePath)).messages))
    expect(m.provisional).toBe(false)
    expect(typeof m.mtime).toBe('number')
    expect(m.mtime).toBeGreaterThan(0)
  })

  it('falls back to first user text for preview when no last-prompt is present', async () => {
    const file = path.join(tmpDir, `${randomUUID()}.jsonl`)
    await writeFile(
      file,
      jsonl([
        {
          type: 'user',
          uuid: 'x1',
          isSidechain: false,
          timestamp: '2026-05-29T21:00:00.000Z',
          cwd: CWD,
          message: { role: 'user', content: '   first   real    prompt   here   ' }
        }
      ]),
      'utf8'
    )
    const meta = await extractMeta(file)
    expect(meta).not.toBeNull()
    // Title falls through aiTitle/summary to the cleaned first user text.
    expect(meta!.title).toBe('first real prompt here')
    // Preview is whitespace-collapsed first user text.
    expect(meta!.preview).toBe('first real prompt here')
  })

  it('returns null when the file has no cwd anywhere', async () => {
    const file = path.join(tmpDir, `${randomUUID()}.jsonl`)
    await writeFile(
      file,
      jsonl([
        { type: 'mode', mode: 'normal', sessionId: 'x' },
        { type: 'user', uuid: 'n1', message: { role: 'user', content: 'no cwd here' } }
      ]),
      'utf8'
    )
    const meta = await extractMeta(file)
    expect(meta).toBeNull()
  })

  it('returns null for a non-existent file', async () => {
    const meta = await extractMeta(path.join(tmpDir, 'nope.jsonl'))
    expect(meta).toBeNull()
  })

  it('prefers summary over first user text when no aiTitle is present', async () => {
    const file = path.join(tmpDir, `${randomUUID()}.jsonl`)
    await writeFile(
      file,
      jsonl([
        { type: 'summary', summary: 'A concise session summary' },
        {
          type: 'user',
          uuid: 's1',
          cwd: CWD,
          message: { role: 'user', content: 'the actual first prompt' }
        }
      ]),
      'utf8'
    )
    const meta = await extractMeta(file)
    expect(meta!.title).toBe('A concise session summary')
  })

  it('surfaces turnState/turnEndedAt/lastActivityAt from the transcript tail (sidechain ignored)', async () => {
    const meta = await extractMeta(filePath)
    // The shared fixture's last MAIN-chain line is u3 (a user tool_result, ts …12.000Z);
    // a2 is a sidechain, so the turn reads as in-progress and lastActivityAt is u3's time.
    expect(meta!.turnState).toBe('in_progress')
    expect(meta!.turnEndedAt).toBeNull()
    expect(meta!.lastActivityAt).toBe(Date.parse('2026-05-29T20:00:12.000Z'))
  })

  it('surfaces sessionKind from the top-level field (background-job marker)', async () => {
    const file = path.join(tmpDir, `${randomUUID()}.jsonl`)
    await writeFile(
      file,
      jsonl([
        { type: 'attachment', uuid: 'bgatt', cwd: CWD, sessionKind: 'bg', attachment: { type: 'x', content: '' } },
        {
          type: 'user',
          uuid: 'bg1',
          isSidechain: false,
          timestamp: '2026-05-29T22:00:00.000Z',
          cwd: CWD,
          sessionKind: 'bg',
          message: { role: 'user', content: 'background work' }
        }
      ]),
      'utf8'
    )
    const meta = await extractMeta(file)
    expect(meta).not.toBeNull()
    expect(meta!.sessionKind).toBe('bg')
  })

  it('does NOT set sessionKind when "bg" only appears quoted inside message content', async () => {
    const file = path.join(tmpDir, `${randomUUID()}.jsonl`)
    await writeFile(
      file,
      jsonl([
        {
          type: 'user',
          uuid: 'q1',
          isSidechain: false,
          timestamp: '2026-05-29T22:05:00.000Z',
          cwd: CWD,
          message: { role: 'user', content: 'the marker is "sessionKind":"bg" in my pasted output' }
        }
      ]),
      'utf8'
    )
    const meta = await extractMeta(file)
    expect(meta).not.toBeNull()
    // Read from the structured top-level field, not a substring of the raw text.
    expect(meta!.sessionKind).toBeUndefined()
  })
})

describe('extractMeta — headless (programmatic launch) detection', () => {
  /** One JSONL line per entry: a string stamps that `entrypoint`, null writes a line with none. */
  async function headlessFor(entrypoints: (string | null)[], content = 'hello'): Promise<boolean | undefined> {
    const file = path.join(tmpDir, `${randomUUID()}.jsonl`)
    const lines = entrypoints.map((entrypoint, i) => ({
      type: i % 2 === 0 ? 'user' : 'assistant',
      uuid: randomUUID(),
      isSidechain: false,
      timestamp: `2026-05-29T23:00:0${i}.000Z`,
      cwd: CWD,
      ...(entrypoint === null ? {} : { entrypoint }),
      message: { role: i % 2 === 0 ? 'user' : 'assistant', content }
    }))
    await writeFile(file, jsonl(lines), 'utf8')
    const meta = await extractMeta(file)
    expect(meta).not.toBeNull()
    return meta!.headless
  }

  it('is headless when every stamped line came from an SDK launch, ignoring unstamped lines', async () => {
    expect(await headlessFor([null, 'sdk-cli', null, 'sdk-cli'])).toBe(true)
    expect(await headlessFor(['sdk-ts', 'sdk-ts'])).toBe(true)
    expect(await headlessFor(['sdk-py'])).toBe(true)
  })

  it('is not headless once any stamped line came from another launch, wherever it falls', async () => {
    // Later interactive resume of a `claude -p` transcript.
    expect(await headlessFor(['sdk-cli', 'sdk-cli', 'cli'])).toBe(false)
    // Headless continuation of an interactive conversation (`claude -p --resume`).
    expect(await headlessFor(['cli', 'sdk-cli', 'sdk-cli'])).toBe(false)
    // The interactive line sits between SDK lines: neither the first nor the last line decides.
    expect(await headlessFor(['sdk-cli', 'cli', 'sdk-cli'])).toBe(false)
  })

  it('keeps interactive, editor, and unrecognized entrypoints visible', async () => {
    expect(await headlessFor(['cli', 'cli'])).toBe(false)
    expect(await headlessFor(['claude-vscode'])).toBe(false)
    // An unknown value fails open, even one shaped like an SDK name.
    expect(await headlessFor(['sdk-future'])).toBe(false)
  })

  it('is not headless when no line carries an entrypoint (older transcripts)', async () => {
    expect(await headlessFor([null, null])).toBe(false)
  })

  it('reads the top-level field, not a quoted "entrypoint" inside message content', async () => {
    expect(await headlessFor([null, null], 'pasted: {"entrypoint":"sdk-cli"}')).toBe(false)
  })
})

describe('extractTurnState', () => {
  const T1 = '2026-06-01T17:00:00.000Z'
  const T2 = '2026-06-01T17:00:30.000Z'

  it('publishes one source marker for a streamed, completed reply through a later duration', async () => {
    const first = { type: 'assistant', timestamp: T1, cwd: CWD, uuid: 'part1',
      message: { id: 'response', role: 'assistant', content: 'First part' } }
    const final = { ...first, uuid: 'part2', timestamp: T2,
      message: { ...first.message, content: 'Last part', stop_reason: 'end_turn' } }
    const later = '2026-06-01T17:00:42.000Z'
    expect(extractTurnState(jsonl([first])).notificationEvent).toBeUndefined()
    const file = path.join(tmpDir, 'completion.jsonl')
    await writeFile(file, jsonl([first, final]))
    const marker = { kind: 'turn-finished', sourceId: 'id:response', at: Date.parse(T2) }
    expect((await extractMeta(file))?.notificationEvent).toEqual(marker)
    await appendFile(file, jsonl([{ ...final, uuid: 'part3', timestamp: later },
      { type: 'system', subtype: 'turn_duration', timestamp: later }]))
    const meta = await extractMeta(file)
    expect(meta?.notificationEvent).toEqual(marker)
    expect(meta?.turnEndedAt).toBe(Date.parse(later))
  })

  it.each([
    ['interrupt', { type: 'user', message: { content: '[Request interrupted by user]' } }],
    ['compaction', { type: 'user', isCompactSummary: true, message: { content: 'summary' } }],
    ['compaction boundary', { type: 'system', subtype: 'compact_boundary' }],
    ['handoff', { type: 'system', subtype: 'informational', content: 'Backgrounding after the current tool finishes' }],
    ['synthetic response', { type: 'assistant', message: { model: '<synthetic>', stop_reason: 'end_turn' } }],
    ['new turn', { type: 'user', message: { content: 'Continue' } }]
  ] as const)('clears the preceding completion on %s', (_description, row) => {
    const reply = { type: 'assistant', timestamp: T1, message: { id: 'real', stop_reason: 'end_turn' } }
    expect(extractTurnState(jsonl([reply, { ...row, timestamp: T2 }])).notificationEvent).toBeUndefined()
  })

  it('uses a blocking call ID for questions and clears it on the answer', () => {
    const ask = (id: string) => ({ type: 'assistant', timestamp: T1,
      message: { id: 'same-response', stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'AskUserQuestion', id }] } })
    const rows = [ask('a'), ask('b')]
    const state = extractTurnState(jsonl([...rows, { ...ask('c'), isSidechain: true }]))
    expect(state.notificationEvent).toEqual({ kind: 'needs-input', sourceId: 'id:b', at: Date.parse(T1) })
    expect(extractTurnState(jsonl([...rows, { type: 'user', timestamp: T2, message: {
      content: [{ type: 'tool_result', tool_use_id: 'b', content: 'yes' }]
    } }])).notificationEvent).toBeUndefined()
  })

  it('uses the envelope UUID or timestamp and source line when the provider ID is missing', () => {
    const reply = { type: 'assistant', timestamp: T1, message: { stop_reason: 'end_turn' } }
    expect(extractTurnState(jsonl([{ ...reply, uuid: 'envelope' }])).notificationEvent?.sourceId).toBe('id:envelope')
    const two = extractTurnState(jsonl([reply, reply]))
    expect(two.notificationEvent).toEqual({ kind: 'turn-finished', sourceId: `line:1:${Date.parse(T1)}`, at: Date.parse(T1) })
    expect(extractTurnState(jsonl([{ ...reply, timestamp: 'unknown' }])).notificationEvent).toBeUndefined()
  })

  it('awaiting when the last main line is an assistant end_turn', () => {
    const r = extractTurnState(
      jsonl([
        { type: 'user', isSidechain: false, timestamp: T1, message: { role: 'user', content: 'hi' } },
        {
          type: 'assistant',
          isSidechain: false,
          timestamp: T2,
          message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] }
        }
      ])
    )
    expect(r.turnState).toBe('awaiting')
    expect(r.turnEndedAt).toBe(Date.parse(T2))
    expect(r.lastActivityAt).toBe(Date.parse(T2))
  })

  it('awaiting via a trailing turn_duration, ignoring metadata trailers after it', () => {
    const r = extractTurnState(
      jsonl([
        {
          type: 'assistant',
          isSidechain: false,
          timestamp: T1,
          message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] }
        },
        { type: 'system', subtype: 'turn_duration', isSidechain: false, timestamp: T2 },
        { type: 'ai-title', aiTitle: 'Some title' },
        { type: 'mode', mode: 'normal' },
        { type: 'permission-mode', permissionMode: 'default' }
      ])
    )
    expect(r.turnState).toBe('awaiting')
    // turn_duration is later than the assistant message — prefer it.
    expect(r.turnEndedAt).toBe(Date.parse(T2))
  })

  it('ends the original turn when Claude hands it to a background transcript', () => {
    const handoffAt = '2026-06-01T17:00:31.000Z'
    const r = extractTurnState(
      jsonl([
        {
          type: 'assistant',
          isSidechain: false,
          timestamp: T1,
          message: {
            role: 'assistant',
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }]
          }
        },
        {
          type: 'user',
          isSidechain: false,
          timestamp: T2,
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] }
        },
        {
          type: 'system',
          subtype: 'informational',
          isSidechain: false,
          timestamp: handoffAt,
          content: 'Backgrounding after the current tool finishes…'
        }
      ])
    )
    expect(r.turnState).toBe('awaiting')
    expect(r.turnEndedAt).toBe(Date.parse(handoffAt))
    expect(r.lastActivityAt).toBe(Date.parse(T2))
  })

  it('does not treat unrelated system notices as a background handoff', () => {
    const r = extractTurnState(
      jsonl([
        {
          type: 'user',
          isSidechain: false,
          timestamp: T1,
          message: { role: 'user', content: 'keep working' }
        },
        {
          type: 'system',
          subtype: 'informational',
          isSidechain: false,
          timestamp: T2,
          content: 'Background task completed'
        }
      ])
    )
    expect(r.turnState).toBe('in_progress')
    expect(r.turnEndedAt).toBeNull()
    expect(r.lastActivityAt).toBe(Date.parse(T1))
  })

  it('in_progress when the last main line is a dangling tool_use', () => {
    const r = extractTurnState(
      jsonl([
        {
          type: 'assistant',
          isSidechain: false,
          timestamp: T1,
          message: {
            role: 'assistant',
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} }]
          }
        }
      ])
    )
    expect(r.turnState).toBe('in_progress')
    expect(r.turnEndedAt).toBeNull()
  })

  it('awaiting_input when the last main line is an AskUserQuestion tool_use', () => {
    const r = extractTurnState(
      jsonl([
        {
          type: 'assistant',
          isSidechain: false,
          timestamp: T1,
          message: {
            role: 'assistant',
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'toolu_q', name: 'AskUserQuestion', input: {} }]
          }
        }
      ])
    )
    expect(r.turnState).toBe('awaiting_input')
    expect(r.awaitingTool).toBe('AskUserQuestion')
    expect(r.turnEndedAt).toBeNull()
    expect(r.lastActivityAt).toBe(Date.parse(T1))
  })

  it('awaiting_input when the last main line is an ExitPlanMode tool_use', () => {
    const r = extractTurnState(
      jsonl([
        {
          type: 'assistant',
          isSidechain: false,
          timestamp: T1,
          message: {
            role: 'assistant',
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'toolu_p', name: 'ExitPlanMode', input: {} }]
          }
        }
      ])
    )
    expect(r.turnState).toBe('awaiting_input')
    expect(r.awaitingTool).toBe('ExitPlanMode')
    expect(r.turnEndedAt).toBeNull()
  })

  it('flips back to in_progress once the blocking tool is answered (user tool_result follows)', () => {
    const r = extractTurnState(
      jsonl([
        {
          type: 'assistant',
          isSidechain: false,
          timestamp: T1,
          message: {
            role: 'assistant',
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'toolu_q', name: 'AskUserQuestion', input: {} }]
          }
        },
        {
          type: 'user',
          isSidechain: false,
          timestamp: T2,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'toolu_q', content: 'Option A' }]
          }
        }
      ])
    )
    expect(r.turnState).toBe('in_progress')
    expect(r.awaitingTool).toBeUndefined()
  })

  it('ignores a sidechain AskUserQuestion (sub-agent) when resolving the main turn', () => {
    const r = extractTurnState(
      jsonl([
        {
          type: 'assistant',
          isSidechain: false,
          timestamp: T1,
          message: {
            role: 'assistant',
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'task', name: 'Agent', input: {} }]
          }
        },
        // a sub-agent asking its own question — must NOT park the PARENT on awaiting_input
        {
          type: 'assistant',
          isSidechain: true,
          timestamp: T2,
          message: {
            role: 'assistant',
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'sub_q', name: 'AskUserQuestion', input: {} }]
          }
        }
      ])
    )
    expect(r.turnState).toBe('in_progress')
    expect(r.awaitingTool).toBeUndefined()
  })

  it('in_progress when the last main line is a user tool_result', () => {
    const r = extractTurnState(
      jsonl([
        {
          type: 'assistant',
          isSidechain: false,
          timestamp: T1,
          message: {
            role: 'assistant',
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }]
          }
        },
        {
          type: 'user',
          isSidechain: false,
          timestamp: T2,
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] }
        }
      ])
    )
    expect(r.turnState).toBe('in_progress')
  })

  it('ignores a sidechain turn-end (sub-agent) when resolving the main turn', () => {
    const r = extractTurnState(
      jsonl([
        {
          type: 'assistant',
          isSidechain: false,
          timestamp: T1,
          message: {
            role: 'assistant',
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 'task', name: 'Agent', input: {} }]
          }
        },
        // a sub-agent finishing — must NOT mark the parent turn as awaiting
        {
          type: 'assistant',
          isSidechain: true,
          timestamp: T2,
          message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'subagent done' }] }
        }
      ])
    )
    expect(r.turnState).toBe('in_progress')
    expect(r.turnEndedAt).toBeNull()
    // sidechain (T2) is excluded, so lastActivityAt is the MAIN assistant message (T1).
    expect(r.lastActivityAt).toBe(Date.parse(T1))
  })

  it('treats a streaming/incomplete assistant message (no stop_reason) as in_progress', () => {
    // Claude writes assistant lines as fragments; a partial one has no stop_reason yet.
    const r = extractTurnState(
      jsonl([
        {
          type: 'assistant',
          isSidechain: false,
          timestamp: T1,
          message: { role: 'assistant', stop_reason: null, content: [{ type: 'text', text: 'partial…' }] }
        }
      ])
    )
    expect(r.turnState).toBe('in_progress')
    expect(r.turnEndedAt).toBeNull()
    expect(r.lastActivityAt).toBe(Date.parse(T1))
  })

  it('treats a terminal stop_reason like max_tokens as awaiting', () => {
    const r = extractTurnState(
      jsonl([
        {
          type: 'assistant',
          isSidechain: false,
          timestamp: T1,
          message: { role: 'assistant', stop_reason: 'max_tokens', content: [{ type: 'text', text: 'cut off' }] }
        }
      ])
    )
    expect(r.turnState).toBe('awaiting')
    expect(r.turnEndedAt).toBe(Date.parse(T1))
  })

  it('treats pause_turn as in_progress (more is coming)', () => {
    const r = extractTurnState(
      jsonl([
        {
          type: 'assistant',
          isSidechain: false,
          timestamp: T1,
          message: { role: 'assistant', stop_reason: 'pause_turn', content: [{ type: 'text', text: '…' }] }
        }
      ])
    )
    expect(r.turnState).toBe('in_progress')
  })

  it('returns undefined turnState for a transcript with no messages', () => {
    const r = extractTurnState(jsonl([{ type: 'summary', summary: 'x' }, { type: 'mode', mode: 'normal' }]))
    expect(r.turnState).toBeUndefined()
    expect(r.turnEndedAt).toBeNull()
    expect(r.lastActivityAt).toBeNull()
  })

  // --- non-conversational trailing user lines must NOT read as in_progress ---

  it('stays awaiting when a finished turn is followed by /model command output', () => {
    // Running `/model` after an end_turn appends user lines (caveat + command + stdout) that are
    // NOT a turn. The dot must stay awaiting, not flip to working.
    const r = extractTurnState(
      jsonl([
        {
          type: 'assistant',
          isSidechain: false,
          timestamp: T1,
          message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Approve this?' }] }
        },
        {
          type: 'user',
          isMeta: true,
          isSidechain: false,
          timestamp: T2,
          message: { role: 'user', content: '<local-command-caveat>Caveat: DO NOT respond to these messages</local-command-caveat>' }
        },
        {
          type: 'user',
          isSidechain: false,
          timestamp: T2,
          message: {
            role: 'user',
            content: '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>'
          }
        },
        {
          type: 'user',
          isSidechain: false,
          timestamp: T2,
          message: { role: 'user', content: '<local-command-stdout>Set model to Opus 4.8 (1M context)</local-command-stdout>' }
        }
      ])
    )
    expect(r.turnState).toBe('awaiting')
    expect(r.turnEndedAt).toBe(Date.parse(T1))
    // lastActivityAt reflects the real assistant message, not the /model echo.
    expect(r.lastActivityAt).toBe(Date.parse(T1))
  })

  it('stays awaiting when a finished turn is followed by ! bash command output', () => {
    const r = extractTurnState(
      jsonl([
        {
          type: 'assistant',
          isSidechain: false,
          timestamp: T1,
          message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'pushed' }] }
        },
        {
          type: 'user',
          isSidechain: false,
          timestamp: T2,
          message: { role: 'user', content: '<bash-input>git push</bash-input><bash-stdout>develop -> develop</bash-stdout>' }
        }
      ])
    )
    expect(r.turnState).toBe('awaiting')
  })

  it('stays awaiting when a finished turn is followed by a background task-notification', () => {
    const r = extractTurnState(
      jsonl([
        {
          type: 'assistant',
          isSidechain: false,
          timestamp: T1,
          message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'started a task' }] }
        },
        {
          type: 'user',
          isSidechain: false,
          timestamp: T2,
          message: { role: 'user', content: '<task-notification>\n<task-id>abc</task-id>\n</task-notification>' }
        }
      ])
    )
    expect(r.turnState).toBe('awaiting')
  })

  it('treats an interrupt sentinel as awaiting, aborting a dangling tool_use', () => {
    const r = extractTurnState(
      jsonl([
        {
          type: 'assistant',
          isSidechain: false,
          timestamp: T1,
          message: {
            role: 'assistant',
            stop_reason: 'tool_use',
            content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }]
          }
        },
        {
          type: 'user',
          isSidechain: false,
          timestamp: T2,
          message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] }
        }
      ])
    )
    expect(r.turnState).toBe('awaiting')
    expect(r.turnEndedAt).toBe(Date.parse(T2))
  })

  it('still in_progress for a real typed prompt after a finished turn', () => {
    const r = extractTurnState(
      jsonl([
        {
          type: 'assistant',
          isSidechain: false,
          timestamp: T1,
          message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] }
        },
        { type: 'user', isSidechain: false, timestamp: T2, message: { role: 'user', content: 'now do the next thing' } }
      ])
    )
    expect(r.turnState).toBe('in_progress')
    expect(r.lastActivityAt).toBe(Date.parse(T2))
  })

  it('a real prompt that merely mentions a wrapper tag mid-text is still in_progress', () => {
    // Anchored match: a tag must START the content to be noise; a prompt discussing one is real.
    const r = extractTurnState(
      jsonl([
        {
          type: 'user',
          isSidechain: false,
          timestamp: T1,
          message: { role: 'user', content: 'why does <local-command-stdout> show up in the transcript?' }
        }
      ])
    )
    expect(r.turnState).toBe('in_progress')
  })

  it('undefined when the only user line is a slash command (no real turn yet)', () => {
    const r = extractTurnState(
      jsonl([
        {
          type: 'user',
          isSidechain: false,
          timestamp: T1,
          message: { role: 'user', content: '<command-name>/help</command-name>' }
        }
      ])
    )
    expect(r.turnState).toBeUndefined()
  })

  // --- /compact summary must NOT read as in_progress (else the dot breathes forever) ---

  it('awaiting after a manual /compact leaves the session idle at the prompt', () => {
    // The `/compact` summary is a `user` line (isCompactSummary) whose free-text content would
    // otherwise classify as a real prompt → in_progress → breathing forever. It must be modeled
    // as a finished (ended) turn. The trailing caveat / command echo / stdout are noise.
    const r = extractTurnState(
      jsonl([
        {
          type: 'assistant',
          isSidechain: false,
          timestamp: T1,
          message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] }
        },
        {
          type: 'user',
          isSidechain: false,
          isCompactSummary: true,
          isVisibleInTranscriptOnly: true,
          timestamp: T2,
          message: {
            role: 'user',
            content: 'This session is being continued from a previous conversation that ran out of context.\n\nSummary:\n1. Primary Request and Intent: ...'
          }
        },
        {
          type: 'user',
          isMeta: true,
          isSidechain: false,
          timestamp: T2,
          message: { role: 'user', content: '<local-command-caveat>Caveat: DO NOT respond to these messages</local-command-caveat>' }
        },
        {
          type: 'user',
          isSidechain: false,
          timestamp: T2,
          message: { role: 'user', content: '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>' }
        },
        {
          type: 'user',
          isSidechain: false,
          timestamp: T2,
          message: { role: 'user', content: '<local-command-stdout>Compacted (ctrl+o to see full summary)</local-command-stdout>' }
        }
      ])
    )
    expect(r.turnState).toBe('awaiting')
    expect(r.turnEndedAt).toBe(Date.parse(T2))
    expect(r.lastActivityAt).toBe(Date.parse(T2))
  })

  it('flips back to in_progress when an auto-compact continuation assistant line follows the summary', () => {
    const T3 = '2026-06-01T17:01:00.000Z'
    const r = extractTurnState(
      jsonl([
        {
          type: 'assistant',
          isSidechain: false,
          timestamp: T1,
          message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] }
        },
        {
          type: 'user',
          isSidechain: false,
          isCompactSummary: true,
          timestamp: T2,
          message: { role: 'user', content: 'This session is being continued from a previous conversation that ran out of context.\n\nSummary:\n...' }
        },
        {
          // Streaming fragment of the auto-continuation — no stop_reason yet ⇒ still generating.
          type: 'assistant',
          isSidechain: false,
          timestamp: T3,
          message: { role: 'assistant', content: [{ type: 'text', text: 'Picking up where we left off' }] }
        }
      ])
    )
    expect(r.turnState).toBe('in_progress')
    expect(r.lastActivityAt).toBe(Date.parse(T3))
  })
})

describe('extractMeta — size / model / tokens / first-activity', () => {
  it('captures model, sums token usage by tier + context, sizes the file, stamps first activity', async () => {
    const fp = path.join(tmpDir, `${randomUUID()}.jsonl`)
    await writeFile(
      fp,
      jsonl([
        {
          type: 'user',
          uuid: 'u1',
          isSidechain: false,
          timestamp: '2026-06-12T10:00:00.000Z',
          cwd: CWD,
          message: { role: 'user', content: 'hello' }
        },
        {
          type: 'assistant',
          uuid: 'a1',
          isSidechain: false,
          timestamp: '2026-06-12T10:01:00.000Z',
          message: {
            role: 'assistant',
            model: 'claude-opus-4-8',
            content: [{ type: 'text', text: 'hi' }],
            usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 5 }
          }
        },
        {
          type: 'assistant',
          uuid: 'a2',
          isSidechain: false,
          timestamp: '2026-06-12T11:30:00.000Z',
          message: {
            role: 'assistant',
            model: 'claude-opus-4-8',
            content: [{ type: 'text', text: 'more' }],
            usage: { input_tokens: 2, cache_read_input_tokens: 2000, output_tokens: 8 }
          }
        }
      ])
    )
    const m = await extractMeta(fp)
    expect(m?.model).toBe('claude-opus-4-8')
    expect(m?.outputTokens).toBe(13) // 5 + 8
    expect(m?.inputTokens).toBe(3112) // (10+100+1000) + (2+0+2000)
    expect(m?.inputBaseTokens).toBe(12) // 10 + 2
    expect(m?.cacheWriteTokens).toBe(100) // 100 + 0
    expect(m?.cacheReadTokens).toBe(3000) // 1000 + 2000
    expect(m?.contextTokens).toBe(2002) // last main-chain turn: 2 + 0 + 2000
    expect(m?.sizeBytes).toBeGreaterThan(0)
    expect(m?.firstActivityAt).toBe(Date.parse('2026-06-12T10:00:00.000Z'))
  })

  it('dedups repeated usage by message id; sidechain turns count but do not set context', async () => {
    const fp = path.join(tmpDir, `${randomUUID()}.jsonl`)
    await writeFile(
      fp,
      jsonl([
        { type: 'user', uuid: 'u1', isSidechain: false, timestamp: '2026-06-12T10:00:00.000Z', cwd: CWD, message: { role: 'user', content: 'hi' } },
        // msg_A written across two lines (one per content block) — identical usage, must count ONCE.
        {
          type: 'assistant',
          uuid: 'a1',
          isSidechain: false,
          timestamp: '2026-06-12T10:01:00.000Z',
          message: {
            role: 'assistant',
            id: 'msg_A',
            model: 'claude-opus-4-8',
            content: [{ type: 'text', text: 'one' }],
            usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 5 }
          }
        },
        {
          type: 'assistant',
          uuid: 'a1b',
          isSidechain: false,
          timestamp: '2026-06-12T10:01:00.000Z',
          message: {
            role: 'assistant',
            id: 'msg_A',
            model: 'claude-opus-4-8',
            content: [{ type: 'tool_use', id: 't', name: 'X', input: {} }],
            usage: { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1000, output_tokens: 5 }
          }
        },
        // msg_B — the last MAIN-chain turn; defines context.
        {
          type: 'assistant',
          uuid: 'a2',
          isSidechain: false,
          timestamp: '2026-06-12T10:02:00.000Z',
          message: {
            role: 'assistant',
            id: 'msg_B',
            model: 'claude-opus-4-8',
            content: [{ type: 'text', text: 'two' }],
            usage: { input_tokens: 2, cache_read_input_tokens: 2000, output_tokens: 8 }
          }
        },
        // msg_S — a sub-agent (sidechain) turn: real cost (counts), but never the main context window.
        {
          type: 'assistant',
          uuid: 's1',
          isSidechain: true,
          timestamp: '2026-06-12T10:03:00.000Z',
          message: {
            role: 'assistant',
            id: 'msg_S',
            model: 'claude-opus-4-8',
            content: [{ type: 'text', text: 'sub' }],
            usage: { input_tokens: 7, cache_read_input_tokens: 70, output_tokens: 3 }
          }
        }
      ])
    )
    const m = await extractMeta(fp)
    expect(m?.outputTokens).toBe(16) // 5 (msg_A once) + 8 + 3
    expect(m?.inputBaseTokens).toBe(19) // 10 + 2 + 7
    expect(m?.cacheWriteTokens).toBe(100) // 100 (msg_A once) + 0 + 0
    expect(m?.cacheReadTokens).toBe(3070) // 1000 + 2000 + 70
    expect(m?.inputTokens).toBe(3189) // 19 + 100 + 3070
    expect(m?.contextTokens).toBe(2002) // msg_B (last main chain): 2 + 0 + 2000 — sidechain ignored
  })

  it('ignores the <synthetic> model and tolerates missing usage (zeros)', async () => {
    const fp = path.join(tmpDir, `${randomUUID()}.jsonl`)
    await writeFile(
      fp,
      jsonl([
        { type: 'user', uuid: 'u1', isSidechain: false, timestamp: '2026-06-12T10:00:00.000Z', cwd: CWD, message: { role: 'user', content: 'hi' } },
        {
          type: 'assistant',
          uuid: 'a1',
          isSidechain: false,
          timestamp: '2026-06-12T10:00:01.000Z',
          message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'x' }] }
        }
      ])
    )
    const m = await extractMeta(fp)
    expect(m?.model).toBeNull()
    expect(m?.outputTokens).toBe(0)
    expect(m?.inputTokens).toBe(0)
  })
})

describe('latestPermissionMode', () => {
  const modeRow = (permissionMode: unknown) => ({ type: 'permission-mode', permissionMode, sessionId: SESSION_ID })
  const userRow = (permissionMode?: unknown, extra: Record<string, unknown> = {}) => ({
    type: 'user',
    isSidechain: false,
    cwd: CWD,
    ...(permissionMode === undefined ? {} : { permissionMode }),
    message: { role: 'user', content: 'Continue' },
    ...extra
  })

  it('reads a mode recorded only on a user row', () => {
    expect(latestPermissionMode(jsonl([userRow('plan')]))).toBe('plan')
  })

  it('lets a later user row supersede an earlier mode row', () => {
    expect(latestPermissionMode(jsonl([modeRow('plan'), userRow('default')]))).toBe('default')
  })

  it('lets a later mode row supersede an earlier user row', () => {
    expect(latestPermissionMode(jsonl([userRow('default'), modeRow('plan')]))).toBe('plan')
  })

  it('ignores a mode on a row that is neither a mode row nor a user row', () => {
    const assistant = { type: 'assistant', permissionMode: 'default', message: { role: 'assistant', content: 'ok' } }
    expect(latestPermissionMode(jsonl([userRow('plan'), assistant]))).toBe('plan')
  })

  it('reads a last line with no trailing newline', () => {
    expect(latestPermissionMode(jsonl([userRow('default')]) + JSON.stringify(modeRow('plan')))).toBe('plan')
  })

  it('returns the latest mode as written, even one that maps to no resume flag', () => {
    expect(latestPermissionMode(jsonl([modeRow('default'), userRow('acceptEdits')]))).toBe('acceptEdits')
  })

  it('skips a mode that is empty or not a string', () => {
    expect(latestPermissionMode(jsonl([modeRow('plan'), modeRow(7), modeRow('')]))).toBe('plan')
  })

  it('returns null when no row records a mode', () => {
    expect(latestPermissionMode(jsonl([userRow(), { type: 'assistant', message: { role: 'assistant', content: 'ok' } }]))).toBeNull()
  })

  it.each([
    ['quoted in message text', userRow(undefined, { message: { role: 'user', content: 'set "permissionMode":"plan"' } })],
    ['nested below the top level', userRow(undefined, { toolUseResult: { permissionMode: 'plan' } })]
  ])('ignores a mode %s', (_where, row) => {
    expect(latestPermissionMode(jsonl([row]))).toBeNull()
  })

  it('ignores a mode on a sidechain user row', () => {
    const sidechain = userRow('acceptEdits', { isSidechain: true })
    expect(latestPermissionMode(jsonl([modeRow('plan'), sidechain]))).toBe('plan')
  })

  it('reads a transcript file, and resolves null for a missing one', async () => {
    const fp = path.join(tmpDir, `${randomUUID()}.jsonl`)
    // A row still being written ends the file mid-record; the last complete row still counts.
    await writeFile(fp, jsonl([userRow('default'), modeRow('plan')]) + '{"type":"permission-mode","permissionMode":"acc')
    expect(await readLatestPermissionMode(fp)).toBe('plan')
    expect(await readLatestPermissionMode(path.join(tmpDir, 'missing.jsonl'))).toBeNull()
  })
})

describe('resumePermissionMode', () => {
  const FG = '11111111-1111-4111-8111-111111111111'
  const BG = '22222222-2222-4222-8222-222222222222'
  // Adjacent rows in one group, so a lookup that ignores the id, or checks any row, gets one wrong.
  const groups = [
    { cwd: CWD, conversations: [{ sessionId: FG } as ConversationMeta, { sessionId: BG, sessionKind: 'bg' } as ConversationMeta] }
  ] as ConversationGroup[]

  it('reads the mode of a foreground session', async () => {
    const reads: number[] = []
    expect(await resumePermissionMode(groups, FG, async () => { reads.push(1); return 'plan' })).toBe('plan')
    expect(reads).toHaveLength(1)
  })

  it('passes no mode for a background session, without reading its transcript', async () => {
    const reads: number[] = []
    expect(await resumePermissionMode(groups, BG, async () => { reads.push(1); return 'plan' })).toBeNull()
    expect(reads).toHaveLength(0)
  })
})
