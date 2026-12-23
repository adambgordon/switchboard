/**
 * Codex's on-disk rollout forms. A rollout is written as `rollout-<ISO>-<uuid>.jsonl` and, once it has
 * sat idle long enough, Codex may replace it with `rollout-<ISO>-<uuid>.jsonl.zst`: the same bytes as
 * one zstd frame that declares its decoded size, with the plain file's mtime copied over. Codex never
 * appends to a compressed rollout. Resuming one writes the plain file back first and then deletes the
 * compressed one, so a conversation being written is always plain. Both forms can exist for a moment
 * while Codex swaps one for the other, and the plain one is current then.
 *
 * Every rule about names, suffixes and decoding lives here, so the JSONL parsers stay format-blind.
 *
 * Pure Node — no Electron, no DOM.
 */

import { createReadStream, type Dirent } from 'node:fs'
import { open, readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { createZstdDecompress, zstdDecompressSync } from 'node:zlib'
import type { AgentKind } from '../../shared/types'

const PREFIX = 'rollout-'
const PLAIN_SUFFIX = '.jsonl'
const COMPRESSED_SUFFIX = '.jsonl.zst'
const ZSTD_EXT = '.zst'
/** Bytes read per step from a plain rollout by {@link readRolloutChunks}. */
const CHUNK_BYTES = 64 * 1024
/** The zstd frame magic number, little-endian on disk. */
const ZSTD_MAGIC = 0xfd2fb528

/** Default Codex sessions root: `~/.codex/sessions`. */
export function defaultCodexRoot(): string {
  return path.join(homedir(), '.codex', 'sessions')
}

/** Whether `filePath` names a compressed rollout. */
export function isCompressedRollout(filePath: string): boolean {
  return filePath.endsWith(COMPRESSED_SUFFIX)
}

/** The session id: the trailing UUID of the rollout's name, in either form (the ISO also has dashes). */
export function sessionIdFromPath(filePath: string): string {
  let base = path.basename(filePath)
  if (base.endsWith(ZSTD_EXT)) base = base.slice(0, -ZSTD_EXT.length)
  if (base.endsWith(PLAIN_SUFFIX)) base = base.slice(0, -PLAIN_SUFFIX.length)
  const m = base.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i)
  return m ? m[1] : base
}

/** The other form's path for a rollout path, or null when `filePath` names no rollout. */
export function rolloutSiblingPath(filePath: string): string | null {
  if (!path.basename(filePath).startsWith(PREFIX)) return null
  if (filePath.endsWith(COMPRESSED_SUFFIX)) return filePath.slice(0, -ZSTD_EXT.length)
  if (filePath.endsWith(PLAIN_SUFFIX)) return filePath + ZSTD_EXT
  return null
}

/**
 * The path whose cached metadata a session file may take over: a Codex rollout's other form, since
 * compressing or restoring one moves its content to the sibling path unchanged. Claude transcripts
 * never move, so they have none.
 */
export function metaAlias(agent: AgentKind, filePath: string): string | null {
  return agent === 'codex' ? rolloutSiblingPath(filePath) : null
}

/**
 * The rollout names among one directory's file names, in their given order. A compressed name whose
 * plain sibling is also present is left out, because the plain file is the current one. Codex's
 * temporary files carry other suffixes and are ignored with everything else.
 */
export function pickRolloutNames(names: readonly string[]): string[] {
  const rollouts = names.filter(
    (n) => n.startsWith(PREFIX) && (n.endsWith(PLAIN_SUFFIX) || n.endsWith(COMPRESSED_SUFFIX))
  )
  const plain = new Set(rollouts.filter((n) => n.endsWith(PLAIN_SUFFIX)))
  return rollouts.filter((n) => !n.endsWith(COMPRESSED_SUFFIX) || !plain.has(n.slice(0, -ZSTD_EXT.length)))
}

/** Recursively list rollout files, in either form, under the (date-nested) Codex sessions root. */
export async function listCodexRollouts(root: string): Promise<string[]> {
  const out: string[] = []
  async function walk(dir: string): Promise<void> {
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    const files: string[] = []
    for (const entry of entries) {
      if (entry.isDirectory()) await walk(path.join(dir, entry.name))
      else if (entry.isFile()) files.push(entry.name)
    }
    for (const name of pickRolloutNames(files)) out.push(path.join(dir, name))
  }
  await walk(root)
  return out
}

