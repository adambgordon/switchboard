import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ownsClaudeNotification } from '../src/main/pty/claudeNotificationOwner'

const shell = 41
const job = 83
const session = '26164bf7-021b-486d-86a9-f23e57100751'
let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'session-owner-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

function fields(command: string, groups = '41 83', jobFields = '41 83 83') {
  return vi.fn(async (pid: number, format: string) => {
    if (pid === shell && format === 'pgid=,tpgid=') return groups
    if (pid === job && format === 'ppid=,pgid=,tpgid=,command=') return jobFields + ' ' + command
    throw new Error('Unexpected process query')
  })
}

async function registry(over: Record<string, unknown> = {}) {
  await writeFile(join(root, job + '.json'), JSON.stringify({ kind: 'interactive', pid: job, sessionId: session, ...over }))
}

describe('ownsClaudeNotification', () => {
  it('accepts the interactive registry for the live foreground job even when its command line omits the session', async () => {
    await registry()
    await expect(ownsClaudeNotification(shell, session, root, fields('claude'))).resolves.toBe(true)
  })

  it('rejects a shell back at its prompt even when the registry still identifies the old job', async () => {
    await registry()
    const ps = fields('claude', '41 41')
    await expect(ownsClaudeNotification(shell, session, root, ps)).resolves.toBe(false)
    expect(ps).toHaveBeenCalledTimes(1)
  })

  it.each(['99 83 83', '41 55 83', '41 83 55'])('rejects a foreground group that moved before its identity was read (%s)', async jobFields => {
    await registry()
    await expect(ownsClaudeNotification(shell, session, root, fields('claude', '41 83', jobFields))).resolves.toBe(false)
  })

  it.each([{ kind: 'worker' }, { pid: shell }, { sessionId: 'other' }])('rejects a contradictory registry even when launch arguments match', async over => {
    await registry(over)
    await expect(ownsClaudeNotification(shell, session, root, fields('claude --resume ' + session))).resolves.toBe(false)
  })

  it('rejects a partially written registry even when the legacy launch arguments match', async () => {
    await writeFile(join(root, job + '.json'), '{"kind":"interactive",')
    await expect(ownsClaudeNotification(shell, session, root, fields('claude --resume ' + session))).resolves.toBe(false)
  })

  it.each(['claude --resume', '/opt/bin/claude --session-id', 'node /opt/lib/@anthropic-ai/claude-code/cli.js --resume'])(
    'supports clients without a session registry (%s)', async command => {
      await expect(ownsClaudeNotification(shell, session, root, fields(command + ' ' + session))).resolves.toBe(true)
    })

  it.each(['echo claude --resume ' + session, 'node /tmp/another.js --resume ' + session,
    'claude --resume different', 'claude --resume ' + session + ' --print', 'claude'])(
    'declines a job with no session registry and no matching launch (%s)', async command => {
      await expect(ownsClaudeNotification(shell, session, root, fields(command))).resolves.toBe(false)
    })
})
