import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { AppWindow, Close, Flask, Help, Info, Keyboard, Palette, Reset, Warning } from './icons'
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

const THEME_MODES: { value: ThemeMode; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' }
]

const RAIL_DENSITIES: { value: RailDensity; label: string }[] = [
  { value: 'compact', label: 'Compact' },
  { value: 'spacious', label: 'Spacious' }
]

// The info-tooltip copy for the live-sessions cap — mirrors the capacity modal, plus the
// raise-it-at-your-own-risk note the modal omits. Shown via a wide (wrapping) tooltip.
const CAP_TIP =
  "Each live session is a real agent process with its own terminal. At the limit, starting another reclaims whichever session has been idle longest — sessions still working are never stopped, and you're never blocked from starting a new one. Raising the limit means a higher cap on resource consumption: more memory, CPU, and GPU per live terminal. This is intended to prevent agent processes from overwhelming your machine. Increase at your own risk."

type Page = 'appearance' | 'application' | 'beta' | 'shortcuts' | 'faq'

const NAV: { page: Page; label: string; Icon: (p: { size?: number }) => ReactNode }[] = [
  { page: 'appearance', label: 'Appearance', Icon: Palette },
  { page: 'application', label: 'Application', Icon: AppWindow },
  { page: 'beta', label: 'Beta Features', Icon: Flask },
  { page: 'shortcuts', label: 'Keyboard Shortcuts', Icon: Keyboard },
  { page: 'faq', label: 'FAQ', Icon: Help }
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
        { keys: ['⌘B'], desc: 'Toggle the sidebar' },
        { keys: ['⌘+', '⌘−'], desc: 'Zoom in / out' },
        { keys: ['⌘0'], desc: 'Reset zoom' },
        { keys: ['⌘R'], desc: 'Refresh the terminal (does not reload)' },
        { keys: ['⌘,'], desc: 'Open Preferences' },
        { keys: ['⌘?'], desc: 'Show keyboard shortcuts' }
      ]
    }
  ]
}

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
  /** The shared self-update state (App-owned). Feeds the Updates control and the Application-nav dot. */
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
  /** Set it (an On / Off segmented control, like Tabs and split view). Turning it on also moves the
   *  live conversations above the rest. */
  onSetLiveFirst: (value: boolean) => void
  /** Whether the macOS dock icon uses the dark variant (independent of the theme). */
  darkIcon: boolean
  /** Toggle the dark dock icon (a Light / Dark segmented control). */
  onSetDarkIcon: (value: boolean) => void
  // --- App page: default agent for new conversations ---
  /** The default-agent choice: 'none' (no default) or the agent a new conversation preselects. With
   *  <2 agents installed this is the forced display value (the sole agent, or 'none'). */
  defaultAgentChoice: 'none' | AgentKind
  /** True when <2 agents are launchable — the control renders selected-but-disabled (no choice). */
  defaultAgentDisabled: boolean
  /** Set the default-agent choice (a tri-state segmented control, like Theme — no on/off toggle). */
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
  /** Toggle the Markdown-copy behavior (an On / Off segmented control, like Theme). */
  onSetMarkdownCopy: (value: boolean) => void
  /** Reopen the What's new dialog (Application page). */
  onShowWhatsNew: () => void
}

