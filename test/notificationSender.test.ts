import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { exchangeNotification, notificationClickId, sendNotificationCommand, senderSocketPath, type SenderRequest } from '../src/main/notificationSender'
import { DesktopNotifications } from '../src/main/desktopNotifications'
import { cleanTitle } from '../src/main/sessions/parser'

const exec = promisify(execFile)
const id = 'aad3053b-b60f-4fd1-8144-7e9b030bb37b'
const scheme = 'dev.adamgordon.switchboard.notification://'

// Notifications are on for a first run. These cases start from a saved opt-out, so turning one on
// is what asks for permission.
function optedOut(file: string): string {
  writeFileSync(file, JSON.stringify({ version: 1, preferences: { needsInput: false, turnFinished: false, detail: 'title' } }))
  return file
}

it('accepts only a reveal URL for this product and a complete UUID', () => {
  expect(notificationClickId(scheme + 'reveal/' + id.toUpperCase())).toBe(id)
  expect(notificationClickId('example.one.notification://reveal/' + id, 'example.one')).toBe(id)
  for (const url of [scheme + 'post/' + id, scheme + 'reveal/partial', scheme + 'reveal/' + id + '\n',
    scheme + 'reveal/' + id + '?body=extra', scheme + 'reveal/' + id + '#more', 'example.one.notification://reveal/' + id]) {
    expect(notificationClickId(url)).toBeNull()
  }
})

it('reserves a terminator for the macOS socket address and measures UTF-8 bytes', () => {
  const path = senderSocketPath('/d', id)
  expect(path).not.toContain(id)
  const padding = 103 - Buffer.byteLength(path)
  expect(Buffer.byteLength(senderSocketPath('/d' + 'x'.repeat(padding), id))).toBe(103)
  expect(() => senderSocketPath('/d' + 'x'.repeat(padding - 1) + 'é', id)).toThrow('macOS limit')
})

it('requires an installed application before a request can reach the sender', async () => {
  await expect(sendNotificationCommand(resolve('dist/Uninstalled.app'), { op: 'authorize' }))
    .rejects.toThrow('installed app')
})

