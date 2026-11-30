import { describe, expect, it } from 'vitest'
import { dockFixMode, fileUrlFor, pathFromFileUrl, planDockEdits, type DockTile } from '../src/main/dock-core'

const APP_ID = 'dev.example.app'
const CLONE = '/Users/example/src/switchboard'
const INSTALL = '/Applications/Switchboard.app'
const DIST_URL = 'file:///Users/example/src/switchboard/dist/mac-arm64/Switchboard.app/'
const INSTALL_URL = 'file:///Applications/Switchboard.app/'

const tile = (index: number, bundleId: string | null, url: string | null): DockTile => ({ index, bundleId, url })
const plan = (pinned: DockTile[], recent: DockTile[] = []) =>
  planDockEdits({ pinned, recent, appId: APP_ID, cloneRoot: CLONE, installApp: INSTALL })

describe('fileUrlFor / pathFromFileUrl', () => {
  it('encodes the way the Dock writes bundle URLs', () => {
    expect(fileUrlFor('/Applications/Switchboard.app')).toBe('file:///Applications/Switchboard.app/')
    expect(fileUrlFor("/Users/example/My Apps/Switch board (x)!*~'.app")).toBe(
      'file:///Users/example/My%20Apps/Switch%20board%20%28x%29%21%2A~%27.app/'
    )
    expect(fileUrlFor('/Users/example/café/S.app/')).toBe('file:///Users/example/caf%C3%A9/S.app/')
  })

  it('round-trips a path', () => {
    const path = '/Users/example/My Apps/Switch board (x).app'
    expect(pathFromFileUrl(fileUrlFor(path))).toBe(path)
    expect(pathFromFileUrl('https://example.com/x')).toBeNull()
    expect(pathFromFileUrl('file:///bad%E0%A4')).toBeNull()
  })
})

describe('planDockEdits', () => {
  it('repoints only our tile under the clone dist folder', () => {
    const edits = plan([
      tile(0, APP_ID, 'file:///Users/example/Downloads/Switchboard.app/'),
      tile(1, 'com.example.other', 'file:///Users/example/src/switchboard/dist/mac-arm64/Other.app/'),
      tile(2, APP_ID, DIST_URL)
    ])
    expect(edits).toEqual({ repoint: [2], removePinned: [], removeRecent: [], newUrl: INSTALL_URL })
  })

  it('removes the clone tile instead when the install is already pinned', () => {
    const edits = plan([tile(0, APP_ID, INSTALL_URL), tile(3, APP_ID, DIST_URL)])
    expect(edits).toEqual({ repoint: [], removePinned: [3], removeRecent: [], newUrl: INSTALL_URL })
  })

  it('repoints one of several clone tiles and removes the rest, highest index first', () => {
    const edits = plan([tile(1, APP_ID, DIST_URL), tile(4, APP_ID, DIST_URL), tile(6, APP_ID, DIST_URL)])
    expect(edits?.repoint).toEqual([1])
    expect(edits?.removePinned).toEqual([6, 4])
  })

  it('removes our recent entries highest index first once a pinned tile points at the install', () => {
    const edits = plan(
      [tile(0, APP_ID, DIST_URL)],
      [tile(0, 'com.example.other', null), tile(1, APP_ID, INSTALL_URL), tile(2, 'com.example.other', null), tile(4, APP_ID, DIST_URL)]
    )
    expect(edits?.removeRecent).toEqual([4, 1])
  })

  it('leaves the Dock alone when nothing is pinned from the clone', () => {
    expect(plan([tile(0, 'com.example.other', 'file:///Applications/Other.app/')])).toBeNull()
    expect(plan([], [tile(0, APP_ID, INSTALL_URL)])).toBeNull()
  })

  it('matches the clone path exactly, not a sibling folder with the same prefix', () => {
    expect(plan([tile(0, APP_ID, 'file:///Users/example/src/switchboard-old/dist/mac-arm64/Switchboard.app/')])).toBeNull()
  })
})

describe('dockFixMode', () => {
  it('runs live only with no switches, and a fixture plist always means a dry run', () => {
    expect(dockFixMode({})).toBe('live')
    expect(dockFixMode({ fix: 'dry-run' })).toBe('dry-run')
    expect(dockFixMode({ plist: '/fixtures/dock.plist' })).toBe('dry-run')
    expect(dockFixMode({ fix: 'live', plist: '/fixtures/dock.plist' })).toBe('dry-run')
    expect(dockFixMode({ fix: 'off', plist: '/fixtures/dock.plist' })).toBe('off')
  })
})