/**
 * The Preferences modal — a left nav (Appearance / Application / Beta Features / Shortcuts / FAQ)
 * over the shared
 * scrim+card. Appearance holds theme, dock icon, sidebar density and the tabs / split / windows setting
 * with its tab layout; Application holds Updates (first), What's new, the live-session cap, and the
 * new-conversation default agent; Beta Features holds moving stopped conversations down and the
 * liveness dot color;
 * Shortcuts / FAQ are reference. Open it to a specific page via
 * `page` (⌘, / title-bar gear → appearance; ⌘? / footer ? → shortcuts). Esc / scrim / ✕ close — Esc is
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

  // When the Default-agent control is locked (only one — or no — agent installed), explain why on
  // hover. The label hangs on the group div, not the buttons, because disabled buttons get
  // `pointer-events: none` so the hover passes through to the group (native disabled buttons swallow
  // mouse events outright, which would otherwise leave the tooltip dead over them).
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
            {NAV.map(({ page: p, label, Icon }) => (
              <button
                key={p}
                className={`sb-settings-nav-item${page === p ? ' active' : ''}`}
                onClick={() => onChangePage(p)}
              >
                <Icon size={15} />
                {label}
                {p === 'application' && updates.needsAttention && (
                  <span className="sb-attn-dot sb-attn-dot-nav" aria-hidden="true" />
                )}
              </button>
            ))}
          </nav>

          <div className={`sb-settings-page sb-page-${page}`}>
            {page === 'appearance' ? (
              <>
                <div className="sb-modal-group">
                  <div className="sb-setting">
                    <div className="sb-setting-title">Theme</div>
                    <div className="sb-seg" role="radiogroup" aria-label="Theme">
                      {THEME_MODES.map((m) => (
                        <button
                          key={m.value}
                          type="button"
                          role="radio"
                          aria-checked={themeMode === m.value}
                          className={`sb-seg-btn${themeMode === m.value ? ' active' : ''}`}
                          onClick={() => onSetThemeMode(m.value)}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                    <div className="sb-setting-desc">Follow the system theme, or force light or dark.</div>
                  </div>
                  <div className="sb-setting">
                    <div className="sb-setting-title">App icon</div>
                    <div className="sb-seg" role="radiogroup" aria-label="App icon">
                      <button
                        type="button"
                        role="radio"
                        aria-checked={!darkIcon}
                        className={`sb-seg-btn${!darkIcon ? ' active' : ''}`}
                        onClick={() => onSetDarkIcon(false)}
                      >
                        Light
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={darkIcon}
                        className={`sb-seg-btn${darkIcon ? ' active' : ''}`}
                        onClick={() => onSetDarkIcon(true)}
                      >
                        Dark
                      </button>
                    </div>
                    <div className="sb-setting-desc">Use a dark dock icon, independent of the app theme.</div>
                  </div>
                  <div className="sb-setting">
                    <div className="sb-setting-title">Sidebar</div>
                    <div className="sb-seg" role="radiogroup" aria-label="Sidebar">
                      {RAIL_DENSITIES.map((d) => (
                        <button
                          key={d.value}
                          type="button"
                          role="radio"
                          aria-checked={railDensity === d.value}
                          className={`sb-seg-btn${railDensity === d.value ? ' active' : ''}`}
                          onClick={() => onSetRailDensity(d.value)}
                        >
                          {d.label}
                        </button>
                      ))}
                    </div>
                    <div className="sb-setting-desc">
                      Compact rows are one line; hover one for its preview, folder and last activity.
                      Spacious rows show the preview and details inline.
                    </div>
                  </div>
                  <div className="sb-setting">
                    <div className="sb-setting-title">Tabs and split view</div>
                    <div className="sb-seg" role="radiogroup" aria-label="Tabs and split view">
                      <button
                        type="button"
                        role="radio"
                        aria-checked={tabsEnabled}
                        className={`sb-seg-btn${tabsEnabled ? ' active' : ''}`}
                        onClick={() => onSetTabsEnabled(true)}
                      >
                        On
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={!tabsEnabled}
                        className={`sb-seg-btn${!tabsEnabled ? ' active' : ''}`}
                        onClick={() => onSetTabsEnabled(false)}
                      >
                        Off
                      </button>
                    </div>
                    <div className="sb-setting-desc">
                      Keep several conversations open at once in a tab strip, split the view into two
                      panes, and open conversations in their own windows. Clicking a conversation
                      previews it in a replaceable tab; double-clicking, resuming or typing in it keeps
                      that tab. Turn this off to show one conversation at a time.
                    </div>
                  </div>
                  <div className="sb-setting" aria-disabled={!tabsEnabled}>
                    <div className="sb-setting-title">Tab overflow</div>
                    <div
                      className="sb-seg"
                      role="radiogroup"
                      aria-label="Tab overflow"
                      aria-disabled={!tabsEnabled}
                      aria-describedby="tab-layout-description"
                    >
                      {(['wrap', 'scroll'] as const).map((layout) => (
                        <button
                          key={layout}
                          type="button"
                          role="radio"
                          aria-checked={tabLayout === layout}
                          disabled={!tabsEnabled}
                          className={`sb-seg-btn${tabLayout === layout ? ' active' : ''}`}
                          onClick={() => onSetTabLayout(layout)}
                        >
                          {layout === 'wrap' ? 'Wrap' : 'Scroll'}
                        </button>
                      ))}
                    </div>
                    <div className="sb-setting-desc" id="tab-layout-description">
                      Wrap tabs onto multiple rows, or scroll horizontally in a single row.
                      {!tabsEnabled && ' Enable Tabs and split view to change this setting.'}
                    </div>
                  </div>
                </div>
              </>
            ) : page === 'application' ? (
              <>
                <div className="sb-modal-group">
                  <UpdatesSetting updates={updates} />
                </div>
                <div className="sb-modal-group">
                  <div className="sb-setting">
                    <div className="sb-setting-title">What’s new</div>
                    <button className="sb-setting-btn sb-setting-btn-start" onClick={onShowWhatsNew}>
                      Show what’s new
                    </button>
                    <div className="sb-setting-desc">Opens the What’s new dialog again, with every release’s highlights.</div>
                  </div>
                </div>
                <div className="sb-modal-group">
                  <div className="sb-setting">
                    <div className="sb-setting-title">
                      Maximum live sessions
                      <button
                        type="button"
                        className="sb-info"
                        data-tip={CAP_TIP}
                        data-tip-wide
                        aria-label="About the live-session limit"
                      >
                        <Info size={14} />
                      </button>
                    </div>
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
                        aria-label="Maximum live sessions"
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
                    <div className="sb-setting-desc">
                      How many conversations can run at once before Switchboard reclaims the
                      longest-idle one to make room.
                    </div>
                  </div>
                </div>
                <div className="sb-modal-group">
                  <div className="sb-setting">
                    <div className="sb-setting-title">Copy as markdown</div>
                    <div className="sb-seg" role="radiogroup" aria-label="Copy as markdown">
                      <button
                        type="button"
                        role="radio"
                        aria-checked={markdownCopy}
                        className={`sb-seg-btn${markdownCopy ? ' active' : ''}`}
                        onClick={() => onSetMarkdownCopy(true)}
                      >
                        On
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={!markdownCopy}
                        className={`sb-seg-btn${!markdownCopy ? ' active' : ''}`}
                        onClick={() => onSetMarkdownCopy(false)}
                      >
                        Off
                      </button>
                    </div>
                    <div className="sb-setting-desc">
                      Preserves Markdown formatting inside broader selections. Exact component selections
                      copy their content; copy buttons preserve complete formatting. Turn this off for plain text.{' '}
                      <kbd className="sb-kbd">⇧⌘C</kbd> copies a selection the other way.
                    </div>
                  </div>
                </div>
                <div className="sb-modal-group">
                  <div className="sb-setting">
                    <div className="sb-setting-title">Default agent</div>
                    <div
                      className="sb-seg"
                      role="radiogroup"
                      aria-label="Default agent"
                      aria-disabled={defaultAgentDisabled}
                      data-tip={lockedAgentTip}
                      data-tip-wide
                    >
                      <button
                        type="button"
                        role="radio"
                        aria-checked={defaultAgentChoice === 'none'}
                        disabled={defaultAgentDisabled}
                        className={`sb-seg-btn${defaultAgentChoice === 'none' ? ' active' : ''}`}
                        onClick={() => onSetDefaultAgentChoice('none')}
                      >
                        No default
                      </button>
                      {(['claude', 'codex'] as AgentKind[]).map((a) => (
                        <button
                          key={a}
                          type="button"
                          role="radio"
                          aria-checked={defaultAgentChoice === a}
                          disabled={defaultAgentDisabled}
                          className={`sb-seg-btn${defaultAgentChoice === a ? ' active' : ''}`}
                          onClick={() => onSetDefaultAgentChoice(a)}
                        >
                          <AgentLogo agent={a} size={13} />
                          {AGENTS[a].label}
                        </button>
                      ))}
                    </div>
                    <div className="sb-setting-desc">
                      Preselects this agent when you start a new conversation with{' '}
                      <kbd className="sb-kbd">⌘N</kbd> or a folder&apos;s pencil.
                    </div>
                  </div>
                </div>
              </>
            ) : page === 'beta' ? (
              <div className="sb-modal-group">
                <div className="sb-beta-callout">
                  <Warning size={16} />
                  <span>Beta features are experimental and subject to change.</span>
                </div>
                <NotificationSettings />
                <div className="sb-setting">
                  <div className="sb-setting-title">Move stopped conversations down</div>
                  <div className="sb-seg" role="radiogroup" aria-label="Move stopped conversations down">
                    <button
                      type="button"
                      role="radio"
                      aria-checked={liveFirst}
                      className={`sb-seg-btn${liveFirst ? ' active' : ''}`}
                      onClick={() => onSetLiveFirst(true)}
                    >
                      On
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={!liveFirst}
                      className={`sb-seg-btn${!liveFirst ? ' active' : ''}`}
                      onClick={() => onSetLiveFirst(false)}
                    >
                      Off
                    </button>
                  </div>
                  <div className="sb-setting-desc">
                    Turning this on moves live conversations above the rest. While it&apos;s on, a conversation
                    moves down when it stops.
                  </div>
                </div>
                <div className="sb-setting">
                  <div className="sb-setting-title">Liveness dot color</div>
                  <div className="sb-dotcolor-control">
                    <input
                      type="color"
                      className="sb-dotcolor-input"
                      aria-label="Liveness dot color"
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
                  <div className="sb-setting-desc">
                    Recolors the liveness dot in every state; other cobalt marks are unchanged.
                    Adjusted as needed to stay legible in both themes — the samples show the result.
                  </div>
                </div>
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
