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
        rail.style.width = dx === 0 ? '' : `${Math.max(0, Math.min(PANE_LIMITS.max, startWidth + dx))}px`
      }}
      onResizeEnd={() => {
        if (!drag.current) return
        const { rail } = drag.current
        drag.current = null
        const reached = rail.getBoundingClientRect().width
        rail.style.removeProperty('width')
        // The toolbar can change during the press. Commit only a movement that changes the width
        // the current toolbar and saved preference would otherwise give this rail.
        if (reached !== rail.getBoundingClientRect().width) onResizeEnd(reached)
      }}
      onReset={onReset}
    />
  )
}
