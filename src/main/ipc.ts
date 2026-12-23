import {
  app,
  clipboard,
  ipcMain,
  BrowserWindow,
  dialog,
  Menu,
  shell,
  nativeImage,
  powerMonitor,
  screen,
  webContents,
  type MenuItemConstructorOptions,
  type NativeImage
} from 'electron'
import os from 'node:os'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  CONVERSATION_MENU_ACTIONS,
  IPC,
  type AgentAvailability,
  type AgentKind,
  type CodexGap,
  type ConversationIndexSnapshot,
  type ConversationMeta,
  type IndexProgress,
  type PersistedTabLayout,
  type PtyBindKind,
  type PtySnapshot,
  type PtySession,
  type PtyState,
  type TabDragPayload,
  type TabDropOutcome,
  type ConversationMenuAction,
  type ConversationMenuEntry,
  type TabOpenMode,
  type TranscriptHave,
  type UpdateRunState,
  type WindowInit
} from '../shared/types'
import { parseTabDragPayload } from '../shared/tabDrag'
import {
  EMPTY_SESSION_INDEX,
  retainHiddenSessions,
  unavailableSessionIndex,
  visibleTabDrag
} from '../shared/sessionVisibility'
import {
  BoundTabReservations,
  retireInitialTabClaim,
  canReserveTabForBoundPty,
  claimWindowTabs,
  reconcileWindowTabs,
  shouldReleaseTab
} from './tabOwnership'
import { transferPty } from './pty/transfer'
import { indexConversations } from './sessions/indexer'
import { ProjectRoots } from './sessions/projectRoot'
import { extractMeta, readLatestPermissionMode, resumePermissionMode } from './sessions/parser'
import { extractCodexMeta } from './sessions/codexParser'
import { metaAlias, resolveCodexFile } from './sessions/codexRollout'
import { MetaStore } from './sessions/metaStore'
import { IndexProgressTracker, passProgress, simulateIndexProgress } from './sessions/indexProgress'
import { SessionWorkerClient } from './sessions/sessionWorkerClient'
import { TranscriptTailStore } from './sessions/transcriptTail'
import { readParserFingerprint, spawnSessionWorker } from './sessionWorkerHost'
import { appendCustomTitle } from './sessions/rename'
import { renameCodexThread } from './sessions/codexRename'
import { SessionWatcher } from './sessions/watcher'
import { PtyManager } from './pty/manager'
import { syncTrafficLights } from './trafficLights'
import { setTabsMenuEnabled } from './menu'
import {
  buildInfo,
  checkForUpdates,
  preflightClone,
  readLogTail,
  relaunchForUpdate,
  removeSlotsExcept,
  startBackgroundBuild
} from './updater'
import { parseFakeRun } from './updater-core'
import { UpdateChecks } from './updateChecks'
import { UpdateRunner } from './updateRunner'
import { initialRunState, installContext, rejectedSha } from './selfInstall'
import { readReady } from './install-fs'
import { LatestTask } from './latestTask'
import { TranscriptLoader, type TranscriptSource } from './transcriptLoader'
import { loadTabWorkspace, TabWorkspaceStore } from './tabWorkspaceStore'
import { NavigationCoordinator } from './navigation'
import type { NavigationVisit } from '../shared/navigation'
import { DesktopNotifications } from './desktopNotifications'
import { namedNotificationIds, notificationDestination, notificationLiveSessions, settleNotificationIndex } from './notificationLive'
import { NotificationTracker } from './notificationTracker'
import { NotificationRestore } from './notificationRestore'
import { notificationClickId, sendNotificationCommand } from './notificationSender'
import { readNotificationPreview } from './sessions/notificationPreview'

const PROJECTS_ROOT = join(os.homedir(), '.claude', 'projects')

let watcher: SessionWatcher | null = null
let mgr: PtyManager | null = null
let liveTick: ReturnType<typeof setInterval> | null = null
let tabWorkspace: TabWorkspaceStore | null = null

export function initializeTabWorkspace(
  userDataDir: string,
  file?: string
): PersistedTabLayout | null {
  const restored = loadTabWorkspace(userDataDir, file)
  tabWorkspace = new TabWorkspaceStore(
    userDataDir,
    file,
    restored,
    (sessionId) => tabOwner.get(sessionId)
  )
  tabWorkspace.excludeSessions(hiddenSessionIds)
  const primary = tabWorkspace.takePrimary()
  notificationRestore.waitingForLayouts = primary !== null
  return primary
}

export function registerTabWindow(webContentsId: number, layout: PersistedTabLayout | null): void {
  if (layout) tabWorkspace?.register(webContentsId, layout)
  notificationRestore.register(webContentsId, layout?.panes.flatMap(p => p.sessionIds))
}

export function flushTabWorkspace(): void {
  tabWorkspace?.flush()
}

// --- the window layer ---------------------------------------------------------------------------
//
// `PtyManager` owns terminal lifecycle and knows nothing about windows. Everything below routes its
// bytes to one renderer and owns cross-window placement, which only this module can know because the
// spawning window is the IPC sender.

/**
 * ptyId → the webContents id of the window allowed to mount an xterm for it.
 *
 * Exactly one owner per terminal, app-wide. Two windows rendering the same terminal would each fit
 * their own geometry and push it to a pty that has a single size; the loser then renders the agent's
 * output at the wrong width and never recovers, because a terminal only re-pushes when its own pixel
 * size changes. A non-owning window shows the transcript and offers to take the terminal over.
 */
const ptyOwner = new Map<string, number>()

/**
 * Which terminals each window currently has ON SCREEN — reported by the renderer, because only it
 * knows which tab is active in which pane. Kept per window and unioned rather than collapsed on
 * arrival, so one window's report cannot erase another's, and a closed window's entry can be
 * dropped wholesale. Feeds the eviction policy, which never takes a terminal being looked at.
 */
const visiblePtysByWindow = new Map<number, Set<string>>()

function unionVisiblePtys(): Set<string> {
  const all = new Set<string>()
  for (const ids of visiblePtysByWindow.values()) for (const id of ids) all.add(id)
  return all
}

/** Supplied by `index.ts`, which owns geometry and first-window bookkeeping. */
let openWindow: ((init?: WindowInit) => BrowserWindow) | null = null

export function setWindowOpener(fn: (init?: WindowInit) => BrowserWindow): void {
  openWindow = fn
}

/**
 * The tab drag currently in flight, if any — main's whole share of cross-window dragging.
 *
 * `hoveringId` is which window is currently showing the "you can drop here" state, so it can be told
 * to stop when the cursor moves on. Held here rather than in either renderer because neither can see
 * the other: the OS gives the source window mouse capture for the duration.
 */
let tabDrag: { sourceId: number; payload: TabDragPayload; hoveringId: number | null } | null = null

/**
 * Which window holds the tab for each conversation.
 *
 * One conversation holds one tab across the whole app, and no renderer can enforce that alone — a
 * window can see its own panes and nothing else. Main keeps the register instead, built from each
 * window reporting its full set on change rather than from individual opens and closes: a set is
 * idempotent, so a dropped or reordered message cannot leave the register describing tabs that no
 * longer exist. Same shape as `ptyOwner` above, and released by the same hook.
 */
const tabOwner = new Map<string, number>()
/** Eager claims protected from stale target reports until that target first reports the tab. */
const pendingTabClaims = new Map<string, number>()
let hiddenSessionIds: ReadonlySet<string> = new Set()
/** Whether a conversation is hidden (a delegated Codex thread). The one question every guard asks. */
function isHidden(sessionId: string): boolean {
  return hiddenSessionIds.has(sessionId)
}
const boundTabReservations = new BoundTabReservations()

const navigation = new NavigationCoordinator({
  ownerOf: (sessionId) => tabOwner.get(sessionId),
  exists: (windowId) => {
    const contents = webContents.fromId(windowId)
    return !!contents && !contents.isDestroyed()
  },
  activate: (windowId, command) => { sendToWindow(windowId, IPC.tabActivate, command) },
  cancel: (windowId, requestId) => { sendToWindow(windowId, IPC.navigationCanceled, requestId) },
  focus: (windowId) => {
    const contents = webContents.fromId(windowId)
    const win = contents && !contents.isDestroyed() ? BrowserWindow.fromWebContents(contents) : null
    if (win) {
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
    }
  },
  changed: (availability) => { broadcast(IPC.navigationStateChanged, availability) }
})

let desktopNotifications: DesktopNotifications | null = null
let notificationTracker: NotificationTracker | null = null
let indexedConversations = new Map<string, ConversationMeta>()
let notificationIndexSettled = false
const visibleConversations = new Map<number, Set<string>>()
const initialNotificationBindings = new Map<string, { from: string; to: string }>()
// The first observed identity can itself be a correction of a resumed terminal. Events before the
// correction cannot be attributed to that terminal, even if its previous identity never qualified.
const correctedNotificationPtys = new Map<string, number>()
const emptyVisible: ReadonlySet<string> = new Set()
let focusedNotificationWindow: number | null = null
let startupClick: string | null = null
let pendingNotificationVisit: { sessionId: string | null } | null = null
const notificationRestore = new NotificationRestore()

