import { describe, expect, it } from 'vitest'
import {
  buildRenderItems,
  buildTranscript,
  callSummary,
  extendTranscript,
  codeModeCommand,
  liftPending,
  liveProgress,
  pendingLabel,
  runSummary,
  type RenderItem,
  type Section,
  type ToolRunItem,
  type TurnItem
} from '../src/renderer/lib/messageGroups'
import type { TranscriptMessage } from '../src/shared/types'

let counter = 0
function msg(over: Partial<TranscriptMessage> = {}): TranscriptMessage {
  return {
    uuid: over.uuid ?? `u${counter++}`,
    role: over.role ?? 'assistant',
    userKind: over.userKind,
    blocks: over.blocks ?? [],
    timestamp: over.timestamp ?? null,
    isSidechain: over.isSidechain ?? false
  }
}

const text = (t: string, over: Partial<TranscriptMessage> = {}): TranscriptMessage =>
  msg({ role: 'assistant', blocks: [{ kind: 'text', text: t }], ...over })
const human = (t = 'hi', over: Partial<TranscriptMessage> = {}): TranscriptMessage =>
  msg({ role: 'user', userKind: 'human', blocks: [{ kind: 'text', text: t }], ...over })
const call = (
  id: string,
  name = 'Edit',
  input: unknown = { x: 1 },
  over: Partial<TranscriptMessage> = {}
): TranscriptMessage => msg({ role: 'assistant', blocks: [{ kind: 'tool_use', id, name, input }], ...over })
const textCall = (t: string, id: string, name = 'Edit'): TranscriptMessage =>
  msg({
    role: 'assistant',
    blocks: [
      { kind: 'text', text: t },
      { kind: 'tool_use', id, name, input: {} }
    ]
  })
const result = (toolUseId: string, isError = false, over: Partial<TranscriptMessage> = {}): TranscriptMessage =>
  msg({
    role: 'user',
    userKind: 'tool_result',
    blocks: [{ kind: 'tool_result', toolUseId, text: 'out', isError }],
    ...over
  })
const interrupted = (): TranscriptMessage =>
  msg({
    role: 'user',
    userKind: 'interrupted',
    blocks: [{ kind: 'text', text: '[Request interrupted by user]' }]
  })

const kinds = (items: RenderItem[]): string[] => items.map((i) => i.kind)