/** Find a rollout file by session id, preferring the plain form. Null if not found. */
export async function resolveCodexFile(
  sessionId: string,
  root: string = defaultCodexRoot()
): Promise<string | null> {
  if (!/^[0-9a-f-]{8,}$/i.test(sessionId)) return null
  for (const f of await listCodexRollouts(root)) {
    if (sessionIdFromPath(f) === sessionId) return f
  }
  return null
}

/** What `chokidar` watches for Codex rollouts under `root`. */
export function codexWatchGlobs(root: string): string[] {
  return [path.join(root, '**', `*${PLAIN_SUFFIX}`), path.join(root, '**', `${PREFIX}*${COMPRESSED_SUFFIX}`)]
}

/** The decoded size a zstd frame's header declares. Throws when there is none or the header is cut short. */
function declaredContentSize(frame: Buffer): number {
  if (frame.length < 5 || frame.readUInt32LE(0) !== ZSTD_MAGIC) throw new Error('not a zstd frame')
  const descriptor = frame[4]
  const singleSegment = (descriptor & 0x20) !== 0
  const sizeBytes = [singleSegment ? 1 : 0, 2, 4, 8][descriptor >> 6]
  if (sizeBytes === 0) throw new Error('zstd frame declares no content size')
  const at = 5 + (singleSegment ? 0 : 1) + [0, 1, 2, 4][descriptor & 0x03]
  if (frame.length < at + sizeBytes) throw new Error('zstd frame header is cut short')
  if (sizeBytes === 1) return frame.readUInt8(at)
  if (sizeBytes === 2) return frame.readUInt16LE(at) + 256
  if (sizeBytes === 4) return frame.readUInt32LE(at)
  const size = frame.readBigUInt64LE(at)
  if (size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('zstd frame declares an impossible size')
  return Number(size)
}

export type Decompress = (input: Buffer) => Buffer

/**
 * A compressed rollout's decoded bytes. The output must be exactly the size the frame declares,
 * because some runtimes decode a truncated frame to the blocks before the cut without an error, and
 * that partial transcript would otherwise parse as a complete one.
 */
export function decompressRollout(bytes: Buffer, decompress: Decompress = zstdDecompressSync): Buffer {
  const expected = declaredContentSize(bytes)
  const out = decompress(bytes)
  if (out.length !== expected) throw new Error(`zstd frame decoded to ${out.length} bytes, expected ${expected}`)
  return out
}

/** A rollout's JSONL bytes, decoded when it is compressed. Read and decode errors reject. */
export async function readRolloutBytes(filePath: string, decompress?: Decompress): Promise<Buffer> {
  const bytes = await readFile(filePath)
  return isCompressedRollout(filePath) ? decompressRollout(bytes, decompress) : bytes
}

/**
 * A rollout's JSONL bytes from the top, a chunk at a time, decoded when it is compressed. Reading stops
 * as soon as the consumer stops iterating, so a caller that needs only the head never reads the rest.
 * The chunks carry no completeness check: a caller that needs the whole file uses {@link readRolloutBytes}.
 */
export async function* readRolloutChunks(filePath: string): AsyncGenerator<Buffer> {
  if (isCompressedRollout(filePath)) {
    const source = createReadStream(filePath)
    const decoded = createZstdDecompress()
    source.on('error', (e) => decoded.destroy(e))
    source.pipe(decoded)
    try {
      for await (const chunk of decoded) yield chunk as Buffer
    } finally {
      source.destroy()
      decoded.destroy()
    }
    return
  }
  const handle = await open(filePath, 'r')
  try {
    for (let offset = 0; ; ) {
      const chunk = Buffer.alloc(CHUNK_BYTES)
      const { bytesRead } = await handle.read(chunk, 0, CHUNK_BYTES, offset)
      if (bytesRead === 0) return
      offset += bytesRead
      yield chunk.subarray(0, bytesRead)
    }
  } finally {
    await handle.close().catch(() => {})
  }
}
