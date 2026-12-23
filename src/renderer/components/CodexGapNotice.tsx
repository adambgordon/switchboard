import { useEffect, useRef, useState } from 'react'
import type { CodexGap } from '@shared/types'
import { codexGapDetails, codexGapSummary } from '../lib/codexGapNotice'
import { useCodexGapNotice } from '../lib/useCodexGapNotice'
import { Close } from './icons'

/**
 * A one-line report above the rail's rows of Codex conversations Switchboard could not read, with a
 * copy of the details for an agent to explain and a dismissal. Mount it only once the index has run.
 */
export default function CodexGapNotice({ gap, version }: { gap: CodexGap | null; version: string | null }) {
  const notice = useCodexGapNotice(gap?.count ?? 0)
  const [copied, setCopied] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  if (!gap || !notice.show) return null
  const copy = (): void => {
    void navigator.clipboard.writeText(codexGapDetails(gap, version))
    setCopied(true)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopied(false), 1200)
  }
  return (
    <div className="sb-rail-notice" role="status">
      <span>{codexGapSummary(gap.count)}</span>
      <span className="sb-sep" aria-hidden="true" />
      <button type="button" className="sb-rail-notice-action" onClick={copy}>
        {copied ? 'Copied' : 'Copy details'}
      </button>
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
  )
}
