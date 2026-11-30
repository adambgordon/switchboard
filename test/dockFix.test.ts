import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installLayout, type UpdateState } from '../src/main/install-core'

// runDockFixOnce is glue over the Dock's preferences: the commands it runs are what this suite records.
// What must hold is that a test switch never reaches the real Dock, which no pure helper can show.
const APP_ID = 'dev.example.app'
const CLONE = '/Users/example/src/switchboard'
const DIST_URL = 'file:///Users/example/src/switchboard/dist/mac-arm64/Switchboard.app/'

const h = vi.hoisted(() => ({
  commands: [] as string[][],
  copies: [] as string[][],
  logged: [] as string[],
  state: {} as Record<string, unknown>,
  written: [] as Record<string, unknown>[],
  files: new Set<string>(),
  stateWritable: true,
  installed: true,
  emptyDock: false,
  dock: null as Record<string, string> | null
}))

vi.mock('electron', () => ({ app: { getPath: () => '/fake/userData' } }))
vi.mock('../src/main/selfInstall', () => ({
  installContext: () => ({
    installed: h.installed,
    layout: installLayout('/Applications', 'Switchboard'),
    info: { schema: 1, sha: 'a'.repeat(40), version: '1.0.0', appId: APP_ID, productName: 'Switchboard', cloneRoot: CLONE }
  })
}))
vi.mock('../src/main/install-fs', () => ({
  readState: () => h.state,
  writeState: (_l: unknown, s: Record<string, unknown>) => {
    if (!h.stateWritable) throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
    h.written.push(s)
  }
}))
vi.mock('node:fs/promises', () => ({
  copyFile: async (from: string, to: string) => void h.copies.push([from, to]),
  appendFile: async (_path: string, text: string) => void h.logged.push(text),
  writeFile: async (path: string) => void h.files.add(path),
  access: async (path: string) => {
    if (!h.files.has(path)) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
  }
}))
vi.mock('node:child_process', () => ({
  execFile: (cmd: string, args: string[], cb: (e: Error | null, out?: { stdout: string; stderr: string }) => void) => {
    h.commands.push([cmd, ...args])
    // By default, one pinned tile that opens the clone's dist/ build, and no recent apps.
    const values: Record<string, string> = h.dock ?? {
      'persistent-apps': '1',
      'persistent-apps.0.tile-data.bundle-identifier': APP_ID,
      'persistent-apps.0.tile-data.file-data._CFURLString': DIST_URL,
      'recent-apps': '0'
    }
    const key = cmd === '/usr/bin/plutil' && args[0] === '-extract' && !h.emptyDock ? args[1] : null
    cb(null, { stdout: key !== null ? `${values[key] ?? ''}\n` : '', stderr: '' })
  }
}))

const { runDockFixOnce } = await import('../src/main/dockFix')

const ran = (cmd: string, first?: string): boolean =>
  h.commands.some((c) => c[0] === cmd && (first === undefined || c[1] === first))

beforeEach(() => {
  h.commands.length = 0
  h.copies.length = 0
  h.logged.length = 0
  h.written.length = 0
  h.state = {}
  h.files.clear()
  h.stateWritable = true
  h.installed = true
  h.emptyDock = false
  h.dock = null
})
afterEach(() => vi.unstubAllEnvs())

