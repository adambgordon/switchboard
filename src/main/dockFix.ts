/**
 * Once per install, repoint a Dock tile that still opens a build in the source clone's dist/ folder at
 * the installed app, keeping its slot (rules in dock-core.ts). The Dock's preferences are exported to
 * a backup in userData and edited key by key with plutil, so nothing else in them is rewritten. The
 * restore command goes to dock-fix.log beside the backup.
 *
 * Test-only switches, inert unless set: SWITCHBOARD_DOCK_FIX=off skips it, =dry-run writes the edited
 * copy without importing it, and SWITCHBOARD_DOCK_PLIST=<file> reads that file instead of the Dock's
 * (always as a dry run). A dry run leaves the fix to run again.
 */
import { app } from 'electron'
import { execFile } from 'node:child_process'
import { access, appendFile, copyFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { dockFixMode, planDockEdits, type DockTile } from './dock-core'
import { readState, writeState } from './install-fs'
import { installContext } from './selfInstall'

const run = promisify(execFile)

async function extract(plist: string, keyPath: string): Promise<string | null> {
  try {
    const { stdout } = await run('/usr/bin/plutil', ['-extract', keyPath, 'raw', '-o', '-', plist])
    return stdout.replace(/\n$/, '')
  } catch {
    return null
  }
}

async function readTiles(plist: string, array: string): Promise<DockTile[]> {
  const count = Number(await extract(plist, array))
  const tiles: DockTile[] = []
  for (let index = 0; index < (Number.isInteger(count) ? count : 0); index++) {
    const data = `${array}.${index}.tile-data`
    tiles.push({
      index,
      bundleId: await extract(plist, `${data}.bundle-identifier`),
      url: await extract(plist, `${data}.file-data._CFURLString`)
    })
  }
  return tiles
}

const plutil = (args: string[]): Promise<unknown> => run('/usr/bin/plutil', args)

const DOCK_FIX_DELAY_MS = 5000
let scheduled = false

/** Run the Dock fix a little after the first window loads, at most once per process. */
export function scheduleDockFix(): void {
  if (scheduled) return
  scheduled = true
  setTimeout(() => void runDockFixOnce().catch(() => {}), DOCK_FIX_DELAY_MS).unref()
}

export async function runDockFixOnce(): Promise<void> {
  const source = process.env.SWITCHBOARD_DOCK_PLIST
  const mode = dockFixMode({ fix: process.env.SWITCHBOARD_DOCK_FIX, plist: source })
  if (mode === 'off') return
  const c = installContext()
  if (!c.installed || !c.layout || !c.info) return
  const l = c.layout
  const userData = app.getPath('userData')
  // Done is also recorded per user, for an account that can't write a shared install's state.
  const doneMarker = join(userData, 'dock-fix-done')
  if (mode === 'live' && (readState(l).dockDone || (await access(doneMarker).then(() => true, () => false)))) return

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backup = join(userData, `dock-backup-${stamp}.plist`)
  const edited = join(userData, `dock-edited-${stamp}.plist`)
  if (source) await copyFile(source, backup)
  else await run('/usr/bin/defaults', ['export', 'com.apple.dock', backup])
  await copyFile(backup, edited)

  const edits = planDockEdits({
    pinned: await readTiles(edited, 'persistent-apps'),
    recent: await readTiles(edited, 'recent-apps'),
    appId: c.info.appId,
    cloneRoot: c.info.cloneRoot,
    installApp: l.app
  })
  if (edits) {
    for (const i of edits.repoint) {
      const data = `persistent-apps.${i}.tile-data`
      await plutil(['-replace', `${data}.file-data._CFURLString`, '-string', edits.newUrl, edited])
      await plutil(['-replace', `${data}.file-data._CFURLStringType`, '-integer', '15', edited])
      // The bookmark identifies the old file, so the Dock would keep resolving it over the new URL.
      await plutil(['-remove', `${data}.book`, edited]).catch(() => {})
    }
    for (const i of edits.removePinned) await plutil(['-remove', `persistent-apps.${i}`, edited])
    for (const i of edits.removeRecent) await plutil(['-remove', `recent-apps.${i}`, edited])
    if (mode === 'dry-run') return
    await run('/usr/bin/defaults', ['import', 'com.apple.dock', edited])
    await run('/usr/bin/killall', ['Dock'])
    // Its own file, because every background build starts update.log afresh.
    await appendFile(
      join(userData, 'dock-fix.log'),
      `Dock: moved ${c.info.productName}'s tile to ${l.app}. Restore the previous Dock with:\n` +
        `  defaults import com.apple.dock "${backup}" && killall Dock\n`
    ).catch(() => {})
  }
  if (mode !== 'live') return
  await writeFile(doneMarker, '').catch(() => {})
  writeState(l, { ...readState(l), dockDone: true })
}
