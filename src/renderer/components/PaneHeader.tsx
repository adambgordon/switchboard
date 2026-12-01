import type { ConversationMeta, PtyState } from '@shared/types'
import { relTime, absShort, formatCount } from '../lib/format'
import AgentLogo from './AgentLogo'
import TranscriptSearch from './TranscriptSearch'
import { Pin, Play, Search, Stop, Transcript as TranscriptIcon } from './icons'

type View = 'transcript' | 'terminal'

interface Props {
  title: string
  cwd: string
  meta: ConversationMeta | null
  pty: PtyState | null
  view: View
  pinned: boolean
  /**
   * This row stands for no conversation — an unbound Codex terminal, or a Claude terminal whose work
   * went into a background agent. Pin and Session details are keyed to a conversation it doesn't have,
   * so they are hidden rather than rendered as controls that quietly do nothing. Mirrors the ⋮ menu.
   */
  unlinked: boolean
  /** Where this conversation's live terminal is: rendered here, in this window's other pane, or in
   *  another window (from which it can be moved). Null when there is no live terminal. */
  terminalAt?: 'here' | 'other-pane' | 'claimable' | null
  /** Bring the terminal into this window and show it. */
  onClaimTerminal?: () => void
  onTogglePin: () => void
  onResume: () => void
  onShowHistory: () => void
  onGoLive: () => void
  onKill: () => void
  /** Open the conversation-info modal (clicking the title). */
  onShowInfo: () => void
  /** Find-in-conversation bar state + handlers (the bar renders inline in this header). */
  find: {
    open: boolean
    focusReq: number
    query: string
    count: number
    activeIndex: number
    onQueryChange: (q: string) => void
    onNext: () => void
    onPrev: () => void
    onClose: () => void
    onToggle: () => void
  }
}

