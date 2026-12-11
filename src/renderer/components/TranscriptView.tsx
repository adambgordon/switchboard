import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react'
import type { LiveState, Transcript } from '@shared/types'
import CopyButton from './CopyButton'
import MessageBlock from './MessageBlock'
import { Arrow } from './icons'
import { conversationText } from '../lib/clipboard'
import { formatCount } from '../lib/format'
import type { CopyMode } from '../lib/mdCopy'
import { copySelection } from '../lib/mdCopyDom'
import { extendTranscript, liveProgress, type TranscriptBuild, type TranscriptItem } from '../lib/messageGroups'
import { attachAutoHideWithin } from '../lib/useAutoHideScrollbar'
import { useTranscriptSearch } from '../lib/useTranscriptSearch'
import { anchorPoint, anchoredScrollTop, nextVisibleCount, releasesPin, type AnchorPoint } from '../lib/scrollAnchor'

const NOOP = (): void => {}

/** The selection's range when it reaches into `root`; null when there is none or it lies elsewhere. */
function selectionWithin(root: Element): Range | null {
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null
  const range = sel.getRangeAt(0)
  return range.intersectsNode(root) ? range : null
}

/** The selection as `mode` text; null when there is nothing to put on the clipboard. */
function selectionText(range: Range, root: Element, mode: CopyMode): string | null {
  try {
    const result = copySelection(range, root, mode)
    if (result.outcome === 'failed') {
      console.error('Selection copy failed', { stage: 'serialization', mode })
      return null
    }
    if (result.outcome === 'plain-fallback') {
      console.warn('Selection copied as plain text', { stage: 'serialization', mode })
    }
    return result.text || null
  } catch {
    // Exceptions can contain selected content; diagnostics deliberately record only the stage and mode.
    console.error('Selection copy failed', { stage: 'collection', mode })
    return null
  }
}

/** A "You" (human) section — the divider separates these from the agent sections. */
const isHumanItem = (item: TranscriptItem): boolean => item.kind === 'section' && !item.isAssistant

interface TranscriptViewProps {
  transcript: Transcript | null
  loading: boolean
  /** Canonical user-facing count from the metadata index; shared with every other count display. */
  messageCount: number
  /** Session-local position cache owned above this component so it survives Formatted unmounting. */
  scrollStateRef: MutableRefObject<Map<string, TranscriptScrollState>>
  /** A focus key: a bump counter that changes when the main pane should take the keyboard for the
   *  selected conversation (the Formatted-view twin of TerminalView's focusKey). MainPane derives it
   *  from selectedId — known instantly, before the transcript loads — so the focus lands immediately
   *  on click rather than after the async read. null when nothing is pending. */
  focusKey?: number | null
  /** Dedup store for `focusKey`, owned by MainPane so it survives THIS component unmounting/remounting
   *  (which happens when you navigate across a live conversation shown in its terminal). If the dedup
   *  lived here, a remount would reset it and a stale focusKey would re-grab focus on return — e.g.
   *  arrow away from a selected unlive conversation and back would yank focus into the pane. */
  lastFocusedKeyRef?: MutableRefObject<number | null>
  /** Find-in-conversation query (already deferred). Empty/whitespace clears the search. */
  searchQuery?: string
  /** Index of the active match, driven by the find bar's next/prev. */
  searchActiveIndex?: number
  /** Reports the live match count back up for the n/total readout. */
  onSearchCount?: (n: number) => void
  /** Preserve eligible Markdown formatting in selections. Preferences → General; default on. */
  markdownCopy?: boolean
  /** The conversation's live state, the same one its dot shows. While working or asking, its status
   *  rides in the last run's summary line when the transcript ends in a run, else (working only) in a
   *  line that ends the list (see liveProgress). */
  liveState?: LiveState | null
}

export interface TranscriptScrollState {
  scrollTop: number
  pinned: boolean
  visibleCount: number
  total: number
}

/** Distance from the bottom (px) within which we keep the view pinned to latest. */
const NEAR_BOTTOM_PX = 120

/** Render-windowing: mount only the last WINDOW groups on open — keeps first paint of a long transcript
 *  instant (the dominant cost is mounting each group's ReactMarkdown, so capping the initial mount is
 *  what makes it feel instant). Older groups mount on demand: GROW_STEP at a time as the user scrolls
 *  up (handleScroll, reverse infinite-scroll), or all at once for search / jump-to-top. */
const WINDOW = 60
const GROW_STEP = 120
const REFRESH_SCROLL_SETTLE_MS = 100
// Reverse infinite-scroll: start mounting the next-older chunk once the user scrolls within this many
// px of the top, so it's in place before they reach it. Growth waits for a scroll-up: prepending
// while pinned to the bottom shakes the view on open.
const GROW_TRIGGER_PX = 1500
// Most loads land well inside this, and a skeleton shown for a frame or two reads as a flicker; the
// pane stays blank until a load has visibly taken a while.
const SKELETON_DELAY_MS = 150
// The blocks a reading position is anchored to across a width change. An edge in the gap between
// blocks anchors to the next block within ANCHOR_REACH_PX
// below it, and only then to the whole message, which rewraps too much to hold a position precisely.
const ANCHOR_BLOCKS = 'p, li, pre, tr, h1, h2, h3, h4, h5, h6, blockquote, .tool-run, .message-meta, .block-chip'
const ANCHOR_REACH_PX = 64

