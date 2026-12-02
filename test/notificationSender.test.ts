import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { exchangeNotification, notificationClickId, sendNotificationCommand, senderSocketPath, type SenderRequest } from '../src/main/notificationSender'

const exec = promisify(execFile)
const id = 'aad3053b-b60f-4fd1-8144-7e9b030bb37b'
const scheme = 'dev.adamgordon.switchboard.notification://'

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
