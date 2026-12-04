import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, readdir, unlink } from 'node:fs/promises'
import { createServer, type Socket } from 'node:net'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import type { NotificationPermission } from '../shared/notifications'
import { readBuildInfo, resolveInstallDir, samePath } from './install-fs'

export type SenderRequest =
  | { op: 'authorize' | 'status' }
  | { op: 'post'; id: string; title: string; body: string }
  | { op: 'remove'; ids: string[] }

export interface PostHandoff {
  signal: AbortSignal
  take: () => boolean
}

const exec = promisify(execFile)
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const reveal = new RegExp('^reveal/(' + uuid + ')$', 'i')

export function notificationClickId(url: string, appId = 'dev.adamgordon.switchboard'): string | null {
  const prefix = appId.toLowerCase() + '.notification://'
  if (!url.startsWith(prefix)) return null
  const route = url.slice(prefix.length)
  const match = reveal.exec(route)
  return match?.[0] === route ? match[1].toLowerCase() : null
}

// The sender receives a capability in its launch URL. Directory listings reveal only its hash.
export function senderSocketPath(directory: string, token: string): string {
  const path = join(directory, 'sb-notify-' + createHash('sha256').update(token).digest('hex').slice(0, 32))
  if (Buffer.byteLength(path) >= 104) throw new Error('The notification socket path exceeds the macOS limit.')
  return path
}

let privateDirectory: Promise<string> | undefined
async function findPrivateDirectory(): Promise<string> {
  // TMPDIR can be changed by the launching shell. Both processes ask macOS for the user's directory.
  const { stdout } = await exec('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'])
  const directory = stdout.trim()
  const stat = await lstat(directory)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error('The private notification directory is unavailable.')
  }
  // A killed process can leave an empty socket node. Text is carried in memory only.
  const cutoff = Date.now() - 5 * 60_000
  const entries = await readdir(directory, { withFileTypes: true })
  await Promise.all(entries.filter(e => e.isSocket() && /^sb-notify-[a-f0-9]{32}$/.test(e.name)).map(async e => {
    const path = join(directory, e.name)
    try {
      const entry = await lstat(path)
      if (entry.isSocket() && entry.uid === stat.uid && entry.mtimeMs < cutoff) await unlink(path)
    } catch { /* another process may already have closed it */ }
  }))
  return directory
}

function permissionFromReply(line: string): NotificationPermission {
  const response = JSON.parse(line)
  if (typeof response?.error === 'string') throw new Error(response.error)
  switch (response?.permission) {
    case 'authorized': case 'denied': case 'notDetermined': case 'unavailable': return response.permission
    default: throw new Error('The notification sender returned an unexpected response.')
  }
}

/** One request/response on a short-lived socket. A URL alone carries no operation or preview. */
export async function exchangeNotification(
  directory: string, request: SenderRequest, open: (token: string) => Promise<void>, timeout: number, handoff?: PostHandoff
): Promise<NotificationPermission> {
  handoff?.signal.throwIfAborted()
  const token = randomUUID()
  const path = senderSocketPath(directory, token)
  // A cached title or transcript can contain a lone UTF-16 unit. Foundation rejects it even
  // when escaped in JSON. A Unicode-mode surrogate match leaves complete pairs intact.
  const frame = JSON.stringify(request.op === 'post' ? { ...request,
    title: request.title.replace(/\p{Surrogate}/gu, '�'), body: request.body.replace(/\p{Surrogate}/gu, '�')
  } : request) + '\n'
  if (Buffer.byteLength(frame) > 32_768) throw new Error('The notification is too large.')
  const sockets = new Set<Socket>()
  const server = createServer()
  let timer: ReturnType<typeof setTimeout> | undefined
  let abort: (() => void) | undefined
  try {
    return await new Promise<NotificationPermission>((resolve, reject) => {
      if (handoff) {
        abort = () => reject(handoff.signal.reason)
        handoff.signal.addEventListener('abort', abort, { once: true })
      }
      timer = setTimeout(() => reject(new Error('The notification sender took too long to respond.')), timeout)
      server.once('error', reject)
      let peer: Socket | undefined
      server.on('connection', socket => {
        if (sockets.size >= 4 || peer) { socket.destroy(); return }
        sockets.add(socket)
        socket.on('close', () => {
          sockets.delete(socket)
          if (peer === socket) reject(new Error('The notification sender disconnected.'))
        })
        socket.on('error', err => { if (peer === socket) reject(err) })
        let input = ''
        socket.setEncoding('utf8')
        socket.on('data', data => {
          input += data
          if (input.length > (peer === socket ? 4096 : 37)) { socket.destroy(); return }
          if (!input.endsWith('\n')) return
          if (!peer) {
            if (input !== token + '\n') { socket.destroy(); return }
            if (handoff && !handoff.take()) {
              reject(handoff.signal.reason ?? new Error('The notification was withdrawn.'))
              return
            }
            peer = socket
            input = ''
            socket.write(frame)
          } else if (peer === socket) {
            try { resolve(permissionFromReply(input)) } catch (err) { reject(err) }
          } else socket.destroy()
        })
      })
      server.listen(path, () => { if (!handoff?.signal.aborted) open(token).catch(reject) })
    })
  } finally {
    if (abort) handoff?.signal.removeEventListener('abort', abort)
    clearTimeout(timer)
    for (const socket of sockets) socket.destroy()
    // Closing a filesystem-bound Node server unlinks the socket it created.
    server.close()
  }
}

export async function sendNotificationCommand(parentBundle: string, request: SenderRequest, handoff?: PostHandoff): Promise<NotificationPermission> {
  const info = readBuildInfo(parentBundle)
  if (process.platform !== 'darwin' || !info ||
      !samePath(parentBundle, join(resolveInstallDir(info.productName), info.productName + '.app')) ||
      !samePath(process.execPath, join(parentBundle, 'Contents', 'MacOS', info.productName))) {
    throw new Error('Notifications are available from the installed app.')
  }
  const sender = join(parentBundle, 'Contents', 'Helpers', basename(parentBundle, '.app') + ' Notifications.app')
  privateDirectory ??= findPrivateDirectory().catch(err => { privateDirectory = undefined; throw err })
  return exchangeNotification(await privateDirectory, request, async token => {
    await exec('/usr/bin/open', ['-g', '-a', sender, info.appId.toLowerCase() + '.notification-sender://request/' + token],
      { timeout: 10_000, maxBuffer: 16_384 })
  }, request.op === 'authorize' ? 90_000 : 12_000, handoff)
}