function syncNotifications(sessions?: readonly PtySession[]): void {
  if (!desktopNotifications?.enabled || !notificationTracker) return
  const visible = namedNotificationIds(focusedNotificationWindow === null ? emptyVisible :
    visibleConversations.get(focusedNotificationWindow) ?? emptyVisible, initialNotificationBindings)
  desktopNotifications.clear(visible)
  notificationTracker.sync(
    notificationLiveSessions(sessions ?? mgr?.list() ?? [], indexedConversations, hiddenSessionIds,
      id => mgr?.confirmedCodexSession(id) ?? false, correctedNotificationPtys),
    visible, desktopNotifications.state.preferences
  )
}

export function windowFocusChanged(windowId: number, focused: boolean): void {
  if (focused) {
    navigation.focused(windowId)
    focusedNotificationWindow = windowId
  } else if (focusedNotificationWindow === windowId) focusedNotificationWindow = null
  syncNotifications()
}

export function presentWindow(win: BrowserWindow): void {
  notificationRestore.present(win.webContents.id, win, pendingNotificationVisit !== null)
  revealNotificationWhenReady()
}

function revealNotificationWhenReady(): void {
  if (!pendingNotificationVisit || !openWindow) return
  const { sessionId } = pendingNotificationVisit
  const destination = notificationDestination(sessionId, sessionId !== null && indexedConversations.has(sessionId),
    hiddenSessionIds, notificationIndexSettled)
  if (destination === 'wait') return
  if (destination === 'drop') {
    pendingNotificationVisit = null
    return
  }
  const win = notificationRestore.windowForReveal(
    sessionId, BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().at(-1), openWindow
  )
  if (!win) return
  pendingNotificationVisit = null
  if (sessionId !== null) navigation.reveal(win.webContents.id, sessionId, 'persistent', 'notification')
  else {
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  }
}

export function receiveNotificationUrl(url: string): void {
  const context = installContext()
  const id = context.installed && context.info ? notificationClickId(url, context.info.appId) : null
  if (id) receiveNotificationClick(id)
}

function receiveNotificationClick(id: string): void {
  if (!desktopNotifications) {
    startupClick = id
    return
  }
  const delivery = desktopNotifications.claim(id)
  if (!delivery) return
  pendingNotificationVisit = { sessionId: delivery.sessionId }
  void conversationIndex.get().then(revealNotificationWhenReady, () => {})
}

function initializeNotifications(): void {
  const context = installContext()
  const bundle = process.platform === 'darwin' && context.installed && !process.env.SWITCHBOARD_SMOKE ? context.ownBundle : null
  const label = process.env.SWITCHBOARD_DEV_LABEL?.trim().replace(/[^a-z0-9._-]/gi, '-') || 'default'
  const file = app.isPackaged ? 'notifications.json' : 'notifications-dev-' + label + '.json'
  const service = new DesktopNotifications(join(app.getPath('userData'), file),
    bundle ? sendNotificationCommand.bind(null, bundle) : null,
    state => broadcast(IPC.notificationChanged, state), () => {
      if (service.enabled) syncNotifications()
      else notificationTracker?.sync([], emptyVisible, service.state.preferences)
    })
  desktopNotifications = service
  notificationTracker = new NotificationTracker({
    owns: (pty, pending) => mgr?.ownsNotificationSession(pty.ptyId, pty.sessionId, pending) ?? false,
    post: (id, kind, title, body, evidence) => service.post(id, kind, title, body, evidence),
    matchedQuestion: (id, event) => service.matchedQuestion(id, event),
    clear: id => service.clear([id]),
    preview: async (meta, event) => {
      const file = await (meta.agent === 'claude' ? resolveSessionFile(meta.sessionId) : resolveCodexFile(meta.sessionId))
      return file ? readNotificationPreview(file, meta.agent, event) : null
    }
  })
  syncNotifications()
  if (startupClick) {
    const id = startupClick
    startupClick = null
    receiveNotificationClick(id)
  }
}

const SNAPSHOT_TIMEOUT_MS = 1000
const pendingSnapshots = new Map<
  string,
  {
    ownerId: number
    ptyId: string
    timer: ReturnType<typeof setTimeout>
    resolve: (snapshot: PtySnapshot | null) => void
  }
>()


function claimTabsForWindow(windowId: number, sessionIds: string[]): void {
  const releases = claimWindowTabs(tabOwner, windowId, sessionIds.filter((id) => !isHidden(id)), pendingTabClaims)
  for (const { ownerId, sessionId } of releases) sendToWindow(ownerId, IPC.tabRelease, sessionId)
  emitTabsElsewhere()
}

/** Tell every window which conversations the OTHERS hold, so each can decide locally. */
function emitTabsElsewhere(): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed()) continue
    const mine = w.webContents.id
    const elsewhere: string[] = []
    for (const [sessionId, owner] of tabOwner) {
      if (owner !== mine) elsewhere.push(sessionId)
    }
    // Per-recipient rather than broadcast: "elsewhere" means something different to each window, so
    // there is no one message to send. Mirrors `emitActive`, and for the same reason.
    w.webContents.send(IPC.tabsElsewhere, elsewhere)
  }
}

function setWindowTabs(wcId: number, sessionIds: string[]): void {
  const releases = reconcileWindowTabs(tabOwner, wcId, sessionIds.filter((id) => !isHidden(id)), pendingTabClaims)
  for (const { ownerId, sessionId } of releases) sendToWindow(ownerId, IPC.tabRelease, sessionId)
  emitTabsElsewhere()
  if (notificationRestore.reported(wcId)) revealNotificationWhenReady()
}

function sendToWindow(wcId: number | null, channel: string, ...args: unknown[]): boolean {
  if (wcId == null) return false
  const target = webContents.fromId(wcId)
  if (!target || target.isDestroyed()) return false
  target.send(channel, ...args)
  return true
}

function requestPtySnapshot(ownerId: number, ptyId: string): Promise<PtySnapshot | null> {
  return new Promise((resolve) => {
    const requestId = randomUUID()
    const timer = setTimeout(() => {
      pendingSnapshots.delete(requestId)
      resolve(null)
    }, SNAPSHOT_TIMEOUT_MS)
    pendingSnapshots.set(requestId, { ownerId, ptyId, timer, resolve })
    if (!sendToWindow(ownerId, IPC.ptySnapshotRequest, requestId, ptyId)) {
      clearTimeout(timer)
      pendingSnapshots.delete(requestId)
      resolve(null)
    }
  })
}

async function transferTerminal(
  ptyId: string,
  targetId: number,
  current: () => boolean = () => true
): Promise<boolean> {
  if (!current() || !mgr?.list().some((s) => s.ptyId === ptyId)) return false
  const ownerId = ptyOwner.get(ptyId)
  const reason = `transfer:${randomUUID()}`
  return transferPty(ownerId, targetId, {
    pause: () => mgr!.setOutputPaused(ptyId, reason, true),
    resume: () => mgr!.setOutputPaused(ptyId, reason, false),
    capture: () => requestPtySnapshot(ownerId!, ptyId),
    stage: (snapshot) => current() && sendToWindow(targetId, IPC.ptySnapshotStage, ptyId, snapshot),
    commit: () => {
      ptyOwner.set(ptyId, targetId)
      if (ownerId != null) mgr!.setOutputPaused(ptyId, `renderer:${ownerId}`, false)
      emitActive()
    },
    repaintUnowned: () => mgr!.repaint(ptyId)
  })
}

// Dev/QA: a forced run state holds the Updates control in that state, and check results never start a
// real build. SWITCHBOARD_FAKE_UPDATING=1 also forces `building`.
const fakeRunState: UpdateRunState | null =
  parseFakeRun(process.env.SWITCHBOARD_FAKE_UPDATE_RUN) ??
  (process.env.SWITCHBOARD_FAKE_UPDATING === '1' ? { phase: 'building', log: '' } : null)

const updateRunner = new UpdateRunner(
  {
    preflight: preflightClone,
    start: () => startBackgroundBuild(installContext().installed),
    readReady: () => {
      const l = installContext().layout
      return l ? readReady(l) : null
    },
    removeSlotsExcept,
    readLogTail,
    pauseChecks: (paused, dueNow) => updateChecks.setPaused(paused, dueNow),
    check: (force) => updateChecks.check(force),
    stopChecks: () => updateChecks.dispose(),
    relaunch: relaunchForUpdate,
    publish: (state) => broadcast(IPC.updatesRunStateChanged, state)
  },
  fakeRunState ?? initialRunState(),
  { rejectedSha: rejectedSha(), canBuild: app.isPackaged && !fakeRunState }
)

const updateChecks = new UpdateChecks(
  checkForUpdates,
  (state) => {
    broadcast(IPC.updatesCheckStateChanged, state)
    if (!state.checking && state.check) updateRunner.onCheck(state.check)
  },
  { periodic: app.isPackaged && process.env.SWITCHBOARD_SMOKE !== '1' }
)