describe.skipIf(process.platform !== 'darwin')('private native sender transport', () => {
  let directory: string
  let artifacts: string
  let binary: string
  beforeAll(async () => {
    directory = (await exec('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'])).stdout.trim()
    artifacts = await mkdtemp(join(tmpdir(), 'notification-test-'))
    binary = join(artifacts, 'peer')
    await exec('/usr/bin/xcrun', ['clang', '-fobjc-arc', '-fblocks', '-Wall', '-Werror',
      '-framework', 'Foundation', resolve('native/notifications/transport.m'),
      resolve('test/fixtures/notification-peer.m'), '-o', binary])
  })
  afterAll(async () => { if (artifacts) await rm(artifacts, { recursive: true, force: true }) })

  it('accepts actual install roots and opaque native commands and rejects staged copies and command text in URLs', async () => {
    await exec(binary, ['paths'])
  })

  it('posts after permission lookup only while the requesting peer is still connected', async () => {
    const fixture = join(artifacts, 'permission')
    await exec('/usr/bin/xcrun', ['clang', '-fobjc-arc', '-fblocks', '-Wall', '-Werror',
      '-framework', 'Foundation', '-framework', 'AppKit', '-framework', 'UserNotifications',
      resolve('native/notifications/transport.m'), resolve('test/fixtures/notification-permission.m'), '-o', fixture])
    const postCount = async (peer: string) => (await exec(fixture, [peer], { timeout: 2000 })).stdout.trim()
    expect(await postCount('departed')).toBe('0')
    expect(await postCount('connected')).toBe('1')
  })

  it('sends full content only to the authenticated helper over the socket, then unlinks it', async () => {
    const request: SenderRequest = { op: 'post', id, title: 'Example', body: 'Private\ntext 💬' }
    let file = ''
    let received = ''
    const result = await exchangeNotification(directory, request, async token => {
      file = senderSocketPath(directory, token)
      const stranger = connect(file)
      await once(stranger, 'connect')
      stranger.write('not-the-token\n')
      expect(await once(stranger, 'close')).toBeDefined()
      await exec(binary, ['reject', token, '/example/unrelated'])
      received = (await exec(binary, ['accept', token, process.execPath])).stdout
    }, 5000)
    // The native process can deliver its response before Node has drained its stdout.
    await expect.poll(() => received).not.toBe('')
    expect(result).toBe('authorized')
    expect(JSON.parse(received)).toEqual(request)
    expect(await readdir(directory)).not.toContain(file.split('/').at(-1))
  })

  it.each(['generic', 'opt out', 'read'])('cancels a post awaiting the authenticated peer on %s', async change => {
    const file = optedOut(join(artifacts, change + '.json'))
    const commands: string[] = []
    const received: Buffer[] = []
    let ready!: () => void
    const connected = new Promise<void>(resolve => { ready = resolve })
    let authenticate!: () => void
    let closed!: Promise<void>
    const service = new DesktopNotifications(file, async (request, handoff) => {
      if (request.op !== 'post') { commands.push(request.op); return 'authorized' }
      return exchangeNotification(directory, request, async token => {
        const client = connect(senderSocketPath(directory, token))
        client.on('data', chunk => received.push(chunk))
        client.on('error', () => { /* the withdrawing parent can close before our write */ })
        closed = new Promise<void>(resolve => client.once('close', resolve))
        await once(client, 'connect')
        authenticate = () => { client.write(token + '\n') }
        ready()
      }, 2000, handoff)
    }, () => {}, () => {})
    await service.update({ turnFinished: true, detail: 'preview' })
    service.post('one', 'turn-finished', 'private title', 'sensitive preview')
    await connected
    const changed = change === 'read' ? service.clear(['one'])
      : service.update(change === 'generic' ? { detail: 'generic' } : { turnFinished: false })
    authenticate()
    await changed
    await closed
    expect(Buffer.concat(received).length).toBe(0)
    expect(commands).toEqual(['authorize'])
    expect(service.state.error).toBeNull()
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ delivered: [], remove: [] })
    service.dispose()
  })

  it('withdraws a post that the real socket already handed over when privacy changes before its reply', async () => {
    const requests: SenderRequest[] = []
    let ready!: () => void
    const written = new Promise<void>(resolve => { ready = resolve })
    let reply!: () => void
    const service = new DesktopNotifications(optedOut(join(artifacts, 'handed-off.json')), async (request, handoff) => {
      if (request.op !== 'post') { requests.push(request); return 'authorized' }
      return exchangeNotification(directory, request, async token => {
        const client = connect(senderSocketPath(directory, token))
        await once(client, 'connect')
        client.write(token + '\n')
        const [frame] = await once(client, 'data')
        requests.push(JSON.parse(frame.toString()))
        reply = () => client.end('{"permission":"authorized"}\n')
        ready()
      }, 2000, handoff)
    }, () => {}, () => {})
    await service.update({ needsInput: true, detail: 'preview' })
    service.post('two', 'needs-input', 'title', 'preview')
    await written
    const changed = service.update({ detail: 'generic' })
    reply()
    await changed
    expect(requests).toEqual([{ op: 'authorize' }, { op: 'post', id: expect.any(String), title: 'title', body: 'preview' },
      { op: 'remove', ids: [(requests[1] as { id: string }).id] }])
    service.dispose()
  })

  it('rechecks ownership at the authenticated write when the ID was current at launch', async () => {
    let current = true
    let closed!: Promise<void>
    const received: Buffer[] = []
    const request: SenderRequest = { op: 'post', id, title: 'private title', body: 'preview' }
    const result = exchangeNotification(directory, request, async token => {
      const client = connect(senderSocketPath(directory, token))
      client.on('data', chunk => received.push(chunk))
      closed = new Promise<void>(resolve => client.once('close', resolve))
      await once(client, 'connect')
      current = false
      client.end(token + '\n')
    }, 1000, { signal: new AbortController().signal, take: () => current })
    await expect(result).rejects.toThrow('withdrawn')
    await closed
    expect(Buffer.concat(received).length).toBe(0)
  })

  it('sends titles at the emoji cutoff and repairs only unmatched units in cached text at the Foundation boundary', async () => {
    const request: SenderRequest = { op: 'post', id, title: cleanTitle('a'.repeat(79) + '😀') + ' cached\ud800',
      body: '😀 ' + cleanTitle('a'.repeat(78) + '😀z') + ' cached\ud83d / \ude00' }
    let received = ''
    const permission = await exchangeNotification(directory, request, async token => {
      received = (await exec(binary, ['accept', token, process.execPath])).stdout
    }, 3000)
    expect(permission).toBe('authorized')
    await expect.poll(() => received).not.toBe('')
    expect(JSON.parse(received)).toEqual({ op: 'post', id, title: 'a'.repeat(79) + ' cached�', body: '😀 ' + 'a'.repeat(78) + '😀 cached� / �' })
  })

  it('reports native denial separately from failure and cleans up a timed-out launch', async () => {
    const sendReply = (line: string) => exchangeNotification(directory, { op: 'status' }, async token => {
      const client = connect(senderSocketPath(directory, token))
      await once(client, 'connect')
      client.write(token + '\n')
      await once(client, 'data')
      client.end(line + '\n')
    }, 2000)
    await expect(sendReply('{"permission":"denied"}')).resolves.toBe('denied')
    await expect(sendReply('{"error":"Scheduling failed"}')).rejects.toThrow('Scheduling failed')
    await expect(sendReply('{"permission":"bogus"}')).rejects.toThrow('unexpected response')
    await expect(exchangeNotification(directory, { op: 'status' }, async () => {
      throw new Error('Launch failed')
    }, 2000)).rejects.toThrow('Launch failed')
    let name = ''
    await expect(exchangeNotification(directory, { op: 'authorize' }, async token => {
      name = senderSocketPath(directory, token).split('/').at(-1)!
    }, 50)).rejects.toThrow('too long')
    expect(name).not.toBe('')
    expect(await readdir(directory)).not.toContain(name)
  })
})
