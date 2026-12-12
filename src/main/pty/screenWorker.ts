/**
 * Worker-thread entry for the screen mirror (see ScreenMirror), so parsing every PTY's output into
 * a headless terminal never runs on the main thread, which also routes every input event to the
 * window.
 */

import { parentPort } from 'node:worker_threads'
import { createScreenEngine } from './screenEngine'
import type { ScreenWorkerRequest } from './screenMirrorProtocol'

const port = parentPort
if (port) {
  const handle = createScreenEngine((reply) => port.postMessage(reply))
  port.on('message', (request: ScreenWorkerRequest) => handle(request))
}