/** Stop an in-flight background build. Called at will-quit, before a staged update is applied. */
export function killUpdateBuild(): void {
  updateRunner.kill()
}

/** Called at the start of before-quit, so a quit that is held can neither relaunch, check nor start a build. */
export function beginUpdateQuit(): void {
  updateRunner.beginQuit()
}
const onUpdateCheckWake = (): void => updateChecks.wake()

function endTabDrag(): void {
  if (!tabDrag) return
  sendToWindow(tabDrag.hoveringId, IPC.tabDragLeave)
  tabDrag = null
}

/**
 * A visible window containing the cursor, or null when none does.
 *
 * The cursor position is asked of the OS rather than taken from the pointer event: `screenX/screenY`
 * is in the renderer's CSS pixels, and this app zooms (⌘+/−), so those coordinates and a window's DIP
 * bounds part company at any zoom but 100%. `getCursorScreenPoint` shares the bounds' space.
 *
 * `excludeId` is load-bearing, and the reason is that **`getAllWindows` does not promise z-order** —
 * Electron exposes no z-order for all windows. Detached windows are cascaded off the first
 * one, so they overlap it: hit-testing in creation order would find the SOURCE window under the
 * cursor and conclude the drag never left it, canceling every cross-window drop. So the tab-drag
 * handlers always pass the source's id, and that window is excluded from the test entirely rather
 * than guessed about. The source renderer is never asked where the pointer is (see the handlers).
 */
function windowUnderCursor(excludeId?: number): BrowserWindow | null {
  const { x, y } = screen.getCursorScreenPoint()
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed() || !w.isVisible() || w.isMinimized()) continue
    if (excludeId != null && w.webContents.id === excludeId) continue
    const b = w.getBounds()
    if (x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height) return w
  }
  return null
}

/** Whether the cursor is within one specific window's bounds. */
function cursorInWindow(wcId: number): boolean {
  const w = BrowserWindow.getAllWindows().find((x) => x.webContents.id === wcId)
  if (!w || w.isDestroyed()) return false
  const { x, y } = screen.getCursorScreenPoint()
  const b = w.getBounds()
  return x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height
}

/**
 * A window closed. Its claims are released so a surviving window can take those terminals over —
 * without this a live session whose window was closed would stay unreachable for the rest of the run,
 * still running, with no window permitted to show it.
 */
export function releaseWindow(webContentsId: number, preserveTabs = false): void {
  visibleConversations.delete(webContentsId)
  if (focusedNotificationWindow === webContentsId) focusedNotificationWindow = null
  notificationRestore.closed(webContentsId)
  if (!BrowserWindow.getAllWindows().some(w => !w.isDestroyed())) notificationRestore.waitingForLayouts = false
  mgr?.releaseOutputPause(`renderer:${webContentsId}`)
  for (const [requestId, pending] of pendingSnapshots) {
    if (pending.ownerId !== webContentsId) continue
    clearTimeout(pending.timer)
    pendingSnapshots.delete(requestId)
    pending.resolve(null)
  }
  let released = false
  for (const [ptyId, owner] of ptyOwner) {
    if (owner === webContentsId) {
      ptyOwner.delete(ptyId)
      released = true
    }
  }
  // A drag whose source window is gone can never be dropped or canceled by it, so it would otherwise
  // leave another window stuck showing the drop highlight forever.
  if (tabDrag && (tabDrag.sourceId === webContentsId || tabDrag.hoveringId === webContentsId)) {
    endTabDrag()
  }
  // A closed window's tabs are gone with it. Without this the register keeps claiming it holds them,
  // and every surviving window would refuse to open those conversations — revealing into a window
  // that no longer exists.
  let forgot = false
  for (const [sessionId, owner] of tabOwner) {
    if (owner === webContentsId) {
      tabOwner.delete(sessionId)
      forgot = true
    }
  }
  for (const [sessionId, targetId] of pendingTabClaims) {
    if (targetId === webContentsId) pendingTabClaims.delete(sessionId)
  }
  boundTabReservations.discardWindow(webContentsId)
  if (forgot) emitTabsElsewhere()
  if (visiblePtysByWindow.delete(webContentsId)) mgr?.setVisiblePtyIds(unionVisiblePtys())
  navigation.closed(webContentsId)
  tabWorkspace?.close(webContentsId, preserveTabs)
  if (released) emitActive()
  else syncNotifications()
  revealNotificationWhenReady()
}

/** Move live terminals out of a normally-closing window while its renderer can still serialize them. */
export async function prepareWindowClose(webContentsId: number): Promise<void> {
  if (!mgr) return
  const survivors = BrowserWindow.getAllWindows().filter(
    (w) => !w.isDestroyed() && w.webContents.id !== webContentsId
  )
  if (survivors.length === 0) return
  const survivorIds = new Set(survivors.map((w) => w.webContents.id))
  const fallback = BrowserWindow.getFocusedWindow()
  const fallbackId =
    fallback && survivorIds.has(fallback.webContents.id)
      ? fallback.webContents.id
      : survivors[0].webContents.id
  const sessions = new Map(mgr.list().map((s) => [s.ptyId, s]))
  const transfers: Promise<boolean>[] = []
  for (const [ptyId, ownerId] of ptyOwner) {
    if (ownerId !== webContentsId) continue
    const session = sessions.get(ptyId)
    const tabWindow = session ? tabOwner.get(session.sessionId) : undefined
    const targetId = tabWindow != null && survivorIds.has(tabWindow) ? tabWindow : fallbackId
    transfers.push(transferTerminal(ptyId, targetId))
  }
  await Promise.all(transfers)
}

/** Resolve ownership FROM ONE WINDOW'S POINT OF VIEW, so the renderer gets a boolean it can act on
 *  rather than an id it has to compare against its own. */
function forWindow(sessions: PtySession[], webContentsId: number): PtyState[] {
  return sessions.map((s) => ({ ...s, ownedHere: ptyOwner.get(s.ptyId) === webContentsId }))
}

/**
 * Push the current live set to every window, each with its own ownership view.
 *
 * Deliberately NOT `broadcast`, which sends one identical payload: `ownedHere` is per-recipient by
 * construction, so one shared payload could not express it.
 */
function emitActive(): void {
  if (!mgr) return
  const sessions = mgr.list()
  syncNotifications(sessions)
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) {
      w.webContents.send(IPC.ptyActiveChanged, forWindow(sessions, w.webContents.id))
    }
  }
}

/** Parses session files off the main thread, which also routes every input event to the windows.
 *  Created on first use; falls back to in-process parsing if the worker cannot run. */
let sessionWorker: SessionWorkerClient | null = null
/** Transcript reads answered here once the worker has failed over. */
let inProcessTranscripts: TranscriptTailStore | null = null
function getSessionWorker(): SessionWorkerClient {
  sessionWorker ??= new SessionWorkerClient(spawnSessionWorker, {
    meta: (agent, file) => (agent === 'claude' ? extractMeta(file) : extractCodexMeta(file)),
    transcript: (job) => {
      inProcessTranscripts ??= new TranscriptTailStore()
      return inProcessTranscripts.read(job.agent, job.path, job.sessionId, job.have)
    }
  })
  return sessionWorker
}
/** The sidebar-metadata cache, kept across launches (see sessions/metaStore). Shared by every
 *  re-index, so the frequent live-turn poll re-parses only the transcript(s) actually changing.
 *  Created on first use: the userData path depends on the app name, set after this module loads. */
let metaStore: MetaStore | null = null
function getMetaStore(): MetaStore {
  metaStore ??= new MetaStore({
    dir: app.getPath('userData'),
    fingerprint: readParserFingerprint(),
    extract: (agent, file, priority) => getSessionWorker().meta(agent, file, priority),
    alias: metaAlias
  })
  return metaStore
}
/** Write the metadata cache now, e.g. while quitting. */
export function flushMetaStore(): void {
  metaStore?.flush()
}
/** Whether the session worker answers a job itself (boot self-test). */
export async function sessionWorkerServes(): Promise<boolean> {
  const client = getSessionWorker()
  await client.meta('claude', join(app.getPath('temp'), 'switchboard-smoke-missing.jsonl'), 'foreground')
  return client.served() > 0
}
/** The one project-root resolver, shared by the index and the PTY manager so a conversation's row
 *  and its live terminal always agree on its project. Created on first use rather than at import:
 *  the userData path depends on the app name, which is set after this module loads. */
let projectRoots: ProjectRoots | null = null
function getProjectRoots(): ProjectRoots {
  projectRoots ??= new ProjectRoots({ dir: app.getPath('userData') })
  return projectRoots
}
/** Signature of the last broadcast group tree, so reindexAndBroadcast can skip pushing an identical
 *  snapshot — the poll's 2.5s idle tail, Codex's flat (lazy-flush) periods, and the watcher's
 *  post-write re-fire after a rename all otherwise re-broadcast unchanged data. */
let lastBroadcastSig: string | null = null

