import { ArrowLeft, ArrowRight, Gear, HalfSun, PanelLeft, SplitVertical } from './icons'
import type { ResolvedTheme } from '../lib/theme'
import AttentionBell, { type AttentionEntry } from './AttentionBell'
import type { UpdateAttention } from '../lib/updateAttention'

interface Props {
  paneCollapsed: boolean
  onTogglePane: () => void
  /** Whether Back / Forward would go anywhere — the history is app-wide, so every window agrees. */
  canGoBack: boolean
  canGoForward: boolean
  onBack: () => void
  onForward: () => void
  /** Open the Preferences modal (App page) — the title-bar gear / ⌘,. */
  onOpenSettings: () => void
  /** The resolved theme — picks the toggle's label (Switch to dark in light, Switch to light in dark). */
  resolvedTheme: ResolvedTheme
  /** Flip light ↔ dark as an explicit choice — the title-bar quick toggle. */
  onToggleTheme: () => void
  /** An update is ready to apply, or needs the user to act — show a neutral ink dot on the gear. */
  updatesAttention?: UpdateAttention
  /** Whether the main area is currently split into two panes. Undefined hides the control entirely
   *  (the tabs-and-split preference is off). */
  split?: boolean
  /** An unsplit window needs another tab to move right before it can create a second pane. */
  splitDisabled?: boolean
  onToggleSplit?: () => void
  /** Everything that needs you, app-wide and in triage order — the bell's dot and its list. */
  attention: AttentionEntry[]
  onOpenAttention: (sessionId: string) => void
  onMarkRead: (sessionId: string) => void
  onMarkAllRead: () => void
}

export default function TitleBar({
  paneCollapsed,
  onTogglePane,
  canGoBack,
  canGoForward,
  onBack,
  onForward,
  onOpenSettings,
  resolvedTheme,
  onToggleTheme,
  updatesAttention,
  split,
  splitDisabled,
  onToggleSplit,
  attention,
  onOpenAttention,
  onMarkRead,
  onMarkAllRead
}: Props) {
  const updateNote =
    updatesAttention === 'ready' ? 'update ready' : updatesAttention === 'action' ? 'update needs attention' : null
  return (
    <header className="sb-titlebar" data-tip-group="">
      {/* The 1.35 stroke is measured, not a round number. The GPU antialiases an arrowhead's 45° strokes
          coarsely, so at fractional zoom they draw heavier or lighter than the shaft; near this weight,
          1.35 keeps that within about 6% across the zoom steps, where 1.45 reached 14%. Re-measure if
          the size changes. */}
      <div className="sb-nav-arrows">
        <button className="sb-panel-toggle" onClick={onBack} disabled={!canGoBack} data-tip="Back (⌘[)" aria-label="Back">
          <ArrowLeft size={18} strokeWidth={1.35} />
        </button>
        <button
          className="sb-panel-toggle"
          onClick={onForward}
          disabled={!canGoForward}
          data-tip="Forward (⌘])"
          aria-label="Forward"
        >
          <ArrowRight size={18} strokeWidth={1.35} />
        </button>
      </div>
      <button
        className={`sb-panel-toggle${paneCollapsed ? '' : ' active'}`}
        onClick={onTogglePane}
        data-tip={`${paneCollapsed ? 'Show' : 'Hide'} pane (⌘B)`}
        aria-label={`${paneCollapsed ? 'Show' : 'Hide'} pane`}
        aria-pressed={!paneCollapsed}
      >
        <PanelLeft size={16} />
      </button>
      {/* The split toggle is the sibling of the rail toggle beside it: both are window-level layout,
          so they live together here rather than in a pane header, which describes one conversation. */}
      {onToggleSplit && (
        <button
          className={`sb-panel-toggle${split ? ' active' : ''}`}
          onClick={onToggleSplit}
          disabled={splitDisabled}
          data-tip={`${split ? 'Close' : 'Open'} split view (⌘\\)`}
          aria-label={`${split ? 'Close' : 'Open'} split view`}
          aria-pressed={!!split}
        >
          <SplitVertical size={16} />
        </button>
      )}
      <div className="sb-titlebar-spacer" />
      {window.devLabel && <span className="sb-titlebar-devlabel">{window.devLabel}</span>}
      <AttentionBell
        entries={attention}
        onOpen={onOpenAttention}
        onMarkRead={onMarkRead}
        onMarkAllRead={onMarkAllRead}
      />
      <button
        className="sb-panel-toggle"
        onClick={onToggleTheme}
        data-tip={resolvedTheme === 'dark' ? 'Switch to light' : 'Switch to dark'}
        aria-label={resolvedTheme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
      >
        <HalfSun size={16} />
      </button>
      <button
        className="sb-panel-toggle"
        onClick={onOpenSettings}
        data-tip={`Preferences (⌘,)${updateNote ? ` — ${updateNote}` : ''}`}
        aria-label={`Preferences${updateNote ? ` — ${updateNote}` : ''}`}
      >
        <Gear size={16} />
        {updateNote && <span className="sb-attn-dot sb-attn-dot-gear" aria-hidden="true" />}
      </button>
    </header>
  )
}