describe('buildRenderItems', () => {
  it('renders assistant text as a Claude turn', () => {
    const items = buildRenderItems([text('hello')])
    expect(items).toHaveLength(1)
    const t = items[0] as TurnItem
    expect(t.kind).toBe('turn')
    expect(t.label).toBe('Claude')
    expect(t.isAssistant).toBe(true)
  })

  it('coalesces consecutive assistant text into one turn', () => {
    const items = buildRenderItems([text('a'), text('b')])
    expect(items).toHaveLength(1)
    expect((items[0] as TurnItem).messages).toHaveLength(2)
  })

  it('collapses a call + its result into one tool run (count 1, paired by id)', () => {
    const items = buildRenderItems([call('t1'), result('t1')])
    expect(kinds(items)).toEqual(['toolrun'])
    const run = items[0] as ToolRunItem
    expect(run.count).toBe(1)
    expect(run.pairs).toHaveLength(1)
    expect(run.pairs[0].call?.id).toBe('t1')
    expect(run.pairs[0].result?.text).toBe('out')
  })

  it('coalesces consecutive call/result pairs across turns into ONE run', () => {
    const items = buildRenderItems([
      call('t1'),
      result('t1'),
      call('t2'),
      result('t2'),
      call('t3'),
      result('t3')
    ])
    expect(kinds(items)).toEqual(['toolrun'])
    const run = items[0] as ToolRunItem
    expect(run.count).toBe(3)
    expect(run.pairs.map((p) => [p.call?.id, p.result != null])).toEqual([
      ['t1', true],
      ['t2', true],
      ['t3', true]
    ])
  })

  it('splits narration text out of a tool-calling message into a preceding turn', () => {
    const items = buildRenderItems([
      textCall('Now applying the edits.', 't1'),
      result('t1'),
      call('t2'),
      result('t2')
    ])
    expect(kinds(items)).toEqual(['turn', 'toolrun'])
    expect((items[0] as TurnItem).label).toBe('Claude')
    expect((items[1] as ToolRunItem).count).toBe(2)
  })

  it('narration between tool activity breaks a run in two', () => {
    const items = buildRenderItems([call('t1'), result('t1'), text('verifying'), call('t2'), result('t2')])
    expect(kinds(items)).toEqual(['toolrun', 'turn', 'toolrun'])
    expect((items[0] as ToolRunItem).count).toBe(1)
    expect((items[2] as ToolRunItem).count).toBe(1)
  })

  it('a human turn breaks a run', () => {
    const items = buildRenderItems([call('t1'), result('t1'), human('next'), call('t2'), result('t2')])
    expect(kinds(items)).toEqual(['toolrun', 'turn', 'toolrun'])
    expect((items[1] as TurnItem).label).toBe('You')
  })

  it('an interrupt is its own item and flushes the run', () => {
    const items = buildRenderItems([call('t1'), result('t1'), interrupted()])
    expect(kinds(items)).toEqual(['toolrun', 'interrupt'])
  })

  it('never merges sidechain tool activity with main-chain', () => {
    const items = buildRenderItems([
      call('t1'),
      result('t1'),
      call('t2', 'Read', {}, { isSidechain: true }),
      result('t2', false, { isSidechain: true })
    ])
    expect(kinds(items)).toEqual(['toolrun', 'toolrun'])
    expect((items[0] as ToolRunItem).isSidechain).toBe(false)
    expect((items[1] as ToolRunItem).isSidechain).toBe(true)
  })

  it('leaves a pending call (no result) with a null result and still counts it', () => {
    const items = buildRenderItems([call('t1')])
    const run = items[0] as ToolRunItem
    expect(run.count).toBe(1)
    expect(run.pairs[0].result).toBeNull()
  })

  it('pairs parallel calls to batched results by id', () => {
    const twoCalls = msg({
      role: 'assistant',
      blocks: [
        { kind: 'tool_use', id: 'a', name: 'Read', input: {} },
        { kind: 'tool_use', id: 'b', name: 'Edit', input: {} }
      ]
    })
    const twoResults = msg({
      role: 'user',
      userKind: 'tool_result',
      blocks: [
        { kind: 'tool_result', toolUseId: 'b', text: 'B', isError: false },
        { kind: 'tool_result', toolUseId: 'a', text: 'A', isError: false }
      ]
    })
    const items = buildRenderItems([twoCalls, twoResults])
    const run = items[0] as ToolRunItem
    expect(run.count).toBe(2)
    expect(run.pairs.map((p) => [p.call?.id, p.result?.text])).toEqual([
      ['a', 'A'],
      ['b', 'B']
    ])
  })

  it('uses the Codex assistant label for the agent turn', () => {
    const items = buildRenderItems([text('hi')], 'codex')
    expect((items[0] as TurnItem).label).toBe('Codex')
  })
})

describe('buildTranscript (sections)', () => {
  it('collapses repeated agent beats + runs under one section header', () => {
    const items = buildTranscript([
      textCall('On it.', 't1'),
      result('t1'),
      textCall('Next.', 't2'),
      result('t2'),
      textCall('Done.', 't3'),
      result('t3')
    ])
    expect(items).toHaveLength(1)
    const s = items[0] as Section
    expect(s.kind).toBe('section')
    expect(s.label).toBe('Claude')
    expect(s.agent).toBe('claude')
    expect(s.items.map((i) => i.kind)).toEqual([
      'turn',
      'toolrun',
      'turn',
      'toolrun',
      'turn',
      'toolrun'
    ])
  })

  it('separates a You section from the following agent section', () => {
    const items = buildTranscript([human('hi'), text('hello'), call('t1'), result('t1')])
    expect(items.map((i) => (i.kind === 'section' ? i.label : i.kind))).toEqual(['You', 'Claude'])
    expect((items[1] as Section).items.map((i) => i.kind)).toEqual(['turn', 'toolrun'])
  })

  it('labels an agent section that begins with a tool run', () => {
    const items = buildTranscript([call('t1'), result('t1')])
    const s = items[0] as Section
    expect(s.label).toBe('Claude')
    expect(s.isAssistant).toBe(true)
    expect(s.items[0].kind).toBe('toolrun')
  })

  it('keeps an interrupt standalone between sections', () => {
    const items = buildTranscript([text('a'), interrupted(), text('b')])
    expect(items.map((i) => i.kind)).toEqual(['section', 'interrupt', 'section'])
  })

  it('never merges a sidechain section with the main-chain section', () => {
    const items = buildTranscript([
      call('t1'),
      result('t1'),
      call('t2', 'Read', {}, { isSidechain: true }),
      result('t2', false, { isSidechain: true })
    ])
    expect(items).toHaveLength(2)
    expect((items[0] as Section).isSidechain).toBe(false)
    expect((items[1] as Section).isSidechain).toBe(true)
  })

  it('uses the Codex label for the section', () => {
    const items = buildTranscript([text('hi'), call('t1'), result('t1')], 'codex')
    expect((items[0] as Section).label).toBe('Codex')
    expect((items[0] as Section).agent).toBe('codex')
  })
})