export default function PaneHeader({
  title,
  cwd,
  meta,
  pty,
  view,
  pinned,
  unlinked,
  terminalAt,
  onClaimTerminal,
  onTogglePin,
  onResume,
  onShowHistory,
  onGoLive,
  onKill,
  onShowInfo,
  find
}: Props) {
  const live = !!pty
  const agent = meta?.agent ?? pty?.agent ?? null
  const compactionCount = meta?.compactionCount ?? 0

  return (
    <header className="sb-pane-header" data-tip-group="">
      <div className="sb-pane-id">
        {unlinked ? (
          // A div, not a span: `.truncate` only clips against a constrained width, which the button
          // variant gets from its own `display:block`. Everything else it adds is button chrome, and
          // its padding/negative-margin cancel out, so the text sits in the same place either way.
          <div className="sb-pane-title truncate">{title}</div>
        ) : (
          <button
            type="button"
            className="sb-pane-title sb-pane-title-btn truncate"
            aria-label={`Conversation info: ${title}`}
            onClick={onShowInfo}
          >
            {title}
          </button>
        )}
        <div className="sb-pane-meta">
          {agent && <AgentLogo agent={agent} size={13} />}
          {meta ? (
            <>
              <span data-tip={absShort(meta.lastActivityAt ?? meta.mtime)}>
                {relTime(meta.lastActivityAt ?? meta.mtime)}
              </span>
              <span className="sb-sep" aria-hidden="true" />
              <span>{formatCount(meta.messageCount)} msg</span>
              {compactionCount > 0 && (
                <>
                  <span className="sb-sep" aria-hidden="true" />
                  <span>
                    {formatCount(compactionCount)} {compactionCount === 1 ? 'compaction' : 'compactions'}
                  </span>
                </>
              )}
              {/* Each collapsible item OWNS its leading separator, so hiding it in a narrow pane does
                  not leave a dangling separator behind. */}
              <span className="sb-pane-meta-part sb-pane-part-cwd">
                <span className="sb-sep" aria-hidden="true" />
                <span className="sb-pane-cwd truncate">{cwd || '—'}</span>
              </span>
              {meta.gitBranch && meta.gitBranch !== 'HEAD' && (
                <span className="sb-pane-meta-part sb-pane-part-branch">
                  <span className="sb-sep" aria-hidden="true" />
                  <span>{meta.gitBranch}</span>
                </span>
              )}
            </>
          ) : (
            <>
              {live && (
                <>
                  <span>new session</span>
                  <span className="sb-sep" aria-hidden="true" />
                </>
              )}
              <span className="sb-pane-cwd truncate">{cwd || '—'}</span>
            </>
          )}
        </div>
      </div>

      {find.open && (
        <TranscriptSearch
          query={find.query}
          focusReq={find.focusReq}
          count={find.count}
          activeIndex={find.activeIndex}
          onQueryChange={find.onQueryChange}
          onNext={find.onNext}
          onPrev={find.onPrev}
          onClose={find.onClose}
        />
      )}

      <div className="sb-pane-actions">
        {/* The magnifier opens find; once open it's hidden — the find bar's own ✕ closes it, sitting
            roughly where the magnifier was, so the two never both show. */}
        {!find.open && (
          <button
            className="sb-pane-find"
            onClick={find.onToggle}
            data-tip="Find in this conversation (⌘F)"
            aria-label="Find in this conversation"
          >
            <Search size={13} />
          </button>
        )}
        {!unlinked && (
          <button
            className={`sb-pane-pin${pinned ? ' pinned' : ''}`}
            onClick={onTogglePin}
            data-tip={pinned ? 'Unpin conversation' : 'Pin conversation'}
            aria-label={pinned ? 'Unpin conversation' : 'Pin conversation'}
            aria-pressed={pinned}
          >
            <Pin size={13} filled={pinned} />
          </button>
        )}
        {live ? (
          <>
            <div className="sb-seg" role="tablist">
              {/* aria-label on both, because the visible labels are DISPLAY:NONE in a narrow pane —
                  which removes them from the accessibility tree, not just from view. */}
              <button
                className={`sb-seg-btn${view === 'transcript' ? ' active' : ''}`}
                onClick={onShowHistory}
                aria-label="Show the formatted transcript"
                data-tip="Formatted transcript (⌘J)"
              >
                <TranscriptIcon size={13} />
                {/* The labels are dropped in a narrow pane (see the container queries): this is the
                    widest control in the row, and the icons — a document, and a live dot — already
                    carry the distinction on their own. */}
                <span className="sb-seg-label">Formatted</span>
              </button>
              {/* A terminal exists in exactly one place, and WHERE decides what this button does.
                  Here: switch to it. In another WINDOW: bring it over — clicking "Terminal" in a
                  window that does not hold it plainly means "show it here", so that is what it does.
                  In the other PANE of this window: disabled with a tip. Homes normally follow their
                  tabs during render; this is the fail-closed state if they ever disagree. */}
              <button
                className={`sb-seg-btn${view === 'terminal' ? ' active' : ''}`}
                onClick={terminalAt === 'claimable' ? onClaimTerminal : onGoLive}
                disabled={terminalAt === 'other-pane'}
                aria-label="Show the live terminal"
                data-tip={
                  terminalAt === 'other-pane'
                    ? 'Terminal is open in the other pane'
                    : terminalAt === 'claimable'
                      ? 'Live terminal isn’t shown here — click to show it here (⌘J)'
                      : 'Live terminal (⌘J)'
                }
              >
                {/* a static solid cobalt dot — marks the live session; turn-state animation
                    lives on the left-pane rows, not here */}
                <span className="sb-dot" />
                <span className="sb-seg-label">Terminal</span>
              </button>
            </div>
            <button
              className="sb-btn-ghost danger"
              onClick={onKill}
              data-tip="Stop session"
              aria-label="Stop session"
            >
              <Stop size={12} />
              <span className="sb-pane-action-label">Stop</span>
            </button>
          </>
        ) : (
          <button
            className="sb-btn-resume"
            onClick={onResume}
            data-tip="Resume session (⏎ or ⌘J)"
            aria-label="Resume session"
          >
            <Play size={12} />
            <span className="sb-pane-action-label">Resume</span>
          </button>
        )}
      </div>
    </header>
  )
}
