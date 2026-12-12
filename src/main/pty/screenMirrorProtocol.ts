/**
 * Messages between the main process and the screen-mirror worker, which holds one headless terminal
 * per PTY. `data` and `resize` share one `seq` counter per PTY, so the worker can report the last
 * one it applied: an `ack`, and every `read` or `snapshot` reply, carries that `seq` as proof of how
 * much of the PTY's output the answer reflects. `read` and `snapshot` are matched to their reply by
 * `token`; a PTY the worker does not hold answers `missing`. A closed PTY's terminal parses what was
 * already queued for it, then is freed and reported `drained`.
 */

import type { PtySnapshot } from '../../shared/types'

export type ScreenWorkerRequest =
  | { type: 'open'; id: string; cols: number; rows: number }
  | { type: 'data'; id: string; seq: number; s: string }
  | { type: 'resize'; id: string; seq: number; cols: number; rows: number }
  | { type: 'close'; id: string }
  | { type: 'read'; id: string; token: number }
  | { type: 'snapshot'; id: string; token: number }

/**
 * The visible rows as text, with empty cells (never written, or erased) trimmed from the right;
 * spaces the program wrote stay. The cursor is within them (0-based), though `cursor.x` can equal
 * `cols` once the last character written fills its row.
 */
export interface ScreenRead {
  type: 'read'
  token: number
  seq: number
  lines: string[]
  cursor: { x: number; y: number }
  cols: number
  rows: number
}

export type ScreenWorkerReply =
  | { type: 'ack'; id: string; seq: number }
  | ScreenRead
  | { type: 'snapshot'; token: number; seq: number; snapshot: PtySnapshot }
  | { type: 'missing'; token: number }
  | { type: 'drained'; id: string }