describe('extendTranscript', () => {
  // Empty uuids and call ids, so every fallback key (`turn<n>`, `int<n>`, `run<n>`) is in play.
  const blank = { uuid: '' }
  const conversation = (): TranscriptMessage[] => [
    human('go', blank),
    text('Looking.', blank),
    text('More.', blank),
    call('', 'Read', {}, blank),
    result('', false, blank),
    // Prose that the next message's narration joins, so the turn spans a message split with a run.
    text('Then.', blank),
    msg({ ...blank, role: 'assistant', blocks: [{ kind: 'text', text: 'Now edit.' }, { kind: 'tool_use', id: '', name: 'Edit', input: {} }] }),
    result('', false, blank),
    call('c1', 'Grep', {}, { ...blank, isSidechain: true }),
    result('c1', false, { ...blank, isSidechain: true }),
    interrupted(),
    human('again', blank),
    call('', 'Bash', {}, blank),
    text('Done.', blank),
    call('', 'Read', {}, blank),
    call('', 'Edit', {}, blank)
  ]

  it('matches a full build at every split point, for both agents', () => {
    for (const agent of ['claude', 'codex'] as const) {
      const all = conversation()
      for (let k = 1; k < all.length; k += 1) {
        const held = all.slice(0, k)
        const prev = extendTranscript(null, held, agent)
        const next = extendTranscript(prev, held.concat(all.slice(k)), agent)
        expect(next.items, `split ${k}`).toEqual(buildTranscript(all, agent))
        expect(next.renderItems, `split ${k}`).toEqual(buildRenderItems(all, agent))
        // The earlier build is left as it was.
        expect(prev.items, `split ${k}`).toEqual(buildTranscript(held, agent))
      }
    }
  })

  it('matches a full build when extended one message at a time', () => {
    const all = conversation()
    let build = extendTranscript(null, [], 'claude')
    let held: TranscriptMessage[] = []
    for (const m of all) {
      held = held.concat([m])
      build = extendTranscript(build, held, 'claude')
      expect(build.items).toEqual(buildTranscript(held, 'claude'))
    }
  })

  it('keeps every entry but the last as the same object', () => {
    const all = conversation()
    for (let k = 1; k < all.length; k += 1) {
      const held = all.slice(0, k)
      const prev = extendTranscript(null, held)
      const next = extendTranscript(prev, held.concat(all.slice(k)))
      for (let i = 0; i < prev.items.length - 1; i += 1) expect(next.items[i], `split ${k} entry ${i}`).toBe(prev.items[i])
    }
  })

  it('folds a new message into the last turn when it continues it', () => {
    const held = [human('go'), text('one')]
    const prev = extendTranscript(null, held)
    const next = extendTranscript(prev, held.concat([text('two')]))
    const last = next.items[next.items.length - 1] as Section
    expect((last.items[0] as TurnItem).messages.map((m) => m.blocks)).toEqual([
      [{ kind: 'text', text: 'one' }],
      [{ kind: 'text', text: 'two' }]
    ])
    expect(next.items[0]).toBe(prev.items[0])
  })

  it('builds whole from a list that does not extend the held one', () => {
    const prev = extendTranscript(null, [human('first'), text('x')])
    const other = [human('second'), text('x'), text('y')]
    const next = extendTranscript(prev, other)
    expect(next.items).toEqual(buildTranscript(other))
  })

  it('returns the held build for the same list', () => {
    const held = conversation()
    const prev = extendTranscript(null, held)
    expect(extendTranscript(prev, held)).toBe(prev)
  })
})