/**
 * Live turn-state poll: while a live session has produced output recently, re-index every
 * LIVE_TICK_MS to keep the working/asking/awaiting dot current. Codex flushes its rollout lazily and
 * clusters writes near turn boundaries, so the file watcher's change events can arrive only once a
 * turn is already complete; polling reads the open `in_progress` state sitting on disk.
 *
 * We keep polling for LIVE_INDEX_WINDOW_MS after the LAST output byte (not just while strictly
 * "busy"), so the turn-END marker — which Codex writes a beat after the visible output stops — is
 * caught by this fast poll instead of waiting on the slower watcher path, which would leave the dot
 * breathing ~2-3s too long. A truly idle session (no output for the window) still costs nothing.
 */
const LIVE_TICK_MS = 500
const LIVE_INDEX_WINDOW_MS = 2500

// Dev/QA: SWITCHBOARD_FAKE_CODEX_GAP=<n> reports n unreadable Codex conversations, so the rail's notice
// can be looked at. Inert unless set to a positive number.
const fakeCodexGap = Number.parseInt(process.env.SWITCHBOARD_FAKE_CODEX_GAP ?? '', 10)
const fakeGap: CodexGap | null = fakeCodexGap > 0 ? { missing: fakeCodexGap, partial: 0 } : null

function broadcast(channel: string, ...args: unknown[]): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) w.webContents.send(channel, ...args)
  }
}

// Dev/QA: SWITCHBOARD_FAKE_INDEX_PROGRESS=cold|refill repeats a simulated index run of that phase, so the
// rail's progress bar can be looked at, and silences the real runs. Inert unless set to one of those.
const fakeIndexPhaseEnv = process.env.SWITCHBOARD_FAKE_INDEX_PROGRESS
const fakeIndexPhase = fakeIndexPhaseEnv === 'cold' || fakeIndexPhaseEnv === 'refill' ? fakeIndexPhaseEnv : null
const sendIndexProgress = (progress: IndexProgress | null): void => broadcast(IPC.indexProgressChanged, progress)
const indexProgress = new IndexProgressTracker((progress) => {
  if (!fakeIndexPhase) sendIndexProgress(progress)
})
const fakeIndexProgress = fakeIndexPhase ? new IndexProgressTracker(sendIndexProgress) : null
let stopFakeIndexProgress: (() => void) | null = null

const conversationIndex = new LatestTask(
  async () => {
    const resolveRoots = (cwds: readonly string[], missing: ReadonlySet<string>) =>
      getProjectRoots().resolveAll(cwds, missing)
    const store = getMetaStore()
    const freshAtStart = store.pendingCount() === 0
    const progress = passProgress(indexProgress, store.isCold())
    store.beginPass()
    let snapshot: ConversationIndexSnapshot
    try {
      snapshot = await indexConversations(PROJECTS_ROOT, undefined, undefined, {
        resolveRoots,
        resolveMeta: (agent, file) => progress.track(store.resolve(agent, file)),
        previousCodexGap: conversationIndex.peek()?.codexGap ?? null,
        onListed: progress.onListed
      })
    } catch (err) {
      // A later pass would still be cold and start a run of its own, but none may come.
      indexProgress.finish('cold')
      throw err
    }
    // Only a pass that completed may close the launch window and forget unlisted files.
    store.endPass()
    progress.end(store.pendingCount())
    notificationIndexSettled = settleNotificationIndex(freshAtStart, store.pendingCount(), () => void reindexAndBroadcast())
    const visible = retainHiddenSessions(snapshot, hiddenSessionIds)
    return fakeGap ? { ...visible, codexGap: fakeGap } : visible
  },
  (snapshot) => {
    scheduleRevalidation()
    const { groups } = snapshot
    if (snapshot.hiddenSessionIds.length !== hiddenSessionIds.size) {
      hiddenSessionIds = new Set(snapshot.hiddenSessionIds)
      navigation.setHiddenSessions(hiddenSessionIds)
      tabWorkspace?.excludeSessions(hiddenSessionIds)
      for (const id of hiddenSessionIds) {
        tabOwner.delete(id)
        pendingTabClaims.delete(id)
      }
      emitTabsElsewhere()
    }
    // Keep every live Codex terminal's identity honest: a new rollout only lands on disk at its first
    // turn, which is exactly when this re-index fires (the live session goes active). Hand the manager
    // the eligible rollout ids so it can ask the OS which one the Codex process in each terminal
    // actually has open. `groups` is already fully filtered, so archived / non-interactive /
    // zero-message / subagent rollouts can never be bind targets. This both binds a terminal that had
    // no identity and corrects one that has since drifted onto another conversation; either emits
    // `bound` + `active-changed`, so the row re-labels in place and the rollout isn't also shown as a
    // separate row.
    //
    // Deliberately NOT awaited, and deliberately ABOVE the identical-groups early return: the probe
    // shells out to lsof, which must never delay the session-list broadcast, and a pass whose groups
    // are byte-identical to the last one is still a pass where a rollout may have just become
    // observable — returning early before scheduling it would strand exactly the case this handles.
    // The hasCodexToProbe() gate keeps the id set from being built when no Codex session is live at
    // all; this function runs twice a second while anything is live. The manager itself is what stays
    // quiet once every terminal is confirmed, so a settled app does no lsof work.
    if (mgr?.hasCodexToProbe()) {
      const eligibleCodexIds = new Set(
        groups
          .flatMap((g) => g.conversations)
          .filter((c) => c.agent === 'codex')
          .map((c) => c.sessionId)
      )
      void mgr.probeCodexIdentity(eligibleCodexIds)
    }
    // The transcript is the only signal that separates a working agent from a resting one, so the
    // manager needs it to decide which live PTY the cap may stop (see pty/evictionPolicy). Rebuilt
    // from the same pass rather than tracked incrementally: this snapshot IS the current answer,
    // and a conversation that drops out of it correctly becomes unattributable again.
    //
    // `lastActivityAt` is carried even when there is no turn-state, because the pair is what
    // `resolveTurnActivity` needs — the timestamp is what distinguishes a live turn from one a
    // previous process abandoned, and sending only the state would protect every resumed
    // interrupted session forever.
    const byId = new Map<string, ConversationMeta>()
    for (const group of groups) for (const conversation of group.conversations) byId.set(conversation.sessionId, conversation)
    indexedConversations = byId
    mgr?.setTurnSnapshots(byId)
    desktopNotifications?.reconcile(byId, hiddenSessionIds, notificationIndexSettled)
    syncNotifications()
    revealNotificationWhenReady()
    const sig = JSON.stringify(snapshot)
    if (sig !== lastBroadcastSig) {
      lastBroadcastSig = sig
      broadcast(IPC.sessionsChanged, snapshot)
    }
    // After the list is sent, so every window has its first list when the bar leaves: parsing ends
    // before the snapshot is built, and the bar holds full until then.
    indexProgress.finish('cold')
  }
)

/** How often, at most, background revalidation re-indexes to show what it has re-parsed so far. */
const REVALIDATE_REINDEX_MS = 1000
let revalidationScheduled = false
let revalidateReindex: ReturnType<typeof setTimeout> | null = null

/**
 * After the first index is published, re-parse in the background whatever it answered from stale or
 * missing cache entries, re-indexing as results land so the rail settles onto them. Scheduled with
 * a timer rather than run here: this is called from inside the index's own accept step, and a
 * re-index requested there would join the run in progress — holding every caller of the FIRST index
 * until the whole re-parse finished, which is exactly the wait this cache exists to remove.
 */
function scheduleRevalidation(): void {
  if (revalidationScheduled) return
  revalidationScheduled = true
  setTimeout(() => {
    const store = getMetaStore()
    if (store.pendingCount() === 0) return
    indexProgress.start('refill', store.pendingCount())
    store.revalidate((remaining) => {
      indexProgress.setRemaining(remaining)
      if (remaining === 0) {
        indexProgress.finish('refill')
        if (revalidateReindex) clearTimeout(revalidateReindex)
        revalidateReindex = null
        void reindexAndBroadcast()
        return
      }
      revalidateReindex ??= setTimeout(() => {
        revalidateReindex = null
        void reindexAndBroadcast()
      }, REVALIDATE_REINDEX_MS)
    })
  }, 0)
}

/** Re-index both agents' sessions and push the result to the renderer. Swallows transient fs errors. */
function reindexAndBroadcast(queueIfRunning = true): Promise<ConversationIndexSnapshot> {
  return conversationIndex
    .refresh(queueIfRunning)
    .catch(() => conversationIndex.peek() ?? EMPTY_SESSION_INDEX)
}

async function transcriptSource(sessionId: string): Promise<TranscriptSource | null> {
  const claudePath = await resolveSessionFile(sessionId)
  if (claudePath) return { agent: 'claude', path: claudePath }
  const codexPath = await resolveCodexFile(sessionId)
  return codexPath ? { agent: 'codex', path: codexPath } : null
}

const transcriptLoader = new TranscriptLoader(transcriptSource, (source, sessionId, have) =>
  getSessionWorker().transcript(source.agent, source.path, sessionId, have)
)

/** The revision each live session's file had at the last tick, so a push goes out only on change. */
let grewRevisions = new Map<string, string>()
/** A push still waiting on its stats; the next tick skips rather than stacking more on a slow disk. */
let pushingGrowth = false

