/**
 * A reading position that survives reflow: the point of an element that sits at a scroller's top edge. Inside the
 * element it is a fraction of the element's height, so a tall paragraph or code block that rewraps keeps the same
 * passage at the edge; outside it (an element starting below the edge) it is a pixel offset, which rewrapping does
 * not change.
 */
export interface AnchorPoint {
  fraction: number
  offset: number
}

/** All positions in one coordinate space, such as viewport pixels from getBoundingClientRect. */
export function anchorPoint(elTop: number, elHeight: number, viewTop: number): AnchorPoint {
  const fraction = elHeight > 0 ? Math.min(1, Math.max(0, (viewTop - elTop) / elHeight)) : 0
  return { fraction, offset: viewTop - (elTop + fraction * elHeight) }
}

/** The scrollTop that returns the anchored point to the top edge once the element has moved or resized. */
export function anchoredScrollTop(
  scrollTop: number, elTop: number, elHeight: number, viewTop: number, point: AnchorPoint
): number {
  return scrollTop + elTop + point.fraction * elHeight + point.offset - viewTop
}

/**
 * How many transcript entries to keep mounted after the list goes from `prevTotal` to `total` entries. The
 * window is the last `visibleCount` entries, so new entries at the end would push its start forward and
 * unmount what sits above the reader. Unless the view is pinned to the bottom, the window grows by the
 * same amount, so its start, and everything above the reader, holds. A pinned view slides with the end.
 */
export function nextVisibleCount(prevTotal: number, total: number, visibleCount: number, pinned: boolean): number {
  if (pinned || total <= prevTotal) return visibleCount
  return visibleCount + (total - prevTotal)
}

/**
 * Whether a scroll releases the bottom pin: the reader moved up AND left a gap below. Content that
 * shrinks at the bottom (a live turn's working line going away at its end) also moves scrollTop up,
 * as the browser clamps it to the new end — but leaves the view at the bottom, still pinned.
 */
export function releasesPin(top: number, prevTop: number, distToBottom: number): boolean {
  return top < prevTop - 0.5 && distToBottom >= 1
}