describe('liftPending', () => {
  const runOf = (items: ReturnType<typeof buildTranscript>): ToolRunItem => {
    const section = items[items.length - 1] as Section
    return section.items[section.items.length - 1] as ToolRunItem
  }
  const threeCalls = (): ReturnType<typeof buildTranscript> =>
    buildTranscript([human('go'), call('A'), call('B'), call('C'), result('C')])

  it('lifts the newest pending call out of the final run', () => {
    const items = threeCalls()
    const lifted = runOf(liftPending(items, 'working'))
    expect(lifted.pending?.key).toBe('B')
    expect(lifted.pairs.map((p) => p.key)).toEqual(['A', 'C'])
    expect(lifted.count).toBe(2)
    // The input is left as it was.
    expect(runOf(items).pairs.map((p) => p.key)).toEqual(['A', 'B', 'C'])
    expect(runOf(items).pending).toBeUndefined()
  })

  it('lifts while the session is asking too', () => {
    expect(runOf(liftPending(threeCalls(), 'asking')).pending?.key).toBe('B')
  })

  it('says the lifted call is waiting on the user while asking, and running while working', () => {
    expect(pendingLabel('asking')).toBe('Waiting for you')
    expect(pendingLabel('working')).toBe('Running…')
    expect(runOf(liftPending(threeCalls(), 'asking')).pendingLabel).toBe('Waiting for you')
    expect(runOf(liftPending(threeCalls(), 'working')).pendingLabel).toBe('Running…')
  })

  it('lifts nothing unless the session is working or asking', () => {
    const items = threeCalls()
    expect(liftPending(items, 'quiet')).toBe(items)
    expect(liftPending(items, 'awaiting')).toBe(items)
    expect(liftPending(items, null)).toBe(items)
  })

  it('lifts nothing from a sidechain run', () => {
    const items = buildTranscript([human('go'), call('A', 'Edit', {}, { isSidechain: true })])
    expect(liftPending(items, 'working')).toBe(items)
  })

  it('lifts nothing when prose follows the run', () => {
    const items = buildTranscript([human('go'), call('A'), text('Waiting.')])
    expect(liftPending(items, 'working')).toBe(items)
  })

  it('lifts nothing when an interrupt ends the transcript, though the dot still says working', () => {
    const items = buildTranscript([human('go'), call('A'), interrupted()])
    expect(liftPending(items, 'working')).toBe(items)
  })

  it('lifts nothing when every call has its result', () => {
    const items = buildTranscript([human('go'), call('A'), result('A')])
    expect(liftPending(items, 'working')).toBe(items)
  })

  it('never lifts a call that finished with no result record, but lifts an older one still running', () => {
    const search = msg({ blocks: [{ kind: 'tool_use', id: 'W', name: 'web_search', input: {}, done: true }] })
    expect(runOf(liftPending(buildTranscript([human('go'), call('A'), search]), 'working')).pending?.key).toBe('A')
    const alone = buildTranscript([human('go'), search])
    expect(liftPending(alone, 'working')).toBe(alone)
  })
})

describe('runSummary', () => {
  const runOf = (items: ReturnType<typeof buildTranscript>): ToolRunItem => {
    const section = items[items.length - 1] as Section
    return section.items[section.items.length - 1] as ToolRunItem
  }
  // Two finished calls, then a Bash call in flight whose input lists `description` before `command`.
  const busy = (): ReturnType<typeof buildTranscript> =>
    buildTranscript([
      human('go'),
      call('A', 'Read', { file_path: '/a' }),
      result('A'),
      call('B', 'Edit'),
      result('B'),
      call('C', 'Bash', { description: 'List files', command: 'ls   -la\n  src' })
    ])

  it('puts the call in flight after the finished count', () => {
    expect(runSummary(runOf(liftPending(busy(), 'working')))).toEqual({
      count: 2,
      live: { name: 'Bash', detail: 'ls -la src' },
      status: 'Running…',
      canOpen: true
    })
  })

  it('says the call in flight is waiting on the user while asking', () => {
    expect(runSummary(runOf(liftPending(busy(), 'asking'))).status).toBe('Waiting for you')
  })

  it("shows only the call in flight before a run's first call finishes, with nothing to open", () => {
    const items = buildTranscript([human('go'), call('A', 'exec', { command: 'ls' })])
    expect(runSummary(runOf(liftPending(items, 'working')))).toEqual({
      count: null,
      live: { name: 'exec', detail: 'ls' },
      status: 'Running…',
      canOpen: false
    })
  })

  it('turns the first call into the count once its result lands', () => {
    const items = buildTranscript([human('go'), call('A', 'exec', { command: 'ls' }), result('A')])
    expect(runSummary(runOf(liftPending(items, 'working')))).toEqual({ count: 1, live: null, status: null, canOpen: true })
  })

  it('counts a call left without a result once the session stops, as the run shows it (Esc)', () => {
    const items = buildTranscript([human('go'), call('A', 'exec', { command: 'ls' })])
    expect(runSummary(runOf(liftPending(items, 'quiet')))).toEqual({ count: 1, live: null, status: null, canOpen: true })
  })

  it('stays openable when the call in flight shares its run with an orphan result', () => {
    const items = buildTranscript([human('go'), result('gone'), call('A', 'exec', { command: 'ls' })])
    const summary = runSummary(runOf(liftPending(items, 'working')))
    expect(summary.count).toBeNull()
    expect(summary.live?.name).toBe('exec')
    expect(summary.canOpen).toBe(true)
  })
})

