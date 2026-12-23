import { Fragment, useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import {
  AppWindow,
  ArrowDownCircle,
  Bell,
  Close,
  DashedCircle,
  Flask,
  Help,
  Keyboard,
  LifeBuoy,
  Palette,
  Reset,
  Warning
} from './icons'
import { DOT_COLOR_COMMIT_MS, DOT_COLOR_PLACEHOLDER, shouldCommit } from '../lib/dotColor'
import { SLIDER_STEPS, positionForValue, valueForPosition } from '../lib/maxLiveScale'
import { AGENTS, type AgentKind } from '@shared/types'
import type { ThemeMode } from '../lib/theme'
import type { TabLayout } from '../lib/tabLayoutPreference'
import type { RailDensity } from '../lib/sidebarPrefs'
import type { Updates } from '../lib/useUpdates'
import { useSyncedAnimation } from '../lib/useSyncedAnimation'
import AgentLogo from './AgentLogo'
import UpdatesSetting from './UpdatesSetting'
import NotificationSettings from './NotificationSettings'
import { SettingRow } from './prefs/SettingRow'
import { Segmented } from './prefs/Segmented'
import { Toggle } from './prefs/Toggle'
import { PopupMenu, type PopupOption } from './prefs/PopupMenu'

const THEME_MODES: { value: ThemeMode; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' }
]

const RAIL_DENSITIES: { value: RailDensity; label: string }[] = [
  { value: 'compact', label: 'Compact' },
  { value: 'spacious', label: 'Spacious' }
]

const ICON_VARIANTS = [
  { value: false, label: 'Light' },
  { value: true, label: 'Dark' }
]

const TAB_LAYOUTS: { value: TabLayout; label: string }[] = [
  { value: 'wrap', label: 'Wrap' },
  { value: 'scroll', label: 'Scroll' }
]

const AGENT_OPTIONS: PopupOption<'none' | AgentKind>[] = [
  { value: 'none', label: 'No default', icon: <DashedCircle size={13} strokeWidth={1.3} className="sb-popup-icon-none" /> },
  ...(['claude', 'codex'] as AgentKind[]).map((a) => ({
    value: a,
    label: AGENTS[a].label,
    icon: <AgentLogo agent={a} size={13} decorative />
  }))
]

// The longer explanations, each behind its setting's ⓘ.
const TABS_TIP =
  'Keep several conversations open at once in a tab strip, split the view into two panes, and open conversations in their own windows. Clicking a conversation previews it in a replaceable tab; double-clicking, resuming or typing in it keeps that tab. Turn this off to show one conversation at a time.'
const TAB_OVERFLOW_TIP =
  'When tabs don’t fit on one row, wrap them onto more rows or scroll the strip sideways.'
const COPY_TIP =
  'Markdown preserves formatting inside broader selections; Plain text copies the text as shown. Exact component selections copy their content, and copy buttons copy their complete content in the chosen format.'

const COPY_FORMATS: PopupOption<'markdown' | 'plain'>[] = [
  { value: 'markdown', label: 'Markdown' },
  { value: 'plain', label: 'Plain text' }
]
const AGENT_TIP = 'Preselects this agent when you start a new conversation with ⌘N or a folder’s pencil.'
const LIVE_FIRST_TIP =
  'Turning this on moves live conversations above the rest. While it’s on, a conversation moves down when it stops.'
const DOT_COLOR_TIP =
  'Recolors the liveness dot in every state; other cobalt marks are unchanged. Adjusted as needed to stay legible in both themes — the samples show the result.'

// The info-tooltip copy for the live-sessions cap — mirrors the capacity modal, plus the
// raise-it-at-your-own-risk note the modal omits. Shown via a wide (wrapping) tooltip.
const CAP_TIP =
  "Each live session is a real agent process with its own terminal. At the limit, starting another reclaims whichever session has been idle longest — sessions still working are never stopped, and you're never blocked from starting a new one. Raising the limit means a higher cap on resource consumption: more memory, CPU, and GPU per live terminal. This is intended to prevent agent processes from overwhelming your machine. Increase at your own risk."

type Page = 'appearance' | 'application' | 'notifications' | 'beta' | 'updates' | 'shortcuts' | 'faq' | 'help'

interface NavItem {
  page: Page
  label: string
  Icon: (p: { size?: number }) => ReactNode
}

// Three sections under hairlines, each alphabetical: the settings pages, the reference pages, then
// Beta Features on its own. The `application` page is labeled General.
const NAV: NavItem[][] = [
  [
    { page: 'appearance', label: 'Appearance', Icon: Palette },
    { page: 'application', label: 'General', Icon: AppWindow },
    { page: 'notifications', label: 'Notifications', Icon: Bell },
    { page: 'updates', label: 'Updates', Icon: ArrowDownCircle }
  ],
  [
    { page: 'faq', label: 'FAQ', Icon: Help },
    { page: 'help', label: 'Help', Icon: LifeBuoy },
    { page: 'shortcuts', label: 'Keyboard Shortcuts', Icon: Keyboard }
  ],
  [{ page: 'beta', label: 'Beta Features', Icon: Flask }]
]

interface Shortcut {
  keys: string[]
  desc: string
}
interface Group {
  title: string
  items: Shortcut[]
}
interface Faq {
  q: string
  a: ReactNode
}

function LivenessLegend() {
  const busyRef = useSyncedAnimation<HTMLSpanElement>('busy')
  const askingRef = useSyncedAnimation<HTMLSpanElement>('asking')
  return (
    <ul className="sb-faq-legend">
      <li>
        <span className="sb-faq-dot">
          <span className="sb-dot busy" ref={busyRef} />
        </span>
        <span>
          <strong>Breathing</strong>: the agent is working
        </span>
      </li>
      <li>
        <span className="sb-faq-dot">
          <span className="sb-dot asking" ref={askingRef} />
        </span>
        <span>
          <strong>Pulsing ripple</strong>: the agent is waiting on your reply
        </span>
      </li>
      <li>
        <span className="sb-faq-dot">
          <span className="sb-dot awaiting" />
        </span>
        <span>
          <strong>Solid</strong>: the turn finished and is unread
        </span>
      </li>
      <li>
        <span className="sb-faq-dot">
          <span className="sb-dot quiet" />
        </span>
        <span>
          <strong>Hollow</strong>: nothing unread — either the turn is read, or a new terminal has no
          messages yet
        </span>
      </li>
    </ul>
  )
}

/**
 * The Shortcuts page. ⌘Q / zoom are macOS default-menu shortcuts (no app code) — surfaced here
 * because they're useful and undocumented.
 *
 * A function of the tabs preference rather than a constant: with tabs off, ⌘W closes the window and
 * none of the tab or split chords exist, so listing them would be listing shortcuts that do nothing.
 * The copy preference likewise decides which format ⇧⌘C names.
 */
function groupsFor(tabsEnabled: boolean, markdownCopy: boolean): Group[] {
  return [
    {
      title: 'Navigation',
      items: [
        { keys: ['⌘[', '⌘]'], desc: 'Back / forward' },
        { keys: ['⌥⌘↑', '⌥⌘↓'], desc: 'Previous / next conversation' },
        ...(tabsEnabled
          ? [{ keys: ['⌥⌘←', '⌥⌘→'], desc: 'Previous / next tab' }]
          : []),
        ...(tabsEnabled ? [{ keys: ['⌘1', '…', '⌘9'], desc: 'Go to tab' }] : []),
        { keys: ['⏎'], desc: 'Resume conversation' }
      ]
    },
    {
      title: 'Conversations',
      items: [
        { keys: tabsEnabled ? ['⌘N', '⌘T'] : ['⌘N'], desc: 'New conversation' },
        { keys: ['⌘F'], desc: 'Find in the conversation' },
        { keys: ['⇧⌘C'], desc: markdownCopy ? 'Copy selection as plain text' : 'Copy selection as Markdown' },
        { keys: ['⌘J'], desc: 'Toggle Formatted / Terminal, resuming if needed' },
        { keys: ['⇧⌘U'], desc: 'Mark the selected conversation read / unread' },
        { keys: ['⌥-click'], desc: 'Mark conversation unread' },
        // Double-click is the only click gesture tabs add: ⌘/⇧-click variants come from browsers, and in
        // an editor-shaped app they read as arbitrary rather than familiar. Opening to the side or in a new
        // window lives on the ⋮ and right-click menus, which say so.
        ...(tabsEnabled ? [{ keys: ['double-click'], desc: 'Keep a conversation’s tab' }] : [])
      ]
    },
    ...(tabsEnabled
      ? [
          {
            title: 'Tabs & panes',
            items: [
              { keys: ['⌘W'], desc: 'Close tab' },
              { keys: ['⇧⌘T'], desc: 'Reopen closed tab' },
              { keys: ['⌘\\'], desc: 'Split / unsplit the view' },
              { keys: ['⇧⌘N'], desc: 'New window' }
            ]
          }
        ]
      : []),
    {
      title: 'Window & app',
      items: [
        { keys: ['⌘Q'], desc: 'Quit — ends all live sessions' },
        { keys: [tabsEnabled ? '⇧⌘W' : '⌘W'], desc: 'Close window' },
        { keys: ['⌘+', '⌘−'], desc: 'Zoom in / out' },
        { keys: ['⌘0'], desc: 'Reset zoom' },
        { keys: ['⌘R'], desc: 'Refresh the terminal (does not reload)' },
        { keys: ['⌘,'], desc: 'Open Preferences' },
        { keys: ['⌘?'], desc: 'Show keyboard shortcuts' }
      ]
    }
  ]
}

/** Switchboard's public repository, which the Help page points to. */
const REPO_URL = 'https://github.com/adambgordon/switchboard'

// A few orientation notes for the FAQ page — the non-obvious interactions worth surfacing.
const FAQ: Faq[] = [
  {
    q: "How do I see a conversation's details?",
    a: (
      <>
        Click the conversation name at the top of the main pane, or right-click any row →{' '}
        <strong>Session details…</strong>. The panel shows the folder, branch, model, message count,
        size, token usage, and session ID.
      </>
    )
  },
  {
    q: 'How do I rename a conversation?',
    a: (
      <>
        Open <strong>Session details</strong> and edit the title in place at the top.
      </>
    )
  },
  {
    q: 'Does selecting a conversation start it?',
    a: (
      <>
        No, selecting only previews the transcript (read-only). A live agent process starts only
        when you <strong>Resume</strong> an existing conversation or start a <strong>New</strong> one.
      </>
    )
  },
  {
    q: 'Do my tabs come back after quitting or updating?',
    a: (
      <>
        Yes, Switchboard automatically preserves all tabs across all windows. Quitting or updating the
        app will never get rid of your tabs. Conversations that were running come back showing their
        transcript, since quitting ends live sessions; press <strong>Resume</strong> to pick one up.
      </>
    )
  },
  {
    q: 'What do the dots next to live conversations mean?',
    a: (
      <>
        The cobalt dot next to a live row shows whether anything needs your attention:
        <LivenessLegend />
      </>
    )
  },
  {
    q: 'Where does Switchboard get its data?',
    a: (
      <>
        Everything is read from the session files your agents write. Claude Code sessions are
        stored under <code>~/.claude/projects/</code> and Codex sessions under{' '}
        <code>~/.codex/sessions/</code>. Switchboard is a viewer — it never owns your conversations.
      </>
    )
  }
]

// Render a key label, slashing any literal `0` — in --font-keys (SF Pro) a bare zero reads almost
// like an "O", so ⌘0 gets a hairline slash (drawn in CSS, see .sb-kbd-zero) to disambiguate it.
function renderKeyLabel(k: string): ReactNode {
  if (!k.includes('0')) return k
  return k.split(/(0)/).map((part, i) =>
    part === '0' ? (
      <span className="sb-kbd-zero" key={i}>
        0
      </span>
    ) : (
      part
    )
  )
}

interface Props {
  /** The open page, or null when the modal is closed. */
  page: Page | null
  onChangePage: (p: Page) => void
  onClose: () => void
  /** The shared self-update state (App-owned). Feeds the Updates control and the Updates-nav dot. */
  updates: Updates
  // --- App page: appearance ---
  /** The current theme mode (system / light / dark). */
  themeMode: ThemeMode
  /** Set the theme mode (from the Appearance segmented control). */
  onSetThemeMode: (mode: ThemeMode) => void
  /** Conversation-list row density (Appearance). */
  railDensity: RailDensity
  onSetRailDensity: (density: RailDensity) => void
  /** Whether a conversation moves down when it stops (Beta Features). */
  liveFirst: boolean
  /** Set it (a toggle, like Tabs and split view). Turning it on also moves the live conversations
   *  above the rest. */
  onSetLiveFirst: (value: boolean) => void
  /** Whether the macOS dock icon uses the dark variant (independent of the theme). */
  darkIcon: boolean
  /** Set the dark dock icon (a Light / Dark segmented control). */
  onSetDarkIcon: (value: boolean) => void
  // --- App page: default agent for new conversations ---
  /** The default-agent choice: 'none' (no default) or the agent a new conversation preselects. With
   *  <2 agents installed this is the forced display value (the sole agent, or 'none'). */
  defaultAgentChoice: 'none' | AgentKind
  /** True when <2 agents are launchable — the control renders selected-but-disabled (no choice). */
  defaultAgentDisabled: boolean
  /** Set the default-agent choice (a pop-up menu of No default and the two agents). */
  onSetDefaultAgentChoice: (value: 'none' | AgentKind) => void
  // --- App page: live-session cap ---
  /** Current max live sessions (the LRU cap). */
  maxLiveSessions: number
  /** Inclusive bounds — the slider's min / max. */
  maxLiveMin: number
  maxLiveMax: number
  /** Set the cap to an explicit value (the slider's onChange; clamped in the hook). */
  onSetMaxLive: (n: number) => void
  /** The default value; the Reset button is disabled when the cap already equals it. */
  maxLiveDefault: number
  /** Restore the cap to its default. */
  onResetMaxLive: () => void
  // --- App page: Markdown copy ---
  /** Whether ⌘C over a Formatted-view selection copies Markdown source rather than rendered text. */
  markdownCopy: boolean
  /** The single switch governing tabs, the vertical split, and detached windows. */
  tabsEnabled: boolean
  onSetTabsEnabled: (value: boolean) => void
  tabLayout: TabLayout
  onSetTabLayout: (value: TabLayout) => void
  /** The chosen liveness-dot color, or null while the shipped cobalt is in use. */
  dotColor: string | null
  /** Persist a chosen color; null clears it. The Reset control is disabled when already null. */
  onSetDotColor: (hex: string | null) => void
  /** Paint a color without persisting it, so the picker previews while it is being dragged. */
  onPreviewDotColor: (hex: string | null) => void
  /** Set the copy format (a pop-up menu: Markdown or Plain text). */
  onSetMarkdownCopy: (value: boolean) => void
  /** Reopen the What's new dialog (Updates page). */
  onShowWhatsNew: () => void
}

/**
 * The Preferences modal — a left nav over the shared scrim+card, in three alphabetical sections split
 * by hairlines: the settings pages (Appearance / General / Notifications / Updates), the reference pages
 * (FAQ / Help / Keyboard Shortcuts), then Beta Features on its own. The page id `application` is labeled
 * General. Appearance holds the app theme, dock icon, sidebar density and the tabs / split / windows
 * setting with its tab overflow; General holds the live-session cap, Markdown copy and the new-conversation default agent; Beta Features holds
 * moving stopped conversations down and the liveness dot color; Notifications holds the banner choices;
 * Updates holds the update check and What's new. Settings are rows (see `SettingRow`): label on the
 * left, control on the right, longer explanations behind an ⓘ. Open it to a specific page via `page`
 * (⌘, / title-bar gear → appearance, or updates while an update needs attention; ⌘? / footer ? →
 * shortcuts). Esc / scrim / ✕ close — Esc is
 * handled by App's global key handler, which also makes the rest of the keyboard inert while open.
 */
export default function SettingsModal({
  page,
  onChangePage,
  onClose,
  updates,
  themeMode,
  onSetThemeMode,
  railDensity,
  onSetRailDensity,
  liveFirst,
  onSetLiveFirst,
  darkIcon,
  onSetDarkIcon,
  defaultAgentChoice,
  defaultAgentDisabled,
  onSetDefaultAgentChoice,
  maxLiveSessions,
  maxLiveMin,
  maxLiveMax,
  maxLiveDefault,
  onSetMaxLive,
  onResetMaxLive,
  markdownCopy,
  tabsEnabled,
  onSetTabsEnabled,
  tabLayout,
  onSetTabLayout,
  dotColor,
  onSetDotColor,
  onPreviewDotColor,
  onSetMarkdownCopy,
  onShowWhatsNew
}: Props) {
  const panelRef = useRef<HTMLDivElement>(null)

  // When the Default-agent menu is locked (only one — or no — agent installed), explain why on hover.
  // The label hangs on the menu's wrapper, not its button: the disabled button gets
  // `pointer-events: none` so the hover passes through (a native disabled button swallows mouse
  // events outright, which would otherwise leave the tooltip dead over it).
  const lockedAgentTip = !defaultAgentDisabled
    ? undefined
    : defaultAgentChoice === 'none'
      ? 'No agents detected on your PATH — install Claude Code or Codex to set a default.'
      : `Only ${AGENTS[defaultAgentChoice].label} is installed, so new conversations always use it. Install ${
          AGENTS[defaultAgentChoice === 'claude' ? 'codex' : 'claude'].label
        } to choose a default.`

  // Move focus into the dialog when it opens — so it reads as modal and the focus ring isn't
  // stranded on the gear / footer button sitting behind the scrim.
  useEffect(() => {
    if (page) panelRef.current?.focus()
  }, [page])

  // The color picker emits a change per pointer tick and offers no OK button, so there is no
  // "done" event to store on: React's onChange IS the input event, and the native change event
  // never reaches React at all. Painting is therefore immediate and storing is coalesced — the
  // dot recolors on every tick through CSS, while disk and the other windows hear once, after
  // DOT_COLOR_COMMIT_MS of quiet.
  // `draft` is the ONE representation of an edit in flight: what the picker shows and what will
  // be stored are the same value, so ending the edit is a single assignment. Holding the render
  // value and the commit value separately means clearing one and forgetting the other, and then
  // the picker keeps showing a choice that is no longer anyone's.
  const [draft, setDraft] = useState<string | null>(null)
  const commitTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Read at fire time rather than closed over at arm time, so the timer sees the latest of each
  // and a commit landing mid-drag cannot compare against a stale value.
  const draftRef = useRef(draft)
  draftRef.current = draft
  const storedRef = useRef(dotColor)
  storedRef.current = dotColor

  const flushDotColor = useCallback(() => {
    if (commitTimer.current) clearTimeout(commitTimer.current)
    commitTimer.current = null
    const pending = draftRef.current
    setDraft(null)
    if (shouldCommit(pending, storedRef.current)) onSetDotColor(pending)
  }, [onSetDotColor])

  const pickDotColor = useCallback(
    (hex: string) => {
      setDraft(hex)
      onPreviewDotColor(hex)
      if (commitTimer.current) clearTimeout(commitTimer.current)
      commitTimer.current = setTimeout(flushDotColor, DOT_COLOR_COMMIT_MS)
    },
    [flushDotColor, onPreviewDotColor]
  )

  const resetDotColor = useCallback(() => {
    // Drop anything in flight first: a pick still waiting out its timer would otherwise land
    // after the reset and undo it.
    if (commitTimer.current) clearTimeout(commitTimer.current)
    commitTimer.current = null
    setDraft(null)
    // Clearing the paint explicitly, because when nothing was stored yet the App effect that
    // normally does it sees no change to react to.
    onPreviewDotColor(null)
    onSetDotColor(null)
  }, [onPreviewDotColor, onSetDotColor])

  // Leaving the page stores what is waiting rather than discarding it — the picker applied it on
  // screen, so dropping it would silently undo a choice the user watched take effect.
  useEffect(() => {
    if (page !== 'beta') flushDotColor()
  }, [page, flushDotColor])

  if (!page) return null

  const sliderPos = positionForValue(maxLiveSessions, maxLiveMin, maxLiveDefault, maxLiveMax)

  return (
    // Close only when the click lands on the scrim itself, not on the card (whose clicks bubble
    // up with a different target).
    <div className="sb-modal-scrim" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div
        className="sb-modal sb-modal-settings"
        role="dialog"
        aria-modal="true"
        aria-label="Preferences"
        tabIndex={-1}
        ref={panelRef}
      >
        <div className="sb-modal-head">
          <h2 className="sb-modal-title">Preferences</h2>
          <button className="sb-modal-close" onClick={onClose} aria-label="Close">
            <Close size={16} />
          </button>
        </div>
        <div className="sb-settings-body">
          <nav className="sb-settings-nav">
            {NAV.map((section, i) => (
              <Fragment key={i}>
                {i > 0 && <div className="sb-settings-nav-sep" role="separator" />}
                {section.map(({ page: p, label, Icon }) => (
                  <button
                    key={p}
                    className={`sb-settings-nav-item${page === p ? ' active' : ''}`}
                    onClick={() => onChangePage(p)}
                  >
                    <Icon size={15} />
                    {label}
                    {p === 'updates' && updates.needsAttention && (
                      <span className="sb-attn-dot sb-attn-dot-nav" aria-hidden="true" />
                    )}
                  </button>
                ))}
              </Fragment>
            ))}
          </nav>

          <div className={`sb-settings-page sb-page-${page}`}>
            {page === 'appearance' ? (
              <div className="sb-modal-group">
                <SettingRow label="App theme">
                  {({ labelId }) => (
                    <Segmented options={THEME_MODES} value={themeMode} onChange={onSetThemeMode} labelledBy={labelId} />
                  )}
                </SettingRow>
                <SettingRow label="App icon" tip="Use a dark Dock icon, independent of the app theme.">
                  {({ labelId }) => (
                    <Segmented options={ICON_VARIANTS} value={darkIcon} onChange={onSetDarkIcon} labelledBy={labelId} />
                  )}
                </SettingRow>
                <SettingRow label="Sidebar" caption="Compact rows show details on hover.">
                  {({ labelId, captionId }) => (
                    <Segmented
                      options={RAIL_DENSITIES}
                      value={railDensity}
                      onChange={onSetRailDensity}
                      labelledBy={labelId}
                      describedBy={captionId}
                    />
                  )}
                </SettingRow>
                <SettingRow
                  label="Tabs and split view"
                  tip={TABS_TIP}
                  caption="Open several conversations as tabs, side by side, or in their own windows."
                >
                  {({ labelId, captionId }) => (
                    <Toggle
                      checked={tabsEnabled}
                      onChange={onSetTabsEnabled}
                      labelledBy={labelId}
                      describedBy={captionId}
                    />
                  )}
                </SettingRow>
                <SettingRow label="Tab overflow" tip={TAB_OVERFLOW_TIP} disabled={!tabsEnabled}>
                  {({ labelId }) => (
                    <Segmented
                      options={TAB_LAYOUTS}
                      value={tabLayout}
                      onChange={onSetTabLayout}
                      labelledBy={labelId}
                      disabled={!tabsEnabled}
                      disabledTip="Turn on Tabs and split view to change this."
                    />
                  )}
                </SettingRow>
              </div>
            ) : page === 'updates' ? (
              <>
                <div className="sb-modal-group">
                  <UpdatesSetting updates={updates} />
                </div>
                <div className="sb-modal-group">
                  <SettingRow label="What’s new">
                    {() => (
                      <button type="button" className="sb-setting-btn" onClick={onShowWhatsNew}>
                        Show what’s new
                      </button>
                    )}
                  </SettingRow>
                </div>
              </>
            ) : page === 'application' ? (
              <>
                <div className="sb-modal-group">
                  <SettingRow
                    label="Maximum live sessions"
                    tip={CAP_TIP}
                    caption="How many conversations can run at once before Switchboard reclaims the longest-idle one to make room."
                  >
                    {({ labelId, captionId }) => (
                      <div className="sb-slider-control">
                        {/* The input carries a track POSITION, not the cap — the scale is piecewise so the
                            default sits mid-track (see lib/maxLiveScale.ts). aria-valuetext restores the
                            real number for screen readers, which would otherwise announce the position. */}
                        <input
                          type="range"
                          className="sb-slider"
                          min={0}
                          max={SLIDER_STEPS}
                          step={1}
                          value={sliderPos}
                          onChange={(e) =>
                            onSetMaxLive(
                              valueForPosition(
                                parseInt(e.target.value, 10),
                                maxLiveMin,
                                maxLiveDefault,
                                maxLiveMax
                              )
                            )
                          }
                          aria-labelledby={labelId}
                          aria-describedby={captionId}
                          aria-valuetext={String(maxLiveSessions)}
                          style={{ '--pct': `${sliderPos}%` } as CSSProperties}
                        />
                        <span className="sb-slider-value">{maxLiveSessions}</span>
                        <button
                          type="button"
                          className="sb-slider-reset"
                          onClick={onResetMaxLive}
                          disabled={maxLiveSessions === maxLiveDefault}
                          data-tip={`Reset to default (${maxLiveDefault})`}
                          aria-label={`Reset to default (${maxLiveDefault})`}
                        >
                          <Reset size={14} />
                        </button>
                      </div>
                    )}
                  </SettingRow>
                  <SettingRow
                    label="Default copy behavior"
                    tip={COPY_TIP}
                    caption={
                      <>
                        <div>Choose what a selection in the Formatted view copies to the clipboard.{' '}</div>
                        {/* The two keys in one column, so both lines' text starts at the same place. The
                            spaces around each line's words collapse on screen but keep the key and its
                            words apart in the description a screen reader reads. */}
                        <div className="sb-copy-keys">
                          <kbd className="sb-kbd">⌘C</kbd>
                          <span>{` copies ${markdownCopy ? 'Markdown' : 'plain text'} `}</span>
                          <kbd className="sb-kbd">⇧⌘C</kbd>
                          <span>{` copies ${markdownCopy ? 'plain text' : 'Markdown'} `}</span>
                        </div>
                      </>
                    }
                  >
                    {({ labelId, captionId }) => (
                      <PopupMenu
                        options={COPY_FORMATS}
                        value={markdownCopy ? 'markdown' : 'plain'}
                        onChange={(format) => onSetMarkdownCopy(format === 'markdown')}
                        labelledBy={labelId}
                        describedBy={captionId}
                      />
                    )}
                  </SettingRow>
                  <SettingRow label="Default agent" tip={AGENT_TIP}>
                    {({ labelId }) => (
                      <PopupMenu
                        options={AGENT_OPTIONS}
                        value={defaultAgentChoice}
                        onChange={onSetDefaultAgentChoice}
                        labelledBy={labelId}
                        disabled={defaultAgentDisabled}
                        disabledTip={lockedAgentTip}
                      />
                    )}
                  </SettingRow>
                </div>
              </>
            ) : page === 'notifications' ? (
              <NotificationSettings />
            ) : page === 'beta' ? (
              <div className="sb-modal-group">
                <div className="sb-beta-callout">
                  <Warning size={16} />
                  <span>Beta features are experimental and subject to change.</span>
                </div>
                <SettingRow label="Move stopped conversations down" tip={LIVE_FIRST_TIP}>
                  {({ labelId }) => <Toggle checked={liveFirst} onChange={onSetLiveFirst} labelledBy={labelId} />}
                </SettingRow>
                <SettingRow label="Liveness dot color" tip={DOT_COLOR_TIP} stacked>
                  {({ labelId }) => (
                    <div className="sb-dotcolor-control">
                      <input
                        type="color"
                        className="sb-dotcolor-input"
                        aria-labelledby={labelId}
                        value={draft ?? dotColor ?? DOT_COLOR_PLACEHOLDER}
                        onChange={(e) => pickDotColor(e.currentTarget.value)}
                      />
                      <span className="sb-dotcolor-hex">{draft ?? dotColor ?? 'Default'}</span>
                      {/* The shipped dot markup, so the sample shows the color as it will actually
                          be drawn rather than as it was picked. */}
                      <span className="sb-dotcolor-dots" aria-hidden="true">
                        <span className="sb-dot awaiting" />
                        <span className="sb-dot quiet" />
                      </span>
                      <button
                        type="button"
                        className="sb-slider-reset"
                        onClick={resetDotColor}
                        disabled={dotColor === null && draft === null}
                        data-tip="Reset to default (cobalt)"
                        aria-label="Reset to default (cobalt)"
                      >
                        <Reset size={14} />
                      </button>
                    </div>
                  )}
                </SettingRow>
              </div>
            ) : page === 'shortcuts' ? (
              // Columns on a wrapper, not the page: the page is the scroll container, and columns on a
              // box of fixed height add columns sideways instead of letting it scroll down.
              <div className="sb-shortcut-columns">
                {groupsFor(tabsEnabled, markdownCopy).map((group) => (
                  <div className="sb-modal-group" key={group.title}>
                    <div className="sb-modal-group-label">{group.title}</div>
                    <div className="sb-shortcuts">
                      {group.items.map((s) => (
                        <div className="sb-shortcut" key={s.desc}>
                          <div className="sb-shortcut-keys">
                            {s.keys.map((k) => (
                              <kbd className="sb-kbd" key={k}>
                                {renderKeyLabel(k)}
                              </kbd>
                            ))}
                          </div>
                          <div className="sb-shortcut-desc">{s.desc}</div>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            ) : page === 'help' ? (
              <div className="sb-faq">
                <div className="sb-faq-item">
                  <div className="sb-faq-q">Ask an agent</div>
                  <div className="sb-faq-a">
                    Switchboard&apos;s code and docs are public, so Claude Code or Codex can answer questions
                    about it. Start a conversation (<strong>⌘N</strong>), ask about Switchboard, and point the
                    agent at <code>{REPO_URL}</code>. Select and paste any message Switchboard shows into
                    the conversation.
                  </div>
                </div>
                <div className="sb-faq-item">
                  <div className="sb-faq-q">Report an issue</div>
                  <div className="sb-faq-a">
                    Found a bug, or want something to work differently? Open an issue on GitHub.
                  </div>
                  <button
                    type="button"
                    className="sb-setting-btn sb-help-action"
                    onClick={() => window.api.openExternal(`${REPO_URL}/issues/new`)}
                  >
                    Open a GitHub issue
                  </button>
                </div>
              </div>
            ) : (
              <div className="sb-faq">
                {FAQ.map((item) => (
                  <div className="sb-faq-item" key={item.q}>
                    <div className="sb-faq-q">{item.q}</div>
                    <div className="sb-faq-a">{item.a}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