/**
 * Tell the renderers a live session's file changed, ahead of the index: the index re-parses the file's
 * metadata before its broadcast carries the new revision, and a Formatted view that waited for it
 * would trail the agent by that parse. One stat per live session, no parse. Only sessions whose path
 * a transcript read has already resolved are checked — nobody is viewing the others.
 */
async function pushTranscriptGrowth(sessionIds: readonly string[]): Promise<void> {
  if (pushingGrowth) return
  pushingGrowth = true
  try {
    await statForGrowth(sessionIds)
  } finally {
    pushingGrowth = false
  }
}

async function statForGrowth(sessionIds: readonly string[]): Promise<void> {
  const next = new Map<string, string>()
  await Promise.all(sessionIds.map(async (sessionId) => {
    const source = transcriptLoader.knownSource(sessionId)
    if (!source || isHidden(sessionId)) return
    try {
      const st = await stat(source.path)
      const revision = `${st.mtimeMs}:${st.size}`
      next.set(sessionId, revision)
      if (grewRevisions.get(sessionId) !== revision) broadcast(IPC.transcriptGrew, sessionId, revision)
    } catch {
      // A missing file is the transcript read's to recover; the index will say what it is now.
    }
  }))
  grewRevisions = next
}

/**
 * A terminal that ended having written nothing leaves no conversation behind — a new session stopped
 * before its first message — so Back/Forward must step over its stops, as they do an unbound
 * placeholder's. The index drops empty conversations, so one it lists has messages; one it does not is
 * read fresh, because the index trails a first message by up to a second.
 */
function retireIfEmpty(sessionId: string): void {
  const listed = conversationIndex.peek()?.groups.some((g) => g.conversations.some((c) => c.sessionId === sessionId))
  if (listed) return
  void transcriptLoader.load(sessionId, `exit:${Date.now()}`).then(
    (reply) => {
      if (!reply || reply.transcript.messages.length === 0) navigation.retire(sessionId)
    },
    () => {}
  )
}

/**
 * Which agent CLIs are launchable, probed via the LOGIN+INTERACTIVE shell (`$SHELL -lic`) — the same
 * shell the PtyManager spawns, so this reflects the real PATH a session would get, not the GUI app's
 * minimal process.env. `command -v` prints the resolved path for each that exists and nothing for
 * those that don't (exiting non-zero when one is missing — expected, so we ignore the error and parse
 * stdout). Probed once and cached; the in-flight promise is shared so concurrent callers don't double-probe.
 */
let agentAvailability: AgentAvailability | null = null
let agentAvailabilityProbe: Promise<AgentAvailability> | null = null

function probeAgents(): Promise<AgentAvailability> {
  const shell = process.env.SHELL || '/bin/zsh'
  return new Promise((resolve) => {
    execFile(shell, ['-lic', 'command -v claude; command -v codex'], { timeout: 4000 }, (_err, stdout) => {
      const lines = (typeof stdout === 'string' ? stdout : '').split('\n').map((l) => l.trim())
      const has = (name: string): boolean => lines.some((l) => l === name || l.endsWith('/' + name))
      resolve({ claude: has('claude'), codex: has('codex') })
    })
  })
}

function listAgents(): Promise<AgentAvailability> {
  if (agentAvailability) return Promise.resolve(agentAvailability)
  if (!agentAvailabilityProbe) {
    agentAvailabilityProbe = probeAgents().then((a) => {
      agentAvailability = a
      return a
    })
  }
  return agentAvailabilityProbe
}

/** Resolve a sessionId to its JSONL path. The filename stem IS the sessionId. */
async function resolveSessionFile(sessionId: string): Promise<string | null> {
  if (!/^[a-f0-9-]{8,}$/i.test(sessionId)) return null
  try {
    const dirs = await readdir(PROJECTS_ROOT)
    for (const d of dirs) {
      const p = join(PROJECTS_ROOT, d, `${sessionId}.jsonl`)
      if (existsSync(p)) return p
    }
  } catch {
    /* projects root may not exist */
  }
  return null
}

/** Open an http(s) URL in the system browser; ignore anything else. */
export function openExternalUrl(url: string): void {
  if (/^https?:\/\//.test(url)) shell.openExternal(url)
}

/**
 * Pop the native context menu for a transcript link. Native (rather than an in-app menu like the
 * conversation-row one) because macOS already draws this correctly in both themes, flips it near the
 * screen edge, and dismisses it properly — and because an OS menu isn't anchored to a DOM node, so the
 * transcript's own scroll churn can't close it. (The rail's custom menu has a comment about exactly
 * that: a document-wide scroll listener was slammed shut by the transcript re-pinning on open.)
 *
 * COPY IS UNGATED, OPEN IS NOT. Writing to the clipboard is inert, so any href a transcript carries can
 * be copied — that's what makes a file path useful here. Launching is the dangerous half: the http(s)
 * gate on Open is what stops transcript content, which the agent wrote rather than the user, from
 * turning the app into a launcher for arbitrary schemes or local executables.
 */
export function popLinkContextMenu(url: string, win: BrowserWindow | null): void {
  if (!url) return
  const openable = /^https?:\/\//.test(url)
  // A bare path (relative, absolute, or ~-rooted) has no URL scheme; anything with one reads as a link.
  const isPath = !/^[a-z][a-z0-9+.-]*:/i.test(url)
  const items: MenuItemConstructorOptions[] = [
    { label: isPath ? 'Copy Path' : 'Copy Link', click: () => clipboard.writeText(url) }
  ]
  if (openable) {
    items.push(
      { type: 'separator' },
      { label: 'Open Link in Browser', click: () => openExternalUrl(url) }
    )
  }
  Menu.buildFromTemplate(items).popup(win ? { window: win } : undefined)
}

/**
 * Pop the native context menu for an inline code span. Native for the same reasons as the link menu
 * above; unlike that one it needs no scheme gating, because writing to the clipboard is inert and there
 * is no launching half.
 *
 * The payload is the code WITHOUT its backticks, and deliberately without regard to the "Copy as
 * markdown" preference. A selection can express either intent — the markers travel or they don't,
 * depending on where its ends fall — but this gesture can only mean one thing.
 */
export function popCodeContextMenu(code: string, win: BrowserWindow | null): void {
  if (!code) return
  Menu.buildFromTemplate([
    { label: 'Copy Code', click: () => clipboard.writeText(code) }
  ]).popup(win ? { window: win } : undefined)
}

/**
 * Pop the NATIVE context menu for a tab and resolve with what was chosen (null if dismissed). The
 * renderer builds the list (conversationMenu) — the same one the rail row's menu renders — so this only
 * turns it into menu items. Native for the same reasons as the link and code menus above, plus one
 * specific to a strip: an OS menu isn't anchored to a DOM node, so the strip scrolling out from under
 * it cannot close it. A destructive entry cannot be colored in a native menu; its label says enough.
 *
 * Resolution is settle-once. A click resolves immediately with its action; the close callback
 * resolves `null` only if nothing was picked, and is deferred a tick because the ordering of a menu
 * item's `click` against the popup's close callback is not something to rely on.
 *
 * No accelerator is attached to Close tab here even though ⌘W performs it. A popup-menu accelerator
 * would register a second binding for a chord the File menu already owns; the label alone is enough,
 * and the item is reached by pointer anyway.
 */
export function popTabContextMenu(
  entries: ConversationMenuEntry[],
  win: BrowserWindow | null
): Promise<ConversationMenuAction | null> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (action: ConversationMenuAction | null): void => {
      if (settled) return
      settled = true
      resolve(action)
    }
    const items: MenuItemConstructorOptions[] = entries.map((e) =>
      'separator' in e ? { type: 'separator' } : { label: e.label, click: () => finish(e.action) }
    )
    if (items.length === 0) {
      finish(null)
      return
    }
    Menu.buildFromTemplate(items).popup({
      ...(win ? { window: win } : {}),
      callback: () => setTimeout(() => finish(null), 0)
    })
  })
}

/** A menu list from a renderer, kept only if every entry is one this app defines. */
function parseMenuEntries(value: unknown): ConversationMenuEntry[] | null {
  if (!Array.isArray(value)) return null
  const known: readonly string[] = CONVERSATION_MENU_ACTIONS
  const out: ConversationMenuEntry[] = []
  for (const e of value) {
    if (e && typeof e === 'object' && (e as { separator?: unknown }).separator === true) out.push({ separator: true })
    else if (
      e &&
      typeof e === 'object' &&
      typeof (e as { label?: unknown }).label === 'string' &&
      known.includes((e as { action?: unknown }).action as string)
    ) {
      out.push({ action: (e as { action: ConversationMenuAction }).action, label: (e as { label: string }).label })
    } else return null
  }
  return out
}