describe('callSummary', () => {
  it('prefers a telling field over key order', () => {
    expect(callSummary({ description: 'Read it', file_path: '/x/y', command: 'cat y' })).toBe('cat y')
    expect(callSummary({ description: 'Read it', file_path: '/x/y' })).toBe('/x/y')
  })

  it('falls back to the first string field, and reads a string input as is', () => {
    expect(callSummary({ n: 3, pattern: 'foo', path: 'src' })).toBe('foo')
    expect(callSummary('apply patch')).toBe('apply patch')
  })

  it('folds whitespace onto one line and caps the length', () => {
    expect(callSummary({ command: '  a\n\tb   c ' })).toBe('a b c')
    expect(callSummary({ command: 'x'.repeat(250) })).toHaveLength(200)
  })

  it('reads the first question an ask-the-user call puts, ahead of any other field', () => {
    const ask = { mode: 'single', questions: [{ question: ' ' }, { header: 'Branch', question: 'Which branch?' }] }
    expect(callSummary(ask)).toBe('Which branch?')
    expect(callSummary({ mode: 'single', questions: [{ question: '' }] })).toBe('single')
    // Tool input is whatever the agent wrote; items that are not questions are passed over.
    expect(callSummary({ questions: [null, 'plain text', { question: 7 }, { question: 'Which branch?' }] })).toBe('Which branch?')
  })

  it('says nothing for an input without a string', () => {
    expect(callSummary({ n: 1 })).toBe('')
    expect(callSummary(null)).toBe('')
  })
})

