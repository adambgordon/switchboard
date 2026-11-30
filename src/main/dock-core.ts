/**
 * Pure rules for moving a Dock tile from a build in the source clone's dist/ folder to the installed
 * app. Repointing the tile's URL in place keeps its slot. The tile's bookmark identifies the old file,
 * so it is dropped and the Dock resolves the new URL instead. See dockFix.ts for the glue.
 */

export interface DockTile {
  index: number
  bundleId: string | null
  url: string | null
}

export interface DockEdits {
  repoint: number[]
  /** Descending, so removing one never shifts the index of the next. */
  removePinned: number[]
  /** Descending, for the same reason. */
  removeRecent: number[]
  newUrl: string
}

const encodeSegment = (s: string): string =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

/** The Dock's form of a bundle URL: percent-encoded, with a trailing slash. */
export function fileUrlFor(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  return `file://${trimmed.split('/').map(encodeSegment).join('/')}/`
}

export function pathFromFileUrl(url: string): string | null {
  if (!url.startsWith('file://')) return null
  try {
    const path = decodeURIComponent(url.slice('file://'.length).replace(/^localhost(?=\/)/, ''))
    return path.startsWith('/') ? path.replace(/\/+$/, '') || '/' : null
  } catch {
    return null
  }
}

export function planDockEdits(i: {
  pinned: DockTile[]
  recent: DockTile[]
  appId: string
  cloneRoot: string
  installApp: string
}): DockEdits | null {
  const distPrefix = `${i.cloneRoot.replace(/\/+$/, '')}/dist/`
  const installPath = i.installApp.replace(/\/+$/, '')
  const pathOf = (t: DockTile): string | null => (t.url ? pathFromFileUrl(t.url) : null)
  const fromClone = i.pinned.filter((t) => t.bundleId === i.appId && pathOf(t)?.startsWith(distPrefix))
  const installPinned = i.pinned.some((t) => pathOf(t) === installPath)
  const [first, ...rest] = fromClone
  const repoint = !installPinned && first ? [first.index] : []
  const removePinned = (installPinned ? fromClone : rest).map((t) => t.index).sort((a, b) => b - a)
  // Once a pinned tile points at the install, any recent entry for the app is a duplicate of it. With
  // nothing pinned, a recent entry is the only tile the app has, so it stays.
  const pinnedAtInstall = installPinned || repoint.length > 0
  const removeRecent = pinnedAtInstall
    ? i.recent.filter((t) => t.bundleId === i.appId).map((t) => t.index).sort((a, b) => b - a)
    : []
  if (repoint.length === 0 && removePinned.length === 0 && removeRecent.length === 0) return null
  return { repoint, removePinned, removeRecent, newUrl: fileUrlFor(installPath) }
}

/**
 * How the Dock fix runs, from its test switches. A fixture plist is never imported into the real Dock,
 * so it always means a dry run, and only a live run records the fix as done.
 */
export function dockFixMode(env: { fix?: string; plist?: string }): 'off' | 'dry-run' | 'live' {
  if (env.fix === 'off') return 'off'
  return env.fix === 'dry-run' || env.plist ? 'dry-run' : 'live'
}