interface TextAnchor {
  range: Range
  offset: number
}

/** Short and long source lines in one fence reflow by different amounts. Hold the text at the
 *  left edge of the visible row, including when that row starts partway through a source line. */
function wrappedCodeAnchor(block: Element, rect: DOMRect, edge: number): TextAnchor | null {
  if (!block.classList.contains('md-pre')) return null
  const style = getComputedStyle(block)
  if (style.whiteSpace !== 'pre-wrap') return null
  const contentTop = rect.top + block.clientTop + parseFloat(style.paddingTop)
  const contentBottom = rect.top + block.clientTop + block.clientHeight - parseFloat(style.paddingBottom)
  if (edge < contentTop || edge >= contentBottom) return null
  const x = rect.left + block.clientLeft + parseFloat(style.paddingLeft) + 1
  const y = edge + 1
  const caret = document.caretPositionFromPoint(x, y)
  if (!caret || !(caret.offsetNode instanceof Text) || !block.contains(caret.offsetNode)) return null

  // A collapsed caret at a soft break can measure at the end of the preceding row. Measure the
  // character in the hit text node and accept it only if its glyph is on the probed row.
  const node = caret.offsetNode
  if (!node.length) return null
  const from = Math.min(caret.offset, node.length - 1)
  const range = document.createRange()
  range.setStart(node, from)
  range.setEnd(node, from + 1)
  const glyph = range.getBoundingClientRect()
  if (!glyph.height || Math.abs(y - (glyph.top + glyph.height / 2)) > parseFloat(style.lineHeight) / 2 + 1) return null
  return { range, offset: edge - glyph.top }
}

function LoadingState(): ReactNode {
  const [shown, setShown] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setShown(true), SKELETON_DELAY_MS)
    return () => clearTimeout(timer)
  }, [])
  if (!shown) return null
  return (
    <div className="transcript-loading">
      <span className="transcript-loading-label label-caps">Reading transcript…</span>
      <div className="transcript-skeleton" aria-hidden="true">
        <span className="skeleton-line skeleton-w-40" />
        <span className="skeleton-line skeleton-w-90" />
        <span className="skeleton-line skeleton-w-75" />
        <span className="skeleton-line skeleton-w-60" />
      </div>
    </div>
  )
}