describe('runDockFixOnce', () => {
  it('a live run repoints the tile, imports it into the Dock, and records the fix as done', async () => {
    // Another app's pin comes first, so the app's tile is not at index 0.
    h.dock = {
      'persistent-apps': '2',
      'persistent-apps.0.tile-data.bundle-identifier': 'com.example.other',
      'persistent-apps.0.tile-data.file-data._CFURLString': 'file:///Applications/Other.app/',
      'persistent-apps.1.tile-data.bundle-identifier': APP_ID,
      'persistent-apps.1.tile-data.file-data._CFURLString': DIST_URL,
      'recent-apps': '0'
    }
    await runDockFixOnce()
    const backup = h.commands.find((c) => c[0] === '/usr/bin/defaults' && c[1] === 'export')?.[3]
    const imported = h.commands.find((c) => c[0] === '/usr/bin/defaults' && c[1] === 'import')?.[3]
    expect(imported).toBeDefined()
    expect(imported).not.toBe(backup)
    const replaced = h.commands.filter((c) => c[0] === '/usr/bin/plutil' && c[1] === '-replace').map((c) => c.slice(2))
    expect(replaced).toEqual([
      ['persistent-apps.1.tile-data.file-data._CFURLString', '-string', 'file:///Applications/Switchboard.app/', imported],
      ['persistent-apps.1.tile-data.file-data._CFURLStringType', '-integer', '15', imported]
    ])
    const removed = h.commands.filter((c) => c[0] === '/usr/bin/plutil' && c[1] === '-remove').map((c) => c.slice(2))
    expect(removed).toEqual([['persistent-apps.1.tile-data.book', imported]])
    expect(ran('/usr/bin/killall')).toBe(true)
    // The edits start from a copy of the backup, and the restore line imports the untouched backup.
    expect(h.copies).toEqual([[backup, imported]])
    expect(h.logged).toHaveLength(1)
    expect(h.logged[0]).toContain(`defaults import com.apple.dock "${backup}" && killall Dock`)
    expect(h.written).toEqual([{ dockDone: true } satisfies UpdateState])
  })

  it('removes the duplicate recent entry by its own index, never the pin that shares it', async () => {
    h.dock = {
      'persistent-apps': '2',
      'persistent-apps.0.tile-data.bundle-identifier': APP_ID,
      'persistent-apps.0.tile-data.file-data._CFURLString': DIST_URL,
      'persistent-apps.1.tile-data.bundle-identifier': 'com.example.other',
      'persistent-apps.1.tile-data.file-data._CFURLString': 'file:///Applications/Other.app/',
      'recent-apps': '2',
      'recent-apps.0.tile-data.bundle-identifier': 'com.example.other',
      'recent-apps.1.tile-data.bundle-identifier': APP_ID
    }
    await runDockFixOnce()
    const imported = h.commands.find((c) => c[0] === '/usr/bin/defaults' && c[1] === 'import')?.[3]
    const removed = h.commands.filter((c) => c[0] === '/usr/bin/plutil' && c[1] === '-remove').map((c) => c.slice(2))
    expect(removed).toEqual([
      ['persistent-apps.0.tile-data.book', imported],
      ['recent-apps.1', imported]
    ])
    const lastRemove = h.commands.findLastIndex((c) => c[0] === '/usr/bin/plutil' && c[1] === '-remove')
    const importAt = h.commands.findIndex((c) => c[0] === '/usr/bin/defaults' && c[1] === 'import')
    expect(lastRemove).toBeLessThan(importAt)
  })

  it('removes a duplicate pin by its own index when the install is already pinned', async () => {
    h.dock = {
      'persistent-apps': '3',
      'persistent-apps.0.tile-data.bundle-identifier': 'com.example.other',
      'persistent-apps.0.tile-data.file-data._CFURLString': 'file:///Applications/Other.app/',
      'persistent-apps.1.tile-data.bundle-identifier': APP_ID,
      'persistent-apps.1.tile-data.file-data._CFURLString': 'file:///Applications/Switchboard.app/',
      'persistent-apps.2.tile-data.bundle-identifier': APP_ID,
      'persistent-apps.2.tile-data.file-data._CFURLString': DIST_URL,
      'recent-apps': '0'
    }
    await runDockFixOnce()
    const imported = h.commands.find((c) => c[0] === '/usr/bin/defaults' && c[1] === 'import')?.[3]
    expect(ran('/usr/bin/plutil', '-replace')).toBe(false)
    const removed = h.commands.filter((c) => c[0] === '/usr/bin/plutil' && c[1] === '-remove').map((c) => c.slice(2))
    expect(removed).toEqual([['persistent-apps.2', imported]])
  })

  it('a fixture plist edits a copy and never touches the real Dock, its log, or the done mark', async () => {
    vi.stubEnv('SWITCHBOARD_DOCK_PLIST', '/fixtures/dock.plist')
    h.state = { dockDone: true }
    await runDockFixOnce()
    expect(ran('/usr/bin/plutil', '-replace')).toBe(true)
    expect(ran('/usr/bin/defaults')).toBe(false)
    expect(ran('/usr/bin/killall')).toBe(false)
    expect(h.logged).toEqual([])
    expect(h.written).toEqual([])
  })

  it('an explicit dry run edits a copy and never touches the real Dock, its log, or the done marks', async () => {
    vi.stubEnv('SWITCHBOARD_DOCK_FIX', 'dry-run')
    await runDockFixOnce()
    expect(ran('/usr/bin/defaults', 'export')).toBe(true)
    expect(ran('/usr/bin/plutil', '-replace')).toBe(true)
    expect(ran('/usr/bin/defaults', 'import')).toBe(false)
    expect(ran('/usr/bin/killall')).toBe(false)
    expect(h.logged).toEqual([])
    expect(h.written).toEqual([])
    expect(h.files.size).toBe(0)
  })

  it('an account that cannot write the shared state still runs the fix only once', async () => {
    h.stateWritable = false
    h.emptyDock = true
    await expect(runDockFixOnce()).rejects.toThrow('permission denied')
    h.commands.length = 0
    await runDockFixOnce()
    expect(h.commands).toEqual([])
  })

  it('a dry run with nothing to move still leaves the fix to run for real', async () => {
    vi.stubEnv('SWITCHBOARD_DOCK_FIX', 'dry-run')
    h.emptyDock = true
    await runDockFixOnce()
    expect(h.written).toEqual([])
    expect(h.files.size).toBe(0)
  })

  it('SWITCHBOARD_DOCK_FIX=off runs nothing, even with a tile to move', async () => {
    vi.stubEnv('SWITCHBOARD_DOCK_FIX', 'off')
    await runDockFixOnce()
    expect(h.commands).toEqual([])
    expect(h.written).toEqual([])
  })

  it('a copy that is not the installed app runs nothing, even with a tile to move', async () => {
    h.installed = false
    await runDockFixOnce()
    expect(h.commands).toEqual([])
    expect(h.written).toEqual([])
  })

  it('a live run does nothing once the fix is done', async () => {
    h.state = { dockDone: true }
    await runDockFixOnce()
    expect(h.commands).toEqual([])
  })
})