export function registerIpc(): void {
  initializeNotifications()
  mgr = new PtyManager({
    claudeParkedJobs: { sessionsRoot: join(os.homedir(), '.claude', 'sessions') },
    // A resumed conversation is always indexed, so its row takes its folder from the index, never from
    // its terminal — and its cwd may sit on a volume the index could not verify. So only a new session
    // walks; a resume reads what the index already resolved, without touching the disk.
    resolveProjectRoot: (cwd, origin) => getProjectRoots().resolve(cwd, origin === 'new').root,
    // Keeps the typed launch line out of a zsh user's history (see pty/shellHistory.ts).
    zshShimDir: join(app.getPath('userData'), 'zsh')
  })
  mgr.on('data', (ptyId: string, data: string) =>
    sendToWindow(ptyOwner.get(ptyId) ?? null, IPC.ptyData, ptyId, data)
  )
  // Deliberately touches no manager: `disposeIpc` kills every PTY and then clears `mgr`, while
  // node-pty delivers the resulting exits asynchronously — so anything dereferencing it here throws
  // during quit. Nothing needs to: a dead ptyId left in the visible set can never match a future
  // one, since ids are freshly generated and never reused, and the eviction policy only ever reads
  // that set for PTYs currently alive.
  mgr.on('exit', (ptyId: string, code: number | null, sessionId: string, provisional: boolean) => {
    correctedNotificationPtys.delete(ptyId)
    initialNotificationBindings.delete(ptyId)
    boundTabReservations.discardPty(ptyId)
    ptyOwner.delete(ptyId)
    if (provisional) navigation.retire(sessionId)
    else retireIfEmpty(sessionId)
    broadcast(IPC.ptyExit, ptyId, code)
  })
  mgr.on('active-changed', () => emitActive())
  mgr.on('identity-confirmed', () => syncNotifications())
  // A Codex PTY's sessionId changed. `kind` must be forwarded: it tells the renderer whether this
  // replaced a placeholder (everything keyed to it migrates) or corrected a terminal onto a different
  // real conversation (CONVERSATION-owned state — persisted seen/unread, earlier history stops —
  // stays put, while terminal-owned state — selection, current stop, surface, rail position — follows the
  // terminal). See PtyBindKind.
  mgr.on('bound', (ptyId: string, oldId: string, newId: string, kind: PtyBindKind) => {
    if (kind === 'initial') {
      initialNotificationBindings.set(ptyId, { from: oldId, to: newId })
      notificationTracker?.bindInitial(ptyId, oldId, newId)
    } else correctedNotificationPtys.set(ptyId, Date.now())
    boundTabReservations.discardPty(ptyId)
    const tabWindow = retireInitialTabClaim(
      tabOwner,
      kind,
      oldId,
      newId,
      pendingTabClaims
    )
    const adoptionToken = tabWindow == null ? null : randomUUID()
    if (adoptionToken && tabWindow != null) {
      boundTabReservations.reserve(adoptionToken, {
        windowId: tabWindow, ptyId, sessionId: newId, fromSessionId: null
      })
    }
    if (kind === 'initial') navigation.rekey(oldId, newId)
    if (kind === 'initial') emitTabsElsewhere()
    const terminalOwner = ptyOwner.get(ptyId)
    for (const w of BrowserWindow.getAllWindows()) {
      if (w.isDestroyed()) continue
      w.webContents.send(
        IPC.ptyBound,
        ptyId,
        oldId,
        newId,
        kind,
        terminalOwner === w.webContents.id,
        tabWindow === w.webContents.id ? adoptionToken : null
      )
    }
  })

  // Warm the agent-availability probe now so the first New-menu open is instant (it's cached).
  void listAgents()

  // --- conversations (read-only) ---
  ipcMain.handle(IPC.sessionsList, () => conversationIndex.get().catch(() => unavailableSessionIndex(hiddenSessionIds)))
  ipcMain.handle(IPC.indexProgressGet, () => (fakeIndexProgress ?? indexProgress).current())
  if (fakeIndexProgress && fakeIndexPhase) stopFakeIndexProgress = simulateIndexProgress(fakeIndexProgress, fakeIndexPhase)
  ipcMain.handle(IPC.sessionsGet, async (_e, sessionId: string, revision: string) => {
    await conversationIndex.get()
    if (isHidden(sessionId)) return null
    const reply = await transcriptLoader.load(sessionId, revision)
    return isHidden(sessionId) ? null : reply?.transcript ?? null
  })
  ipcMain.handle(IPC.sessionsGetTail, async (_e, sessionId: string, revision: string, have: TranscriptHave | null) => {
    await conversationIndex.get()
    if (isHidden(sessionId)) return null
    const reply = await transcriptLoader.load(sessionId, revision, have)
    return isHidden(sessionId) ? null : reply
  })
  // Set/clear a conversation's title, then re-index + broadcast IMMEDIATELY so the new title lands in
  // the UI now rather than when the watcher/poll next fires. Dispatch by agent: a Claude session has a
  // JSONL file (we append its own `custom-title` line); otherwise it's Codex — the sessionId IS the
  // app-server threadId, and the rename writes Codex's own DB (`threads.title`), which the re-index's
  // title read then surfaces (the rollout is untouched).
  ipcMain.handle(IPC.sessionsRename, async (_e, sessionId: string, title: string): Promise<boolean> => {
    await conversationIndex.get()
    if (isHidden(sessionId)) return false
    const claudeFp = await resolveSessionFile(sessionId)
    try {
      if (isHidden(sessionId)) return false
      if (claudeFp) await appendCustomTitle(claudeFp, sessionId, title)
      else await renameCodexThread(sessionId, title.trim())
      await reindexAndBroadcast()
      return true
    } catch {
      return false
    }
  })

  // --- live sessions (explicit spawn only) ---
  // The spawning window owns the terminal it started. That is the only implicit assignment; every
  // later move is an explicit claim.
  ipcMain.handle(IPC.ptyResume, async (e, sessionId: string, cwd: string, agent: AgentKind, title?: string) => {
    const { groups } = await conversationIndex.get()
    if (isHidden(sessionId)) throw new Error('This conversation is hidden')
    // Read at resume time: the session may have changed mode since it was last indexed.
    let permissionMode: string | null = null
    if (agent === 'claude') {
      permissionMode = await resumePermissionMode(groups, sessionId, async () => {
        const file = await resolveSessionFile(sessionId)
        return file ? readLatestPermissionMode(file) : null
      })
      if (isHidden(sessionId)) throw new Error('This conversation is hidden')
    }
    const existing = mgr!.findBySession(sessionId)
    if (existing) {
      await transferTerminal(existing.ptyId, e.sender.id, () => !isHidden(sessionId))
      return forWindow([existing], e.sender.id)[0]
    }
    const st = mgr!.resume(sessionId, cwd, agent, title, (spawned) => {
      ptyOwner.set(spawned.ptyId, e.sender.id)
    }, permissionMode)
    // A terminal is where banners come from, so its start is when macOS is asked for permission.
    void desktopNotifications?.requestAccess()
    return forWindow([st], e.sender.id)[0]
  })
  ipcMain.handle(IPC.ptyStartNew, (e, cwd: string, agent: AgentKind) => {
    // Guard a folder that is gone — a rail folder's agent logo can point at a deleted or renamed
    // directory: reject, so the renderer falls back to the chooser instead of node-pty throwing on it.
    if (!existsSync(cwd)) throw new Error(`Directory no longer exists: ${cwd}`)
    const st = mgr!.startNew(cwd, agent, (spawned) => {
      ptyOwner.set(spawned.ptyId, e.sender.id)
    })
    void desktopNotifications?.requestAccess()
    return forWindow([st], e.sender.id)[0]
  })
  ipcMain.handle(IPC.ptyClaim, (e, ptyId: string) => transferTerminal(ptyId, e.sender.id, () => {
    const pty = mgr?.list().find((p) => p.ptyId === ptyId)
    return !!pty && !isHidden(pty.sessionId)
  }))
  ipcMain.on(
    IPC.ptySnapshotReply,
    (e, requestId: string, ptyId: string, snapshot: PtySnapshot | null) => {
      const pending = pendingSnapshots.get(requestId)
      if (!pending || pending.ownerId !== e.sender.id || pending.ptyId !== ptyId) return
      clearTimeout(pending.timer)
      pendingSnapshots.delete(requestId)
      pending.resolve(snapshot)
    }
  )
  ipcMain.on(IPC.ptySnapshotRestored, (e, ptyId: string) => {
    if (ptyOwner.get(ptyId) === e.sender.id) mgr!.repaint(ptyId)
  })
  ipcMain.on(IPC.ptyInput, (e, ptyId: string, data: string) => {
    if (ptyOwner.get(ptyId) === e.sender.id) mgr!.write(ptyId, data)
  })
  ipcMain.on(IPC.ptyResize, (e, ptyId: string, cols: number, rows: number) => {
    if (ptyOwner.get(ptyId) === e.sender.id) mgr!.resize(ptyId, cols, rows)
  })
  // Deliberately NOT owner-gated, unlike input and resize: those mutate a terminal and must come
  // from its owner, whereas this only says "this window is showing these", which is true of a
  // non-owning window displaying a claimable terminal too.
  ipcMain.on(IPC.ptyVisible, (e, ptyIds: string[]) => {
    visiblePtysByWindow.set(e.sender.id, new Set(ptyIds))
    mgr?.setVisiblePtyIds(unionVisiblePtys())
  })
  ipcMain.on(IPC.ptyUsed, (e, ptyId: string) => {
    if (ptyOwner.get(ptyId) === e.sender.id) mgr!.markUsed(ptyId)
  })
  ipcMain.on(IPC.ptyKill, (_e, ptyId: string) => mgr!.kill(ptyId))
  ipcMain.on(IPC.ptyFlowPause, (e, ptyId: string) => {
    if (ptyOwner.get(ptyId) === e.sender.id) {
      mgr!.setOutputPaused(ptyId, `renderer:${e.sender.id}`, true)
    }
  })
  ipcMain.on(IPC.ptyFlowResume, (e, ptyId: string) => {
    if (ptyOwner.get(ptyId) === e.sender.id) {
      mgr!.setOutputPaused(ptyId, `renderer:${e.sender.id}`, false)
    }
  })
  ipcMain.on(IPC.ptySetMaxLive, (_e, n: number) => mgr!.setMaxLive(n))
  ipcMain.handle(IPC.ptyActiveList, (e) => forWindow(mgr!.list(), e.sender.id))
  ipcMain.handle(IPC.agentsAvailable, () => listAgents())

  // --- misc ---
  ipcMain.handle(IPC.dialogPickDirectory, async () => {
    const r = await dialog.showOpenDialog({
      properties: ['openDirectory', 'createDirectory'],
      title: 'Choose a directory for the new conversation'
    })
    if (r.canceled || r.filePaths.length === 0) return null
    return r.filePaths[0]
  })
  ipcMain.on(IPC.openExternal, (_e, url: string) => openExternalUrl(url))
  ipcMain.on(IPC.linkContextMenu, (e, url: string) =>
    popLinkContextMenu(url, BrowserWindow.fromWebContents(e.sender))
  )
  ipcMain.on(IPC.codeContextMenu, (e, code: string) =>
    popCodeContextMenu(code, BrowserWindow.fromWebContents(e.sender))
  )
  ipcMain.handle(IPC.tabContextMenu, (e, value: unknown) => {
    const entries = parseMenuEntries(value)
    return entries ? popTabContextMenu(entries, BrowserWindow.fromWebContents(e.sender)) : null
  })
  // ---- dragging a tab between windows ----
  // The referee. While a mouse button is held the OS delivers every move to the window the drag began
  // in, so no other window can see the pointer over itself; main is the only party that can. It reads
  // the cursor ON DEMAND — never on a timer — and only between dragBegin and drop/cancel.
  ipcMain.on(IPC.tabDragBegin, (e, value: unknown) => {
    const parsed = parseTabDragPayload(value)
    const payload = parsed ? visibleTabDrag(parsed, hiddenSessionIds) : null
    if (!payload) return
    tabDrag = { sourceId: e.sender.id, payload, hoveringId: null }
  })
  // Resolved from the cursor and window bounds alone, never by asking the source renderer whether the
  // pointer has left its own viewport: a detached window is CASCADED off the one that spawned it, so
  // the two overlap, and a pointer over the second is still inside the first's rectangle. The renderer
  // would answer "no", and every cross-window drop would cancel.
  //
  // So: the source is excluded from the search, and any OTHER window containing the cursor wins. The
  // one case this reads wrongly is a source window sitting ON TOP of another and the release landing
  // over its own body — that resolves to the window underneath. The drop highlight appears on whichever
  // window would receive it, before the button comes up, so the guess is at least visible.
  ipcMain.on(IPC.tabDragHover, (e) => {
    if (!tabDrag || tabDrag.sourceId !== e.sender.id) return
    const target = windowUnderCursor(tabDrag.sourceId)
    const id = target ? target.webContents.id : null
    if (id === tabDrag.hoveringId) return
    sendToWindow(tabDrag.hoveringId, IPC.tabDragLeave)
    tabDrag.hoveringId = id
    sendToWindow(id, IPC.tabDragOver)
  })
  ipcMain.handle(IPC.tabDragDrop, (e): TabDropOutcome => {
    const drag = tabDrag
    endTabDrag()
    if (!drag || drag.sourceId !== e.sender.id) return 'canceled'
    const payload = visibleTabDrag(drag.payload, hiddenSessionIds)
    if (!payload) return 'canceled'
    const target = windowUnderCursor(drag.sourceId)
    if (target) {
      claimTabsForWindow(target.webContents.id, payload.sessionIds)
      target.webContents.send(IPC.tabDropHere, payload)
      navigation.reveal(e.sender.id, payload.activeSessionId, 'persistent')
      return 'moved'
    }
    // No other window under the cursor. Over the source's own body means the user released somewhere
    // that is not a strip, which does nothing; over the desktop is the detach gesture.
    if (cursorInWindow(drag.sourceId)) return 'canceled'
    const opened = openWindow?.({
      ...payload,
      restoredTabs: null,
      primary: false,
      collapseRail: true
    })
    if (opened) claimTabsForWindow(opened.webContents.id, payload.sessionIds)
    return 'detached'
  })
  ipcMain.on(IPC.tabDragCancel, () => endTabDrag())

  // ---- one tab per conversation, across every window ----
  ipcMain.on(IPC.tabsChanged, (e, sessionIds: string[]) => {
    if (!Array.isArray(sessionIds)) return
    setWindowTabs(
      e.sender.id,
      sessionIds.filter((id): id is string => typeof id === 'string' && !!id)
    )
  })
  ipcMain.on(IPC.tabWorkspaceChanged, (e, layout: unknown) => {
    tabWorkspace?.update(e.sender.id, layout)
  })
  ipcMain.handle(IPC.tabWorkspaceActivate, (e) => tabWorkspace?.layoutFor(e.sender.id) ?? null)
  ipcMain.on(IPC.tabWorkspaceActivated, async (e) => {
    const layouts = await tabWorkspace?.takeDormant(
      conversationIndex.get(),
      () => mgr !== null && !e.sender.isDestroyed()
    )
    for (const layout of layouts ?? []) {
      openWindow?.({
        sessionIds: [],
        activeSessionId: null,
        restoredTabs: layout,
        primary: false,
        collapseRail: true
      })
    }
    notificationRestore.waitingForLayouts = false
    revealNotificationWhenReady()
  })
  ipcMain.on(IPC.tabWorkspaceClear, () => tabWorkspace?.clear())
  // "Show me this" for a conversation another window already holds: focus that window and bring its
  // tab forward. The tab does NOT come here — the user asked to see the conversation, not to
  // rearrange their windows.
  ipcMain.on(IPC.conversationReveal, (e, sessionId: string, mode: TabOpenMode) => {
    if (mode !== 'preview' && mode !== 'persistent') return
    navigation.reveal(e.sender.id, sessionId, mode)
  })
  ipcMain.on(IPC.navigationReport, (e, visit: NavigationVisit | null, record: boolean, revision: number) => {
    navigation.report(e.sender.id, visit, record, revision)
  })
  ipcMain.on(IPC.navigationStep, (e, direction: number) => {
    if (direction === -1 || direction === 1) navigation.go(e.sender.id, direction)
  })
  ipcMain.on(IPC.navigationInterrupt, (e, revision: number, opensWindow: boolean) =>
    navigation.intent(e.sender.id, revision, opensWindow === true))
  ipcMain.on(IPC.navigationComplete, (e, requestId: number, visit: NavigationVisit | null) => {
    navigation.complete(e.sender.id, requestId, visit)
  })
  ipcMain.handle(IPC.navigationStateGet, () => navigation.availability)
  ipcMain.handle(IPC.notificationSettings, (_e, waitForAccess: unknown) => desktopNotifications!.settings(waitForAccess === true))
  ipcMain.handle(IPC.notificationUpdate, (_e, patch: unknown) => desktopNotifications!.update(patch))
  ipcMain.handle(IPC.notificationTest, () => desktopNotifications!.test())
  ipcMain.on(IPC.notificationVisible, (e, ids: unknown) => {
    if (!Array.isArray(ids)) return
    visibleConversations.set(e.sender.id, new Set(ids.filter((id): id is string => typeof id === 'string' && !!id).slice(0, 2)))
    syncNotifications()
  })
  ipcMain.on(IPC.notificationRead, (_e, ids: unknown) => {
    if (!Array.isArray(ids)) return
    const read = namedNotificationIds(new Set(ids.filter((id): id is string => typeof id === 'string' && !!id)), initialNotificationBindings)
    notificationTracker?.read([...read])
    desktopNotifications?.clear(read)
  })
  ipcMain.on(IPC.conversationResume, (e, sessionId: string) => {
    if (isHidden(sessionId)) return
    const owner = tabOwner.get(sessionId)
    if (owner == null || owner === e.sender.id) return
    for (const w of BrowserWindow.getAllWindows()) {
      if (w.isDestroyed() || w.webContents.id !== owner) continue
      w.focus()
      w.webContents.send(IPC.tabResume, sessionId)
    }
  })
  // An explicit placement (Open to the Side) for a conversation another window holds. Relocating is
  // what was asked for, so that window gives the tab up; the caller opens it locally itself, and the
  // register corrects itself when both windows report their sets.
  ipcMain.on(IPC.conversationClaim, (e, sessionId: string) => {
    claimTabsForWindow(e.sender.id, [sessionId])
  })
  ipcMain.handle(IPC.tabShouldRelease, (e, sessionId: string) => {
    return shouldReleaseTab(tabOwner, e.sender.id, sessionId)
  })
  ipcMain.handle(IPC.tabReserveBound, (e, ptyId: string, oldSessionId: string, sessionId: string): string | null => {
    if (isHidden(sessionId)) return null
    if (!canReserveTabForBoundPty(
      ptyOwner,
      mgr?.list() ?? [],
      e.sender.id,
      ptyId,
      sessionId
    )) return null
    const token = randomUUID()
    boundTabReservations.reserve(token, { windowId: e.sender.id, ptyId, sessionId, fromSessionId: oldSessionId })
    return token
  })
  ipcMain.on(IPC.tabCommitBound, (e, token: string) => {
    const reservation = boundTabReservations.take(token, e.sender.id)
    if (!reservation || isHidden(reservation.sessionId)) return
    if (reservation.fromSessionId) {
      navigation.retarget(reservation.windowId, reservation.fromSessionId, reservation.sessionId)
    }
    claimTabsForWindow(reservation.windowId, [reservation.sessionId])
  })
  ipcMain.on(IPC.tabCancelBound, (e, token: string) => {
    boundTabReservations.take(token, e.sender.id)
  })

  // The ⌘W fallback: the renderer asks for its own window to close when it has no tab to close.
  ipcMain.on(IPC.windowClose, (e) => BrowserWindow.fromWebContents(e.sender)?.close())
  // Open one or more conversations in a new window — the same app with the rail hidden, the browser
  // one click on the title bar's sidebar button away, rather than a second cut-down shell that would
  // have to reimplement it. A group moved here lands in ONE window holding all of them, not one
  // window each.
  ipcMain.on(IPC.windowOpenConversation, (e, value: unknown) => {
    const parsed = parseTabDragPayload(value)
    const payload = parsed ? visibleTabDrag(parsed, hiddenSessionIds) : null
    if (!payload) return
    const opened = openWindow?.({
      ...payload,
      restoredTabs: null,
      primary: false,
      collapseRail: true
    })
    if (opened) claimTabsForWindow(opened.webContents.id, payload.sessionIds)
  })
  // ⇧⌘N: a fresh window onto the new-conversation chooser, with the rail hidden like any other window
  // beyond the first — the title bar's sidebar button brings it back. `preselect` is the sender's
  // folder, so "new window here" starts where the user was.
  // Given an agent too, the window starts that conversation rather than offering the chooser.
  ipcMain.on(IPC.windowOpenNew, (_e, preselect: unknown, agent: unknown) => {
    const dir = typeof preselect === 'string' ? preselect : null
    openWindow?.({
      sessionIds: [],
      activeSessionId: null,
      restoredTabs: null,
      primary: false,
      collapseRail: true,
      newConversation:
        dir !== null && (agent === 'claude' || agent === 'codex') ? { preselect: dir, agent } : { preselect: dir }
    })
  })
  ipcMain.on(IPC.menuSetTabsEnabled, (_e, enabled: unknown) => {
    setTabsMenuEnabled(enabled === true)
    if (enabled === false) {
      notificationRestore.waitingForLayouts = false
      revealNotificationWhenReady()
    }
  })
  // Keep the OS window background in lockstep with the renderer's theme, so a live window resize
  // fills newly-exposed regions with the current --paper instead of flashing the other theme.
  ipcMain.on(IPC.windowSetBackgroundColor, (e, color: string) =>
    BrowserWindow.fromWebContents(e.sender)?.setBackgroundColor(color)
  )
  // Re-align the native macOS traffic lights to the current page zoom (the renderer pings on every
  // resize). Native buttons can't scale, but repositioning keeps them centered + proportionally
  // gapped to the title bar's first control — "zoom in place" (see trafficLights.ts). The reply is the
  // title bar's left inset for that zoom, which keeps its first control clear of the buttons.
  ipcMain.handle(IPC.windowSyncTrafficLights, (e) =>
    syncTrafficLights(BrowserWindow.fromWebContents(e.sender))
  )
  // Apply the user's "dark icon" preference to the macOS dock. The renderer pushes the current choice
  // on mount + on toggle (main can't read renderer localStorage). A runtime dock image is shown
  // exactly as given, without the system's own icon treatment (macOS 26 draws its Liquid Glass edges
  // and highlights only on the bundle icon), so the packaged app overrides the dock only for the
  // dark opt-in and otherwise clears the override (`null` restores the bundle icon; Electron's types
  // omit it). The dark PNG ships via electron-builder `extraResources`; dev reads build/ and keeps
  // setting icon.png, since an unpackaged bundle's own icon is Electron's. No-op off macOS / when the
  // dock is unavailable.
  ipcMain.on(IPC.windowSetDockIcon, (_e, dark: boolean) => {
    if (process.platform !== 'darwin' || !app.dock) return
    if (!dark && app.isPackaged) {
      app.dock.setIcon(null as unknown as NativeImage)
      return
    }
    const file = dark ? 'icon-dark.png' : 'icon.png'
    const iconPath = app.isPackaged
      ? join(process.resourcesPath, file)
      : join(app.getAppPath(), 'build', file)
    const img = nativeImage.createFromPath(iconPath)
    if (!img.isEmpty()) app.dock.setIcon(img)
  })
  // Seed the renderer's focus flag on mount; every change after that arrives via the
  // IPC.windowFocusChanged push (see windowFocus.ts — main is the sole authority).
  ipcMain.handle(
    IPC.windowIsFocused,
    (e) => {
      const focused = BrowserWindow.fromWebContents(e.sender)?.isFocused() ?? false
      if (focused) navigation.focused(e.sender.id)
      return focused
    }
  )

  // --- self-update: the check compares the build commit to main via Git; a `behind` result starts a
  // background build (UpdateRunner) whose staged result applies at quit. `updatesRun` is Try again. ---
  ipcMain.handle(IPC.updatesGetInfo, () => buildInfo())
  ipcMain.handle(IPC.updatesCheck, (_e, force: boolean) => updateChecks.check(force === true))
  ipcMain.handle(IPC.updatesCheckStateGet, () => updateChecks.state)
  ipcMain.handle(IPC.updatesRun, () => updateRunner.retry())
  ipcMain.handle(IPC.updatesRunStateGet, () => updateRunner.state)
  ipcMain.on(IPC.updatesRelaunch, () => void updateRunner.relaunchWhenCurrent())
  powerMonitor.on('resume', onUpdateCheckWake)
  if (process.env.SWITCHBOARD_SMOKE !== '1' && process.env.SWITCHBOARD_FAKE_UPDATING !== '1') {
    updateChecks.start()
  }

  // --- live re-index on file changes (structural: new conversations, renames, other windows) ---
  watcher = new SessionWatcher({
    projectsRoot: PROJECTS_ROOT,
    onChange: () => void reindexAndBroadcast()
  })
  watcher.start()

  // --- live turn-state: recent-activity-gated periodic re-index ---
  // The watcher catches structural changes, but Codex's lazy / boundary-clustered rollout flushes
  // mean a change event often arrives only once a turn is already complete. So
  // re-index on a timer while a live session produced output within LIVE_INDEX_WINDOW_MS — the active
  // turn AND a short tail after it (so the turn-end marker is caught by this fast poll). The gate
  // makes a truly idle session free; the in-flight guard keeps a slow re-index from stacking.
  let ticking = false
  liveTick = setInterval(() => {
    if (!mgr) return
    const now = Date.now()
    const active = mgr.list().filter((s) => now - s.lastActivity < LIVE_INDEX_WINDOW_MS)
    if (active.length === 0) return
    // Not behind `ticking`: the push exists so a Formatted view does not wait on a slow re-index.
    void pushTranscriptGrowth(active.map((s) => s.sessionId))
    if (ticking) return
    ticking = true
    void reindexAndBroadcast().finally(() => {
      ticking = false
    })
  }, LIVE_TICK_MS)
}

export function stopNotifications(withdrawalGraceMs: number): Promise<void> | undefined {
  notificationTracker?.dispose()
  notificationTracker = null
  pendingNotificationVisit = null
  return desktopNotifications?.dispose(withdrawalGraceMs)
}

export function disposeIpc(): void {
  updateChecks.dispose()
  powerMonitor.off('resume', onUpdateCheckWake)
  if (liveTick) {
    clearInterval(liveTick)
    liveTick = null
  }
  watcher?.stop()
  watcher = null
  stopFakeIndexProgress?.()
  stopFakeIndexProgress = null
  sessionWorker?.close()
  for (const pending of pendingSnapshots.values()) {
    clearTimeout(pending.timer)
    pending.resolve(null)
  }
  pendingSnapshots.clear()
  mgr?.killAll()
  mgr = null
}