export default function TranscriptView({
  transcript,
  loading,
  messageCount,
  scrollStateRef,
  focusKey = null,
  lastFocusedKeyRef,
  searchQuery = '',
  searchActiveIndex = 0,
  onSearchCount = NOOP,
  markdownCopy = true,
  liveState = null
}: TranscriptViewProps): ReactNode {
  const scrollElRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  // Assume we want to be at the bottom until the user scrolls away from it.
  const nearBottomRef = useRef(true)
  // Last observed scrollTop. Lets handleScroll tell a user's upward scroll (scrollTop DECREASES) apart
  // from content growing beneath a pinned viewport (scrollTop UNCHANGED) — see handleScroll. Every
  // programmatic scroll write updates this so our own writes are never mistaken for a user gesture.
  const lastTopRef = useRef(0)
  const lastSessionRef = useRef<string | null>(null)
  // Detach for the auto-hiding scrollbar, re-bound whenever the scroll node mounts/changes.
  const detachAutoHideRef = useRef<(() => void) | null>(null)
  // rAF handle for the on-open "keep snapping to the bottom until the height settles" loop.
  const repinRafRef = useRef<number | null>(null)
  // The refresh zoom temporarily changes the viewport's CSS-pixel geometry. Preserve the logical
  // reading position while those browser-generated scroll events pass through.
  const refreshScrollRef = useRef<{ scrollTop: number; pinned: boolean } | null>(null)
  // The reading position held through a width change, which rewraps everything above it. Browser scroll
  // anchoring is off (see transcript.css), so it is recorded after each scroll and restored by the width
  // observer below. `anchorWriteRef` records a pending scroll from a width clamp or the observer's own
  // write. Re-recording after each restore carries that restore's error into the next, so
  // a long drag creeps; the anchor stays the one the reader set until they scroll again.
  // `observedWidthRef` is the width that observer last handled. A zoom step rescales scrollTop and fires a
  // scroll event of the browser's own, and animation callbacks run before resize observers, so a recording can
  // see a width the observer has not restored for yet; it is skipped then, or it would record the drifted position.
  const anchorRef = useRef<({ el: Element; text: TextAnchor | null } & AnchorPoint) | null>(null)
  const anchorRafRef = useRef<number | null>(null)
  const anchorWriteRef = useRef<number | null>(null)
  const observedWidthRef = useRef<number | null>(null)

  // Jump-to-edge affordance — reactive flags for whether the scroll sits near the top / bottom, driving
  // the floating buttons (shown only when scrolled away from that edge). nearBottomRef below stays the
  // imperative pin-to-latest signal; these are the React-state twin so the buttons re-render on scroll.
  const [atTop, setAtTop] = useState(true)
  const [atBottom, setAtBottom] = useState(true)
  // Render-windowing (see WINDOW above): how many trailing groups are currently mounted.
  const [visibleCount, setVisibleCount] = useState(WINDOW)
  // pre-grow scrollHeight: recorded just before a chunk mounts so the layout effect can add the
  // prepended height back to scrollTop (otherwise the viewport jumps down by what we mounted above).
  const growHeightRef = useRef<number | null>(null)
  // set when a jump-to-top needs the full transcript mounted first; consumed once it is.
  const pendingTopRef = useRef(false)
  // Reverse infinite-scroll bookkeeping. The refs mirror render values so the stable scroll handler can
  // read them without re-binding; growPendingRef gates one chunk per approach (cleared once the
  // compensation effect has applied the prepend).
  const visibleCountRef = useRef(WINDOW)
  const totalRef = useRef(0)
  const searchingRef = useRef(false)
  const growPendingRef = useRef(false)
  // Everything the copy handler needs, mirrored so the listener itself can stay stable (it's bound once
  // in attachScroll, and re-binding it on every transcript change would be pointless churn). The same
  // ref is handed to MessageBlock so its copy BUTTONS read the preference at click time rather than
  // taking it as a prop — a prop would invalidate every memoized block and re-mount up to WINDOW
  // sections of ReactMarkdown each time the toggle flips.
  const copyCtxRef = useRef({ enabled: true })
  // Cache writes belong to the transcript represented by the committed DOM. During a cache-cold load
  // there is no rendered session, so the loading container must not inherit the previous session's key.
  const renderedSessionRef = useRef<string | null>(null)
  useLayoutEffect(() => {
    renderedSessionRef.current = transcript?.sessionId ?? null
  }, [transcript?.sessionId])
  const rememberPosition = useCallback(
    (el: HTMLDivElement, sessionId = renderedSessionRef.current): void => {
      if (!sessionId) return
      const saved = scrollStateRef.current.get(sessionId)
      if (saved) {
        saved.scrollTop = el.scrollTop
        saved.pinned = nearBottomRef.current
        saved.visibleCount = visibleCountRef.current
        saved.total = totalRef.current
      } else {
        scrollStateRef.current.set(sessionId, {
          scrollTop: el.scrollTop,
          pinned: nearBottomRef.current,
          visibleCount: visibleCountRef.current,
          total: totalRef.current
        })
      }
    },
    [scrollStateRef]
  )
  const measureEdges = useCallback((el: HTMLDivElement): void => {
    const top = el.scrollTop <= NEAR_BOTTOM_PX
    const bottom = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX
    setAtTop((prev) => (prev === top ? prev : top))
    setAtBottom((prev) => (prev === bottom ? prev : bottom))
  }, [])

  // Find-in-conversation: highlights matches in the rendered text and scrolls the active one in.
  useTranscriptSearch({
    contentRef,
    scrollRef: scrollElRef,
    query: searchQuery,
    activeIndex: searchActiveIndex,
    revision: transcript ? `${transcript.sessionId}:${transcript.messages.length}` : '',
    onCount: onSearchCount
  })

  // Native DOM selections can span sibling panes because they share one document. Claim the gesture
  // at mousedown so CSS makes the sibling non-selectable BEFORE Chromium begins extending the range;
  // then normalize the endpoint once on release while that guard is still active. Rewriting the range
  // on every `selectionchange` fights the browser's next mousemove and visibly flickers.
  useEffect(() => {
    const root = contentRef.current
    const pane = root?.closest<HTMLElement>('.sb-pane') ?? null
    if (!root || !pane) return
    let selecting = false

    const release = (): void => {
      selecting = false
      pane.classList.remove('sb-selection-owner')
      document.body.classList.remove('sb-selecting-transcript')
      document.removeEventListener('mouseup', finish, true)
      window.removeEventListener('blur', finish)
    }

    const finish = (): void => {
      if (!selecting) return
      const selection = window.getSelection()
      const anchor = selection?.anchorNode
      const focus = selection?.focusNode
      if (selection && !selection.isCollapsed && anchor && focus) {
        const anchorInside = root.contains(anchor)
        const focusInside = root.contains(focus)
        if (anchorInside && !focusInside) {
          const focusPrecedesRoot = !!(
            root.compareDocumentPosition(focus) & Node.DOCUMENT_POSITION_PRECEDING
          )
          selection.setBaseAndExtent(
            anchor,
            selection.anchorOffset,
            root,
            focusPrecedesRoot ? 0 : root.childNodes.length
          )
        } else if (!anchorInside && focusInside) {
          const anchorPrecedesRoot = !!(
            root.compareDocumentPosition(anchor) & Node.DOCUMENT_POSITION_PRECEDING
          )
          selection.setBaseAndExtent(
            root,
            anchorPrecedesRoot ? 0 : root.childNodes.length,
            focus,
            selection.focusOffset
          )
        }
      }
      release()
    }

    const begin = (e: MouseEvent): void => {
      if (e.button !== 0) return
      selecting = true
      pane.classList.add('sb-selection-owner')
      document.body.classList.add('sb-selecting-transcript')
      document.addEventListener('mouseup', finish, true)
      window.addEventListener('blur', finish)
    }

    root.addEventListener('mousedown', begin)
    return () => {
      root.removeEventListener('mousedown', begin)
      release()
    }
  }, [transcript?.sessionId])

  // At most once a frame: the hit test reads layout, which a scroll leaves clean.
  const scheduleAnchor = useCallback((): void => {
    if (anchorRafRef.current != null) return
    anchorRafRef.current = requestAnimationFrame(() => {
      anchorRafRef.current = null
      const el = scrollElRef.current
      // Pinned and top-of-transcript positions already survive a width change.
      if (!el || nearBottomRef.current || el.scrollTop <= 0) {
        anchorRef.current = null
        return
      }
      if (el.clientWidth !== observedWidthRef.current) return
      const view = el.getBoundingClientRect()
      const column = contentRef.current?.getBoundingClientRect() ?? view
      const x = column.left + column.width / 2
      const hitAt = (left: number, dy: number): Element | null => {
        const hit = document.elementFromPoint(left, view.top + dy)
        return hit && el.contains(hit) ? hit : null
      }
      const edge = hitAt(x, 1)
      let block = edge?.closest(ANCHOR_BLOCKS) ?? null
      const container = block ?? edge?.closest('article')
      let text: TextAnchor | null = null
      // An indented fence can be entirely past the center. Prefer its visible row to a block
      // below it, even when only the final line of the fence remains at the reading edge.
      if (container?.matches('li, blockquote, article')) {
        const right = Math.min(container.getBoundingClientRect().right, view.right) - 1
        const fence = hitAt(right, 1)?.closest('.md-pre')
        if (fence && container.contains(fence)) {
          text = wrappedCodeAnchor(fence, fence.getBoundingClientRect(), view.top)
          if (text) block = fence
        }
      }
      let inside = !!edge
      for (let dy = 9; !block && dy <= ANCHOR_REACH_PX; dy += 8) {
        const hit = hitAt(x, dy)
        if (hit) {
          inside = true
          block = hit.closest(ANCHOR_BLOCKS)
        }
      }
      block ??= container ?? null
      // Nothing of the transcript under any probe: it is covered or not hit-testable (a pane divider drag turns off
      // the panes' pointer events), which says nothing about where the reader is. Keep the position already held.
      if (!inside) return
      if (!block || !el.contains(block)) {
        anchorRef.current = null
        return
      }
      const rect = block.getBoundingClientRect()
      text ??= wrappedCodeAnchor(block, rect, view.top)
      anchorRef.current = { el: block, ...anchorPoint(rect.top, rect.height, view.top), text }
    })
  }, [])

  const handleScroll = useCallback((): void => {
    const el = scrollElRef.current
    if (!el) return
    const top = el.scrollTop
    const dist = el.scrollHeight - top - el.clientHeight
    const prev = lastTopRef.current
    lastTopRef.current = top
    if (refreshScrollRef.current) return
    const restored = anchorWriteRef.current
    anchorWriteRef.current = null
    // Reflow can clamp scrollTop before the width observer runs, then the observer writes the
    // anchored position. Neither scroll expresses a change in the reader's bottom-pin preference.
    const handledWidth = observedWidthRef.current
    const readerScroll = (handledWidth === null || el.clientWidth === handledWidth)
      && (restored === null || Math.abs(top - restored) >= 1)
    if (readerScroll) scheduleAnchor()
    if (nearBottomRef.current) {
      // Pinned to the bottom. A gap to the bottom can open for two very different reasons:
      //  • the user scrolled UP — scrollTop DECREASES — which releases the pin; vs
      //  • content GREW beneath a fixed scrollTop (tool results clamping, the window growing) —
      //    scrollTop is UNCHANGED — which must NOT release it.
      // Mistaking the latter for the former lets a single >NEAR_BOTTOM_PX post-pin height settle
      // latch near=false and strand the view mid-history. So only an actual decrease that leaves a
      // gap releases the pin (see releasesPin); an unchanged scrollTop with a gap means re-assert the bottom.
      if (readerScroll && releasesPin(top, prev, dist)) {
        nearBottomRef.current = false
      } else if (dist >= NEAR_BOTTOM_PX) {
        el.scrollTop = el.scrollHeight
        lastTopRef.current = el.scrollTop
      }
    } else if (readerScroll && dist < NEAR_BOTTOM_PX && (top > prev || dist < 1)) {
      // Resume on downward motion in the band or a clamp to the actual bottom, e.g. when the pane
      // grows taller. An upward wheel that still leaves a gap keeps the reader's place.
      nearBottomRef.current = true
    }
    // Reverse infinite-scroll: mount the next-older chunk as the user nears the top. Gated to AFTER
    // they've scrolled up off the bottom (never the initial pinned open, where a prepend shakes the
    // view), one chunk at a time. The compensation effect preserves position on the prepend.
    if (
      !nearBottomRef.current &&
      !searchingRef.current &&
      !growPendingRef.current &&
      visibleCountRef.current < totalRef.current &&
      top < GROW_TRIGGER_PX
    ) {
      growPendingRef.current = true
      growHeightRef.current = el.scrollHeight
      setVisibleCount((c) => Math.min(totalRef.current, c + GROW_STEP))
    }
    measureEdges(el)
    rememberPosition(el)
  }, [measureEdges, rememberPosition, scheduleAnchor])

  // Native Copy and ⌘C both dispatch this event. Both formats use the same semantic selection.
  const handleCopy = useCallback((e: ClipboardEvent): void => {
    const root = scrollElRef.current
    const range = root && selectionWithin(root)
    if (!root || !range) return
    // The range belongs to this transcript. Native copy could reintroduce hidden content or chrome.
    e.preventDefault()
    const mode = copyCtxRef.current.enabled ? 'markdown' : 'plain'
    const text = selectionText(range, root, mode)
    if (!text) return
    try {
      e.clipboardData?.setData('text/plain', text)
    } catch {
      console.error('Selection copy failed', { stage: 'clipboard-write', mode })
    }
  }, [])

  // ⇧⌘C copies the same selection in the format the preference does not pick. A keydown rather than a
  // menu item: an accelerator is consumed before the page sees it, and this only means anything when
  // the selection is in a transcript. With the view split, only the transcript holding it answers.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.code !== 'KeyC' || !e.metaKey || !e.shiftKey || e.altKey || e.ctrlKey) return
      const focused = document.activeElement
      if (focused instanceof HTMLInputElement || focused instanceof HTMLTextAreaElement) return
      const root = scrollElRef.current
      const range = root && selectionWithin(root)
      if (!root || !range) return
      e.preventDefault()
      const mode = copyCtxRef.current.enabled ? 'plain' : 'markdown'
      const text = selectionText(range, root, mode)
      if (!text) return
      navigator.clipboard.writeText(text).catch(() => {
        console.error('Selection copy failed', { stage: 'clipboard-write', mode })
      })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // Callback ref: attach/detach the scroll listener + the auto-hiding scrollbar as the container
  // mounts. The scrollbar attachment is DELEGATED — one capture-phase listener here serves this
  // container and every `sb-autoscroll` scroller inside it (fenced code, tables, wide formulas, tool
  // payloads), so a horizontal bar hides at rest exactly like the vertical ones do.
  const attachScroll = useCallback(
    (node: HTMLDivElement | null): void => {
      if (scrollElRef.current) {
        rememberPosition(scrollElRef.current)
        scrollElRef.current.removeEventListener('scroll', handleScroll)
        scrollElRef.current.removeEventListener('copy', handleCopy)
        detachAutoHideRef.current?.()
        detachAutoHideRef.current = null
      }
      scrollElRef.current = node
      if (node) {
        node.addEventListener('scroll', handleScroll, { passive: true })
        node.addEventListener('copy', handleCopy)
        detachAutoHideRef.current = attachAutoHideWithin(node)
      }
    },
    [handleScroll, rememberPosition, handleCopy]
  )

  useEffect(() => {
    let settleTimer: number | undefined
    let settleRaf: number | undefined
    const clearPending = (): void => {
      window.clearTimeout(settleTimer)
      if (settleRaf != null) cancelAnimationFrame(settleRaf)
      settleTimer = undefined
      settleRaf = undefined
    }
    const offStart = window.api.onRefreshStart(() => {
      clearPending()
      const el = scrollElRef.current
      if (!el) return
      refreshScrollRef.current = {
        scrollTop: el.scrollTop,
        pinned: nearBottomRef.current
      }
      // Match AppVeil's missed-end failsafe: never leave ordinary user scrolling suppressed.
      settleTimer = window.setTimeout(() => {
        refreshScrollRef.current = null
      }, 1200)
    })
    const offEnd = window.api.onRefreshEnd(() => {
      clearPending()
      const snapshot = refreshScrollRef.current
      const el = scrollElRef.current
      if (!snapshot || !el) {
        refreshScrollRef.current = null
        return
      }
      const restore = (): void => {
        const node = scrollElRef.current
        if (!node) return
        nearBottomRef.current = snapshot.pinned
        node.scrollTop = snapshot.pinned ? node.scrollHeight : snapshot.scrollTop
        lastTopRef.current = node.scrollTop
        measureEdges(node)
        rememberPosition(node)
      }
      restore()
      // Chromium dispatches the restored zoom's final scroll event after `appRefreshEnd`. Reassert once
      // it has settled, still well inside the opaque veil, then release the scroll-classification guard.
      settleTimer = window.setTimeout(() => {
        if (refreshScrollRef.current !== snapshot) return
        restore()
        settleRaf = requestAnimationFrame(() => {
          if (refreshScrollRef.current === snapshot) refreshScrollRef.current = null
        })
      }, REFRESH_SCROLL_SETTLE_MS)
    })
    return () => {
      clearPending()
      refreshScrollRef.current = null
      offStart()
      offEnd()
    }
  }, [measureEdges, rememberPosition])

  // Pin to latest: jump to the bottom when a conversation opens; on new content
  // stick to the bottom only if the user is already near it (don't yank them
  // down if they've scrolled up to read history).
  useLayoutEffect(() => {
    const el = scrollElRef.current
    if (!el || !transcript) return
    const opened = lastSessionRef.current !== transcript.sessionId
    const saved = opened ? scrollStateRef.current.get(transcript.sessionId) : null
    if (opened) {
      lastSessionRef.current = transcript.sessionId
      nearBottomRef.current = saved?.pinned ?? true
    }
    if (opened) {
      el.scrollTop = saved && !saved.pinned ? saved.scrollTop : el.scrollHeight
      lastTopRef.current = el.scrollTop
    } else if (nearBottomRef.current) {
      el.scrollTop = el.scrollHeight
      lastTopRef.current = el.scrollTop
    }
    measureEdges(el)
    rememberPosition(el)
    if (!opened) return
    // On open, KEEP re-asserting the bottom for the next frames: the content height changes AFTER this
    // first pin (tool results measuring overflow + adding "Expand" via ResizeObserver), so a one-shot
    // pin can get stranded. Re-snap each frame (cheap; a no-op once we're already at the bottom) until
    // the height holds steady for a few frames or we hit the cap. Bails immediately if the user scrolls
    // up (nearBottomRef flips in handleScroll). The content ResizeObserver below also covers later
    // settles; this rAF loop covers the first frames.
    if (repinRafRef.current != null) cancelAnimationFrame(repinRafRef.current)
    let frames = 0
    let lastHeight = el.scrollHeight
    let stable = 0
    const repin = (): void => {
      const node = scrollElRef.current
      if (!node || !nearBottomRef.current) {
        repinRafRef.current = null
        return
      }
      node.scrollTop = node.scrollHeight
      lastTopRef.current = node.scrollTop
      rememberPosition(node)
      const h = node.scrollHeight
      stable = h === lastHeight ? stable + 1 : 0
      lastHeight = h
      frames += 1
      if (frames < 40 && stable < 5) {
        repinRafRef.current = requestAnimationFrame(repin)
      } else {
        repinRafRef.current = null
        measureEdges(node)
      }
    }
    repinRafRef.current = requestAnimationFrame(repin)
    return () => {
      if (repinRafRef.current != null) cancelAnimationFrame(repinRafRef.current)
    }
  }, [transcript, measureEdges, rememberPosition, scrollStateRef])

  // Focus the scroll container when the main pane should take the keyboard for this conversation —
  // the Formatted-view counterpart to TerminalView grabbing focus on its focusKey. Selecting a
  // not-live conversation routes here (App.clickConversation / ⌥⌘↑/↓ switch → requestFocus → MainPane
  // derives focusKey), so the main pane takes focus, exactly as a live one focuses its terminal. Runs
  // in a LAYOUT effect (before paint) and fires even while the transcript is still loading, so focus
  // lands from the first frame. Dedup on the key so re-renders / switching back to an already-focused
  // conversation don't re-grab; preventScroll so it never fights the pin-to-latest. Dedup against
  // MainPane's ref when provided (survives remounts); fall back to a local ref.
  const localLastFocused = useRef<number | null>(null)
  const lastFocused = lastFocusedKeyRef ?? localLastFocused
  useLayoutEffect(() => {
    if (focusKey == null || focusKey === lastFocused.current) return
    lastFocused.current = focusKey
    scrollElRef.current?.focus({ preventScroll: true })
  }, [focusKey])

  // Build the ordered render items — same-author sections, each bundling that author's prose beats +
  // tool runs under one header. Memoized on the transcript so search-driven re-renders reuse the same
  // item objects and MessageBlock's memo holds. A transcript that grew from the last one extends its
  // build, so every finished section keeps its object and only the last one renders again.
  const buildRef = useRef<TranscriptBuild | null>(null)
  const build = useMemo(() => {
    if (!transcript) return null
    const next = extendTranscript(buildRef.current, transcript.messages, transcript.agent)
    buildRef.current = next
    return next
  }, [transcript])
  // The live status has one home: the last run's summary when the transcript ends in one, else the
  // working line after the list (see liveProgress).
  const tailKind = transcript?.tail?.kind
  const progress = useMemo(
    () => (build ? liveProgress(build.items, liveState, tailKind) : { items: [], tail: null }),
    [build, liveState, tailKind]
  )
  const items = progress.items

  copyCtxRef.current.enabled = markdownCopy

  const total = items.length
  const searching = searchQuery.trim().length > 0
  // Mirror render values into refs for the stable scroll handler (reverse infinite-scroll trigger).
  visibleCountRef.current = visibleCount
  totalRef.current = total
  searchingRef.current = searching
  // Reset the window when the conversation changes (render-phase, guarded so it converges next render).
  const winSessionRef = useRef<string | null>(null)
  // The entry count the window was last sized for.
  const windowTotalRef = useRef(total)
  if (transcript && winSessionRef.current !== transcript.sessionId) {
    winSessionRef.current = transcript.sessionId
    const saved = scrollStateRef.current.get(transcript.sessionId)
    const appended = saved ? Math.max(0, total - saved.total) : 0
    const restoredCount = saved && !saved.pinned
      ? Math.min(total, Math.max(WINDOW, saved.visibleCount + appended))
      : WINDOW
    setVisibleCount(restoredCount)
    // Drop any pending scroll-grow bookkeeping from the previous conversation.
    growPendingRef.current = false
    growHeightRef.current = null
    windowTotalRef.current = total
  }
  // Entries arriving at the end must not unmount what sits above a reader who has scrolled up, so the
  // window grows with them (render-phase, like the reset above, so no frame shows the shorter window).
  if (transcript && windowTotalRef.current !== total) {
    const grown = nextVisibleCount(windowTotalRef.current, total, visibleCount, nearBottomRef.current)
    windowTotalRef.current = total
    if (grown !== visibleCount) setVisibleCount(grown)
  }
  // The window grows ON SCROLL-UP (handleScroll), never while pinned: prepending chunks while pinned
  // to the bottom, and chasing the bottom through each prepend, shakes the view on open. Search and
  // jump-to-top still force a full mount on demand (effects below / jumpToEdge).
  // A search must reach matches in older messages, so mount everything while searching — and leave it
  // mounted (bump visibleCount, don't just override the slice) so clearing the search doesn't shrink
  // the list back and yank the scroll position.
  useEffect(() => {
    if (searching && visibleCount < total) setVisibleCount(total)
  }, [searching, visibleCount, total])
  // After a grow (or a jump-to-top that forced a full mount) keep the viewport stable: honor a pending
  // jump-to-top once everything is mounted, else add the prepended height back so nothing visibly jumps.
  useLayoutEffect(() => {
    const el = scrollElRef.current
    if (!el) return
    if (pendingTopRef.current && visibleCount >= total) {
      pendingTopRef.current = false
      growHeightRef.current = null
      el.scrollTop = 0
      lastTopRef.current = el.scrollTop
      measureEdges(el)
      rememberPosition(el)
      return
    }
    const prev = growHeightRef.current
    if (prev == null) {
      rememberPosition(el)
      return
    }
    growHeightRef.current = null
    growPendingRef.current = false // chunk mounted + about to be position-compensated; allow the next
    if (nearBottomRef.current) {
      // The common open / read-latest case: stay pinned to the TRUE bottom no matter what grew above,
      // so opening a long conversation snaps straight to the latest message (no drift, no scroll).
      el.scrollTop = el.scrollHeight
      lastTopRef.current = el.scrollTop
    } else {
      // Scrolled up reading history: add back exactly the prepended height so the view holds still.
      const delta = el.scrollHeight - prev
      if (delta > 0) el.scrollTop += delta
      lastTopRef.current = el.scrollTop
    }
    measureEdges(el)
    rememberPosition(el)
  }, [visibleCount, total, measureEdges, rememberPosition])

  // Keep the bottom pinned through ASYNC content-height changes while pinned — a tool-result's
  // "Expand" affordance settling in via its own ResizeObserver, font/markdown reflow — that don't
  // flow through the grow/compensation path. A ResizeObserver fires after layout but BEFORE paint, so
  // re-pinning here corrects the change in the same frame, no flash. Only while pinned (near bottom);
  // scrolled-up history reading is the compensation effect's job and must not be yanked down — there, a
  // resize only refreshes the reading anchor.
  useEffect(() => {
    const content = contentRef.current
    const el = scrollElRef.current
    if (!content || !el) return
    const ro = new ResizeObserver(() => {
      if (!nearBottomRef.current) {
        // Content resized without a width change: a tool run opened or a result expanded, which changes the anchored
        // block's height while the reader stays put. Re-record, or the next width change would apply the old block's
        // fraction to the new one. A width change resizes the content too, but this observer is created before the
        // width observer below and observers are notified in creation order, so here that width is still unhandled.
        if (el.clientWidth === observedWidthRef.current) scheduleAnchor()
        return
      }
      if (el.scrollHeight - el.scrollTop - el.clientHeight < 1) return
      el.scrollTop = el.scrollHeight
      lastTopRef.current = el.scrollTop
      rememberPosition(el)
    })
    ro.observe(content)
    return () => ro.disconnect()
  }, [transcript, rememberPosition, scheduleAnchor])

  // Hold the reading position through a width change (window, split, rail or zoom), which rewraps the text
  // above it. Fires after layout and before paint, so the corrected position is the first one drawn.
  useEffect(() => {
    const el = scrollElRef.current
    if (!el) return
    // Kept across restarts: a live conversation's update restarts this effect, and one landing in the same frame as
    // a width change would otherwise reset the baseline and lose that change's restore.
    observedWidthRef.current ??= el.clientWidth
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === observedWidthRef.current) return
      observedWidthRef.current = el.clientWidth
      const top = el.scrollTop
      // Chromium may have clamped to the new bottom before delivering its scroll event. That
      // event still belongs to the resize when the anchor already sits within half a pixel.
      if (top < lastTopRef.current && el.scrollHeight - el.clientHeight - top < 1) {
        anchorWriteRef.current = top
        lastTopRef.current = top
      }
      if (nearBottomRef.current) return
      const anchor = anchorRef.current
      if (!anchor || refreshScrollRef.current || !anchor.el.isConnected) return
      const viewTop = el.getBoundingClientRect().top
      // Removing or replacing the anchored text collapses the live Range. Its block can still
      // supply the geometric anchor, as it does for a reading edge in the padding.
      const text = anchor.text
      const glyph = text && !text.range.collapsed ? text.range.getBoundingClientRect() : null
      const rect = glyph?.height ? glyph : anchor.el.getBoundingClientRect()
      const next = text && glyph?.height ? top + rect.top + text.offset - viewTop
        : anchoredScrollTop(top, rect.top, rect.height, viewTop, anchor)
      if (Math.abs(next - top) < 0.5) return
      el.scrollTop = next
      if (el.scrollTop === top) return
      anchorWriteRef.current = el.scrollTop
      lastTopRef.current = el.scrollTop
      measureEdges(el)
      rememberPosition(el)
    })
    ro.observe(el)
    return () => {
      ro.disconnect()
      if (anchorRafRef.current != null) cancelAnimationFrame(anchorRafRef.current)
      anchorRafRef.current = null
    }
  }, [transcript, measureEdges, rememberPosition])

  if (loading && !transcript) {
    return (
      <div className="transcript-wrap">
        <div className="transcript-scroll sb-autoscroll" ref={attachScroll} tabIndex={-1}>
          <div className="transcript-content">
            <LoadingState />
          </div>
        </div>
      </div>
    )
  }

  if (!transcript) return null

  const count = messageCount
  // The windowed tail to render (full set while searching — see the effect above). dividerBefore is
  // computed against the absolute index into `items`, so slicing never breaks the You↔non-You rule.
  const start = Math.max(0, total - (searching ? total : visibleCount))
  const visibleItems = start > 0 ? items.slice(start) : items
  const jumpToEdge = (toTop: boolean): void => {
    const el = scrollElRef.current
    if (!el) return
    // A jump is an explicit pin choice. Jumping to the TOP must release the bottom-stick: otherwise the
    // scroll handler, still pinned, reads the resulting gap to the bottom as content-grew-beneath and
    // snaps right back down. Jumping to the BOTTOM resumes sticking.
    nearBottomRef.current = !toTop
    // Jump-to-top needs the whole transcript mounted first (the window may hold only the tail): flag it
    // and let the layout effect scroll to the true top once the grow-to-full completes.
    if (toTop && visibleCount < total) {
      pendingTopRef.current = true
      setVisibleCount(total)
      return
    }
    // Instant snap — no scroll animation (the layout effect handles the pending jump-to-top once the
    // full transcript has mounted).
    el.scrollTop = toTop ? 0 : el.scrollHeight
    lastTopRef.current = el.scrollTop
    rememberPosition(el)
  }

  return (
    <div className="transcript-wrap">
      <div className="transcript-scroll sb-autoscroll" ref={attachScroll} tabIndex={-1}>
        <div className="transcript-content" ref={contentRef}>
          {visibleItems.map((item, j) => {
            const idx = start + j
            return (
              <MessageBlock
                key={item.key}
                item={item}
                dividerBefore={idx > 0 && isHumanItem(item) !== isHumanItem(items[idx - 1])}
                copyCtxRef={copyCtxRef}
              />
            )
          })}
          {progress.tail !== null ? (
            <div className="transcript-working">{progress.tail}</div>
          ) : null}
          {count > 0 ? (
            <footer className="transcript-foot">
              <span className="transcript-foot-rule" aria-hidden="true" />
              <span className="transcript-foot-meta">
                <span className="transcript-foot-label label-caps">
                  <span>End of transcript</span>
                  <span className="sb-sep" aria-hidden="true" />
                  <span>
                    {formatCount(count)} {count === 1 ? 'message' : 'messages'}
                  </span>
                </span>
                <span className="transcript-foot-copy-tip" data-tip="Copy entire conversation">
                  <CopyButton
                    className="transcript-copy"
                    tip="Copy entire conversation"
                    getText={() =>
                      conversationText(
                        transcript.messages,
                        transcript.agent,
                        markdownCopy ? 'markdown' : 'plain'
                      )
                    }
                  />
                </span>
              </span>
            </footer>
          ) : null}
        </div>
      </div>
      {/* Floating jump-to-edge pills — each shown only when scrolled away from THAT edge, anchored to
          its own edge (top pill up top, bottom pill at the bottom), center-aligned. pointer-events are
          re-enabled per-button so the wrapper never blocks scroll/selection. */}
      {!atTop ? (
        <div className="transcript-jump transcript-jump-top">
          <button
            type="button"
            className="transcript-jump-btn"
            aria-label="Jump to top"
            onClick={() => jumpToEdge(true)}
          >
            Jump to top
            <Arrow size={14} />
          </button>
        </div>
      ) : null}
      {!atBottom ? (
        <div className="transcript-jump transcript-jump-bottom">
          <button
            type="button"
            className="transcript-jump-btn"
            aria-label="Jump to bottom"
            onClick={() => jumpToEdge(false)}
          >
            Jump to bottom
            <Arrow size={14} className="transcript-jump-arrow-down" />
          </button>
        </div>
      ) : null}
    </div>
  )
}
