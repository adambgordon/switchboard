import headless from '@xterm/headless'
import { SerializeAddon } from '@xterm/addon-serialize'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { HANDOFF_SCROLLBACK_ROWS } from '../../shared/terminalHistory'
import { installScrollbackSafeScrollUp } from '../../shared/xtermScrollUp'
import type { ScreenRead, ScreenWorkerReply, ScreenWorkerRequest } from './screenMirrorProtocol'

// `@xterm/headless` is CommonJS that Node cannot read named exports from, and the main bundle loads
// its dependencies through Node's own ESM loader, so `Terminal` comes off the default export.
const { Terminal } = headless
type Terminal = InstanceType<typeof Terminal>

/**
 * The screen mirror's engine: one headless terminal per PTY, fed the PTY's output, answering reads
 * of what the screen shows. It runs inside the mirror's worker, one message at a time, and only ever
 * reads: nothing it does reaches the PTY.
 *
 * Never subscribe to a terminal's `onData`. A headless terminal answers device queries (cursor
 * position, device attributes) there, so forwarding it would make the mirror a second terminal
 * talking to the agent. The terminal the user sees owns those replies.
 */

/** The shortest gap between two acks for one PTY, so a stream of small chunks costs few messages. */
const ACK_INTERVAL_MS = 100

export interface EngineClock {
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(handle: unknown): void
}

const realClock: EngineClock = {
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
}

interface Screen {
  term: Terminal
  serialize: SerializeAddon
  /** The last `seq` parsed, counting resizes. */
  applied: number
  ackTimer: unknown
  ackPending: boolean
}

export function createScreenEngine(
  post: (reply: ScreenWorkerReply) => void,
  clock: EngineClock = realClock
): (message: ScreenWorkerRequest) => void {
  const screens = new Map<string, Screen>()

  const open = (id: string, cols: number, rows: number): void => {
    close(id)
    // The same emulation as the renderer's xterm, so widths and wrapping agree with what the user
    // sees. Unicode 11 counts emoji as two cells, and the agents lay out their tables that way. The
    // scroll-up shim keeps rows a top-anchored `CSI S` displaces, which a snapshot must carry.
    const term = new Terminal({
      cols,
      rows,
      scrollback: HANDOFF_SCROLLBACK_ROWS,
      allowProposedApi: true
    })
    const serialize = new SerializeAddon()
    term.loadAddon(serialize)
    term.loadAddon(new Unicode11Addon())
    term.unicode.activeVersion = '11'
    installScrollbackSafeScrollUp(term)
    screens.set(id, { term, serialize, applied: 0, ackTimer: null, ackPending: false })
  }

  const close = (id: string): void => {
    const screen = screens.get(id)
    if (!screen) return
    screens.delete(id)
    if (screen.ackPending) clock.clearTimer(screen.ackTimer)
    // Disposing at once would not drop the output still queued: xterm parses it anyway. So dispose
    // after it, and report when it is gone, which is when the client stops counting it as held.
    screen.term.write('', () => {
      screen.term.dispose()
      post({ type: 'drained', id })
    })
  }

  // xterm still runs a write callback after its terminal is disposed, so a callback reports nothing
  // unless its screen is still the one held under that id.
  const isCurrent = (id: string, screen: Screen): boolean => screens.get(id) === screen

  const applied = (id: string, screen: Screen, seq: number): void => {
    if (!isCurrent(id, screen)) return
    screen.applied = seq
    if (screen.ackPending) return
    screen.ackPending = true
    screen.ackTimer = clock.setTimer(() => {
      screen.ackPending = false
      post({ type: 'ack', id, seq: screen.applied })
    }, ACK_INTERVAL_MS)
  }

  // xterm parses writes later and calls write callbacks in order, so an empty write's callback runs
  // once every byte queued before it is parsed. That is what lets a reply's `seq` prove freshness.
  const answer = (id: string, token: number, reply: (screen: Screen) => ScreenWorkerReply): void => {
    const screen = screens.get(id)
    if (!screen) {
      post({ type: 'missing', token })
      return
    }
    screen.term.write('', () => {
      post(isCurrent(id, screen) ? reply(screen) : { type: 'missing', token })
    })
  }

  const read = (token: number, { term, applied }: Screen): ScreenRead => {
    const buffer = term.buffer.active
    const lines: string[] = []
    for (let y = 0; y < term.rows; y++) {
      // Bounded to the width: a narrowed alternate screen keeps its wider rows, and the user sees only
      // the first `cols` cells of each.
      lines.push(buffer.getLine(buffer.baseY + y)?.translateToString(true, 0, term.cols) ?? '')
    }
    return {
      type: 'read',
      token,
      seq: applied,
      lines,
      cursor: { x: buffer.cursorX, y: buffer.cursorY },
      cols: term.cols,
      rows: term.rows
    }
  }

  return (message) => {
    switch (message.type) {
      case 'open':
        open(message.id, message.cols, message.rows)
        break
      case 'data': {
        const screen = screens.get(message.id)
        if (!screen) break
        screen.term.write(message.s, () => applied(message.id, screen, message.seq))
        break
      }
      case 'resize': {
        // Queued behind the data before it: applied on arrival, it would reflow bytes the PTY wrote
        // at the old width that are not parsed yet.
        const screen = screens.get(message.id)
        if (!screen) break
        screen.term.write('', () => {
          screen.term.resize(message.cols, message.rows)
          applied(message.id, screen, message.seq)
        })
        break
      }
      case 'close':
        close(message.id)
        break
      case 'read':
        answer(message.id, message.token, (screen) => read(message.token, screen))
        break
      case 'snapshot':
        answer(message.id, message.token, (screen) => ({
          type: 'snapshot',
          token: message.token,
          seq: screen.applied,
          // The terminal keeps only HANDOFF_SCROLLBACK_ROWS of scrollback, so all of it is the same
          // bounded history a window handoff serializes. Nothing scrolls a headless viewport, so it
          // is always at the bottom.
          snapshot: {
            data: screen.serialize.serialize(),
            cols: screen.term.cols,
            rows: screen.term.rows,
            viewportFromBottom: 0
          }
        }))
        break
    }
  }
}
