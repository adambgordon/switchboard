import type { CodexGap } from '@shared/types'
import { codexGapCount, codexGapMessage } from '../lib/codexGapNotice'
import { useCodexGapNotice } from '../lib/useCodexGapNotice'
import { Close } from './icons'

/**
 * A two-line report above the rail's rows of Codex conversations Switchboard could not read. Its text
 * is selectable and says enough to paste into an agent's conversation. The Help and dismiss buttons
 * sit outside the selectable text, so selecting all of it copies only the two lines. Until `indexed`
 * it shows nothing and keeps the dismissal (see codexGapCount).
 */
export default function CodexGapNotice({
  gap,
  indexed,
  onOpenHelp
}: {
  gap: CodexGap | 'unknown' | null
  indexed: boolean
  onOpenHelp?: () => void
}) {
  const notice = useCodexGapNotice(codexGapCount(gap, indexed))
  if (!gap || gap === 'unknown' || !notice.show) return null
  const [summary, detail] = codexGapMessage(gap)
  return (
    <div className="sb-rail-notice" role="status">
      <div className="sb-rail-notice-text">
        <div>{summary}</div>
        <div className="sb-rail-notice-detail">{detail}</div>
      </div>
      <div className="sb-rail-notice-actions">
        {onOpenHelp && (
          <button type="button" className="sb-rail-notice-help" onClick={onOpenHelp}>
            Help
          </button>
        )}
        <button
          type="button"
          className="sb-rail-notice-close"
          onClick={notice.dismiss}
          aria-label="Dismiss"
          data-tip="Dismiss"
        >
          <Close size={12} />
        </button>
      </div>
    </div>
  )
}
