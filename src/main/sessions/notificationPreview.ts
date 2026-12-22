import { open } from 'node:fs/promises'
import type { AgentKind, ConversationNotificationEvent } from '../../shared/types'
import { notificationPreview } from './notificationEvent'
import { isCompressedRollout } from './codexRollout'

const TAIL_BYTES = 64 * 1024

/**
 * Only the preview setting needs this read. A missing or oversized record uses the title instead, and
 * so does a compressed rollout, whose bytes cannot be read from the end.
 */
export async function readNotificationPreview(
  file: string,
  agent: AgentKind,
  event: ConversationNotificationEvent
): Promise<string | null> {
  if (isCompressedRollout(file)) return null
  const handle = await open(file, 'r').catch(() => null)
  if (!handle) return null
  try {
    const { size } = await handle.stat()
    const fromStart = size <= TAIL_BYTES
    const length = Math.min(size, TAIL_BYTES)
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, size - length)
    if (bytesRead !== length) return null
    // The suffix can begin halfway through a record or a UTF-8 code point. Drop that line as bytes.
    const nl = fromStart ? -1 : buffer.indexOf(0x0a)
    if (!fromStart && nl < 0) return null
    return notificationPreview(agent, buffer.toString('utf8', nl + 1), event, fromStart)
  } catch {
    return null
  } finally {
    await handle.close().catch(() => {})
  }
}