describe('liveProgress', () => {
  const lastRun = (items: ReturnType<typeof buildTranscript>): ToolRunItem | undefined => {
    const section = items[items.length - 1]
    const last = section?.kind === 'section' ? section.items[section.items.length - 1] : undefined
    return last?.kind === 'toolrun' ? last : undefined
  }

  it('puts the status on the run between calls, with no line after it', () => {
    const items = buildTranscript([human('go'), call('A'), result('A')])
    const progress = liveProgress(items, 'working', 'tool')
    expect(progress.tail).toBeNull()
    expect(runSummary(lastRun(progress.items)!)).toEqual({ count: 1, live: null, status: 'Working…', canOpen: true })
    // The input is left as it was.
    expect(lastRun(items)!.idleLabel).toBeUndefined()
  })

  it('says Thinking between calls when the newest line is thinking, and Waiting for you while asking', () => {
    const items = buildTranscript([human('go'), call('A'), result('A')])
    expect(runSummary(lastRun(liveProgress(items, 'working', 'thinking').items)!).status).toBe('Thinking…')
    const asking = liveProgress(items, 'asking', 'thinking')
    expect(runSummary(lastRun(asking.items)!).status).toBe('Waiting for you')
    expect(asking.tail).toBeNull()
  })

  it('carries the call in flight on the run while one runs', () => {
    const progress = liveProgress(buildTranscript([human('go'), call('A'), result('A'), call('B', 'Bash', { command: 'ls' })]), 'working', 'tool')
    expect(progress.tail).toBeNull()
    expect(runSummary(lastRun(progress.items)!)).toEqual({
      count: 1,
      live: { name: 'Bash', detail: 'ls' },
      status: 'Running…',
      canOpen: true
    })
  })

  it('keeps the same lines below a live run as a call starts, finishes and the next starts', () => {
    const steps = [
      [human('go'), call('A')],
      [human('go'), call('A'), result('A')],
      [human('go'), call('A'), result('A'), call('B')]
    ]
    for (const messages of steps) {
      const progress = liveProgress(buildTranscript(messages), 'working', 'tool')
      expect(progress.tail).toBeNull()
      expect(runSummary(lastRun(progress.items)!).status).not.toBeNull()
    }
  })

  it('ends the list with the working line when the transcript ends in prose or has nothing yet', () => {
    const prose = buildTranscript([human('go'), call('A'), result('A'), text('Done.')])
    expect(liveProgress(prose, 'working', 'thinking')).toEqual({ items: prose, tail: 'Thinking…' })
    expect(liveProgress(prose, 'working', 'text')).toEqual({ items: prose, tail: 'Working…' })
    // Asking with nothing on a run: no line, as before.
    expect(liveProgress(prose, 'asking', 'text')).toEqual({ items: prose, tail: null })
    const empty = buildTranscript([human('go')])
    expect(liveProgress(empty, 'working', undefined)).toEqual({ items: empty, tail: 'Working…' })
  })

  it('leaves a sidechain run and an interrupt alone, ending the list with the working line', () => {
    const side = buildTranscript([human('go'), call('A', 'Edit', {}, { isSidechain: true }), result('A', false, { isSidechain: true })])
    expect(liveProgress(side, 'working', 'tool')).toEqual({ items: side, tail: 'Working…' })
    const interrupted_ = buildTranscript([human('go'), call('A'), result('A'), interrupted()])
    expect(liveProgress(interrupted_, 'working', 'tool')).toEqual({ items: interrupted_, tail: 'Working…' })
  })

  it('shows nothing once the session is neither working nor asking', () => {
    const items = buildTranscript([human('go'), call('A'), result('A')])
    expect(liveProgress(items, 'quiet', 'tool')).toEqual({ items, tail: null })
    expect(liveProgress(items, null, 'tool')).toEqual({ items, tail: null })
  })
})

