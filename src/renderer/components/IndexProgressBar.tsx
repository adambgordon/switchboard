import { useEffect, useState } from 'react'
import { startSnapshotSync } from '../lib/snapshotSync'
import { barOnProgress, barOnTick, barView, barWakeAt, IDLE_BAR } from '../lib/indexProgressBar'

/**
 * A thin bar over the rail head's bottom edge while Switchboard indexes many conversations at once.
 * It holds its own subscription, so a progress push re-renders only the bar, never the rail.
 */
export default function IndexProgressBar() {
  const [bar, setBar] = useState(IDLE_BAR)

  useEffect(
    () =>
      startSnapshotSync(window.api.onIndexProgress, window.api.getIndexProgress, (progress) =>
        setBar((state) => barOnProgress(state, progress, performance.now()))
      ),
    []
  )

  const wakeAt = barWakeAt(bar)
  useEffect(() => {
    if (wakeAt === null) return
    // The timer is due at wakeAt, so the tick is never earlier, even if the timer fires a hair early.
    const timer = setTimeout(
      () => setBar((state) => barOnTick(state, Math.max(performance.now(), wakeAt))),
      Math.max(0, wakeAt - performance.now())
    )
    return () => clearTimeout(timer)
  }, [wakeAt])

  const view = barView(bar)
  if (!view.visible) return null
  return (
    <div
      className={`sb-index-bar${view.finishing ? ' finishing' : ''}`}
      style={{ transform: `scaleX(${view.fraction})` }}
      role="progressbar"
      aria-label="Indexing conversations"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(view.fraction * 100)}
    />
  )
}
