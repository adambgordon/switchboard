import { useRef, type RefObject } from 'react'
import { PANE_LIMITS } from '../lib/useLayout'
import ResizeHandle from './ResizeHandle'

interface Props {
  railRef: RefObject<HTMLElement>
  onResizeEnd: (width: number) => void
  onReset: () => void
}

export default function RailResizeHandle({ railRef, onResizeEnd, onReset }: Props) {
  const drag = useRef<{ rail: HTMLElement; startWidth: number } | null>(null)

  return (
    <ResizeHandle
      ariaLabel="Resize pane"
      onResizeStart={() => {
        const rail = railRef.current
        if (rail) drag.current = { rail, startWidth: rail.getBoundingClientRect().width }
      }}
      onResize={(dx) => {
        if (!drag.current) return
        const { rail, startWidth } = drag.current
        rail.style.width = `${Math.max(0, Math.min(PANE_LIMITS.max, startWidth + dx))}px`
      }}
      onResizeEnd={(dx) => {
        if (!drag.current) return
        const { rail, startWidth } = drag.current
        drag.current = null
        const reached = rail.getBoundingClientRect().width
        rail.style.removeProperty('width')
        // The toolbar can already be holding the rail above the saved width. A drag that leaves the
        // divider where it started keeps that preference for when the toolbar gets smaller again.
        if (rail === railRef.current && dx !== 0 && reached !== startWidth) onResizeEnd(reached)
      }}
      onReset={onReset}
    />
  )
}