describe('codeModeCommand', () => {
  it('reads the command out of the code-mode wrapper, in each quoting', () => {
    expect(codeModeCommand('text(await tools.exec_command({cmd:"ls -la"}))')).toBe('ls -la')
    expect(codeModeCommand('const r = await tools.exec_command({cmd:`git status --short`});\ntext(r)')).toBe('git status --short')
    expect(codeModeCommand("text(await tools.exec_command({ 'cmd': 'pwd' }))")).toBe('pwd')
    expect(codeModeCommand('text(await tools.shell({"cmd": "echo hi"}))')).toBe('echo hi')
  })

  it('finds the key after other arguments, and keeps dots that are part of the command', () => {
    expect(codeModeCommand('text(await tools.exec_command({workdir:w, cmd:"npm test"}))')).toBe('npm test')
    expect(codeModeCommand('text(await tools.exec_command({cmd:"go test ./..."}))')).toBe('go test ./...')
  })

  it('reads only a source whose tool calls are all shell calls', () => {
    // Another tool runs too: the command alone would misdescribe the call, so the source shows.
    expect(codeModeCommand('await tools.view({cmd:"no"}); text(await tools.exec_command({cmd:"yes"}))')).toBeUndefined()
    // Sample code quoted inside a call that edits a file.
    const patch = 'text(await tools.apply_patch("+ text(await tools.exec_command({cmd:\\"npm test\\"}))"))'
    expect(codeModeCommand(patch)).toBeUndefined()
    // A comment among the call's properties.
    expect(codeModeCommand('text(await tools.exec_command({ /* was {cmd:"npm test"} */ cmd:"pwd"}))')).toBeUndefined()
    // Two top-level cmd keys: which one the call received is for an evaluator to say.
    expect(codeModeCommand('text(await tools.exec_command({cmd:"a", cmd:"b"}))')).toBeUndefined()
    // A spread after or before the literal can override it.
    expect(codeModeCommand('text(await tools.exec_command({cmd:"pwd", ...load("args")}))')).toBeUndefined()
    expect(codeModeCommand('text(await tools.exec_command({...load("args"), cmd:"pwd"}))')).toBeUndefined()
    // An escape that would need decoding to show what ran.
    expect(codeModeCommand('text(await tools.exec_command({cmd:"ls caf\\u00e9.txt"}))')).toBeUndefined()
  })

  it('reads the top-level cmd, past a nested one', () => {
    expect(codeModeCommand('text(await tools.exec_command({opts:{cmd:"npm test"}, cmd:"pwd"}))')).toBe('pwd')
  })

  it('reads a call wrapped in member access', () => {
    expect(codeModeCommand('text((await tools.exec_command({cmd:"npm run lint"})).output)')).toBe('npm run lint')
  })

  it('reads several shell calls as the first plus how many more, in source order', () => {
    const parallel = 'const r = await Promise.allSettled([\n  tools.exec_command({cmd:"npm run typecheck"}),\n  tools.exec_command({cmd:"npm test"}),\n  tools.exec_command({cmd:"npm run build"})\n])\ntext(r)'
    expect(codeModeCommand(parallel)).toBe('npm run typecheck (+2 more)')
    expect(codeModeCommand('text(await tools.exec_command({cmd:"a"}));\ntext(await tools.exec_command({cmd:"b"}))')).toBe('a (+1 more)')
  })

  it('takes only a quoted value, and only calls on the tools object itself', () => {
    // A name whose first and last letters match would read as a quoted string if quotes were not required.
    expect(codeModeCommand('text(await tools.exec_command({cmd: cmdc}))')).toBeUndefined()
    expect(codeModeCommand('text(await other.tools.exec_command({cmd:"x"}))')).toBeUndefined()
  })

  it('falls back when any one of several calls cannot be read', () => {
    expect(codeModeCommand('await tools.exec_command({cmd:"a"});\nawait tools.exec_command({cmd: next})')).toBeUndefined()
    expect(codeModeCommand('await tools.exec_command({cmd:"a"});\nawait tools.exec_command({cmd:"b", ...more})')).toBeUndefined()
  })

  it('counts calls in code, not in strings, and does count a call inside a template interpolation', () => {
    expect(codeModeCommand('const note = "tools.exec_command({cmd:\\"x\\"})"\ntext(await tools.exec_command({cmd:"pwd"}))')).toBe('pwd')
    expect(codeModeCommand('text(`${(await tools.exec_command({cmd:"date"})).output}`)')).toBe('date')
    expect(codeModeCommand('text(`${(await tools.exec_command({cmd:"date"})).output} ${(await tools.exec_command({cmd:"pwd"})).output}`)')).toBe('date (+1 more)')
  })

  it('decodes escapes without evaluating anything', () => {
    expect(codeModeCommand('text(await tools.exec_command({cmd:"echo \\"a b\\" \\\\ done"}))')).toBe('echo "a b" \\ done')
    expect(codeModeCommand('text(await tools.exec_command({cmd:"a\\nb"}))')).toBe('a b')
  })

  it('takes nothing it cannot read off as written', () => {
    expect(codeModeCommand('text(await tools.exec_command({cmd:`ls ${dir}`}))')).toBeUndefined()
    expect(codeModeCommand('text(await tools.exec_command({command:"ls"}))')).toBeUndefined()
    expect(codeModeCommand('text(await tools.exec_command({cmd:"ls')).toBeUndefined()
    expect(codeModeCommand('text(await tools.exec_command({cmd:""}))')).toBeUndefined()
    expect(codeModeCommand('text(await tools.exec_command({cmd:cmds[0]}))')).toBeUndefined()
    expect(codeModeCommand('*** Begin Patch\n*** Update File: a.txt')).toBeUndefined()
  })

  it('never shows a command that did not run', () => {
    // A literal that is only part of the value.
    expect(codeModeCommand('text(await tools.exec_command({cmd:"ls " + dir}))')).toBeUndefined()
    // A commented-out call above the one that runs: only the one that runs is read.
    expect(codeModeCommand('// tools.exec_command({cmd:"ls"})\ntext(await tools.exec_command({cmd:"pwd"}))')).toBe('pwd')
    expect(codeModeCommand('/* tools.exec_command({cmd:"ls"}) */ text(await tools.exec_command({cmd:"pwd"}))')).toBe('pwd')
  })

  it('is what an exec call summarizes to, and only an exec call', () => {
    const source = 'text(await tools.exec_command({cmd:"ls -la"}))'
    expect(callSummary(source, 'exec')).toBe('ls -la')
    expect(callSummary(source, 'apply_patch')).toBe(source)
    expect(callSummary('text(await tools.exec_command({cmd:cmds[0]}))', 'exec')).toBe('text(await tools.exec_command({cmd:cmds[0]}))')
  })
})
